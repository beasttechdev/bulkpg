# PayOrch — Multi-Tenant Payment Gateway Orchestration SaaS

A multi-tenant, white-label-ready **technology-only payment orchestration SaaS** with a frozen backward-compatible PayIN API (`POST /api/create-order`, `POST /api/check-order-status`, and signed 6-field form-encoded merchant webhooks).

> **Scope & Readiness Notice:** External payment providers process payments and settle directly into verified merchant accounts. No funds are pooled, held, split, or redistributed by this platform. **Sandbox mode is READY**; **Production/Live activation is BLOCKED** until official authorized provider documentation/credentials, KMS/email ops, security/compliance review, and explicit owner consent are completed.

## Workspace Layout
- `packages/contracts` (`@payorch/contracts`): `BigInt` integer-paise money math, IST timestamp formatter, PayIN Zod schemas, HMAC-SHA256 webhook signing/verification, SSRF IP/DNS guards, RBAC matrix, `PaymentProviderAdapter` SDK, OpenAPI 3.1 builder.
- `packages/db` (`@payorch/db`): PostgreSQL Prisma 6 schema, incremental SQL migrations (`0001_init`, `0002_phase02_providers_routing_reconciliation`), HKDF-SHA256 per-environment encryption, and deterministic sandbox seed fixtures.
- `apps/api` (`@payorch/api`): Modular NestJS 11 backend (Merchant & Super-Admin auth + TOTP MFA, RBAC, Audit, HKDF Credential Vault, Providers `mock`/`mock_secondary`/`paytm`, deterministic Routing Engine, Rate Limiting, Orders + State Machine, Reports, Billing, Reconciliation, Reliable SSRF-Safe Webhooks, Frozen PayIN API, Hosted Checkout, `/api/health`, `/api/ready`, `/api/metrics`).
- `apps/worker` (`@payorch/worker`): BullMQ + Redis worker (outbox, bounded jittered status polling, order expiry sweep, SSRF-safe webhook retry/DLQ, heartbeats).
- `apps/web` (`@payorch/web`): Next.js 15 App Router white-theme SaaS UI (27 routes covering Auth, Merchant Dashboard/Payments/Reports/Reconciliation/Providers/Developers/Billing/Team/Settings, Super-Admin Console, and Mobile Hosted Checkout).
- `docker/`, `docker-compose.yml`, `docker-compose.prod.yml`, `scripts/backup-db.sh`, `scripts/restore-db.sh`: Containerized deployment and encrypted backup/restore tooling.

## Documentation
- [docs/api-reference.md](docs/api-reference.md) & [docs/openapi.yaml](docs/openapi.yaml)
- [docs/deployment.md](docs/deployment.md)
- [docs/architecture.md](docs/architecture.md)
- [docs/provider-integration.md](docs/provider-integration.md)
- [docs/merchant-onboarding.md](docs/merchant-onboarding.md)
- [docs/webhooks.md](docs/webhooks.md)
- [docs/reconciliation.md](docs/reconciliation.md)
- [docs/decisions.md](docs/decisions.md)
- [docs/implementation-progress.md](docs/implementation-progress.md)

## Quick Start & Verification
```bash
cp .env.example .env
docker compose up -d
pnpm install
pnpm db:generate
pnpm db:migrate
pnpm db:seed
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```
