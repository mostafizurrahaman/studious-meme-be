# API Changes: Phone-first Auth, Bangla SMS, Order Tracking

Base URL: `/api/v1`. Responses use the usual envelope:
`{ "success": true|false, "message": "...", "data": ... }`.

## 1. Core rules (what changed)

| Topic | Before | Now |
|---|---|---|
| Phone | optional, default `"N/A"` | **mandatory** for normal users, **unique** |
| Email | mandatory, unique | **optional**, unique when present |
| Login / OTP / forgot password | email | **identifier** = phone **or** email |
| Phone formats accepted | - | `01XXXXXXXXX`, `+8801XXXXXXXXX`, `8801XXXXXXXXX` (normalized to `01XXXXXXXXX`; must match `^01[3-9]\d{8}$`) |
| OTP delivery | email | **SMS to phone** (+ email too, if the user has one) |
| Refresh token payload | `{ email }` | `{ _id }` (old email-only refresh tokens still work) |

`identifier` is a string: either a BD phone number or an email. Legacy keys
(`email`, `userEmail`) are still accepted in the endpoints below, so old clients do not break.
If both are sent, `identifier` wins.

### SMS rules (gateway: bdbulksms)
All SMS are in Bangla, start with `(Malamal.com.bd)`. Requires `OTP_TOKEN` in the server `.env`.

| Event | SMS text |
|---|---|
| OTP | `(Malamal.com.bd) আপনার ওটিপি 123456। কারো সাথে শেয়ার করবেন না।` |
| COD order placed | `... আপনার অর্ডার #ID গ্রহণ করা হয়েছে। মোট ১২০০ টাকা।` |
| Status CONFIRMED | `... আপনার অর্ডার #ID কনফার্ম হয়েছে।` |
| Status SHIPPED | `... আপনার অর্ডার #ID শিপ করা হয়েছে। শীঘ্রই পৌঁছে যাবে।` |
| Status DELIVERED | `... আপনার অর্ডার #ID ডেলিভারি হয়েছে। ধন্যবাদ।` |
| Status CANCELLED | `... আপনার অর্ডার #ID বাতিল করা হয়েছে।` |
| PortPos paid | `... আপনার পেমেন্ট সফল হয়েছে। অর্ডার #ID কনফার্ম হয়েছে। মোট ১২০০ টাকা।` |
| PortPos failed/cancelled | `... আপনার অর্ডার #ID এর পেমেন্ট সম্পন্ন হয়নি। অর্ডারটি বাতিল করা হয়েছে।` |

Order SMS is best-effort: a gateway failure never fails the order.
OTP SMS is mandatory at signup: if the SMS fails, signup fails with `502`.

---

## 2. User endpoints (`/user`)

### 2.1 `POST /user/signup`  (CHANGED)
Body:
```json
{ "name": "Test User", "phone": "01540008464", "email": "optional@mail.com", "password": "Test1234" }
```
- `name` min 3 chars. `phone` **required**. `email` optional (empty/missing = none). `password` 6-20 chars.
- Sends a 6-digit OTP by SMS (and email if given), valid `OTP_EXPIRY_MINUTES` (5).

`200`:
```json
{ "success": true, "message": "OTP sent to your phone number, verify your account in 5 minutes!",
  "data": { "identifier": "01540008464", "phone": "01540008464" } }
```
Errors: `400` validation / `409` `Phone number already registered!`, `Email already registered!`,
`This phone number and email belong to different accounts!` / `502` `Failed to send OTP to your phone number...`

Re-posting signup for an **unverified** existing account re-sends the OTP.

### 2.2 `POST /user/send-signup-otp-again`  (CHANGED)
Body: `{ "identifier": "01540008464" }` (legacy `userEmail` also accepted)
Errors: `400` `You must sign up first to get an OTP!` / `This account is already verified!`,
`429` `Please wait N seconds before requesting another OTP.`

### 2.3 `POST /user/verify-signup-otp`  (CHANGED)
Body: `{ "identifier": "01540008464", "otp": "123456" }` (legacy `userEmail`; `otp` exactly 6 digits)
`201`: `{ "data": { "accessToken": "...", "refreshToken": "..." } }`
Errors: `404 User not found!`, `400` `OTP has expired...` / `Invalid OTP!` / `This account is already verified!`

### 2.4 `POST /user/signin`  (CHANGED)
Body: `{ "identifier": "01540008464", "password": "Test1234" }` (legacy `email` also accepted)
`200`: `{ "data": { "accessToken": "...", "refreshToken": "..." } }`
Errors: `404 User does not exist!`, `400 User is not active!`, `401 Invalid credentials!`,
`400` unverified account message (verify via OTP first).

