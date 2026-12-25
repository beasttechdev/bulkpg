# Handoff to Master Prompt 02/03 — Authorized Providers, Reliable Webhooks & Operations

Phase 02 MUST continue directly in this repository (`@payorch/*`) without starting a new architecture, authentication system, ORM, or queue.

## 1. Frozen Compatibility Layer (Do Not Break)
- Endpoints: `POST /api/create-order`, `POST /api/check-order-status` (`application/x-www-form-urlencoded`).
- Outbound merchant webhook body: `status`, `order_id`, `customer_mobile`, `amount`, `remark1`, `remark2` (`application/x-www-form-urlencoded`) + additive headers (`X-Webhook-Event-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature`, `X-Webhook-Signature-Version: v1`).
- OpenAPI 3.1 contract: `docs/openapi.yaml` and `GET /api/docs/openapi.json`.
- Regression suite: `apps/api/test/platform.integration.spec.ts` must continue passing without relaxing assertions.

## 2. Provider Adapter Interface (`packages/contracts/src/provider.ts`)
Implement authorized external provider adapters in `apps/api/src/providers/` adhering strictly to `PaymentProviderAdapter`:
- `verifyConnection(ctx)` — validates merchant-supplied authorized credentials.
- `initializeCheckout(ctx, req)` — initializes provider-hosted payment surface (never collect cards, bank credentials, provider passwords, or OTPs inside PayOrch UI).
- `checkStatus(ctx, providerOrderRef)` — authoritative upstream status verification.
- `verifyAndNormalizeEvent(ctx, event)` — verifies provider cryptographic signatures and maps to `NormalizedProviderOutcome`.
- `healthCheck(ctx)` — connection liveness check.
- Register new adapters in `ProviderRegistry` (`apps/api/src/providers/providers.module.ts`) and enable them via `ProviderCatalog`.

## 3. Database Schema Foundation (`packages/db/prisma/schema.prisma`)
Already provisioned tables ready for Phase 02 expansion:
- `ProviderCatalog`, `ProviderConnection` (encrypted `credentialsEnc`, `version`, soft-delete `deletedAt`), `RoutingPolicy`.
- `PaymentOrder`, `ProviderAttempt` (snapshots `providerConnectionId` + `connectionVersion`), `PaymentEvent`, `OrderStateTransition`.
- `TransactionObservation`, `ReconciliationIssue`, `IncomingEventReceipt`, `OutboxEvent`, `WebhookDeliveryAttempt`, `AuditEvent`, `ServiceHeartbeat`.

## 4. Required Environment Variables
See `.env.example` for complete list:
- Core: `NODE_ENV`, `APP_BRAND_NAME`, `APP_BASE_URL`, `API_PORT`, `WEB_PORT`
- Data: `DATABASE_URL`, `REDIS_URL`, `QUEUE_DRIVER` (`redis` mandatory in production)
- Security: `SESSION_SECRET`, `ADMIN_SESSION_SECRET`, `ENCRYPTION_KEY` (64-char hex / 32-byte key)
- Safety flags: `ALLOW_MOCK_PROVIDER` (**must be `false` in production**), `ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX`, `CHECKOUT_TOKEN_TTL_MINUTES`, `WEBHOOK_REPLAY_WINDOW_SECONDS`
- Frontend: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_APP_BASE_URL`, `NEXT_PUBLIC_APP_BRAND_NAME`

## 5. Pending Blockers, Assumptions & Phase 02 Priorities
1. **Reference Material & Compliance Boundary (Blocker to confirm before Phase 02):** A local legacy PHP reference folder (`required files `) was placed in the workspace root during Phase 01 and is excluded from git/builds via `.gitignore` (untouched and never executed). No standalone PayIN API doc file beyond Master Prompt 01/03 was attached. Phase 02 must NOT adopt password/OTP credential-scraping flows from legacy PHP; integrate only official, merchant-authorized external provider flows and confirm any legacy edge-case status/error expectations before modifying the frozen compatibility layer.
2. **Reliable Outbound Webhook Engine (Phase 02 Core):** Replace Phase 01 delivery scaffold in `apps/worker` with full outbound HTTP dispatcher featuring SSRF DNS-rebinding protection, strict timeouts, exponential backoff retries, dead-letter tracking, manual replay in merchant UI, and circuit breaking.
3. **Distributed Rate Limiting:** Migrate in-memory status-poll throttling (`PayinPublicService.statusPollThrottle`) and per-tenant API rate limiting (`Plan.rateLimitPerMinute`) to Redis-backed sliding window counters.
4. **Authorized Provider Surfaces:** Integrate authorized payment provider flows (sandbox + live) with encrypted credential rotation, real provider callbacks, and scheduled reconciliation sweeps resolving `ReconciliationIssue` items.
5. **Email & Secret Delivery:** Connect transactional email delivery for email verification, team invitations, and password reset tokens (removing non-production `dev*Token` convenience fields).
6. **Compliance Notice:** Do not activate live processing without authorized merchant-direct provider integrations, legal/compliance sign-off, penetration testing, and KMS/HSM secret management.
