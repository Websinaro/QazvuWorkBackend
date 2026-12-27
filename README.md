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

## Worker details and reviews (`work.js`)
A new worker sees the details page after sign-up: experience, work photos with
descriptions, languages, price and about. New workers appear on the customer's
home list and can be booked. Only the customer of a completed booking can rate
it, once. Ratings and job counts are calculated from those bookings; a few
seeded reviews are included. Photos are kept in memory and reset on restart.

To test a review quickly, log in as `test@example.com` and rate the completed
Plumbing or Carpentry booking.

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

## Live tracking
The booked worker's app sends `{type:"location",bookingId,lat,lng,heading,accuracy}`
over `/ws`. It is relayed only to that booking's customer, only while the job is
accepted and tracking is on. Tracking turns on with "I'm on the way" and off on
arrival, "more days", cancel or completion. The worker can switch it off at any
time. `GET /orders/{id}/location` returns the last position. Positions are kept in
memory only.

**Testing with one phone:** log in to the app as `test@example.com`, open
`/worker-test` as `worker@example.com`, press "Simulate drive" on the Electrical
job, then tap "Track worker" in the app.

## Push notifications (`push.js`)
Off until you give the server a Firebase service account:

1. Firebase console: create a project and add an Android app with package name
   `com.qazvu.qazvuwork`. Download `google-services.json` into the app's
   `android/app/` folder.
2. Project settings > Service accounts > Generate new private key.
3. On the server set `FIREBASE_SERVICE_ACCOUNT` to that JSON (or its base64), or
   `FIREBASE_SERVICE_ACCOUNT_FILE` to its path. Keep this file secret and out of git.

The server prints `Push: on` when it is set. The app registers its token with
`POST /devices` and removes it with `POST /devices/remove`. Tokens are kept in
memory, so after a restart open the app once to register again.

Sent for: new request, accepted, rejected, cancelled, on the way, arrived, another
visit, completion code, bill, payment, review, chat message, incoming and missed
call. No names, message text, codes or amounts are included.

## Scan to pay
The worker's payment QR holds `<server>/pay/<random token>`. The customer scans it
in the app, which sends the token to `POST /payments/scan`. The server returns the
checkout URL only if the code is one it issued, is unexpired and unpaid, and the
caller is that booking's customer. A phone camera opening the same QR is redirected
to the checkout page.

`PUBLIC_URL` (or, if unset, the request's host) must be the same host and port as
the app's `API_BASE_URL`, or the app will reject the code.

**Testing:** open `/worker-test` as `worker@example.com` on a computer, finish a
job with "Code + bill", press "Show payment QR", and scan it from the app logged in
as `test@example.com`. Without Cashfree keys the checkout is a test page with a
"Pay (test)" button.

