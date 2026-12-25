# Architectural & Contract Decisions — Phase 01

## D-001: Reference Package Handling (`required files ` / `paytm-business-otp.zip`)
- **Observation:** At initial workspace inspection the directory was empty; during Phase 01 verification, a local reference folder (`required files `) containing legacy PHP reference files was placed in the workspace root (no standalone PayIN API doc file was attached beyond Master Prompt 01/03).
- **Decision:**
  - Bootstrapped the greenfield repository per Master Prompt 01/03 using the complete PayIN API contract specified in Section 3 (`POST /api/create-order`, `POST /api/check-order-status`, outbound form-encoded webhook).
  - Preserved the reference folder untouched and added it to `.gitignore` so it stays strictly outside deployed code, document roots, build artifacts, and git commits.
  - Never executed any legacy PHP files, never called any third-party endpoints, and copied zero secrets or reference internals into code, logs, or docs.
- **Action for Phase 02:** Statically review authorized provider requirements before Phase 02; note that collecting provider passwords or OTPs inside this SaaS is strictly disallowed by the architecture policy (Phase 02 must use merchant-authorized external provider surfaces only).

## D-002: Public PayIN API Field Requiredness & Validation Policy
- **`POST /api/create-order`** (`application/x-www-form-urlencoded`, 16 KB max payload, duplicate form keys rejected):
  - Required: `customer_mobile` (10–15 digits string, never integer arithmetic), `user_token` (active API key), `amount` (positive decimal string, max 2 decimal places, parsed purely to `BigInt` paise, max ₹10,00,000.00), `order_id` (`^[A-Za-z0-9_-]{1,64}$`), `redirect_url` (HTTPS URL, rejects credentials/private IPs/unapproved domains; `http://localhost` allowed only in non-production sandbox when explicitly enabled).
  - Optional: `remark1`, `remark2` (default `""`, max 255 chars each, preserved verbatim including empty strings, escaped in UI).
- **HTTP Status Codes on PayIN Endpoints:**
  - `200`: Success (or idempotent replay), `{"status": true, ...}`.
  - `400`: Validation error or duplicate form parameter, `{"status": false, "message": "..."}`.
  - `401`: Invalid, expired, or revoked `user_token`, `{"status": false, "message": "..."}`.
  - `403`: Plan expired (`{"status": false, "message": "Your Plan Expired Please Renew"}`) or suspended/live-unapproved.
  - `404`: Order not found on `/api/check-order-status`, `{"status": false, "message": "Order Not Found"}`.
  - `409`: Same `order_id` with different canonical business fields, `{"status": false, "message": "Order ID already exists with different parameters"}`.
  - `413` / `415`: Payload too large or non-form-encoded Content-Type, preserving `{"status": false, "message": "..."}` JSON body shape.

## D-003: Legacy Order ID Round-Trip Compatibility
- **Decision:** `result.orderId` in both `/api/create-order` and `/api/check-order-status`, as well as `order_id` in outbound webhooks, ALWAYS returns the merchant's original `order_id` (`PaymentOrder.merchantOrderId`). Internal CUIDs (`PaymentOrder.id`), provider order refs (`ProviderAttempt.providerOrderRef`), and opaque checkout tokens (`checkoutTokenHash`) are strictly separate.

## D-004: Monetary Precision & Timestamp Formatting
- **Money:** Stored internally as PostgreSQL `BIGINT` paise (`amountPaise`) and parsed/formatted exclusively via `BigInt` string manipulation. API output strips unnecessary trailing zeros (`100n -> "1"`, `150n -> "1.5"`, `105n -> "1.05"`).
- **Timestamps:** Stored in PostgreSQL as UTC (`TIMESTAMP(3)`). Formatted on `/api/check-order-status` as space-separated IST (`Asia/Kolkata`, `YYYY-MM-DD HH:mm:ss`) for legacy compatibility (e.g. `2024-01-12 13:22:08`).

