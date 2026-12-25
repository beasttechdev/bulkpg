# Paytm Merchant PHP API Documentation

API documentation for the PHP files located in `required files /` (note: directory name includes a trailing space).

## Files Overview

| File | Type | Purpose |
| --- | --- | --- |
| `proceed-otp.php` | HTTP Endpoint (`POST`) | Initiates Paytm merchant login and triggers OTP |
| `validate-otp.php` | HTTP Endpoint (`POST`) | Validates OTP and returns merchant session cookies (`SESSION`, `XSRF-TOKEN`) |
| `users-details.php` | HTTP Endpoint (`POST`) | Fetches authenticated merchant user context |
| `get-qr-list.php` | HTTP Endpoint (`POST`) | Fetches merchant QR code / wallet products list |
| `transaction-status.php` | HTTP Endpoint (`POST`) | Checks transaction status by `merchantTransId` |
| `.paytm_csrf_token.php` | Internal Helper | Defines `paytm_csrf_token($ip)` to fetch a CSRF token from an external service |
| `index.php` | Static HTML | "Domain Expired — miniapi.online" placeholder page (not an API endpoint) |

---

## Common Requirements & Conventions

All 5 API endpoints (`proceed-otp.php`, `validate-otp.php`, `users-details.php`, `get-qr-list.php`, `transaction-status.php`) share the following behavior:

- **HTTP Method:** `POST` only (returns `405` otherwise).
- **Content-Type:** `application/json` for both request and response.
- **Request Body:** Raw JSON (`php://input`).
- **Authentication:** Requires an `Authorization` header whose value matches `valid_key` in `../tokens.txt` (JSON file expected one directory above the endpoints).
  - Exact string comparison: `$authHeader === $validKey` (no `Bearer ` prefix is stripped).
  - Case-sensitive lookup via `getallheaders()['Authorization']`, falling back to `$_SERVER['HTTP_AUTHORIZATION']`.

### Standard Response Envelope

```json
{
  "status_code": 200,
  "status": "SUCCESS",
  "message": "...",
  "data": {}
}
```

> `data` is omitted when null (e.g., on early validation/auth failures or when Paytm returns invalid JSON).

### Common Error Responses

| HTTP Code | `status` | `message` | Condition |
| --- | --- | --- | --- |
| `405` | `FAILED` | `Method Not Allowed. Only POST requests are accepted.` | Request method is not `POST` |
| `500` | `FAILED` | `Configuration Error: Token file missing on server.` | `../tokens.txt` does not exist |
| `401` | `FAILED` | `Unauthorized Access: Invalid or Missing Authorization Header.` | Missing or mismatched `Authorization` header |
| `500` | `FAILED` | `Server Error: Required file .paytm_csrf_token.php is missing.` | Only in `proceed-otp.php` and `validate-otp.php` |
| `400` | `FAILED` | Endpoint-specific validation message | Missing required JSON fields or invalid JSON |

---

## Typical Integration Flow

```mermaid
flowchart LR
    A[POST proceed-otp.php] -->|returns state| B[POST validate-otp.php]
    B -->|returns merchant_session & merchant_csrftoken| C[POST users-details.php]
    B --> D[POST get-qr-list.php]
    B --> E[POST transaction-status.php]
```

1. Call `proceed-otp.php` with merchant mobile number and password → get `state` (and `csrfToken`, `ip`).
2. User receives OTP → call `validate-otp.php` with `otp` and `state` → get `merchant_session` and `merchant_csrftoken`.
3. Use `merchant_session` + `merchant_csrftoken` to call `users-details.php`, `get-qr-list.php`, and `transaction-status.php`.

---

## Endpoints

### 1. Initiate Login / Send OTP — `POST /proceed-otp.php`

Generates a random IP, fetches a Paytm CSRF token via `.paytm_csrf_token.php`, and calls `https://accounts.paytm.com/um/authorize/proceed` with `clientId: "paytm-unified-merchant-panel"`.

#### Headers

```http
Authorization: <valid_key>
Content-Type: application/json
```

#### Request Body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `mobile_number` | string | Yes | Sanitized via `FILTER_SANITIZE_NUMBER_INT` |
| `password` | string | Yes | Sanitized via `htmlspecialchars(strip_tags(...))` |

```json
{
  "mobile_number": "9876543210",
  "password": "your-password"
}
```

#### Validation Errors

- Invalid JSON syntax → `400` (`Invalid JSON Format. Check for missing commas or quotes.`)
- Missing fields → `400` (`mobile_number and password are required in Raw JSON body.`)

#### Success Response (`200 OK`)

Triggered when Paytm returns `status === "SUCCESS"`. Returns all fields from Paytm's response merged with `csrfToken` and `ip`.

