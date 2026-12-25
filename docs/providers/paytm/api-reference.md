# FreeGateway.in — Paytm Provider API Reference & Contract Inventory

- **Base URL:** `https://freegateway.in` (configured via `APP_BASE_URL`)
- **Provider Registry Key:** `paytm`
- **Priority Rule:** Existing repository routes, headers, validation rules, and envelopes are authoritative. Proposed routes not present in code are explicitly marked **PROPOSED / NOT IMPLEMENTED**.

---

## 1. Contract Inventory

| Operation | Actual Method & Path | Auth & Permission | Request Schema | Response Schema | Provider Capability | Source File & Line | Tests | Release Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Create payment order (PayIN) | `POST /api/create-order` | `user_token` (tenant + env scoped) | `application/x-www-form-urlencoded` (16 KB max; `customer_mobile`, `user_token`, `amount`, `order_id`, `redirect_url`, `remark1?`, `remark2?`) | JSON `{ status, message, result: { orderId, payment_url } }` | `supportsCheckout` | `apps/api/src/payin/payin.module.ts:563` | `apps/api/test/platform.integration.spec.ts` | **IMPLEMENTED** (blocked for `paytm`) |
| Check order status (PayIN) | `POST /api/check-order-status` | `user_token` (works even if plan expired) | `application/x-www-form-urlencoded` (`user_token`, `order_id`) | JSON `{ status, message, result: { txnStatus, orderId, amount, date, utr? } }` | `supportsStatusLookup` | `apps/api/src/payin/payin.module.ts:575` | `apps/api/test/platform.integration.spec.ts` | **IMPLEMENTED** |
| List provider catalog | `GET /api/v1/providers/catalog` | Merchant session + `PROVIDERS_READ` | None | JSON `{ catalog: [...] }` | N/A | `apps/api/src/providers/providers.module.ts:702` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| List merchant connections | `GET /api/v1/providers/connections` | Merchant session + `PROVIDERS_READ` | None | JSON `{ connections: [...] }` (masked; no secrets) | N/A | `apps/api/src/providers/providers.module.ts:709` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Create / update connection | `POST /api/v1/providers/connections` | Merchant session + `PROVIDERS_MANAGE` | JSON `{ environment, providerCode, merchantEntityRef?, businessUnit?, displayLabel, isDefault?, priority?, callbackRegistered?, config?, credentials }` | JSON `{ connection: { id, status, verifiedIdentityMasked, healthStatus, errorCategory, missingPrerequisites, verificationMessage } }` | `verifyConnection()` | `apps/api/src/providers/providers.module.ts:718` | `apps/api/test/phase02.integration.spec.ts`, `providers.spec.ts` | **IMPLEMENTED** (`paytm` returns `AWAITING_AUTHORIZATION` / `BLOCKED`) |
| Rotate connection credentials | `POST /api/v1/providers/connections/:id/rotate-credentials` | Merchant session + `PROVIDERS_MANAGE` | JSON `{ credentials: Record<string, string> }` | JSON `{ id, credentialKeyVersion, status, verificationMessage }` | `verifyConnection()` | `apps/api/src/providers/providers.module.ts:730` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Connection lifecycle transition | `PATCH /api/v1/providers/connections/:id/lifecycle` | Merchant session + `PROVIDERS_MANAGE` | JSON `{ action: "suspend" \| "disconnect" \| "reconnect" \| "set_default", credentials? }` | JSON `{ id, status, verificationMessage? }` or `{ defaultConnectionId }` | `verifyConnection()` | `apps/api/src/providers/providers.module.ts:746` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Connection health check | `POST /api/v1/providers/connections/:id/health` | Merchant session + `PROVIDERS_READ` | None | JSON `{ healthy, status, latencyMs, message, errorCategory? }` | `healthCheck()` | `apps/api/src/providers/providers.module.ts:762` | `apps/api/src/providers/providers.spec.ts` | **IMPLEMENTED** |
| Disconnect / disable connection | `DELETE /api/v1/providers/connections/:id` | Merchant session + `PROVIDERS_MANAGE` | None | JSON `{ disabled: true }` | Revokes vault secret | `apps/api/src/providers/providers.module.ts:768` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Inbound provider callback | `POST /api/provider-callbacks/:providerCode/:connectionId` | Adapter signature verification | Raw JSON/provider payload | JSON `{ accepted, duplicate, signatureValid, transition }` | `verifyAndNormalizeEvent()` | `apps/api/src/checkout/checkout.module.ts:370` | `apps/api/test/platform.integration.spec.ts` | **IMPLEMENTED** (blocked for `paytm`) |
| Order detail | `GET /api/v1/orders/:id` | Merchant session + `ORDERS_READ` | None | Normalized order detail JSON | N/A | `apps/api/src/orders/orders.module.ts:786` | `apps/api/test/platform.integration.spec.ts` | **IMPLEMENTED** |
| Force order status refresh | `POST /api/v1/orders/:id/refresh-status` | Merchant session + `ORDERS_READ` | None | Status refresh result JSON | `supportsStatusLookup` | `apps/api/src/orders/orders.module.ts:792` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** (blocked for `paytm`) |
| Refund request | `POST /api/v1/orders/:id/refund` | Merchant session + `ORDERS_EXPORT` | None | HTTP `501` Not Supported | `supportsRefunds` = `false` | `apps/api/src/orders/orders.module.ts:803` | `apps/api/test/phase02.integration.spec.ts` | **UNSUPPORTED (501)** |
| List reconciliation issues | `GET /api/v1/reconciliation/issues` | Merchant session + `ORDERS_READ` | None | JSON `{ issues: [...] }` | N/A | `apps/api/src/reconciliation/reconciliation.module.ts:46` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Add reconciliation note | `POST /api/v1/reconciliation/issues/:id/notes` | Merchant session + `ORDERS_READ` | JSON `{ note }` | JSON `{ note }` | N/A | `apps/api/src/reconciliation/reconciliation.module.ts:92` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Request reverification | `POST /api/v1/reconciliation/issues/:id/reverify` | Merchant session + `ORDERS_READ` | None | JSON `{ reverificationRequested: true, refreshResult }` | `supportsStatusLookup` | `apps/api/src/reconciliation/reconciliation.module.ts:131` | `apps/api/test/phase02.integration.spec.ts` | **IMPLEMENTED** |
| Read-only QR inventory | `GET /api/v1/providers/connections/:id/qr-codes` | Merchant session + `PROVIDERS_READ` | Optional pagination (pending provider spec) | Masked QR inventory metadata | `supportsDynamicQr` / QR inventory | *Not in code* | None | **PROPOSED / NOT IMPLEMENTED** |
| Legacy OTP / session scripts | `required files /*.php` | N/A | N/A | N/A | N/A | *Excluded from deployment* | None | **BLOCKED — NEVER EXPOSE** |

