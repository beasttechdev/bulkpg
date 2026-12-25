# FreeGateway — Security & Operations Runbook

## 1. Legacy Reference Quarantine Findings

Static review of the supplied legacy PHP files (directory `required files `, trailing space) identified critical security blockers. These files are **excluded from deployment and git** and must never be placed inside an internet-facing web root.

| Legacy Finding | Risk | FreeGateway Control |
| --- | --- | --- |
| Merchant passwords and OTPs collected in login scripts | Credential compromise & account takeover | Adapter rejects any key matching `password`, `otp`, `loginotp`, `cookie`, `cookies`, `csrf`, `csrftoken`, `sessiontoken`, `xsrftoken` with `HTTP 400` |
| Raw session material & CSRF tokens echoed in JSON responses | Session hijacking | Masked read APIs only (`verifiedIdentityMasked`); secrets never returned in API responses or logs |
| External token helper disables TLS verification (`SSL_VERIFYPEER=false`, `SSL_VERIFYHOST=false`) | MITM & supply-chain exposure | Helper quarantined; production integrations require strict TLS verification and hostname allowlisting |
| Fabricated `X-Forwarded-For` / `X-Real-Ip` headers against private dashboard routes | Policy/ToS violation & spoofing | Only official, provider-approved API endpoints may be called |
| Shared secret read from local `../tokens.txt` | Flat trust boundary, no tenant isolation | HKDF-SHA256 per-environment (`SANDBOX` / `LIVE`) encrypted secret vault + tenant-scoped API tokens |
| Uncontrolled upstream payloads returned to callers | Data leakage & contract breakage | Strict normalization to allowed DTO fields; raw payloads stored only as redacted evidence + SHA-256 hash |
| Hard-coded QR list page 1, size 100 | Incomplete inventory / wrong payment mapping | Read-only QR inventory disabled unless officially approved with pagination contract |

---

## 2. Credential Vault & Environment Isolation

- Implemented in `apps/api/src/vault/vault.module.ts` and `packages/db/src/crypto.ts`.
- **Per-environment key derivation:** HKDF-SHA256 derives separate keys for `SANDBOX` and `LIVE`. Cross-environment decryption fails loudly (`Environment key boundary`).
- **Key rotation:** `POST /api/v1/providers/connections/:id/rotate-credentials` increments `credentialKeyVersion` and re-verifies before overwriting ciphertext.
- **Revocation on disconnect:** `DELETE /api/v1/providers/connections/:id` (or `PATCH .../lifecycle` with `{"action":"disconnect"}`) revokes vault secrets, sets `credentialsRevokedAt`, clears `isDefault`, sets `status = DISCONNECTED`, and preserves audit logs. Reconnecting requires supplying fresh authorized credentials.

---

## 3. Access Control & Tenant Isolation

- **Merchant API (`/api/v1/*`):** Enforces `MerchantAuthGuard` + `PermissionsGuard` (`PROVIDERS_READ`, `PROVIDERS_MANAGE`, `ORDERS_READ`, `ORDERS_EXPORT`, `DASHBOARD_READ`).
- **Database scoping:** Every query filters by `organizationId` (and `environment` where applicable). Composite foreign keys (`[organizationId, providerConnectionId]`) prevent cross-tenant linking at the DB layer.
- **Admin boundary:** Platform admins inspect audit logs and manage reconciliation workflows but cannot decrypt secrets into responses or mark orders paid without provider evidence.

---

## 4. Operational Readiness & Monitoring

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Liveness check (brand, environment, `mockProviderEnabled`) |
| `GET /api/ready` | Readiness check (PostgreSQL + queue health) |
| `GET /api/metrics` | Prometheus metrics (`payorch_organizations_active`, `payorch_orders_total`, `payorch_reconciliation_open`, `payorch_webhooks_failed_total`, `payorch_webhooks_dlq_total`, `payorch_queue_healthy`) |
| `GET /api/docs/openapi.json` | Live OpenAPI 3.1 JSON for the public PayIN contract |

### Incident Response Quick Guide
- **`BLOCKED` connection status:** Expected until official provider docs and authorized credentials are provisioned. Do not bypass with legacy scripts.
- **High `reconciliation_open` metric:** Inspect `GET /api/v1/admin/reconciliation/issues` filtered by category (`AMOUNT_MISMATCH`, `ACCOUNT_MISMATCH`, `LATE_SUCCESS`). Request reverification only through approved provider lookup APIs.
- **Webhook DLQ growth:** Inspect `GET /api/v1/admin/webhooks/failed`, confirm merchant endpoint TLS/reachability (SSRF rules reject private IPs), then replay via `POST /api/v1/admin/webhooks/:id/replay`.
- **Suspected credential exposure:** Immediately call `DELETE /api/v1/providers/connections/:id` (revokes vault entry), rotate the credential at the provider, and review `GET /api/v1/organization/audit-logs`.

---

## 5. Pre-Production Checklist

- [ ] Official provider API docs & sandbox credentials approved and stored securely
- [ ] Outbound TLS verification enabled; only approved provider hostnames allowlisted
- [ ] No mock adapters enabled in production (`NODE_ENV=production` boot guard enforced)
- [ ] `required files ` quarantined outside web root and excluded from git/Docker builds
- [ ] Secret scan clean across repo, fixtures, docs, and logs
- [ ] Full unit, integration, and backup/restore tests passing
- [ ] Explicit owner sign-off recorded before enabling `LIVE` traffic
