# Architecture — PayOrch Payment Gateway Orchestration SaaS (Phase 01)

## 1. Product & Compliance Boundary
PayOrch is a **technology-only payment orchestration SaaS**:
- Businesses create a tenant organization, connect their own authorized payment provider account, generate scoped API tokens, and accept payments through a hosted payment link.
- External payment providers process payments and settle directly into the applicable verified merchant's account.
- **No custody or regulated fund flow:** No platform-owned pooling, holding, splitting, settlement wallet, PayOUT, or unauthorized collection accounts exist in this codebase.
- SaaS subscription billing (`Plan`, `Subscription`, `UsageCounter`, `BillingInvoice`) is completely decoupled from merchant payment orders.
- **Phase 01 status:** Only the deterministic Sandbox Mock Provider (`mock`) is active. No live third-party integration is enabled, and no claim of licensed/approved payment aggregator status or live production readiness is made.

## 2. System Topology (Modular Monolith + Separate Worker)
```text
Merchant application / website
         |
         | POST /api/create-order & /api/check-order-status
         | (application/x-www-form-urlencoded)
         v
NestJS API Gateway (apps/api)
  ├─ Strict raw form-encoded parser (16 KB cap, duplicate-key rejection)
  ├─ API-key authentication -> derives (organizationId, environment) server-side
  ├─ EntitlementService (plan validity, quota, live operational approval)
  ├─ OrderService + OrderStateMachine (row-locked transitions + transactional outbox)
  ├─ ProviderRegistry -> PaymentProviderAdapter (Phase 01: Sandbox Mock Adapter)
  ├─ Hosted Checkout API (/api/checkout/:token) & Provider Callbacks
  ├─ Merchant Console API (/api/v1/*) with Tenant + RBAC Guards
  └─ Isolated Super-Admin API (/api/v1/admin/*) with separate auth + TOTP MFA
         |
         +--> PostgreSQL (authoritative relational store via Prisma 6)
         +--> Redis / BullMQ (queues: webhook-dispatch, order-status-verify, order-expiry)
                   |
                   v
         Background Worker (apps/worker)
           ├─ OutboxEvent polling & dispatch
           ├─ Order expiry sweep (CHECKOUT_READY/PENDING -> EXPIRED)
           ├─ Rate-limited status observations
           └─ ServiceHeartbeat reporting
```

## 3. Monorepo Packages & Applications
| Workspace | Package | Responsibility |
| --- | --- | --- |
| `packages/contracts` | `@payorch/contracts` | Integer-paise money arithmetic (`BigInt`), IST timestamp formatter, PayIN Zod schemas, canonical request fingerprinting, redirect URL validation, HMAC-SHA256 webhook signing/verification, RBAC permission matrix, `PaymentProviderAdapter` interface, OpenAPI 3.1 builder. |
| `packages/db` | `@payorch/db` | PostgreSQL Prisma 6 schema, SQL migrations (`prisma/migrations/`), AES-256-GCM encryption & `scrypt` password utilities, deterministic sandbox seed fixtures. |
| `apps/api` | `@payorch/api` | Modular NestJS 11 API server (Auth, RBAC, Audit, Organizations, Plans, API Keys, Providers, Webhooks, Orders, PayIN Public Compatibility API, Hosted Checkout, Admin Console, OpenAPI Docs). |
| `apps/worker` | `@payorch/worker` | Standalone BullMQ + Redis worker for outbox dispatch, order expiry sweeps, status observations, and worker heartbeats. |
| `apps/web` | `@payorch/web` | Next.js 15 App Router white-theme SaaS console (Auth, Merchant Dashboard, Payments + Drawer + CSV Export, Providers, Developer Portal + Docs, Billing, Team/RBAC, Settings/Audit, Super-Admin Console, Mobile Hosted Checkout). |

## 4. Multi-Tenant Isolation & Security Architecture
- **Server-controlled tenant context:** Every merchant session (`AuthSession` with `scope=MERCHANT`) and every API key (`ApiKey`) binds the caller to an authoritative `organizationId` (and `environment` for API keys). Client-supplied tenant or provider IDs are never trusted as authority.
- **Tenant-inclusive database constraints:** Core entities include `organizationId` and tenant-scoped composite unique keys (`@@unique([organizationId, environment, merchantOrderId])`, `@@unique([organizationId, id])`) referenced by child tables (`ProviderAttempt`, `PaymentEvent`, `OrderStateTransition`, `WebhookDeliveryAttempt`, `RoutingPolicy`).
- **Separate Super-Admin Auth:** Super-admins authenticate via `/api/v1/admin/auth/login` with a distinct cookie (`payorch_admin_session`), `scope=PLATFORM_ADMIN`, and TOTP MFA support. Admin endpoints never expose raw merchant credentials (`credentialsEnc`), API key hashes, or plaintext secrets.
- **Centralized RBAC:** Every merchant backend route and CSV export is protected by `MerchantAuthGuard` + `PermissionsGuard` + `@RequirePermissions(...)`. Roles: `OWNER`, `ADMIN`, `DEVELOPER`, `FINANCE`, `VIEWER`.
- **Secrets & PII Protection:**
  - Passwords hashed with `crypto.scryptSync` + 16-byte random salt + `timingSafeEqual`.
  - API keys and checkout tokens hashed with SHA-256 (`keyHash`, `checkoutTokenHash`). API tokens and webhook signing secrets are revealed once at creation and masked thereafter.
  - Provider credentials, `customer_mobile`, MFA secrets, and webhook signing secrets encrypted at rest with AES-256-GCM (`ENCRYPTION_KEY`).
  - `AuditService` redacts sensitive keys (`secret`, `password`, `token`, `credential`, `mobile`, etc.) before persisting `AuditEvent`.
  - Production startup guard (`loadAndValidateEnv`) aborts boot if `NODE_ENV=production` and `ALLOW_MOCK_PROVIDER=true`, default secrets are detected, or `REDIS_URL` is missing.

## 5. Order Lifecycle & State Machine
```text
CREATED -> CHECKOUT_READY -> PENDING -> VERIFIED_SUCCESS
                                     -> VERIFIED_FAILURE
                          -> EXPIRED (TTL elapsed)
                          -> CANCELED
(EXPIRED | CANCELED | VERIFIED_FAILURE) + late VERIFIED_SUCCESS -> REVIEW_REQUIRED + ReconciliationIssue
VERIFIED_SUCCESS + conflicting failure/expiry -> stays VERIFIED_SUCCESS + ReconciliationIssue
```
All state transitions execute inside a PostgreSQL transaction with `SELECT ... FOR UPDATE` row locking + optimistic `version` checks, recording immutable `PaymentEvent`, `OrderStateTransition`, and `OutboxEvent` rows atomically. Before accepting `VERIFIED_SUCCESS`, expected `amountPaise` and `currency` (`INR`) are strictly verified against the stored order.

## 6. Provider-Agnostic Boundary
`PaymentProviderAdapter` in `@payorch/contracts` decouples core orchestration from any external provider:
- `verifyConnection(ctx)`
- `initializeCheckout(ctx, req)`
- `checkStatus(ctx, providerOrderRef)`
- `verifyAndNormalizeEvent(ctx, event)`
- `healthCheck(ctx)`
- Capability metadata (`supportsCheckout`, `supportsStatusLookup`, `supportsWebhooks`, `supportsRefunds`, `supportsSettlements`, `supportsReporting`, `supportsSandbox`, `supportsLive`).

No provider-specific fields exist in the public PayIN API or core domain tables outside namespaced `configJson` / encrypted `credentialsEnc`.
