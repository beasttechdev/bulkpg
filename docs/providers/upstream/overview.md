# FreeGateway — Upstream Provider Integration Overview

- **Platform:** FreeGateway (`https://freegateway.in`)
- **Provider Registry Key:** `upstream_provider` (neutral public placeholder; maps internally to the repository's configured external provider adapter in `ProviderRegistry`)
- **Scope:** Technology-only payment orchestration. External providers process payments and settle directly into verified merchant accounts. FreeGateway never pools, holds, splits, or redistributes funds.
- **Current Release Status:**
  - **Sandbox (mock adapters):** Implemented and available for local/CI integration testing.
  - **Upstream Provider (live & sandbox):** **BLOCKED** pending official provider API documentation, authorized merchant/partner credentials, approved sandbox verification procedure, and official callback signature specification.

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
    R --> X[Upstream Provider Adapter]
    X --> Y[Approved Upstream Provider API]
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
| Credential Vault | `apps/api/src/vault/vault.module.ts` | HKDF-SHA256 per-environment (`SANDBOX` / `LIVE`) encrypted secret storage |
| State Machine | `apps/api/src/orders/order-state-machine.service.ts` | Row-locked (`FOR UPDATE`) transitions, amount/currency/account checks, outbox |
| Checkout & Callbacks | `apps/api/src/checkout/checkout.module.ts` | Hosted checkout endpoints and `POST /api/provider-callbacks/:providerCode/:connectionId` |
| Reconciliation | `apps/api/src/reconciliation/reconciliation.module.ts` | Merchant & admin mismatch/late-success case management |
| Worker | `apps/worker/src/processors.ts` | BullMQ outbox, bounded jittered status polling, expiry sweep, webhook retries |
| Public OpenAPI | `packages/contracts/src/openapi.ts` / `docs/openapi.yaml` | Generated OpenAPI 3.1 document served at `GET /api/docs/openapi.json` |

---

## 2. Capability Matrix

| Capability | Evidence from Legacy Reference | Adapter Flag (`ProviderCapabilities`) | Current Status |
| --- | --- | --- | --- |
| Merchant connection & identity check | Legacy user-context lookup script | `verifyConnection()` | **BLOCKED** — validates config & blocks unsafe keys, returns `AWAITING_AUTHORIZATION` |
| Read-only QR inventory | Legacy QR-list script (hard-coded page 1, size 100) | `supportsDynamicQr` = `false` | **NOT IMPLEMENTED / UNSUPPORTED** — requires official provider approval & pagination spec |
| Order-specific dynamic QR generation | Not documented | `supportsDynamicQr` = `false` | **UNSUPPORTED** — QR inventory cannot be mapped to a new payment |
| Hosted checkout / payment initiation | Not documented | `supportsCheckout` = `false` | **BLOCKED** — returns `ProviderAdapterError('BLOCKED')` |
| Transaction status lookup | Legacy order-list lookup script | `supportsStatusLookup` = `false` | **BLOCKED** — returns `ProviderAdapterError('BLOCKED')` |
| Signed incoming payment callback | Not documented | `supportsWebhooks` = `false` | **BLOCKED** — returns `{ valid: false, errorCategory: 'BLOCKED' }` |
| Account health check | Not documented | `supportsAccountHealth` = `false` | **BLOCKED** — returns `{ healthy: false, status: 'BLOCKED' }` |
| Refunds | Not documented | `supportsRefunds` = `false` | **UNSUPPORTED** |
| Settlements & reporting | Not documented | `supportsSettlements` = `false`, `supportsReporting` = `false` | **UNSUPPORTED** |
| Sandbox & Live environments | Not documented | `supportsSandbox` = `false`, `supportsLive` = `false` | **BLOCKED** |

---

## 3. Connection Lifecycle

Managed via `ProviderConnection` in PostgreSQL (`packages/db/prisma/schema.prisma`) and exposed through `/api/v1/providers/connections`:

1. `DRAFT` → Initial configuration draft.
2. `AWAITING_AUTHORIZATION` → Configuration passed safety validation (no forbidden fields), waiting on approved provider credentials / prerequisites.
3. `VERIFYING` → Active verification in progress against approved provider endpoint.
4. `ACTIVE` → Verified identity and capabilities confirmed; eligible for routing and `set_default`.
5. `ACTION_REQUIRED` → Configuration error or missing required fields.
6. `SUSPENDED` → Temporarily paused via lifecycle action (`action: "suspend"`).
7. `DISCONNECTED` → Safely disconnected; credentials revoked in vault (`credentialsRevokedAt` set), `isDefault` cleared, audit history preserved.
8. `ERROR` → Operational failure during verification.

---

## 4. Blocking Prerequisites for Live Activation

Before any upstream provider capability can transition from `BLOCKED` to active in `SANDBOX` or `LIVE`:

1. **Official API Specification** — Authorized merchant/partner API documentation for payment initiation, server-side status lookup, and QR inventory (if used).
2. **Authorized Credentials** — Provider-issued merchant or delegated partner credentials (or merchant-hosted connector specification). No passwords, OTPs, cookies, or scraped CSRF tokens.
3. **Approved Sandbox Procedure** — Sandbox credentials and repeatable verification test plan.
4. **Callback Signature Specification** — Official webhook/callback raw-body signature verification algorithm, header/body schema, and timestamp/replay window.
5. **Security & Compliance Sign-off** — Hostname allowlist, TLS verification enabled, secret scan clean, and explicit owner approval before any live enablement.

---

## 5. Related Documentation

- [API Reference & Contract Inventory](./api-reference.md)
- [Payment Flow & Reconciliation](./payment-flow.md)
- [Security & Operations Runbook](./security-and-operations.md)
- [Provider Integration OpenAPI 3.1](./openapi.yaml)
- [Redacted Test Requests](./requests.http)