```json
{
  "status_code": 200,
  "status": "SUCCESS",
  "message": "Login initiated successfully.",
  "data": {
    "status": "SUCCESS",
    "state": "<paytm_state_token>",
    "csrfToken": "<generated_csrf_token>",
    "ip": "123.45.67.89"
  }
}
```

#### Failure Responses

- `400` — Paytm returned non-`SUCCESS` status (`data` contains raw Paytm JSON), CSRF generation failed, or Paytm returned invalid JSON.
- `500` — `.paytm_csrf_token.php` missing or `paytm_csrf_token()` function not found.

---

### 2. Validate OTP & Create Session — `POST /validate-otp.php`

Generates a fresh random IP and CSRF token internally, validates the OTP at `https://accounts.paytm.com/login/validate/otp`, then performs a `GET` request to the returned `redirectUri` (with `Host: dashboard.paytm.com`) to extract `SESSION` and `XSRF-TOKEN` cookies.

#### Headers

```http
Authorization: <valid_key>
Content-Type: application/json
```

#### Request Body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `otp` | string | Yes | Sanitized via `htmlspecialchars(strip_tags(...))` |
| `state` | string | Yes | `state` value returned by `proceed-otp.php` |

```json
{
  "otp": "123456",
  "state": "<paytm_state_token>"
}
```

#### Validation Errors

- Missing fields → `400` (`otp and state are required in Raw JSON body.`)

#### Success Response (`200 OK`)

Triggered when `redirectUri` is present and the `SESSION` cookie is successfully extracted.

```json
{
  "status_code": 200,
  "status": "SUCCESS",
  "message": "OTP Verified & Session Created Successfully.",
  "data": {
    "redirectUri": "https://dashboard.paytm.com/...",
    "merchant_session": "<SESSION_cookie_value>",
    "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>",
    "ip": "123.45.67.89"
  }
}
```

#### Failure Responses

- `400` — Invalid OTP/state (`data` contains raw Paytm response), missing `SESSION` cookie after redirect, redirect request failed, or CSRF token generation failed.
- `500` — cURL error during OTP validation, missing `.paytm_csrf_token.php`, or `paytm_csrf_token()` not found.

---

### 3. Get Merchant User Details — `POST /users-details.php`

Calls `GET https://dashboard.paytm.com/api/v1/context` with the merchant session cookie and CSRF header.

#### Headers

```http
Authorization: <valid_key>
Content-Type: application/json
```

#### Request Body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `merchant_session` | string | Yes | `SESSION` cookie from `validate-otp.php` |
| `merchant_csrftoken` | string | Yes | Sent upstream as `XSRF-TOKEN` header |

```json
{
  "merchant_session": "<SESSION_cookie_value>",
  "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>"
}
```

#### Upstream Headers Sent

- `Host: dashboard.paytm.com`
- `XSRF-TOKEN: <merchant_csrftoken>`
- `Cookie: SESSION=<merchant_session>`
- `Referer: https://dashboard.paytm.com/`
- `X-Forwarded-For: <random_ip>:443`, `X-Real-Ip: <random_ip>`

#### Success Response (`200 OK`)

Triggered when the upstream JSON contains `userToken` or `initialMerchant`. Merges upstream response with `merchant_session`, `merchant_csrftoken`, and `ip`.

```json
{
  "status_code": 200,
  "status": "SUCCESS",
  "message": "User context fetched successfully.",
  "data": {
    "userToken": "...",
    "initialMerchant": {},
    "merchant_session": "<SESSION_cookie_value>",
    "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>",
    "ip": "123.45.67.89"
  }
}
```

#### Failure Responses

- `400` — Missing required fields or invalid JSON response from Paytm.
- `401` — Session expired / invalid context (`data` contains raw Paytm JSON).

---

### 4. Get QR Code List — `POST /get-qr-list.php`

Calls `GET https://dashboard.paytm.com/api/v1/qrcode/wallet/product/?type=all&pageNo=1&pageSize=100` (pagination is hardcoded to page 1, size 100).

#### Headers

```http
Authorization: <valid_key>
Content-Type: application/json
```

#### Request Body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `merchant_session` | string | Yes | `SESSION` cookie from `validate-otp.php` |
| `merchant_csrftoken` | string | Yes | Sent upstream as `XSRF-TOKEN` header |

```json
{
  "merchant_session": "<SESSION_cookie_value>",
  "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>"
}
```

#### Upstream Headers Sent

- `Host: dashboard.paytm.com`
- `XSRF-TOKEN: <merchant_csrftoken>`
- `Cookie: SESSION=<merchant_session>`
- `Referer: https://dashboard.paytm.com/next/payment-link`
- `X-Forwarded-For: <random_ip>:443`, `X-Real-Ip: <random_ip>`

#### Success Response (`200 OK`)

