'use strict';
// Checks call tickets and reports load to the tune server.
// With TUNE_URL unset it does nothing, so the main server runs as before.
const crypto = require('crypto'), os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');

module.exports = ({
  tuneUrl = process.env.TUNE_URL,
  ticketSecret = process.env.TICKET_SECRET,
  internalKey = process.env.INTERNAL_KEY,
  capacity = Number(process.env.CALL_CAPACITY) || 500,
  softLoad = Number(process.env.SOFT_LOAD) || 0.7,
  activeCalls,                 // () => number of calls on this instance
  reportMs = 5000,
} = {}) => {
  if (!tuneUrl) return { check: () => ({ ok: true }), stop() {} };
  if (!ticketSecret || !internalKey) throw new Error('TICKET_SECRET and INTERNAL_KEY are required with TUNE_URL');

  // Single instance memory. With several main servers use Redis: SET ticket:<jti> 1 NX PX 120000.
  const used = new Map();
  const node = `${os.hostname()}-${process.pid}`.replace(/[^\w.-]/g, '').slice(-64);
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();

  const timer = setInterval(() => {
    const lagMs = Math.max(0, (lag.percentile(99) || 0) / 1e6 - 20);
    lag.reset();
    for (const [jti, exp] of used) if (exp < Date.now()) used.delete(jti);
    fetch(new URL('/internal/load', tuneUrl), {
      method: 'POST', signal: AbortSignal.timeout(2000),
      headers: { Authorization: `Bearer ${internalKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ node, activeCalls: activeCalls(), capacity, lagMs }),
    }).catch(() => {}); // tune server down: keep serving calls
  }, reportMs);
  timer.unref();

  const read = ticket => {
    const [body, sig] = String(ticket).split('.');
    const good = crypto.createHmac('sha256', ticketSecret).update(`ticket:${body}`).digest('base64url');
    if (!sig || sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    try { return JSON.parse(Buffer.from(body, 'base64url')); } catch { return null; }
  };

  return {
    /** Call once per new offer. {ok:true} or {ok:false, retryAfter: seconds}. */
    check(ticket, userId, bookingId) {
      const active = activeCalls();
      if (active >= capacity) return { ok: false, retryAfter: 30 };
      const t = ticket && read(ticket), now = Date.now(), skew = 2000;
      if (t && t.sub === userId && t.b === bookingId && now >= t.nbf - skew && now <= t.exp + skew && !used.has(t.jti)) {
        used.set(t.jti, t.exp + skew);
        return { ok: true };
      }
      // No usable ticket (old app, or tune server down): allowed only while there is headroom.
      return active < capacity * softLoad ? { ok: true } : { ok: false, retryAfter: 15 };
    },
    stop() { clearInterval(timer); lag.disable(); },
  };
};
