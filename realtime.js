// TEST-ONLY: connections, chat and call signalling. No dependencies.
// Privacy rules the real backend must keep:
//  * only the two parties of a booking can see it, chat in it or call through it
//  * payloads never contain phone, email, address or internal user ids
const crypto = require('crypto');

const OPEN = ['pending', 'accepted', 'completed'];  // listed on the Connect page
const TALK = ['accepted', 'completed'];             // chat and call allowed
const MAX_FRAME = 64 * 1024;
const GRACE_MS = 30000;                             // to reconnect during a call

module.exports = ({ users, verify, send, A, parseBody, push: notices }) => {
  const chats = new Map();   // bookingId -> [{id, from, clientId, text, at}]
  const sockets = new Set();
  const calls = new Map();   // callId -> {bookingId, caller, callee, calleeId}
  const positions = new Map();

  const gate = require('./call-gate')({ activeCalls: () => calls.size }); // off unless TUNE_URL is set

  const byId = id => [...users.values()].find(u => u.id === id);
  // The booking as seen by [user], or null if they are not one of its two parties.
  const booking = (user, id) => {
    const o = user.orders.find(x => x.id === id);
    if (!o || !o.peerId) return null;
    const peer = byId(o.peerId);
    return peer && OPEN.includes(o.status) ? { o, peer } : null;
  };

  // Allow-list: add fields here on purpose, never spread the user object.
  const contact = (user, { o, peer }) => ({
    // The role comes from the booking: a worker can also be someone's customer.
    bookingId: o.id, name: peer.name, role: o.customerName ? 'customer' : 'worker',
    ...(!o.customerName ? { trade: peer.trade, rating: peer.rating, jobsDone: peer.jobsDone } : {}),
    service: o.service, status: o.status, scheduledAt: o.scheduledAt, price: o.price,
    canConnect: TALK.includes(o.status),
  });
  const view = (user, m) => ({ id: m.id, mine: m.from === user.id, text: m.text, at: m.at, ...(m.from === user.id ? { clientId: m.clientId } : {}) });

  const connections = A((req, res, u) => {
    const all = u.orders.map(o => booking(u, o.id)).filter(Boolean).map(b => contact(u, b));
    const t = c => new Date(c.scheduledAt).getTime();
    send(res, 200, {
      current: all.filter(c => c.status !== 'completed').sort((a, b) => (b.canConnect - a.canConnect) || t(a) - t(b)),
      previous: all.filter(c => c.status === 'completed').sort((a, b) => t(b) - t(a)),
    });
  });

  const history = (req, res, u, url, [id]) => {
    const b = booking(u, id);
    if (!b || !TALK.includes(b.o.status)) return send(res, 404, { message: 'Not found' });
    send(res, 200, { items: (chats.get(id) || []).map(m => view(u, m)) });
  };

  // Production: return short-lived TURN credentials and relayOnly:true so the two
  // phones never learn each other's IP address.
  const callConfig = A((req, res) => {
    const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    const { TURN_URL, TURN_USER, TURN_PASS } = process.env;
    if (TURN_URL) iceServers.push({ urls: TURN_URL, username: TURN_USER, credential: TURN_PASS });
    send(res, 200, { iceServers, relayOnly: !!TURN_URL && process.env.RELAY_ONLY !== 'false' });
  });

  // ---- minimal RFC 6455 server side ----
  const frame = (opcode, payload) => {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n])
      : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
    return Buffer.concat([head, payload]);
  };
  const push = (ws, obj) => { if (ws.alive) ws.socket.write(frame(1, Buffer.from(JSON.stringify(obj)))); };
  const close = (ws, code = 1000) => {
    if (!ws.alive) return;
    ws.socket.end(frame(8, Buffer.from([code >> 8, code & 255])));
    drop(ws);
  };
  const socketsOf = id => [...sockets].filter(s => s.userId === id && s.alive);

  const drop = ws => {
    if (!ws.alive) return;
    ws.alive = false; sockets.delete(ws); clearTimeout(ws.authTimer);
    for (const [callId, c] of calls) {
      const wasCallee = c.callee === null && ws.userId === c.calleeId && !socketsOf(c.calleeId).length;
      // A talking call survives a short network drop: audio is phone to phone.
      if (c.callee && (c.caller === ws || c.callee === ws)) {
        clearTimeout(c.graceTimer);
        c.graceTimer = setTimeout(() => endCall(callId, ws, 'disconnected'), GRACE_MS);
      } else if (c.caller === ws || wasCallee) endCall(callId, ws, 'disconnected');
    }
  };

  const callNotice = (userId, bookingId, title, body) => notices.send(userId,
    { title, body, type: 'call', bookingId, channel: 'calls', tag: `call-${bookingId}`, ttl: 35 });

  const endCall = (callId, from, reason) => {
    const c = calls.get(callId); if (!c) return;
    calls.delete(callId);
    clearTimeout(c.graceTimer);
    clearTimeout(c.ringTimer);
    if (!c.callee && from.userId !== c.calleeId) {
      callNotice(c.calleeId, c.bookingId, 'Missed call', 'Open QazvuWork to call back.');
    }
    const others = c.caller === from ? (c.callee ? [c.callee] : socketsOf(c.calleeId))
      : [c.caller, ...(c.callee ? [] : socketsOf(c.calleeId).filter(s => s !== from))]; // stop other devices ringing
    for (const s of others) push(s, { type: 'call', action: 'end', bookingId: c.bookingId, callId, reason });
  };

  // After (re)connecting: reattach the call this phone is still in, and close
  // calls it dropped out of and no longer knows about (app restarted).
  const resume = (ws, callId) => {
    for (const [id, c] of calls) {
      if (c.callee || c.calleeId !== ws.userId || !c.caller.alive) continue;
      push(ws, { type: 'call', action: 'offer', bookingId: c.bookingId, callId: id, peerName: c.peerName, sdp: c.sdp });
      for (const candidate of c.ice) push(ws, { type: 'call', action: 'ice', bookingId: c.bookingId, callId: id, candidate });
    }
    for (const [id, c] of calls) {
      const side = !c.callee ? null
        : !c.caller.alive && c.caller.userId === ws.userId ? 'caller'
        : !c.callee.alive && c.callee.userId === ws.userId ? 'callee' : null;
      if (!side) continue;
      if (id === callId) {
        c[side] = ws;
        if (c.caller.alive && c.callee.alive) clearTimeout(c.graceTimer);
      } else if (!callId) endCall(id, c[side], 'disconnected');
    }
    const c = callId && calls.get(callId);
    if (callId && (!c || (c.caller !== ws && c.callee !== ws))) {
      push(ws, { type: 'call', action: 'end', callId, reason: 'ended' });
    }
  };

  const onChat = (ws, user, b, msg) => {
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    const clientId = String(msg.clientId || '').slice(0, 64);
    const fail = message => push(ws, { type: 'error', clientId, message });
    if (!text || text.length > 1000) return fail('Message must be 1-1000 characters.');
    const now = Date.now();
    ws.sent = ws.sent.filter(t => now - t < 10000);
    if (ws.sent.length >= 20) return fail('You are sending messages too fast.');
    ws.sent.push(now);
    const list = chats.get(b.o.id) || [];
    chats.set(b.o.id, list);
    let m = list.find(x => x.from === user.id && x.clientId === clientId); // retry = same message
    const fresh = !m;
    if (fresh) {
      m = { id: crypto.randomUUID(), from: user.id, clientId, text, at: new Date().toISOString() };
      list.push(m); if (list.length > 200) list.shift();
    }
    const to = fresh ? [...socketsOf(user.id), ...socketsOf(b.peer.id)] : [ws];
    for (const s of to) push(s, { type: 'message', bookingId: b.o.id, message: view(byId(s.userId), m) });
    if (fresh) notices.send(b.peer.id, { title: 'New message', body: `About your ${b.o.service} booking.`,
      type: 'message', bookingId: b.o.id, channel: 'messages' });
  };

  const onCall = (ws, user, b, msg) => {
    const callId = String(msg.callId || '').slice(0, 64), bookingId = b.o.id;
    const reply = (action, extra) => push(ws, { type: 'call', action, bookingId, callId, ...extra });
    if (!callId) return;
    if (msg.action === 'offer') {
      if (calls.has(callId) || typeof msg.sdp !== 'string') return;
      const busy = id => [...calls.values()].some(c => c.caller.userId === id || c.calleeId === id);
      if (busy(user.id) || busy(b.peer.id)) {
        if (busy(b.peer.id)) for (const s of socketsOf(b.peer.id)) push(s, { type: 'call', action: 'missed', bookingId, callId, peerName: user.name });
        return reply('end', { reason: 'busy' });
      }
      const targets = socketsOf(b.peer.id);
      if (!targets.length && !notices.reachable(b.peer.id)) return reply('end', { reason: 'unavailable' });
      const allowed = gate.check(msg.ticket, user.id, bookingId);
      if (!allowed.ok) return reply('end', { reason: 'overloaded', retryAfter: allowed.retryAfter });
      const ringTimer = setTimeout(() => { if (calls.get(callId)?.callee === null) endCall(callId, ws, 'unavailable'); }, 40000);
      calls.set(callId, { bookingId, caller: ws, callee: null, calleeId: b.peer.id,
        sdp: msg.sdp, peerName: user.name, ice: [], ringTimer });
      callNotice(b.peer.id, bookingId, 'Incoming call', 'Tap to answer.');
      for (const s of targets) push(s, { type: 'call', action: 'offer', bookingId, callId, peerName: user.name, sdp: msg.sdp });
      return reply('ringing');
    }
    const c = calls.get(callId);
    if (!c || c.bookingId !== bookingId) return;
    const ringingCallee = c.callee === null && user.id === c.calleeId;
    if (c.caller !== ws && c.callee !== ws && !ringingCallee) return; // another device or stranger
    if (msg.action === 'answer' && ringingCallee && typeof msg.sdp === 'string') {
      c.callee = ws;
      clearTimeout(c.ringTimer);
      c.ice = [];
      for (const s of socketsOf(user.id)) if (s !== ws) push(s, { type: 'call', action: 'end', bookingId, callId, reason: 'answered_elsewhere' });
      push(c.caller, { type: 'call', action: 'answer', bookingId, callId, sdp: msg.sdp });
    } else if (msg.action === 'ice' && msg.candidate && typeof msg.candidate === 'object') {
      const to = c.caller === ws ? (c.callee ? [c.callee] : socketsOf(c.calleeId)) : [c.caller];
      const { candidate, sdpMid, sdpMLineIndex } = msg.candidate;
      for (const s of to) push(s, { type: 'call', action: 'ice', bookingId, callId, candidate: { candidate, sdpMid, sdpMLineIndex } });
      if (!c.callee && c.caller === ws && c.ice.length < 40) c.ice.push({ candidate, sdpMid, sdpMLineIndex });
    } else if (['hold', 'record', 'record_ack'].includes(msg.action) && c.callee) {
      push(c.caller === ws ? c.callee : c.caller, { type: 'call', action: msg.action, bookingId, callId,
        on: msg.on === true, reason: msg.reason === 'phone' ? 'phone' : 'user' });
    } else if (msg.action === 'end') {
      const why = !ringingCallee ? 'ended' : msg.reason === 'busy' ? 'busy' : 'declined';
      endCall(callId, c.caller === ws ? ws : (c.callee || ws), why);
    }
  };

  const tracked = o => o.status === 'accepted' && o.trackingEnabled === true;
  const onLocation = (ws, user, b, msg) => {
    const { lat, lng, heading, accuracy } = msg;
    if (!b.o.customerName || !tracked(b.o)) return;
    if (!(Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lng) && Math.abs(lng) <= 180)) return;
    const now = Date.now(), last = positions.get(b.o.id);
    if (last && now - last.time < 2000) return;
    const position = { lat, lng,
      heading: Number.isFinite(heading) && heading >= 0 && heading <= 360 ? heading : null,
      accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? Math.min(Math.round(accuracy), 5000) : null,
      at: new Date(now).toISOString() };
    positions.set(b.o.id, { time: now, position });
    for (const s of socketsOf(b.peer.id)) push(s, { type: 'location', bookingId: b.o.id, ...position });
  };
  const location = (req, res, u, url, [id]) => {
    const b = booking(u, id);
    if (!b || b.o.customerName || !tracked(b.o)) return send(res, 404, { message: 'Tracking is not available.' });
    send(res, 200, { position: positions.get(id)?.position ?? null });
  };
  const forgetLocation = id => positions.delete(id);

  const onText = (ws, raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return close(ws, 1003); }
    if (!msg || typeof msg !== 'object') return close(ws, 1003);
    if (msg.type === 'auth') { // token travels inside TLS, never in the URL
      const claims = verify(String(msg.token || ''));
      if (!claims || !byId(claims.sub) || (ws.userId && ws.userId !== claims.sub)) return close(ws, 4001);
      const first = !ws.userId;
      ws.userId = claims.sub; ws.exp = claims.exp; clearTimeout(ws.authTimer);
      if (first) {
        push(ws, { type: 'ready' });
        resume(ws, String(msg.callId || '').slice(0, 64));
      }
      return;
    }
    if (!ws.userId || ws.exp <= Date.now() / 1000) return close(ws, 4001);
    const user = byId(ws.userId);
    const b = user && booking(user, String(msg.bookingId || ''));
    if (!b || !TALK.includes(b.o.status)) {
      return push(ws, { type: 'error', clientId: msg.clientId, callId: msg.callId, message: 'This booking is not open for contact.' });
    }
    if (msg.type === 'chat') onChat(ws, user, b, msg);
    else if (msg.type === 'call') onCall(ws, user, b, msg);
    else if (msg.type === 'location') onLocation(ws, user, b, msg);
  };

  const upgrade = (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (new URL(req.url, 'https://x').pathname !== '/ws' || !key) return socket.destroy();
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const ws = { socket, alive: true, userId: null, exp: 0, sent: [] };
    ws.authTimer = setTimeout(() => close(ws, 4001), 10000);
    sockets.add(ws);
    let buf = Buffer.alloc(0), parts = [], size = 0;
    socket.on('data', d => {
      buf = Buffer.concat([buf, d]);
      while (ws.alive && buf.length >= 2) {
        const fin = buf[0] & 0x80, opcode = buf[0] & 0x0f, masked = buf[1] & 0x80;
        let n = buf[1] & 0x7f, off = 2;
        if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); off = 4; }
        else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (!masked || n > MAX_FRAME) return close(ws, 1009);
        if (buf.length < off + 4 + n) return;
        const mask = buf.subarray(off, off + 4), data = Buffer.from(buf.subarray(off + 4, off + 4 + n));
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        buf = buf.subarray(off + 4 + n);
        if (opcode === 8) return close(ws);
        if (opcode === 9) { socket.write(frame(10, data)); continue; }
        if (opcode === 10) continue;
        parts.push(data); size += data.length;
        if (size > MAX_FRAME) return close(ws, 1009);
        if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; size = 0;
          try { onText(ws, text); } catch { close(ws, 1011); } }
      }
    });
    socket.on('close', () => drop(ws));
    socket.on('error', () => drop(ws));
  };

  setInterval(() => { for (const ws of sockets) if (ws.userId && ws.exp <= Date.now() / 1000) close(ws, 4001); }, 5000).unref();

  // Booking changed: the app re-reads /orders. No details travel in the frame.
  const notify = (userId, bookingId) => { for (const s of socketsOf(userId)) push(s, { type: 'booking', bookingId }); };

  return { upgrade, connections, history, callConfig, notify, location, forgetLocation };
};