---

## 2. Authentication, Amount Units & Limits

- **Public PayIN API:** Authenticated via `user_token` (tenant + `SANDBOX`/`LIVE` bound). Accepts INR decimal strings (max 2 decimal places), stored and compared internally as `BigInt` integer paise (`parseAmountToPaise()` / `formatPaiseToDecimal()`). Floating-point arithmetic is never used for money.
- **Idempotency:** Scoped to `(organizationId, environment, merchantOrderId)`. Same canonical fingerprint replays original `payment_url` (`HTTP 200`); changed parameters return `HTTP 409`.
- **Payload limits:** `application/x-www-form-urlencoded`, 16 KB max, duplicate form keys rejected (`HTTP 400`).
- **Merchant Admin API (`/api/v1/*`):** Authenticated via HttpOnly merchant session cookie (`MerchantAuthGuard`) + RBAC (`PermissionsGuard`). Strictly tenant-scoped.

---

## 3. Redacted Request & Response Examples

### A. Create Order — `POST /api/create-order`

Request (`application/x-www-form-urlencoded`):
```text
customer_mobile=9876543210&user_token=tok_test_redacted_example&amount=199.00&order_id=ORDER-2026-001&redirect_url=https%3A%2F%2Fmerchant.example%2Freturn&remark1=inv-001&remark2=web
```

