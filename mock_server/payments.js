// Cashfree Payment Links + Easy Split. Keys stay on the server, never in the app.
// Without CASHFREE_APP_ID and CASHFREE_SECRET it runs in SIMULATED mode (no money).
const crypto = require('crypto');

module.exports = ({ send, bad, text, readBody, parseBody, A, users, copies, syncPeer }) => {
  const env = process.env;
  const live = !!(env.CASHFREE_APP_ID && env.CASHFREE_SECRET);
  const production = env.CASHFREE_ENV === 'production';
  const BASE = env.CASHFREE_BASE || (production ? 'https://api.cashfree.com/pg' : 'https://sandbox.cashfree.com/pg');
  const PERCENT = Number(env.COMMISSION_PERCENT ?? 10);
  const PUBLIC = (env.PUBLIC_URL || '').replace(/\/$/, '');
  const BUSINESS_TYPE = env.CASHFREE_BUSINESS_TYPE || 'Miscellaneous';
  const TEST_VENDORS = { 'riyas@example.com': env.CASHFREE_TEST_VENDOR_ID || 'riyas_test_vendor' };
  if (!(PERCENT >= 0 && PERCENT < 100)) throw new Error('COMMISSION_PERCENT must be 0-99');
  if (production && !live) throw new Error('Production needs Cashfree keys');

  // In production keep these two in the database.
  const accounts = new Map(); // workerId -> { vendorId, status, method, last4 }
  const links = new Map();    // bookingId -> { linkId, url, qr, amount, commission, workerAmount, expires, attempt }

  const cf = async (method, path, body, idempotencyKey) => {
    const r = await fetch(BASE + path, {
      method, signal: AbortSignal.timeout(15000),
      headers: { 'x-api-version': '2026-01-01', 'x-client-id': env.CASHFREE_APP_ID, 'x-client-secret': env.CASHFREE_SECRET,
        'Content-Type': 'application/json', ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}) },
      body: body && JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('Cashfree', method, path, r.status, data.code, data.message); throw Object.assign(new Error(data.message || 'Payment provider error'), { cf: r.status }); }
    return data;
  };
  const failed = (res, e) => bad(res, e.cf === 400 ? e.message : 'Payment service is unavailable. Try again.', 502);

  const bookingCopy = id => copies({ id }).find(o => o.customerName);
  const idOf = (suffix, id) => `${suffix}_${id.replace(/-/g, '')}`;
  const userById = id => [...users.values()].find(u => u.id === id);

  const markPaid = id => {
    const o = bookingCopy(id);
    if (!o || o.paymentStatus === 'paid') return;
    Object.assign(o, { paymentStatus: 'paid', paidAt: new Date().toISOString() });
    syncPeer(o);
  };
  // Cashfree is the source of truth: a webhook body alone never marks a booking paid.
  const refresh = async id => {
    const l = links.get(id);
    if (!l || !live) return;
    const d = await cf('GET', `/links/${l.linkId}`);
    l.status = d.link_status;
    if (d.link_status === 'PAID' && Number(d.link_amount_paid) >= l.amount) markPaid(id);
  };

  const useTestVendor = async workerId => {
    const u = !production && !accounts.has(workerId) && userById(workerId);
    const vendorId = u && TEST_VENDORS[u.email];
    if (!vendorId) return;
    try {
      const d = live ? await cf('GET', `/easy-split/vendors/${vendorId}`) : { status: 'ACTIVE' };
      const vpa = d.upi?.vpa || (Array.isArray(d.upi) ? d.upi[0]?.vpa : null);
      const number = d.bank?.account_number || (Array.isArray(d.bank) ? d.bank[0]?.account_number : null);
      accounts.set(workerId, { vendorId, status: d.status, method: number && !vpa ? 'Bank' : 'UPI',
        last4: String(vpa || number || 'test').slice(-4) });
    } catch { console.error('Test vendor was not found at Cashfree:', vendorId); }
  };

  const register = async (u, { name, pan, upi, acc, ifsc }) => {
    await useTestVendor(u.id);
    const phone = String(u.phone || '').replace(/\D/g, '').slice(-10);
    const vendorId = accounts.get(u.id)?.vendorId || idOf('w', u.id), useUpi = !!upi;
    const body = { vendor_id: vendorId, status: 'ACTIVE', name, email: u.email, phone, verify_account: true,
      dashboard_access: false, schedule_option: 1, // T+1 settlement
      kyc_details: { account_type: 'INDIVIDUAL', business_type: BUSINESS_TYPE, pan },
      ...(useUpi ? { upi: { vpa: upi, account_holder: name } } : { bank: { account_number: acc, account_holder: name, ifsc } }) };
    let status = 'ACTIVE';
    if (live) {
      const exists = accounts.has(u.id);
      if (exists) delete body.vendor_id;
      status = (await cf(exists ? 'PATCH' : 'POST', exists ? `/easy-split/vendors/${vendorId}` : '/easy-split/vendors', body)).status;
    }
    // Only the last 4 characters are kept; PAN and bank details are not stored here.
    const a = { vendorId, status, method: useUpi ? 'UPI' : 'Bank', last4: (useUpi ? upi : acc).slice(-4) };
    accounts.set(u.id, a);
    return a;
  };

  const account = async workerId => {
    await useTestVendor(workerId);
    const a = accounts.get(workerId);
    if (a && live && a.status !== 'ACTIVE') a.status = (await cf('GET', `/easy-split/vendors/${a.vendorId}`)).status;
    return a;
  };
  const publicAccount = a => a ? { status: a.status, method: a.method, last4: a.last4 } : { status: 'NONE' };

  const baseOf = req => PUBLIC || `https://${req.headers.host}`;
  const byToken = token => [...links].find(([, l]) => l.token === token);
  const html = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:18px system-ui;padding:24px;text-align:center">${body}`);
  };
  const view = (id, o, isWorker) => {
    const l = links.get(id);
    return { status: o.paymentStatus, amount: o.bill.total, test: !production,
      ...(isWorker && l ? { code: l.code, url: l.url, qr: l.qr, workerAmount: l.workerAmount, commission: l.commission, simulated: !live } : {}) };
  };

  const routes = {
    'GET /payout-account': A(async (req, res, u) => {
      if (u.role !== 'professional') return bad(res, 'Not allowed', 403);
      try { send(res, 200, publicAccount(await account(u.id))); } catch (e) { failed(res, e); }
    }),
    'POST /payout-account': A(async (req, res, u) => {
      if (u.role !== 'professional') return bad(res, 'Not allowed', 403);
      const b = await parseBody(req) || {};
      const name = String(b.name || '').trim(), pan = String(b.pan || '').toUpperCase();
      const upi = String(b.upi || '').trim(), acc = String(b.accountNumber || ''), ifsc = String(b.ifsc || '').toUpperCase();
      const phone = String(u.phone || '').replace(/\D/g, '').slice(-10);
      if (!/^[A-Za-z .&\/-]{3,100}$/.test(name)) return bad(res, 'Enter the name exactly as on the bank account.');
      if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) return bad(res, 'Enter a valid PAN.');
      if (phone.length !== 10) return bad(res, 'Add a 10 digit phone number to your profile first.');
      const useUpi = !!upi;
      if (useUpi ? !/^[\w.-]{2,}@[A-Za-z][\w.]+$/.test(upi) : !(/^\d{9,18}$/.test(acc) && /^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)))
        return bad(res, useUpi ? 'Enter a valid UPI ID.' : 'Check the account number and IFSC.');
      try {
        send(res, 200, publicAccount(await register(u, { name, pan, upi, acc, ifsc })));
      } catch (e) { failed(res, e); }
    }),
    'POST /cashfree/webhook': async (req, res) => {
      const raw = (await readBody(req)).toString('utf8');
      const ts = String(req.headers['x-webhook-timestamp'] || ''), got = Buffer.from(String(req.headers['x-webhook-signature'] || ''));
      const want = Buffer.from(crypto.createHmac('sha256', env.CASHFREE_SECRET || '').update(ts + raw).digest('base64'));
      if (!live || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return bad(res, 'Bad signature', 401);
      let linkId; try { linkId = JSON.parse(raw).data?.link_id; } catch { return bad(res, 'Bad body'); }
      const found = [...links].find(([, l]) => l.linkId === linkId);
      try { if (found) await refresh(found[0]); send(res, 200, {}); } catch (e) { failed(res, e); } // non-200 makes Cashfree retry
    },
    'POST /payments/scan': A(async (req, res, u) => {
      const b = await parseBody(req) || {};
      const [id, l] = byToken(String(b.token || '')) || [];
      const o = l && u.orders.find(x => x.id === id && !x.customerName);
      if (!o) return bad(res, 'This payment code is not for one of your bookings.', 404);
      try { if (o.paymentStatus !== 'paid') await refresh(id); } catch {}
      if (o.paymentStatus === 'paid') return bad(res, 'This booking is already paid.', 409);
      if (l.expires <= Date.now()) return bad(res, 'This code has expired. Ask the worker to refresh it.', 410);
      send(res, 200, { orderId: id, service: o.service, workerName: o.workerName, amount: o.bill.total,
        url: l.url, test: !production, simulated: !live });
    }),
    'GET /paid': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<meta name="viewport" content="width=device-width"><h2>Thank you. Check the QazvuWork app for the payment status.</h2>'); },
  };

  const page = (req, res, pathname) => {
    let m = /^\/pay\/([\w-]{24})$/.exec(pathname);
    if (m && req.method === 'GET') {
      const [, l] = byToken(m[1]) || [];
      if (!l || l.expires <= Date.now()) return html(res, 404, '<h2>This payment code is not valid.</h2>');
      res.writeHead(302, { Location: l.url, 'Cache-Control': 'no-store' });
      return res.end();
    }
    m = !live && /^\/simulated-pay\/(\w+)$/.exec(pathname);
    const found = m && [...links].find(([, l]) => l.linkId === m[1]);
    if (!found) return html(res, 404, '<h2>Not found</h2>');
    const [id, l] = found;
    if (req.method === 'POST') markPaid(id);
    html(res, 200, bookingCopy(id)?.paymentStatus === 'paid' ? '<h2>Test payment done</h2>'
      : `<h2>TEST MODE</h2><p>No real money moves.</p><h1>&#8377;${Number(l.amount)}</h1><form method="post"><button style="font:inherit;padding:14px 28px">Pay (test)</button></form>`);
  };

  const own = (u, id) => u.orders.find(x => x.id === id);
  const pending = new Set();

  const dyn = [
    // The booked worker creates (or re-reads) the QR.
    ['POST', /^\/orders\/([\w-]+)\/payment$/, async (req, res, u, url, [id]) => {
      const o = own(u, id); if (!o) return bad(res, 'Not found', 404);
      if (!o.customerName) return bad(res, 'Not allowed', 403);
      if (o.status !== 'completed' || !o.bill) return bad(res, 'Send the bill first.', 409);
      if (o.paymentStatus === 'paid') return send(res, 200, view(id, o, true));
      if (pending.has(id)) return bad(res, 'The QR is being created.', 409);
      pending.add(id);
      try {
        const old = links.get(id);
        if (old) {
          await refresh(id);
          if (o.paymentStatus === 'paid' || (old.expires > Date.now() && (!live || old.status === 'ACTIVE'))) return send(res, 200, view(id, o, true));
        }
        const a = await account(u.id);
        if (!a) return bad(res, 'Add your payout details first.', 428);
        if (a.status !== 'ACTIVE') return bad(res, `Your payout account is not active yet (${a.status}).`, 409);
        const customer = userById(o.peerId);
        const phone = String(customer?.phone || '').replace(/\D/g, '').slice(-10);
        if (phone.length !== 10) return bad(res, 'The customer has no valid phone number.', 409);
        // Work in paise so the two shares always add up to the total.
        const paise = o.bill.total * 100, fee = Math.round(paise * PERCENT / 100);
        const amount = o.bill.total, commission = fee / 100, workerAmount = (paise - fee) / 100;
        const attempt = (old?.attempt || 0) + 1, linkId = `${idOf('b', id)}_${attempt}`, expires = Date.now() + 86400000;
        const base = baseOf(req), token = crypto.randomBytes(18).toString('base64url');
        let link = { link_url: `${base}/simulated-pay/${linkId}`, link_qrcode: null };
        if (live) link = await cf('POST', '/links', {
          link_id: linkId, link_amount: amount, link_currency: 'INR', link_purpose: `QazvuWork ${o.service}`,
          link_partial_payments: false, link_expiry_time: new Date(expires).toISOString(),
          customer_details: { customer_name: customer.name, customer_phone: phone, customer_email: customer.email },
          link_notify: { send_sms: false, send_email: false },
          ...(PUBLIC.startsWith('https://') ? { link_meta: { notify_url: `${PUBLIC}/cashfree/webhook`, return_url: `${PUBLIC}/paid` } } : {}),
          // The worker's share. What is left is QazvuWork's commission; gateway fees come out of it.
          order_splits: [{ vendor_id: a.vendorId, amount: workerAmount }],
        });
        links.set(id, { token, code: `${base}/pay/${token}`, linkId, url: link.link_url, qr: link.link_qrcode, amount, commission, workerAmount, expires, attempt, status: 'ACTIVE' });
        send(res, 200, view(id, o, true));
      } catch (e) { failed(res, e); } finally { pending.delete(id); }
    }],
    ['GET', /^\/orders\/([\w-]+)\/payment$/, async (req, res, u, url, [id]) => {
      const o = own(u, id); if (!o || !o.bill) return bad(res, 'Not found', 404);
      try { if (o.paymentStatus !== 'paid') await refresh(id); } catch { /* keep the last known status */ }
      send(res, 200, view(id, o, !!o.customerName));
    }],
  ];

  // Test helpers, only when no real keys are set.
  if (!live) dyn.push(
    ['GET', /^\/orders\/([\w-]+)\/simulate-paid$/, (req, res, u, url, [id]) => {
      if (!own(u, id)?.bill) return bad(res, 'Not found', 404);
      markPaid(id); send(res, 200, {});
    }]);

  console.log(live ? `Cashfree ${production ? 'PRODUCTION' : 'sandbox'}, commission ${PERCENT}%` : `Payments SIMULATED, commission ${PERCENT}%`);
  return { routes, dyn, page };
};
