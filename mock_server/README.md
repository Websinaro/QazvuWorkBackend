# QazvuWork mock server (TEST ONLY)
In-memory fake backend matching `../API.md`. No npm install needed (Node 18+).

1. `./gen-cert.sh [YOUR_PC_LAN_IP]`   (LAN IP only needed for a real phone)
2. `node server.js`   (env: `PORT=8443`, `ACCESS_TTL_SECONDS=120`)
3. Run the app, trusting the mock CA (the app only accepts pinned CAs):

```
CA=$(base64 -w0 certs/ca.pem)          # macOS: base64 -i certs/ca.pem
flutter run --dart-define=API_BASE_URL=https://10.0.2.2:8443 --dart-define=API_CA_PEM_B64=$CA
```
Use `10.0.2.2` on the Android emulator, or `https://<LAN IP>:8443` on a real phone.

Seed login: `test@example.com` / `Test@1234`. Signup works (customer and professional, photo accepted and discarded).
Access tokens last 120 s so you can watch refresh work; refresh tokens rotate and work once.
Data resets on restart. Worker distances are computed from the location the app sends.

Seed logins (password `Test@1234`): customer `test@example.com`, worker `worker@example.com`.
Profile data (addresses, orders, tickets) is per user and resets on restart.

## Connect page: chat and calls
Seed accounts (password `Test@1234`): customer `test@example.com`; workers `worker@example.com`
(current booking), `manu@example.com` (pending), `riyas@example.com`, `suresh@example.com` (previous).
Chat history and bookings reset on restart. New signups have no bookings yet.

**Playing the other side:** log in as a worker on a second phone, or open
`https://<server>:8443/worker-test` in a desktop browser (accept the test certificate warning).
The other side must be online to receive a call.

**Calls across different networks** often need a TURN server. Set `TURN_URL`, `TURN_USER`,
`TURN_PASS`. With TURN set, calls are relay-only so phones do not see each other's IP
(`RELAY_ONLY=false` turns that off). Without TURN, peers exchange IP addresses directly.
