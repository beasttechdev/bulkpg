# Handoff to Master Prompt 03/03 — Operations, Scale, SaaS Administration, Compliance & Release

Phase 03 MUST continue directly in this repository (`@payorch/*`) while keeping the PayIN compatibility API (`POST /api/create-order`, `POST /api/check-order-status`, 6-field form-encoded webhook) frozen and passing all Phase 01 & Phase 02 regression tests.

## 1. What Phase 02 Delivered
- Incremental PostgreSQL migration `0002_phase02_providers_routing_reconciliation` (on top of `0001_init`).
- HKDF-SHA256 per-environment Credential Vault (`SecretVaultEntry`, `VaultModule`) with key versioning, rotation, revocation, and secret-access audit logging.
- Extensible Provider SDK & Registry with 3 registered adapters:
  - `mock` (Sandbox primary mock with `amount_mismatch` & `account_mismatch` scenarios).
  - `mock_secondary` (Second independent sandbox adapter proving extensibility without modifying PayIN API).
  - `paytm` (Authorized Paytm adapter rejecting passwords/OTPs/cookies/CSRF tokens and surfacing honest `BLOCKED` prerequisites until official Paytm Partner/Merchant API docs & credentials are supplied).
- Merchant Connection Center (`/dashboard/providers`, `/api/v1/providers/*`) with 8-state lifecycle, multi-connection support per tenant/env/entity, default selection, health checks, rotation, suspend, disconnect, and reconnect.
- Deterministic Server-Controlled Routing Engine (`RoutingModule`) persisting immutable `RoutingDecision` rows.
- Reliable SSRF-Safe Webhook Engine (DNS/IP validation, redirect blocking, 5s timeout, latency/snippet capture, dedupe key, bounded backoff + jitter, circuit breaker, DLQ, test event, audited replay, PHP receiver docs).
- Bounded Jittered Status Polling & Reconciliation Control Center (`/dashboard/reconciliation`, `/admin/reconciliation`, `ReconciliationModule`) with throttled status refresh and capability-gated refunds (`501`).

## 2. Exact Blocked Live Prerequisites
- **Paytm Live/Sandbox External Calls:** `BLOCKED` pending:
  1. Official Paytm Partner/Merchant API documentation supplied by owner.
  2. Authorized merchant-scoped or delegated partner credentials (or merchant-hosted connector specification).
  3. Provider-approved sandbox test procedure and official callback signature specification.
- **Live Third-Party Settlements & Refunds:** `UNSUPPORTED` until an authorized provider adapter explicitly implements and enables `supportsSettlements` / `supportsRefunds`.

## 3. Priorities for Phase 03
1. **Production Observability & SRE:** Structured JSON logging with trace/correlation IDs, Prometheus/OpenTelemetry metrics, SLO dashboards, alerting rules, worker dead-letter ops tooling, and backup/restore runbooks.
2. **Distributed Rate Limiting & Abuse Controls:** Redis-backed per-tenant/per-key sliding-window rate limits enforcing `Plan.rateLimitPerMinute` across public PayIN endpoints, checkout tokens, and auth routes.
3. **KMS / Secret Manager Adapter:** Plug external cloud KMS/Secrets Manager behind `SecretVaultService` interface for production key custody and automated master key rotation.
4. **SaaS Billing & Admin Operations:** Self-serve plan upgrades/renewals, dunning/grace period automation, transactional email delivery (removing non-prod `dev*Token` fields), tenant data retention/export tooling, and compliance documentation/checklists.
5. **Load, Chaos & Release Readiness Verification:** Load testing, worker restart recovery testing, dependency security audit, containerization Dockerfiles (`api`, `worker`, `web`), and release checklist.