Triggered when the upstream JSON contains `statusCode` or `statusMessage === "SUCCESS"`. Merges upstream response with `merchant_session`, `merchant_csrftoken`, and `ip`.

```json
{
  "status_code": 200,
  "status": "SUCCESS",
  "message": "QR Code details fetched successfully.",
  "data": {
    "statusCode": "...",
    "statusMessage": "SUCCESS",
    "merchant_session": "<SESSION_cookie_value>",
    "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>",
    "ip": "123.45.67.89"
  }
}
```

#### Failure Responses

- `400` — Missing required fields or invalid JSON response from Paytm.
- `401` — Invalid session or CSRF token (`data` contains raw Paytm JSON).

---

### 5. Check Transaction Status — `POST /transaction-status.php`

Calls `POST https://dashboard.paytm.com/api/v3/order/list` to look up a single transaction by `merchantTransId`.

#### Headers

```http
Authorization: <valid_key>
Content-Type: application/json
```

#### Request Body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `merchant_session` | string | Yes | `SESSION` cookie from `validate-otp.php` |
| `merchant_csrftoken` | string | Yes | Sent upstream as `X-XSRF-TOKEN` header |
| `merchantTransId` | string | Yes | Merchant transaction/order ID to look up |

```json
{
  "merchant_session": "<SESSION_cookie_value>",
  "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>",
  "merchantTransId": "TXN123456789"
}
```

#### Upstream Payload Sent

```json
{
  "bizTypeList": ["ACQUIRING"],
  "pageSize": 1,
  "pageNum": 1,
  "merchantTransId": "TXN123456789",
  "isSort": true
}
```

#### Upstream Headers Sent

- `Host: dashboard.paytm.com`
- `content-type: application/json`
- `X-XSRF-TOKEN: <merchant_csrftoken>` *(note the `X-` prefix, unlike `users-details.php` and `get-qr-list.php`)*
- `Cookie: SESSION=<merchant_session>`
- `Origin: https://dashboard.paytm.com`
- `Referer: https://dashboard.paytm.com/next/transactions`
- `X-Forwarded-For: <random_ip>:443`, `X-Real-Ip: <random_ip>`

#### Success Response (`200 OK`)

Triggered when the upstream JSON has `status === "SUCCESS"`. Merges upstream response with `merchant_session`, `merchant_csrftoken`, and `ip`.

```json
{
  "status_code": 200,
  "status": "SUCCESS",
  "message": "Transaction details fetched successfully.",
  "data": {
    "status": "SUCCESS",
    "merchant_session": "<SESSION_cookie_value>",
    "merchant_csrftoken": "<XSRF-TOKEN_cookie_value>",
    "ip": "123.45.67.89"
  }
}
```

#### Failure Responses

- `400` — Missing required fields, invalid JSON from Paytm, or non-`SUCCESS` status (`No transaction found or Invalid Session.`, `data` contains raw Paytm JSON).

---

## Internal Helper: `.paytm_csrf_token.php`

Not directly an HTTP API endpoint; required by `proceed-otp.php` and `validate-otp.php`.

```php
function paytm_csrf_token($ip): ?array
```

- Sends an empty `POST` request to `https://access.rechpay.net/paytm.csrfToken.php` (URL and header strings are hex/octal-escaped in source).
- Headers:
  - `Authorization: base64_encode($ip)`
  - `Content-Type: application/json`
  - `Content-Length: 0`
- Disables SSL verification (`CURLOPT_SSL_VERIFYHOST = false`, `CURLOPT_SSL_VERIFYPEER = false`).
- Returns `json_decode($response, true)` (expected to contain `csrfToken`).

---

## Security & Implementation Notes

- **Password sanitization bug risk:** `proceed-otp.php` runs `htmlspecialchars(strip_tags($input['password']))`, which can alter passwords containing `<`, `>`, `&`, or quotes.
- **Session leakage in responses:** `users-details.php`, `get-qr-list.php`, and `transaction-status.php` echo back `merchant_session`, `merchant_csrftoken`, and `ip` inside `data`.
- **CSRF header inconsistency:** `users-details.php` and `get-qr-list.php` send `XSRF-TOKEN`, while `transaction-status.php` sends `X-XSRF-TOKEN`.
- **External dependency & TLS:** `.paytm_csrf_token.php` depends on the third-party host `access.rechpay.net` with SSL certificate verification disabled.
- **Token storage:** All endpoints read `../tokens.txt` (expects JSON with key `valid_key`). Ensure this file is outside the web root or blocked from direct HTTP access.
- **Unvalidated JSON body:** Only `proceed-otp.php` explicitly checks `json_last_error() !== JSON_ERROR_NONE`. The other endpoints rely on `empty($input[...])`.
- **Trailing space in folder name:** The directory is named `required files ` (with a trailing space), which can affect deployment paths and scripts.
