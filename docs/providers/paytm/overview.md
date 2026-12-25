# FreeGateway.in — Paytm Provider Integration Overview

- **Platform:** FreeGateway.in (`https://freegateway.in`)
- **Provider Registry Key:** `paytm` (`PaytmProviderAdapter` registered in `ProviderRegistry` at `apps/api/src/providers/providers.module.ts`)
- **Scope:** Technology-only payment orchestration. External providers process payments and settle directly into verified merchant accounts. FreeGateway never pools, holds, splits, or redistributes funds.
- **Current Release Status:**
  - **Sandbox (mock adapters):** Implemented and available for local/CI integration testing.
  - **Paytm (`paytm`, sandbox & live):** **BLOCKED** pending official Paytm Partner/Merchant API documentation, authorized merchant or partner credentials, approved sandbox test procedure, and official callback signature specification.

---

## 1. Architecture Overview

```mermaid
flowchart LR
    M[Merchant Application] -->|POST /api/create-order\nPOST /api/check-order-status| G[FreeGateway Public PayIN API]
    A[Merchant Admin] -->|/api/v1/providers/*| C[Provider Connection Center]
    G --> P[Payment Order & State Machine]
    C --> V[(HKDF Credential Vault)]
    C --> R[ProviderRegistry]
    P --> R
    R --> X[PaytmProviderAdapter]
    X --> Y[Approved Paytm APIs]
    X --> N[Normalized Provider Result]
    N --> P
    P --> D[(PostgreSQL + Immutable Audit)]
    P --> W[Signed Outbound Webhook Queue]
```

Existing repository modules reused (no duplicate gateway, merchant, or payment engine created):

| Layer | Repository Path | Role |
| --- | --- | --- |
| Public PayIN API | `apps/api/src/payin/payin.module.ts` | Frozen backward-compatible `POST /api/create-order` & `POST /api/check-order-status` |
| Provider Contracts | `packages/contracts/src/provider.ts` | `PaymentProviderAdapter` interface, `ProviderCapabilities`, error categories |
| Provider Management | `apps/api/src/providers/providers.module.ts` | `ProviderRegistry`, `ProvidersService`, `ProvidersController` (`/api/v1/providers/*`) |
| Paytm Adapter | `apps/api/src/providers/paytm.adapter.ts` | `PaytmProviderAdapter` (`code = 'paytm'`, forbidden-credential guard, `BLOCKED` prerequisites) |
| Credential Vault | `apps/api/src/vault/vault.module.ts` | HKDF-SHA256 per-environment (`SANDBOX` / `LIVE`) encrypted secret storage |
| State Machine | `apps/api/src/orders/order-state-machine.service.ts` | Row-locked (`FOR UPDATE`) transitions, amount/currency/account checks, outbox |
| Checkout & Callbacks | `apps/api/src/checkout/checkout.module.ts` | Hosted checkout endpoints and `POST /api/provider-callbacks/:providerCode/:connectionId` |
| Reconciliation | `apps/api/src/reconciliation/reconciliation.module.ts` | Merchant & admin mismatch/late-success case management |
| Worker | `apps/worker/src/processors.ts` | BullMQ outbox, bounded jittered status polling, expiry sweep, webhook retries |
| Public OpenAPI | `packages/contracts/src/openapi.ts` / `docs/openapi.yaml` | Generated OpenAPI 3.1 document served at `GET /api/docs/openapi.json` |

---

## 2. Supplied Legacy Source Inventory (`required files `)

The supplied legacy PHP files in `required files ` (note the trailing space in the directory name) were reviewed statically and are **quarantined** outside deployment and git:

| Legacy File | Documented Function | Integration Classification |
| --- | --- | --- |
| `proceed-otp.php` | Initiates merchant login / OTP | Legacy auth reference — **not** a FreeGateway endpoint; rejected |
| `validate-otp.php` | Completes OTP verification & extracts session cookies | Legacy auth reference — **not** a FreeGateway endpoint; rejected |
| `users-details.php` | Retrieves merchant context | Identity verification capability — requires approved Paytm API access |
| `get-qr-list.php` | Retrieves merchant QR inventory (hard-coded page 1, size 100) | Read-only QR inventory capability — **not** dynamic QR creation |
| `transaction-status.php` | Looks up a transaction by `merchantTransId` | Status lookup capability — requires authorized Paytm API & order matching |
| `.paytm_csrf_token.php` | Fetches CSRF token from third party (`access.rechpay.net`) with TLS verification disabled | **Security-blocked dependency** — never deploy or use |
| `index.php` | Placeholder HTML page ("Domain Expired") | Not an API |

---

## 3. Capability Matrix

| Capability | Evidence from Supplied Docs | Adapter Flag (`ProviderCapabilities`) | Current Status |
| --- | --- | --- | --- |
| Merchant connection / identity | Legacy `users-details.php` | `verifyConnection()` | **BLOCKED** — validates `merchantId` & blocks unsafe keys; returns `AWAITING_AUTHORIZATION` |
| Read-only QR inventory | Legacy `get-qr-list.php` | `supportsDynamicQr` = `false` | **NOT IMPLEMENTED / UNSUPPORTED** — requires official Paytm API & pagination spec |
| Order-specific dynamic QR generation | Not documented | `supportsDynamicQr` = `false` | **UNSUPPORTED** — QR inventory cannot be mapped to a new payment |
| Hosted checkout / payment initiation | Not documented | `supportsCheckout` = `false` | **BLOCKED** — throws `ProviderAdapterError('BLOCKED')` |
| Transaction status lookup | Legacy `transaction-status.php` | `supportsStatusLookup` = `false` | **BLOCKED** — throws `ProviderAdapterError('BLOCKED')` |
| Signed incoming payment callback | Not documented | `supportsWebhooks` = `false` | **BLOCKED** — returns `{ valid: false, errorCategory: 'BLOCKED' }` |
| Account health check | Not documented | `supportsAccountHealth` = `false` | **BLOCKED** — returns `{ healthy: false, status: 'BLOCKED' }` |
| Refunds | Not documented | `supportsRefunds` = `false` | **UNSUPPORTED** (`HTTP 501`) |
| Settlements & reporting | Not documented | `supportsSettlements` = `false`, `supportsReporting` = `false` | **UNSUPPORTED** |
| Sandbox & Live environments | Not documented | `supportsSandbox` = `false`, `supportsLive` = `false` | **BLOCKED** |

---

## 4. Blocking Prerequisites (`PAYTM_MISSING_PREREQUISITES`)

Defined in `apps/api/src/providers/paytm.adapter.ts`:

1. `OFFICIAL_PAYTM_API_DOCS_REQUIRED` — Official Paytm Partner/Merchant API documentation for the actual product and integration channel.
2. `AUTHORIZED_MERCHANT_OR_PARTNER_CREDENTIALS_REQUIRED` — Authorized merchant or delegated partner API credentials (no passwords, OTPs, cookies, or CSRF scraping).
3. `PROVIDER_APPROVED_SANDBOX_TEST_PROCEDURE_REQUIRED` — Provider-approved sandbox credentials and repeatable verification test plan.
4. `OFFICIAL_CALLBACK_SIGNATURE_SPEC_REQUIRED` — Official webhook/callback raw-body signature verification algorithm, schema, and replay window.

---

## 5. Related Documentation

- [API Reference & Contract Inventory](./api-reference.md)
- [Payment Flow & Reconciliation](./payment-flow.md)
- [Security & Operations Runbook](./security-and-operations.md)
- [Paytm Provider OpenAPI 3.1](./openapi.yaml)
- [Redacted Test Requests](./requests.http)
