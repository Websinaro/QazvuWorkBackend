// TEST-ONLY mock backend for QazvuWork. In-memory, no dependencies. Not secure for production.
const https = require('https'), fs = require('fs'), crypto = require('crypto'), path = require('path');
const PORT = +process.env.PORT || 8443;
const ACCESS_TTL = +process.env.ACCESS_TTL_SECONDS || 120;   // short on purpose: exercises refresh
const REFRESH_TTL = 7 * 24 * 3600;
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32); // set JWT_SECRET so tokens survive restarts
const cert = f => fs.readFileSync(path.join(__dirname, 'certs', f));
const hasCerts = fs.existsSync(path.join(__dirname, 'certs', 'server.pem'));
// Without certs (e.g. on Render) we serve plain HTTP; the host's proxy provides HTTPS.

const b64 = b => Buffer.from(b).toString('base64url');
const sign = (claims, ttl) => {
  const now = Math.floor(Date.now() / 1000);
  const p = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify({ ...claims, iat: now, exp: now + ttl }))}`;
  return `${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`;
};
const verify = t => {
  try {
    const [h, p, s] = t.split('.');
    const good = crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
    if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
    const c = JSON.parse(Buffer.from(p, 'base64url'));
    return c.exp > Date.now() / 1000 ? c : null;
  } catch { return null; }
};

// ---- data ----
const users = new Map(); // email -> {id,name,email,phone,role,pass}
const hash = pw => crypto.scryptSync(pw, 'mock-salt', 32).toString('hex');
const addUser = u => { const x = { id: crypto.randomUUID(), addresses: [], orders: [], tickets: [], ...u, email: u.email.toLowerCase(), pass: hash(u.password) }; delete x.password; users.set(x.email, x); return x; };
addUser({ name: 'Test Customer', email: 'test@example.com', phone: '9999900000', role: 'customer', password: 'Test@1234' });
const day = d => new Date(Date.now() + d * 86400000).toISOString();
const uid = () => crypto.randomUUID();
const cust = users.get('test@example.com');
cust.addresses.push({ id: uid(), label: 'Home', line1: '12, Lake View Apartments, MG Road', city: 'Kochi', pincode: '682016', isDefault: true },
  { id: uid(), label: 'Office', line1: '4th Floor, Tech Park, Infopark', city: 'Kochi', pincode: '682042', isDefault: false });
cust.tickets.push({ id: uid(), subject: 'Refund for cancelled booking', status: 'open', createdAt: day(-2), messages: [
  { from: 'user', text: 'My plumbing booking was cancelled but I was charged.', at: day(-2) },
  { from: 'support', text: 'Sorry about that! We are checking with the worker and will update you.', at: day(-1) }] });
const worker = addUser({ name: 'Anil Kumar', email: 'worker@example.com', phone: '9888800000', role: 'professional', password: 'Test@1234',
  trade: 'Electrician', available: true, rating: 4.9, jobsDone: 128, serviceRadiusKm: 10 });
const ord = (service, status, d, address, price, extra) => ({ id: uid(), service, status, scheduledAt: day(d), address, price, ...extra });
// A booking is stored once per side with the same id, so both apps can refer to it.
const pro = (name, email, phone, trade, rating, jobsDone) => addUser({ name, email, phone, role: 'professional', password: 'Test@1234',
  trade, available: true, rating, jobsDone, serviceRadiusKm: 10 });
const riyas = pro('Riyas K', 'riyas@example.com', '9888800001', 'Plumber', 4.8, 96);
const manu = pro('Manu Das', 'manu@example.com', '9888800002', 'Painter', 4.7, 74);
const suresh = pro('Suresh P', 'suresh@example.com', '9888800003', 'Carpenter', 4.6, 51);
// Worker details are looked up live so rating and job count stay current.
const times = (status, d) => {
  const made = d - 2;
  return { createdAt: day(Math.min(made, -0.1)),
    ...(status === 'accepted' || status === 'completed' ? { acceptedAt: day(Math.min(made + 0.5, -0.05)) } : {}),
    ...(status === 'completed' ? { completedAt: day(d + 0.1) } : {}),
    ...(status === 'cancelled' ? { cancelledAt: day(made + 0.5), cancelledBy: 'worker' } : {}) };
};
const book = (c, w, service, status, d, address, price) => {
  const id = uid(), o = { ...ord(service, status, d, address, price), ...times(status, d), trackingEnabled: false };
  c.orders.push({ ...o, id, workerName: w.name, peerId: w.id });
  w.orders.push({ ...o, id, customerName: c.name, peerId: c.id });
};
book(cust, worker, 'Electrical', 'accepted', 1, 'Home - MG Road, Kochi', 600);
book(cust, manu, 'Painting', 'pending', 4, 'Office - Infopark, Kochi', 3200);
book(cust, riyas, 'Plumbing', 'completed', -5, 'Home - MG Road, Kochi', 450);
book(cust, suresh, 'Carpentry', 'completed', -20, 'Home - MG Road, Kochi', 900);
book(cust, suresh, 'Furniture repair', 'cancelled', -8, 'Home - MG Road, Kochi', 500);
// Anil has tracking switched on, so "Track worker" can be tested.
for (const u of [cust, worker]) Object.assign(u.orders.find(o => o.service === 'Electrical'), { trackingEnabled: true, lat: 9.9816, lng: 76.2999 });
// Anil's own booking, and an emergency request waiting for him.
book(worker, riyas, 'Plumbing', 'accepted', 2, 'Infopark, Kochi', 450);
{ const id = uid(), o = { ...ord('Electrician', 'pending', 0, 'Home - MG Road, Kochi', 600), id, createdAt: new Date().toISOString(),
    emergency: true, issue: 'Sparks from the main switch board', lat: 9.9816, lng: 76.2999 };
  cust.orders.push({ ...o, workerName: worker.name, peerId: worker.id });
  worker.orders.push({ ...o, customerName: cust.name, peerId: cust.id }); }
worker.orders.push(ord('Fan installation', 'accepted', 1, 'Infopark, Kochi', 350, { customerName: 'Meera S', trackingEnabled: false, ...times('accepted', 1) }),
  ord('Wiring check', 'completed', -3, 'Edappally, Kochi', 800, { customerName: 'Joby T', ...times('completed', -3) }));
const refreshTokens = new Map(); // token -> userId (rotating, single use)
const attempts = new Map();

const S = (name, icon, color, keywords, featured = false) => ({ name, icon, color, keywords, featured });
const SERVICES = [
  S('Plumbing', 'plumbing', '#1677F2', 'pipe tap leak water bathroom', true),
  S('Electrical', 'electrical', '#F5A300', 'wiring switch fan light power', true),
  S('AC Service', 'ac', '#16A6D9', 'air conditioner cooling gas repair', true),
  S('Carpentry', 'carpentry', '#9A5B2E', 'wood door furniture cupboard', true),
  S('Painting', 'painting', '#7B5CF0', 'paint wall colour whitewash', true),
  S('Cleaning', 'cleaning', '#12A594', 'clean home deep sweep', true),
  S('Masonry', 'masonry', '#D9573B', 'brick wall cement construction', true),
  S('Appliance Repair', 'appliance', '#3F6FD8', 'washing machine fridge microwave'),
  S('Tiling', 'tiling', '#5B7C99', 'tile floor flooring'),
  S('Roofing', 'roofing', '#C2603A', 'roof leak sheet'),
  S('Waterproofing', 'waterproofing', '#0E8FCB', 'seepage damp terrace'),
  S('Welding', 'welding', '#6B7280', 'gate grill steel fabrication'),
  S('Pest Control', 'pest', '#4C9A2A', 'termite cockroach insects'),
  S('Gardening', 'gardening', '#2E9E57', 'garden plants lawn'),
  S('CCTV & Security', 'security', '#334155', 'camera alarm lock'),
  S('Interior Design', 'interior', '#C0508F', 'decor false ceiling'),
  S('Packers & Movers', 'moving', '#E07A1F', 'shifting relocation transport'),
];
// dLat/dLng offsets in degrees from the customer (~111 km per degree)
// Home list: [email, latitude offset, longitude offset, price per visit]. Each is a real account.
pro('Shaji Thomas', 'shaji@example.com', '9888800004', 'AC Technician', 4.5, 40);
pro('Joseph M', 'joseph@example.com', '9888800005', 'Mason', 4.4, 33);
suresh.available = false;
const WORKERS = [['riyas', 0.040, 0.050, 450], ['worker', 0.012, -0.010, 600], ['suresh', -0.020, 0.030, 900],
  ['manu', 0.006, 0.008, 800], ['shaji', -0.050, -0.040, 700], ['joseph', 0.100, 0.020, 1000]]
  .map(([n, dLa, dLo, price]) => {
    const u = users.get(`${n}@example.com`);
    // To test images, set u.photoUrl and u.gallery to https image links.
    Object.assign(u, { price, area: 'Kochi', gallery: [],
      about: `Hi, I am ${u.name}, a ${u.trade.toLowerCase()} in Kochi. I focus on clean, dependable work and explain the job before I start.` });
    return { u, dLa, dLo };
  });
const km = (la1, lo1, la2, lo2) => {
  const r = Math.PI / 180, a = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
};
const TERMS = {
  customer: 'MOCK TERMS (customer)\n\n1. Using QazvuWork\nThis is test text served by the mock server.\n\n2. Bookings\nBook only what you need.\n\n3. Your data\nTest data only.',
  professional: 'MOCK RULES (professional)\n\n' + Array.from({ length: 14 }, (_, i) => `${i + 1}. Rule ${i + 1}\nThis is long enough test text so the app requires scrolling to the bottom before Accept becomes active. Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore.\n`).join('\n'),
};

// ---- helpers ----
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(b); };
const readBody = req => new Promise((ok, no) => { const c = []; let n = 0; req.on('data', d => { n += d.length; if (n > 8e6) { req.destroy(); no(); } else c.push(d); }); req.on('end', () => ok(Buffer.concat(c))); req.on('error', no); });
const parseBody = async req => {
  const raw = await readBody(req), type = req.headers['content-type'] || '';
  if (type.startsWith('application/json')) { try { return JSON.parse(raw) || {}; } catch { return null; } }
  if (type.startsWith('multipart/form-data')) { // text fields only; the photo part is accepted and discarded
    const out = {}; for (const m of raw.toString('latin1').matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)) out[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8');
    return out;
  }
  return {};
};
const authed = req => { const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); const c = m && verify(m[1]); return c && [...users.values()].find(u => u.id === c.sub); };
const issue = u => { const refresh = crypto.randomBytes(32).toString('hex'); refreshTokens.set(refresh, { id: u.id, exp: Date.now() + REFRESH_TTL * 1000 });
  return { accessToken: sign({ sub: u.id, name: u.name, role: u.role }, ACCESS_TTL), refreshToken: refresh }; };
const limited = (req, key) => { const k = `${(req.headers['x-forwarded-for'] || req.socket.remoteAddress)}${key}`, now = Date.now(), a = (attempts.get(k) || []).filter(t => now - t < 60000); a.push(now); attempts.set(k, a); return a.length > 20; };

const routes = {
  'POST /auth/login': async (req, res) => {
    if (limited(req, 'login')) return send(res, 429, { message: 'Too many attempts' });
    const b = await parseBody(req); const u = b && users.get(String(b.email || '').toLowerCase());
    if (!u || u.pass !== hash(String(b.password || ''))) return send(res, 401, { message: 'Invalid credentials' });
    send(res, 200, issue(u));
  },
  'POST /auth/signup': async (req, res) => {
    if (limited(req, 'signup')) return send(res, 429, { message: 'Too many attempts' });
    const b = await parseBody(req);
    if (!b || !b.name || !/^\S+@\S+\.\S+$/.test(b.email || '') || String(b.password || '').length < 8) return send(res, 422, { message: 'Enter a name, a valid email and a password of at least 8 characters.' });
    if (String(b.acceptedTerms) !== 'true') return send(res, 422, { message: 'Terms must be accepted.' });
    if (users.has(b.email.toLowerCase()) || [...users.values()].some(u => b.phone && u.phone === b.phone)) return send(res, 409, { message: 'exists' });
    let radiusKm = null;
    try { radiusKm = +JSON.parse(b.serviceArea).radiusKm || null; } catch { radiusKm = null; }
    const user = addUser({ name: b.name, email: b.email, phone: b.phone || '', role: b.role === 'professional' ? 'professional' : 'customer', password: b.password,
      ...(b.role === 'professional' ? { trade: String(b.categories || '').replace(/[\[\]"]/g, '').split(',')[0] || 'Professional', available: true, rating: 0, jobsDone: 0, serviceRadiusKm: radiusKm } : {}) });
    if (user.role === 'professional') work.register(user);
    send(res, 201, issue(user));
  },
  'POST /auth/refresh': async (req, res) => {
    const b = await parseBody(req) || {}; const r = refreshTokens.get(b.refreshToken);
    refreshTokens.delete(b.refreshToken); // rotation: each refresh token works once
    const u = r && r.exp > Date.now() && [...users.values()].find(x => x.id === r.id);
    if (!u) return send(res, 401, { message: 'Invalid refresh token' });
    send(res, 200, issue(u));
  },
  'POST /auth/logout': async (req, res) => { const b = await parseBody(req) || {}; refreshTokens.delete(b.refreshToken); send(res, 200, {}); },
  'POST /auth/forgot-password': async (req, res) => send(res, 200, {}),
  'GET /me': (req, res) => { const u = authed(req); u ? send(res, 200, { id: u.id, name: u.name, email: u.email }) : send(res, 401, {}); },
  'GET /notifications/unread-count': (req, res) => { const u = authed(req); u ? send(res, 200, { count: 3 }) : send(res, 401, {}); },
  'GET /services': (req, res) => send(res, 200, { items: SERVICES }),
  'GET /home/banner': (req, res) => send(res, 200, { tagline: 'Your Building. Our Professionals.', title: 'Exclusive discounts on', highlight: 'home services' }),
  'GET /terms': (req, res, url) => { const r = url.searchParams.get('role'); TERMS[r] ? send(res, 200, { version: 'mock-1.0', text: TERMS[r] }) : send(res, 400, {}); },
  'POST /workers/nearby': async (req, res) => {
    const b = await parseBody(req) || {}; const has = typeof b.latitude === 'number' && typeof b.longitude === 'number';
    const items = WORKERS.map(({ u, dLa, dLo }) => ({ id: u.id, name: u.name, trade: u.trade, rating: u.rating, available: u.available, photoUrl: u.photoUrl,
      ...(has ? { distanceKm: km(b.latitude, b.longitude, b.latitude + dLa, b.longitude + dLo) } : {}) }))
      .sort((a, b) => b.rating - a.rating || (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
    send(res, 200, { items });
  },
};


// ---- profile area (all require login) ----
const A = fn => (req, res, url, p) => { const u = authed(req); return u ? fn(req, res, u, url, p) : send(res, 401, {}); };
const pub = u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role,
  ...(u.role === 'professional' ? { trade: u.trade, available: u.available, rating: u.rating, reviewCount: u.reviews?.length || 0, jobsDone: u.jobsDone, serviceRadiusKm: u.serviceRadiusKm } : {}) });
const bad = (res, m, code = 422) => send(res, code, { message: m });
const text = (v, max = 500) => typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;
const addrBody = b => { const o = { label: text(b.label, 30), line1: text(b.line1, 200), city: text(b.city, 60), pincode: /^\d{6}$/.test(b.pincode) ? b.pincode : null };
  return Object.values(o).every(Boolean) ? o : null; };
const RATE_PER_10KM = 18;
const distanceOf = o => [o.fromLat, o.fromLng, o.lat, o.lng].every(Number.isFinite)
  ? Math.round(km(o.fromLat, o.fromLng, o.lat, o.lng) * 10) / 10 : null;
const rupees = v => Number.isInteger(v) && v >= 0 && v <= 99999;
const publicOrder = ({ peerId, fromLat, fromLng, otpTries, otpLockedUntil, ...o }) => {
  if (o.customerName && o.stage === 'billing') {
    const d = distanceOf({ ...o, fromLat, fromLng });
    Object.assign(o, { ratePer10Km: RATE_PER_10KM, ...(d === null ? {} : { distanceKm: d }) });
  }
  // The worker (customerName) gets the exact spot only while the job is accepted.
  if (o.customerName && o.status !== 'accepted') { delete o.lat; delete o.lng; }
  const w = o.workerName && [...users.values()].find(u => u.id === peerId);
  return w ? { ...o, trade: w.trade, rating: w.rating, jobsDone: w.jobsDone, canReview: o.status === 'completed' && !o.myRating } : o;
};
// Only these fields are shared between the two copies of a booking.
const SHARED = ['status', 'acceptedAt', 'completedAt', 'cancelledAt', 'cancelledBy', 'trackingEnabled',
  'stage', 'onTheWayAt', 'arrivedAt', 'nextVisitAt', 'visitNote', 'bill', 'price', 'paymentStatus', 'paidAt'];
const copies = o => [...users.values()].flatMap(x => x.orders.filter(t => t.id === o.id));
// Copies a change to the other side and tells both phones to refresh.
const syncPeer = o => {
  const other = copies(o).find(t => t !== o), before = other && { ...other };
  for (const x of users.values()) for (const t of x.orders) if (t.id === o.id) {
    for (const k of SHARED) if (o[k] !== undefined) t[k] = o[k];
    rt.notify(x.id, o.id);
  }
  if (!(o.status === 'accepted' && o.trackingEnabled)) rt.forgetLocation(o.id);
  if (before) announce(before, o);
};
const announce = (before, o) => {
  const owner = isWorker => [...users.values()].find(x => x.orders.some(t => t.id === o.id && !!t.customerName === isWorker));
  const tell = (isWorker, title) => {
    const to = owner(isWorker);
    if (to) notices.send(to.id, { title, body: `${o.service} booking. Tap to view.`, type: 'booking', bookingId: o.id });
  };
  if (o.paymentStatus === 'paid' && before.paymentStatus !== 'paid') return tell(true, 'Payment received');
  if (o.status !== before.status) {
    if (o.status === 'accepted') tell(false, 'Booking accepted');
    else if (o.status === 'completed') tell(false, 'Work completed. Your bill is ready');
    else if (o.status === 'cancelled') {
      if (o.cancelledBy !== 'worker') tell(true, 'Booking cancelled');
      else tell(false, before.status === 'pending' ? 'Booking rejected' : 'Booking cancelled');
    }
    return;
  }
  if (o.stage === before.stage) return;
  const title = { on_the_way: 'Your worker is on the way', arrived: 'Your worker has arrived',
    more_days: 'Another visit is planned', otp: 'Work finished. Your code is in the app' }[o.stage];
  if (title) tell(false, title);
};
const setDefault = (u, id) => u.addresses.forEach(a => { a.isDefault = a.id === id; });

Object.assign(routes, {
  'GET /profile': A((req, res, u) => send(res, 200, pub(u))),
  'PATCH /profile': A(async (req, res, u) => {
    const b = await parseBody(req) || {};
    if (b.name !== undefined) { const n = text(b.name, 60); if (!n) return bad(res, 'Enter a valid name.'); u.name = n; }
    if (b.available !== undefined) { if (u.role !== 'professional') return bad(res, 'Not allowed', 403); u.available = !!b.available; }
    send(res, 200, pub(u));
  }),
  'POST /profile/email': A(async (req, res, u) => {
    const b = await parseBody(req) || {}, e = String(b.email || '').toLowerCase();
    if (u.pass !== hash(String(b.password || ''))) return bad(res, 'Current password is incorrect.', 403);
    if (!/^\S+@\S+\.\S+$/.test(e)) return bad(res, 'Enter a valid email.');
    if (users.has(e) && users.get(e) !== u) return bad(res, 'That email is already in use.', 409);
    users.delete(u.email); u.email = e; users.set(e, u); send(res, 200, pub(u));
  }),
  'POST /profile/phone': A(async (req, res, u) => {
    const b = await parseBody(req) || {};
    if (u.pass !== hash(String(b.password || ''))) return bad(res, 'Current password is incorrect.', 403);
    if (!/^\+?\d{10,13}$/.test(b.phone || '')) return bad(res, 'Enter a valid phone number.');
    if ([...users.values()].some(x => x !== u && x.phone === b.phone)) return bad(res, 'That number is already in use.', 409);
    u.phone = b.phone; send(res, 200, pub(u));
  }),
  'POST /profile/password': A(async (req, res, u) => {
    const b = await parseBody(req) || {};   // a real server should also revoke other sessions here
    if (u.pass !== hash(String(b.currentPassword || ''))) return bad(res, 'Current password is incorrect.', 403);
    if (String(b.newPassword || '').length < 8) return bad(res, 'Use at least 8 characters.');
    u.pass = hash(b.newPassword); send(res, 200, {});
  }),
  'GET /addresses': A((req, res, u) => send(res, 200, { items: u.addresses })),
  'POST /addresses': A(async (req, res, u) => {
    const o = addrBody(await parseBody(req) || {}); if (!o) return bad(res, 'Fill in all address fields.');
    if (u.addresses.length >= 10) return bad(res, 'You can save up to 10 addresses.');
    const a = { id: uid(), ...o, isDefault: u.addresses.length === 0 }; u.addresses.push(a); send(res, 201, a);
  }),
  'GET /orders': A((req, res, u) => send(res, 200, { items: u.orders.map(publicOrder).sort((a, b) => new Date(b.scheduledAt) - new Date(a.scheduledAt)) })),
  'POST /orders': A(async (req, res, u) => {
    const b = await parseBody(req) || {};
    const w = WORKERS.find(x => x.u.id === b.workerId)?.u, a = u.addresses.find(x => x.id === b.addressId);
    if (!w) return bad(res, 'Worker not found.', 404);
    if (w === u) return bad(res, 'You cannot book yourself.', 409);
    if (!w.available) return bad(res, 'This worker is busy right now.', 409);
    if (!a) return bad(res, 'Choose an address.');
    const emergency = b.emergency === true;
    const at = emergency ? Date.now() + 60000 : Date.parse(b.scheduledAt);
    const spot = Number.isFinite(b.lat) && Number.isFinite(b.lng) && Math.abs(b.lat) <= 90 && Math.abs(b.lng) <= 180
      ? { lat: b.lat, lng: b.lng } : {};
    const issue = text(b.issue, 500), landmark = text(b.landmark, 100);
    if (!(at > Date.now() && at < Date.now() + 61 * 86400000)) return bad(res, 'Choose a time within the next 60 days.');
    if (u.orders.some(o => o.peerId === w.id && o.status === 'pending')) return bad(res, 'You already have a pending request with this worker.', 409);
    const id = uid(), o = { id, service: w.trade, status: 'pending', scheduledAt: new Date(at).toISOString(), createdAt: new Date().toISOString(),
      address: `${a.label} - ${a.line1}, ${a.city} ${a.pincode}`, price: w.price, trackingEnabled: false,
      emergency, ...spot, ...(issue ? { issue } : {}), ...(landmark ? { landmark } : {}) };
    u.orders.push({ ...o, workerName: w.name, peerId: w.id });
    w.orders.push({ ...o, customerName: u.name, peerId: u.id });
    rt.notify(u.id, id); rt.notify(w.id, id);
    notices.send(w.id, { title: emergency ? 'Emergency booking request' : 'New booking request',
      body: `${w.trade} job. Tap to view.`, type: 'booking', bookingId: id });
    send(res, 201, publicOrder(u.orders.at(-1)));
  }),
  'GET /tickets': A((req, res, u) => send(res, 200, { items: u.tickets.map(({ messages, ...t }) => t).reverse() })),
  'POST /tickets': A(async (req, res, u) => {
    const b = await parseBody(req) || {}, subject = text(b.subject, 120), msg = text(b.message, 2000);
    if (!subject || !msg) return bad(res, 'Enter a subject and a message.');
    const t = { id: uid(), subject, status: 'open', createdAt: new Date().toISOString(), messages: [{ from: 'user', text: msg, at: new Date().toISOString() }] };
    u.tickets.push(t); send(res, 201, { id: t.id });
  }),
  'GET /support': (req, res) => send(res, 200, { phone: '+91 80000 12345', email: 'support@qazvuwork.test', hours: 'Mon-Sat, 9 AM - 8 PM' }),
});

// ---- connect: bookings contacts, chat, calls ----
const notices = require('./push')();
routes['POST /devices'] = A(async (req, res, u) => {
  const b = await parseBody(req) || {};
  notices.register(u.id, b.token) ? send(res, 200, {}) : bad(res, 'Invalid device token.');
});
routes['POST /devices/remove'] = A(async (req, res, u) => { notices.unregister(u.id, (await parseBody(req) || {}).token); send(res, 200, {}); });
const rt = require('./realtime')({ users, verify, send, A, parseBody, push: notices });
routes['GET /connections'] = rt.connections;
routes['GET /calls/config'] = rt.callConfig;
const workerPage = fs.readFileSync(path.join(__dirname, 'worker-test.html'));
routes['GET /worker-test'] = (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(workerPage); };

const work = require('./work')({ send, bad, readBody, parseBody, A, users, workers: WORKERS, notify: rt.notify, push: notices });

// routes with an id in the path: [method, pattern, handler(req,res,user,url,[id])]
const dyn = [
  ['GET', /^\/connections\/([\w-]+)\/messages$/, rt.history],
  ['GET', /^\/orders\/([\w-]+)\/location$/, rt.location],
  ['PUT', /^\/addresses\/([\w-]+)$/, async (req, res, u, url, [id]) => {
    const a = u.addresses.find(x => x.id === id); if (!a) return bad(res, 'Not found', 404);
    const b = await parseBody(req) || {}, o = addrBody(b); if (!o) return bad(res, 'Fill in all address fields.');
    Object.assign(a, o); if (b.isDefault === true) setDefault(u, id); send(res, 200, a);
  }],
  ['DELETE', /^\/addresses\/([\w-]+)$/, (req, res, u, url, [id]) => {
    const i = u.addresses.findIndex(x => x.id === id); if (i < 0) return bad(res, 'Not found', 404);
    const [gone] = u.addresses.splice(i, 1); if (gone.isDefault && u.addresses[0]) u.addresses[0].isDefault = true; send(res, 200, {});
  }],
  ['POST', /^\/orders\/([\w-]+)\/cancel$/, (req, res, u, url, [id]) => {
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!['pending', 'accepted'].includes(o.status) || (!o.customerName && ['arrived', 'otp', 'billing'].includes(o.stage)))
      return bad(res, 'This order can no longer be cancelled.', 409);
    Object.assign(o, { status: 'cancelled', cancelledAt: new Date().toISOString(), trackingEnabled: false,
      cancelledBy: o.customerName ? 'worker' : 'customer' }); syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['POST', /^\/orders\/([\w-]+)\/status$/, async (req, res, u, url, [id]) => {
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!o.customerName) return bad(res, 'Not allowed', 403); // only the booked worker
    const body = await parseBody(req) || {}, to = body.status;
    if (to === 'completed') return bad(res, "Finish the job with the customer's code.", 409);
    const ok = o.status === 'pending' && (to === 'accepted' || to === 'declined');
    if (!ok) return bad(res, 'Invalid status change.', 409);
    const now = new Date().toISOString();
    if (to === 'accepted') Object.assign(o, { status: to, acceptedAt: now, trackingEnabled: false },
      Number.isFinite(body.lat) && Number.isFinite(body.lng) && Math.abs(body.lat) <= 90 && Math.abs(body.lng) <= 180
        ? { fromLat: body.lat, fromLng: body.lng } : {});
    if (to === 'declined') Object.assign(o, { status: 'cancelled', cancelledAt: now, cancelledBy: 'worker' });
    syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['POST', /^\/orders\/([\w-]+)\/stage$/, async (req, res, u, url, [id]) => {
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!o.customerName) return bad(res, 'Not allowed', 403);
    const b = await parseBody(req) || {}, from = { on_the_way: [undefined, 'more_days'], arrived: ['on_the_way'], more_days: ['arrived', 'otp'] };
    if (o.status !== 'accepted' || !Object.hasOwn(from, b.stage) || !from[b.stage].includes(o.stage)) return bad(res, 'Invalid status change.', 409);
    const now = new Date().toISOString();
    if (b.stage === 'on_the_way') Object.assign(o, { onTheWayAt: now, trackingEnabled: true });
    if (b.stage === 'arrived') Object.assign(o, { arrivedAt: now, trackingEnabled: false });
    if (b.stage === 'more_days') {
      const next = Date.parse(b.nextVisitAt);
      if (!(next > Date.now())) return bad(res, 'Choose a future date for the next visit.');
      Object.assign(o, { nextVisitAt: new Date(next).toISOString(), visitNote: text(b.note, 200) || null, trackingEnabled: false });
    }
    if (b.stage === 'more_days') for (const t of copies(o)) delete t.completionOtp;
    o.stage = b.stage; syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['POST', /^\/orders\/([\w-]+)\/finish$/, (req, res, u, url, [id]) => {
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!o.customerName) return bad(res, 'Not allowed', 403);
    if (o.status !== 'accepted' || o.stage !== 'arrived') return bad(res, 'Mark yourself as arrived first.', 409);
    const customer = copies(o).find(t => !t.customerName);
    if (!customer) return bad(res, 'This demo booking has no customer account.', 409);
    // Only the customer's copy holds the code; it is never synced to the worker.
    customer.completionOtp = String(crypto.randomInt(10000)).padStart(4, '0');
    o.stage = 'otp'; syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['POST', /^\/orders\/([\w-]+)\/otp$/, async (req, res, u, url, [id]) => {
    const code = String((await parseBody(req) || {}).code || '');
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!o.customerName) return bad(res, 'Not allowed', 403);
    if (o.status !== 'accepted' || o.stage !== 'otp') return bad(res, 'No code is waiting.', 409);
    if (o.otpLockedUntil > Date.now()) return bad(res, 'Too many wrong codes. Try again in 10 minutes.', 429);
    const customer = copies(o).find(t => !t.customerName);
    if (code !== customer.completionOtp) {
      o.otpTries = (o.otpTries || 0) + 1;
      if (o.otpTries >= 5) Object.assign(o, { otpTries: 0, otpLockedUntil: Date.now() + 600000 });
      return bad(res, 'Wrong code.', 422);
    }
    delete customer.completionOtp;
    o.stage = 'billing'; syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['POST', /^\/orders\/([\w-]+)\/bill$/, async (req, res, u, url, [id]) => {
    const b = await parseBody(req) || {};
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!o.customerName) return bad(res, 'Not allowed', 403);
    if (o.status !== 'accepted' || o.stage !== 'billing') return bad(res, "Verify the customer's code first.", 409);
    const parts = Array.isArray(b.parts) ? b.parts : [];
    if (!rupees(b.labour) || !rupees(b.other) || parts.length > 20 || !parts.every(p => p && text(p.name, 60) && rupees(p.price)))
      return bad(res, 'Check the amounts and part names.');
    const auto = distanceOf(o), d = auto ?? b.distanceKm;
    if (!(Number.isFinite(d) && d >= 0 && d <= 500)) return bad(res, 'Enter a distance between 0 and 500 km.');
    const travel = Math.round(d * RATE_PER_10KM / 10);
    const total = b.labour + b.other + travel + parts.reduce((s, p) => s + p.price, 0);
    Object.assign(o, { status: 'completed', completedAt: new Date().toISOString(), trackingEnabled: false, price: total, paymentStatus: 'due',
      bill: { distanceKm: Math.round(d * 10) / 10, distanceAuto: auto !== null, travel, labour: b.labour,
        parts: parts.map(p => ({ name: text(p.name, 60), price: p.price })), other: b.other, otherNote: text(b.otherNote, 100), total } });
    u.jobsDone++; syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['POST', /^\/orders\/([\w-]+)\/tracking$/, async (req, res, u, url, [id]) => {
    const o = u.orders.find(x => x.id === id); if (!o) return bad(res, 'Not found', 404);
    if (!o.customerName) return bad(res, 'Not allowed', 403); // only the booked worker
    const b = await parseBody(req) || {};
    if (o.status !== 'accepted' || typeof b.enabled !== 'boolean') return bad(res, 'Tracking can only be changed on an accepted job.', 409);
    o.trackingEnabled = b.enabled; syncPeer(o); send(res, 200, publicOrder(o));
  }],
  ['GET', /^\/tickets\/([\w-]+)$/, (req, res, u, url, [id]) => {
    const t = u.tickets.find(x => x.id === id); t ? send(res, 200, t) : bad(res, 'Not found', 404);
  }],
  ['POST', /^\/tickets\/([\w-]+)\/messages$/, async (req, res, u, url, [id]) => {
    const t = u.tickets.find(x => x.id === id); if (!t) return bad(res, 'Not found', 404);
    if (t.status !== 'open') return bad(res, 'This ticket is closed.', 409);
    const m = text((await parseBody(req) || {}).text, 2000); if (!m) return bad(res, 'Write a message.');
    t.messages.push({ from: 'user', text: m, at: new Date().toISOString() });
    setTimeout(() => t.messages.push({ from: 'support', text: 'Thanks, our team has your message and will reply soon.', at: new Date().toISOString() }), 3000);
    send(res, 200, t);
  }],
];
Object.assign(routes, work.routes);
dyn.push(...work.dyn);

let paymentPage;
const handler = async (req, res) => {
  const url = new URL(req.url, 'https://x'); let h = routes[`${req.method} ${url.pathname}`], params = [];
  const wm = !h && req.method === 'GET' && /^\/workers\/([\w-]+)$/.exec(url.pathname);
  if (wm) h = () => { // public profile: no phone or email
    const w = WORKERS.find(x => x.u.id === wm[1])?.u;
    return w ? send(res, 200, work.publicProfile(w)) : bad(res, 'Not found', 404);
  };
  if (!h && /^\/(simulated-)?pay\//.test(url.pathname)) h = () => paymentPage(req, res, url.pathname);
  if (!h && req.method === 'GET' && url.pathname.startsWith('/media/')) h = () => work.getMedia(req, res, url.pathname);
  if (!h) for (const [m, re, fn] of dyn) { const r = m === req.method && re.exec(url.pathname); if (r) { h = A(fn); params = r.slice(1); break; } }
  console.log(req.method, url.pathname.replace(/^(\/pay\/).+/, '$1***'));
  try { h ? await h(req, res, url, params) : send(res, 404, { message: 'Not found' }); } catch { if (!res.headersSent) send(res, 500, { message: 'Server error' }); }
};
const server = hasCerts
  ? https.createServer({ key: cert('server.key'), cert: cert('server.pem'), minVersion: 'TLSv1.2' }, handler)
  : require('http').createServer(handler);
server.on('upgrade', rt.upgrade);
server.listen(PORT, '0.0.0.0', () => console.log(`Mock API on ${hasCerts ? 'https' : 'http'}://0.0.0.0:${PORT}  (access token ${ACCESS_TTL}s)\nLogin: test@example.com / Test@1234`));

// Payments (Cashfree). Registered last so the helpers above exist.
{
  const pay = require('./payments')({ send, bad, text, readBody, parseBody, A, users, copies, syncPeer });
  Object.assign(routes, pay.routes);
  dyn.push(...pay.dyn);
  paymentPage = pay.page;
}
