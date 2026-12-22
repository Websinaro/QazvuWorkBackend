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
const addUser = u => { const x = { id: crypto.randomUUID(), ...u, email: u.email.toLowerCase(), pass: hash(u.password) }; delete x.password; users.set(x.email, x); return x; };
addUser({ name: 'Test Customer', email: 'test@example.com', phone: '9999900000', role: 'customer', password: 'Test@1234' });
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
const WORKERS = [
  ['Riyas K', 'Plumber', 4.8, true, 0.040, 0.050], ['Anil Kumar', 'Electrician', 4.9, true, 0.012, -0.010],
  ['Suresh P', 'Carpenter', 4.6, false, -0.020, 0.030], ['Manu Das', 'Painter', 4.7, true, 0.006, 0.008],
  ['Shaji Thomas', 'AC Technician', 4.5, true, -0.050, -0.040], ['Joseph M', 'Mason', 4.4, true, 0.100, 0.020],
];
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
    send(res, 201, issue(addUser({ name: b.name, email: b.email, phone: b.phone || '', role: b.role === 'professional' ? 'professional' : 'customer', password: b.password })));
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
    const items = WORKERS.map(([name, trade, rating, available, dLa, dLo], i) => ({ id: `w${i}`, name, trade, rating, available,
      ...(has ? { distanceKm: km(b.latitude, b.longitude, b.latitude + dLa, b.longitude + dLo) } : {}) }))
      .sort((a, b) => b.rating - a.rating || (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
    send(res, 200, { items });
  },
};

const handler = async (req, res) => {
  const url = new URL(req.url, 'https://x'); const h = routes[`${req.method} ${url.pathname}`];
  console.log(req.method, url.pathname); // never logs bodies or tokens
  try { h ? await h(req, res, url) : send(res, 404, { message: 'Not found' }); } catch { if (!res.headersSent) send(res, 500, { message: 'Server error' }); }
};
const server = hasCerts
  ? https.createServer({ key: cert('server.key'), cert: cert('server.pem'), minVersion: 'TLSv1.2' }, handler)
  : require('http').createServer(handler);
server.listen(PORT, '0.0.0.0', () => console.log(`Mock API on ${hasCerts ? 'https' : 'http'}://0.0.0.0:${PORT}  (access token ${ACCESS_TTL}s)\nLogin: test@example.com / Test@1234`));