## D-005: Idempotent Checkout Resume & Token Storage
- **Decision:** Checkout URLs use 32-byte cryptographically random base64url tokens (`256` bits entropy). Lookup uses indexed `SHA-256(token)` (`checkoutTokenHash`), while an AES-256-GCM encrypted copy (`checkoutTokenEnc`) allows idempotent retries of `/api/create-order` to return the identical `payment_url` without creating a second provider attempt or exposing plaintext tokens at rest.

## D-006: Outbound Webhook Signature Format
- **Decision:** Body remains 100% backward-compatible `application/x-www-form-urlencoded` with exact keys: `status`, `order_id`, `customer_mobile`, `amount`, `remark1`, `remark2`.
- **Additive Headers:**
  - `X-Webhook-Event-Id`
  - `X-Webhook-Timestamp` (Unix epoch seconds)
  - `X-Webhook-Signature` (`HMAC-SHA256(signingSecret, "${timestamp}.${rawFormBody}")` hex)
  - `X-Webhook-Signature-Version: v1`
- Default replay window: 300 seconds (`WEBHOOK_REPLAY_WINDOW_SECONDS`).

## D-007: Local PostgreSQL Verification Without Docker
- **Observation:** Local development machine (macOS arm64) does not have `docker`, `psql`, or `redis-server` installed.
- **Decision:** Authored production-grade `docker-compose.yml` (PostgreSQL 16 + Redis 7) and `.github/workflows/ci.yml` (Postgres 16 + Redis 7 services), and added `embedded-postgres` as a dev-only test harness fallback in `scripts/run-integration-tests.mjs` so real PostgreSQL migrations, `SELECT ... FOR UPDATE` locks, unique constraints, and parallel concurrency tests run genuinely on machines without Docker.

## D-008: Phase 02 Paytm Integration Policy & Blocked Prerequisites
- **Observation:** Static inspection of `required files ` confirmed OTP/cookie/CSRF dashboard automation, `X-Forwarded-For` header spoofing, and disabled TLS verification (`CURLOPT_SSL_VERIFYPEER=false`) in the legacy PHP reference. No official Paytm Partner/Merchant API specification or approved test credentials were supplied separately.
- **Decision:** Permanently reject OTP/password/cookie/CSRF capture in `PaytmProviderAdapter` (`assertNoForbiddenPaytmCredentials`), keep all legacy PHP reference files untouched/unexecuted/excluded from git & build artifacts, and surface honest `AWAITING_AUTHORIZATION` / `BLOCKED` status with explicit prerequisites until official Paytm documentation and authorized credentials arrive.

## D-009: Per-Environment HKDF Credential Vault & SSRF-Safe Webhooks
- **Decision:** Derived separate AES-256-GCM subkeys per `(environment, keyVersion)` via HKDF-SHA256 (`packages/db/src/crypto.ts`) backed by `SecretVaultEntry` and audited in `AuditEvent` without logging secret values. Outbound merchant webhooks enforce HTTPS, block private/loopback/link-local/cloud-metadata IP ranges both syntactically and after `dns.lookup(..., { all: true })`, disable HTTP redirects (`redirect: 'manual'`), enforce a 5s timeout, apply bounded exponential backoff + jitter with circuit breaking and DLQ, and preserve the exact 6-field `application/x-www-form-urlencoded` body.

## D-010: Official Paytm Payment Gateway (replaces the blocked slot of D-008)
- **Decision:** Integrate Paytm's official Payment Gateway API with each merchant's own MID and Merchant Key. The ban on passwords, OTPs, cookies and dashboard sessions from D-008 stays.
- **Decision:** A callback never decides a payment. After a valid signature the outcome comes from the status API. Provider problems (Paytm reports its own system error as `TXN_FAILURE`, code 501) never fail an order.
- **Decision:** Checks of real providers run in the API, where adapters and vault are, and are claimed in the database. The worker keeps to mock orders.