### 2.5 `POST /user/forgot-password`  (CHANGED)
Body: `{ "identifier": "01540008464" }` (legacy `email`). OTP goes to phone (and email if present).
`200`: `{ "data": { "token": "<otp-session-token>" } }` - use `token` in the next 3 calls.
Error: `404 User not found!`

### 2.6 Unchanged request shape, new delivery
- `POST /user/send-forgot-password-otp-again` `{ token }` - now also re-sends by SMS.
- `POST /user/verify-forgot-password-otp` `{ token, otp }` -> `{ resetPasswordToken }`
- `POST /user/reset-password` `{ resetPasswordToken, newPassword }`

### 2.7 `PATCH /user/update-profile-data`  (CHANGED)  *(auth)*
Body: `{ "name": "...", "phone": "01XXXXXXXXX", "dob": "2000-01-01T00:00:00.000Z" }`
`phone` is validated/normalized and must be unique: `409 Phone number already registered!`.
Returns a fresh `accessToken`.

### 2.8 `PATCH /user/deactive-account`  (CHANGED)  *(auth: USER)*
Body: `{ "email"?: "...", "password": "...", "deactivationReason": "..." }` - `email` is now **optional**
(phone-only users have none). Unknown extra keys are rejected (`.strict()`).

### 2.9 Token / profile shape changes
- Access token payload: `email` and `phone` may be **absent** (`email?`, `phone?`). Clients must not assume an email exists.
- `GET /user/profile` returns `name, email?, phone, dob, image, role`; `email` can be missing.
- `GET /user/access-token` (refresh) works with both new `{_id}` and old `{email}` refresh tokens.

---

## 3. Order endpoints (`/order`)

### 3.1 `POST /order/checkout`  (CHANGED, adds tracking) *(auth)*
Body (unchanged fields):
```json
{
  "items": [{ "sku": "CD800A", "quantity": 1 }],
  "customer": { "name": "...", "phone": "01XXXXXXXXX", "email": "", "address": "...", "city": "Dhaka", "note": "" },
  "couponCode": "",
  "paymentMethod": "COD",
  "trackingData": { "gaClientId": "", "fbp": "", "fbc": "", "clientIp": "", "userAgent": "", "eventSourceUrl": "" }
}
```
- `paymentMethod`: `COD` | `CASH_ON_DELIVERY` | `PORTPOS`.
- **New optional `trackingData`** (all fields optional strings) for GA4 Measurement Protocol + Meta CAPI.
  The Next.js server action should send `gaClientId` (`_ga`), `fbp` (`_fbp`), `fbc` (`_fbc`), `eventSourceUrl`.
  If `clientIp` / `userAgent` are missing the backend fills them from the request.
- COD: order status `PLACED`, **SMS sent to `customer.phone`**, purchase tracked server-side.
- PORTPOS: order `PENDING_PAYMENT`, response includes the payment gateway URL; tracking + SMS fire on `PAID`.
- COD is rejected for totals <= 1000 BDT or products flagged `isNoCOD`.
- `customer.phone` is normalized before sending SMS.

### 3.2 `PATCH /order/admin/orders/:orderId/status`  (CHANGED) *(ADMIN / SUPER_ADMIN / MODERATOR)*
Body: `{ "status": "CONFIRMED" }`. Statuses: `PLACED, PENDING_PAYMENT, CONFIRMED, PROCESSING, SHIPPED, DELIVERED, CANCELLED`.
**Side effect (new):** sends the Bangla SMS for CONFIRMED / SHIPPED / DELIVERED / CANCELLED to the order's `customer.phone`.
PROCESSING and PENDING_PAYMENT send no SMS.

### 3.3 Order document additions
- `trackingData` (object above) and `purchaseTrackedAt` (date, set once the purchase event is sent - makes tracking idempotent).

---

## 4. Payment (`/payment`) - behaviour change only
PortPos IPN/verify flow: on first transition to `PAID` -> order `CONFIRMED`, confirmation email (if any), GA4/Meta purchase event, **paid SMS**.
On `FAILED`/`CANCELLED` -> order `CANCELLED`, **failed SMS**. Repeat IPNs do not re-send.

---

## 5. Data / ops notes
- Indexes on `users`: `user_phone_unique_idx` and `user_email_unique_idx` (both **partial unique**, only when the field is a string).
  Old `email_1` index was dropped (migration `src/scripts/migrateUserPhoneEmailIndexes.ts`, applied on live 2026-12-21).
- `reportDuplicatePhones.ts` = read-only duplicate report.
- Env: `OTP_TOKEN` (bdbulksms token) is required for OTP/order SMS. See `.env.example`.
- Admin/staff accounts may exist without a phone (phone is only mandatory for `USER` on creation).
