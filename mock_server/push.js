const crypto = require('crypto'), fs = require('fs');

const MAX_DEVICES = 5;

module.exports = () => {
  const devices = new Map();
  let account = null, access = null;
  try {
    const { FIREBASE_SERVICE_ACCOUNT: inline, FIREBASE_SERVICE_ACCOUNT_FILE: file } = process.env;
    const raw = inline ? (inline.trim().startsWith('{') ? inline : Buffer.from(inline, 'base64').toString('utf8'))
      : file ? fs.readFileSync(file, 'utf8') : null;
    if (raw) account = JSON.parse(raw);
    if (account && !(account.client_email && account.private_key && account.project_id)) account = null;
  } catch { account = null; }
  console.log(account ? `Push: on (Firebase project ${account.project_id})` : 'Push: off (no Firebase service account)');

  const tokenUrl = () => account.token_uri || 'https://oauth2.googleapis.com/token';
  const fcmUrl = () => `${process.env.FCM_BASE_URL || 'https://fcm.googleapis.com'}/v1/projects/${account.project_id}/messages:send`;
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

  const fetchToken = async () => {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: account.client_email, aud: tokenUrl(), iat: now, exp: now + 3600,
      scope: 'https://www.googleapis.com/auth/firebase.messaging' })}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(input), account.private_key).toString('base64url');
    const res = await fetch(tokenUrl(), { method: 'POST', signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${input}.${signature}` }) });
    if (!res.ok) throw new Error(`token request failed (${res.status})`);
    const j = await res.json();
    return { value: j.access_token, until: Date.now() + (j.expires_in - 60) * 1000 };
  };
  const bearer = async () => {
    if (!access || access.until < Date.now()) access = await fetchToken();
    return access.value;
  };

  const deliver = async (token, message) => {
    const res = await fetch(fcmUrl(), { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${await bearer()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, ...message } }) });
    if (res.ok) return;
    const body = await res.text();
    if (res.status === 404 || body.includes('UNREGISTERED')) devices.delete(token);
    else if (res.status === 401) access = null;
    console.log('Push failed:', res.status);
  };

  const reachable = userId => !!account && [...devices.values()].includes(userId);

  const send = (userId, { title, body, type, bookingId, channel = 'bookings', tag, ttl = 3600 }) => {
    if (!account) return;
    const message = {
      notification: { title, body },
      data: { type, bookingId },
      android: { priority: 'HIGH', ttl: `${ttl}s`, notification: { channel_id: channel, tag: tag || `${channel}-${bookingId}` } },
    };
    for (const [token, id] of devices) if (id === userId) deliver(token, message).catch(e => console.log('Push failed:', e.message));
  };

  const valid = t => typeof t === 'string' && t.length >= 20 && t.length <= 4096;
  const register = (userId, token) => {
    if (!valid(token)) return false;
    devices.delete(token);
    devices.set(token, userId);
    const mine = [...devices].filter(([, id]) => id === userId);
    for (const [old] of mine.slice(0, -MAX_DEVICES)) devices.delete(old);
    return true;
  };
  const unregister = (userId, token) => { if (devices.get(token) === userId) devices.delete(token); };

  return { send, register, unregister, reachable };
};