Response (`200 OK`):
```json
{
  "status": true,
  "message": "Order Created Successfully",
  "result": {
    "orderId": "ORDER-2026-001",
    "payment_url": "https://freegateway.in/payment/opaque-random-checkout-token"
  }
}
```

### B. Check Order Status — `POST /api/check-order-status`

Request (`application/x-www-form-urlencoded`):
```text
user_token=tok_test_redacted_example&order_id=ORDER-2026-001
```

Response (`200 OK` — verified success, IST `Asia/Kolkata` timestamp):
```json
{
  "status": true,
  "message": "Transaction Successfully",
  "result": {
    "txnStatus": "SUCCESS",
    "orderId": "ORDER-2026-001",
    "amount": "199",
    "date": "2026-12-25 17:30:00",
    "utr": "454525454245"
  }
}
```

### C. Register Paytm Connection — `POST /api/v1/providers/connections`

Request (`application/json`, authorized merchant admin):
```json
{
  "environment": "SANDBOX",
  "providerCode": "paytm",
  "merchantEntityRef": "primary",
  "displayLabel": "Example Paytm Merchant",
  "config": {
    "merchantId": "MERCH_REDACTED_9876",
    "integrationMode": "OFFICIAL_API"
  },
  "credentials": {}
}
```

Response (`200 OK` — current blocked state, never returns credentials):
```json
{
  "connection": {
    "id": "conn_example",
    "environment": "SANDBOX",
    "providerCode": "paytm",
    "merchantEntityRef": "primary",
    "displayLabel": "Example Paytm Merchant",
    "status": "AWAITING_AUTHORIZATION",
    "verifiedIdentityMasked": "PAYTM-************9876",
    "healthStatus": "BLOCKED",
    "errorCategory": "BLOCKED",
    "missingPrerequisites": [
      "OFFICIAL_PAYTM_API_DOCS_REQUIRED",
      "AUTHORIZED_MERCHANT_OR_PARTNER_CREDENTIALS_REQUIRED",
      "PROVIDER_APPROVED_SANDBOX_TEST_PROCEDURE_REQUIRED",
      "OFFICIAL_CALLBACK_SIGNATURE_SPEC_REQUIRED"
    ],
    "verificationMessage": "Configuration validated safely, but live/sandbox activation is BLOCKED until official Paytm Partner/Merchant API documentation and approved credentials are supplied. OTP/dashboard session automation is permanently disabled."
  }
}
```

> Any key matching `password`, `otp`, `loginotp`, `cookie`, `cookies`, `csrf`, `csrftoken`, `sessiontoken`, or `xsrftoken` is rejected immediately with `HTTP 400`.

---

## 4. Error Mapping

| Condition | HTTP Status | PayIN / Admin Behavior |
| --- | --- | --- |
| Invalid JSON / form encoding / duplicate keys / forbidden credential field | `400` | Validation or forbidden-credential error message |
| Invalid or revoked `user_token` | `401` | `Invalid or revoked API token` |
| Expired plan / suspended / quota exceeded | `403` | `Your Plan Expired Please Renew` (create-order only) |
| Order or connection not found for tenant | `404` | `Order Not Found` / `Provider connection not found` |
| Idempotency conflict | `409` | `Order ID already exists with different parameters` |
| Wrong `Content-Type` on PayIN endpoints | `415` | `Content-Type must be application/x-www-form-urlencoded` |
| Rate limit exceeded | `429` | `Rate limit exceeded. Please retry later.` |
| No active provider or `paytm` adapter `BLOCKED` | `503` | Explicit blocked/unavailable message; never creates a fake payment or QR |
| Unsupported refund endpoint | `501` | Explicit not-supported response |

Adapter error categories (`packages/contracts/src/provider.ts`): `AUTHENTICATION`, `CONFIGURATION`, `REJECTED`, `UNAVAILABLE`, `THROTTLED`, `INDETERMINATE`, `BLOCKED`. A transport failure never transitions an order to `VERIFIED_FAILURE`.
