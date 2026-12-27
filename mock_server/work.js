const crypto = require('crypto');

const MAX_PHOTOS = 12;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

const imageType = d =>
  d.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'image/jpeg'
  : d.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
  : d.toString('ascii', 0, 4) === 'RIFF' && d.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp'
  : null;

const parseMultipart = (raw, contentType) => {
  const fields = {}, files = {};
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType || '');
  if (!m) return { fields, files };
  const mark = Buffer.from(`--${(m[1] || m[2]).trim()}`);
  let at = raw.indexOf(mark);
  while (at >= 0) {
    const next = raw.indexOf(mark, at + mark.length);
    if (next < 0) break;
    const part = raw.subarray(at + mark.length + 2, next - 2), split = part.indexOf('\r\n\r\n');
    at = next;
    if (split < 0) continue;
    const head = part.subarray(0, split).toString('utf8'), body = part.subarray(split + 4);
    const name = /\bname="([^"]*)"/.exec(head)?.[1];
    if (!name) continue;
    if (/\bfilename="/.test(head)) files[name] = body; else fields[name] = body.toString('utf8');
  }
  return { fields, files };
};

module.exports = ({ send, bad, readBody, parseBody, A, users, workers, notify, push }) => {
  const media = new Map();
  const optional = (v, max) => v === undefined || v === null ? '' : typeof v === 'string' && v.trim().length <= max ? v.trim() : null;
  const required = (v, max) => optional(v, max) || null;

  const init = u => Object.assign(u, {
    about: u.about || '', languages: u.languages || [], experience: u.experience || [],
    photos: u.photos || [], reviews: u.reviews || [], gallery: u.gallery || [],
  });

  const recompute = u => {
    u.jobsDone = u.orders.filter(o => o.customerName && o.status === 'completed').length;
    u.rating = u.reviews.length ? Math.round(u.reviews.reduce((s, r) => s + r.rating, 0) / u.reviews.length * 10) / 10 : 0;
  };

  const shortName = name => {
    const [first = 'Customer', ...rest] = String(name).trim().split(/\s+/);
    return rest.length ? `${first} ${rest.at(-1)[0].toUpperCase()}.` : first;
  };

  const details = u => ({
    about: u.about, price: u.price ?? null, languages: u.languages, experience: u.experience,
    photos: u.photos, rating: u.rating, reviewCount: u.reviews.length,
    reviews: [...u.reviews].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50)
      .map(({ name, rating, comment, service, at }) => ({ name, rating, comment, service, at })),
  });

  const publicProfile = w => ({ id: w.id, name: w.name, trade: w.trade, jobsDone: w.jobsDone, available: w.available,
    area: w.area, gallery: w.gallery, ...details(w) });

  const readExperience = list => {
    if (!Array.isArray(list) || list.length > 20) return null;
    const year = new Date().getFullYear(), valid = y => Number.isInteger(y) && y >= 1950 && y <= year;
    const out = list.map(e => {
      const title = required(e?.title, 60), place = optional(e?.place, 80), description = optional(e?.description, 300);
      const toYear = e?.toYear ?? null;
      if (!title || place === null || description === null || !valid(e.fromYear)) return null;
      if (toYear !== null && !(valid(toYear) && toYear >= e.fromYear)) return null;
      return { title, place, fromYear: e.fromYear, toYear, description };
    });
    return out.every(Boolean) ? out : null;
  };

  const pro = fn => A(async (req, res, u, url, p) => {
    if (u.role !== 'professional') return bad(res, 'Only workers can do this.', 403);
    init(u);
    return fn(req, res, u, url, p);
  });

  const routes = {
    'GET /profile/details': pro((req, res, u) => send(res, 200, details(u))),
    'PUT /profile/details': pro(async (req, res, u) => {
      const b = await parseBody(req) || {};
      const about = optional(b.about, 1000);
      if (about === null) return bad(res, 'Keep "About me" under 1000 characters.');
      const price = b.price ?? null;
      if (price !== null && !(Number.isInteger(price) && price >= 1 && price <= 99999)) return bad(res, 'Enter a price between 1 and 99999.');
      const languages = Array.isArray(b.languages) && b.languages.length <= 8 ? b.languages.map(l => required(l, 30)) : null;
      if (!languages || !languages.every(Boolean)) return bad(res, 'Add up to 8 languages of 30 characters each.');
      const experience = readExperience(b.experience);
      if (!experience) return bad(res, 'Check the experience entries.');
      Object.assign(u, { about, languages: [...new Set(languages)], experience }, price === null ? {} : { price });
      send(res, 200, details(u));
    }),
    'POST /profile/work-photos': pro(async (req, res, u) => {
      const type = req.headers['content-type'] || '';
      if (!type.startsWith('multipart/form-data')) return bad(res, 'Send a photo.');
      const { fields, files } = parseMultipart(await readBody(req), type);
      const data = files.photo, description = required(fields.description, 200);
      if (!data) return bad(res, 'Choose a photo.');
      if (data.length > MAX_PHOTO_BYTES) return bad(res, 'Photo must be 5 MB or smaller.');
      const mime = imageType(data);
      if (!mime) return bad(res, 'Photo must be a JPEG, PNG or WebP image.');
      if (!description) return bad(res, 'Describe the work in up to 200 characters.');
      if (u.photos.length >= MAX_PHOTOS) return bad(res, `You can add up to ${MAX_PHOTOS} work photos.`, 409);
      const id = crypto.randomUUID();
      media.set(id, { mime, data: Buffer.from(data) });
      u.photos.push({ id, url: `/media/${id}`, description });
      send(res, 201, details(u));
    }),
  };

  const dyn = [
    ['PATCH', /^\/profile\/work-photos\/([\w-]+)$/, async (req, res, u, url, [id]) => {
      const photo = u.role === 'professional' && init(u).photos.find(p => p.id === id);
      if (!photo) return bad(res, 'Not found', 404);
      const description = required((await parseBody(req) || {}).description, 200);
      if (!description) return bad(res, 'Describe the work in up to 200 characters.');
      photo.description = description;
      send(res, 200, details(u));
    }],
    ['DELETE', /^\/profile\/work-photos\/([\w-]+)$/, (req, res, u, url, [id]) => {
      const i = u.role === 'professional' ? init(u).photos.findIndex(p => p.id === id) : -1;
      if (i < 0) return bad(res, 'Not found', 404);
      u.photos.splice(i, 1);
      media.delete(id);
      send(res, 200, details(u));
    }],
    ['POST', /^\/orders\/([\w-]+)\/review$/, async (req, res, u, url, [id]) => {
      const b = await parseBody(req) || {};
      const o = u.orders.find(x => x.id === id);
      if (!o) return bad(res, 'Not found', 404);
      const w = !o.customerName && [...users.values()].find(x => x.id === o.peerId);
      if (!w || w === u) return bad(res, 'Only the customer of this booking can review it.', 403);
      if (o.status !== 'completed') return bad(res, 'You can review after the work is completed.', 409);
      init(w);
      if (o.myRating || w.reviews.some(r => r.orderId === id)) return bad(res, 'You have already reviewed this booking.', 409);
      if (!Number.isInteger(b.rating) || b.rating < 1 || b.rating > 5) return bad(res, 'Choose 1 to 5 stars.');
      const comment = optional(b.comment, 500);
      if (comment === null) return bad(res, 'Keep the review under 500 characters.');
      w.reviews.push({ orderId: id, name: shortName(u.name), rating: b.rating, comment, service: o.service, at: new Date().toISOString() });
      o.myRating = b.rating;
      recompute(w);
      notify(u.id, id); notify(w.id, id);
      push.send(w.id, { title: 'New review', body: `${o.service} booking. Tap to view.`, type: 'review', bookingId: id });
      send(res, 201, { myRating: b.rating });
    }],
  ];

  const getMedia = (req, res, pathname) => {
    const found = media.get(/^\/media\/([\w-]+)$/.exec(pathname)?.[1]);
    if (!found) return bad(res, 'Not found', 404);
    res.writeHead(200, { 'Content-Type': found.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=3600' });
    res.end(found.data);
  };

  const seedReview = (email, name, rating, comment, service, daysAgo) => {
    const w = init(users.get(email)), id = crypto.randomUUID(), at = new Date(Date.now() - daysAgo * 86400000).toISOString();
    w.orders.push({ id, service, status: 'completed', scheduledAt: at, createdAt: at, completedAt: at, address: 'Kochi', price: w.price, customerName: name, trackingEnabled: false });
    w.reviews.push({ orderId: id, name: shortName(name), rating, comment, service, at });
  };

  seedReview('worker@example.com', 'Joby Thomas', 5, 'Fixed the wiring quickly and explained the problem.', 'Wiring check', 3);
  seedReview('worker@example.com', 'Meera Sunil', 4, 'Good work. Came a little late.', 'Fan installation', 12);
  seedReview('riyas@example.com', 'Anu George', 5, 'No more leaks. Very neat.', 'Plumbing', 9);
  seedReview('suresh@example.com', 'Nikhil Raj', 4, 'Solid carpentry work.', 'Carpentry', 30);
  for (const u of users.values()) if (u.role === 'professional') recompute(init(u));

  Object.assign(users.get('worker@example.com'), {
    languages: ['Malayalam', 'English'],
    experience: [
      { title: 'Independent electrician', place: 'Kochi', fromYear: 2020, toYear: null, description: 'House wiring, fans and switch boards.' },
      { title: 'Electrical technician', place: 'BuildWell Services', fromYear: 2015, toYear: 2020, description: '' },
    ],
  });

  const register = (u, area) => {
    init(u);
    u.price = 500;
    recompute(u);
    const offset = () => (crypto.randomInt(61) - 30) / 1000;
    workers.push({ u, dLa: offset(), dLo: offset() });
    if (area) u.area = area;
  };

  return { routes, dyn, publicProfile, getMedia, register };
};
