# FreeGateway.in — Paytm Security & Operations Runbook

## 1. Legacy Quarantine & Blocking Security Findings (`required files `)

The supplied legacy PHP scripts (folder `required files `, trailing space) remain quarantined outside git and deployment roots:

| Legacy Finding | Risk | FreeGateway Control |
| --- | --- | --- |
| Merchant passwords & OTPs in `proceed-otp.php` / `validate-otp.php` | Account takeover & credential theft | `assertNoForbiddenPaytmCredentials()` rejects `password`, `otp`, `loginotp`, `cookie`, `cookies`, `csrf`, `csrftoken`, `sessiontoken`, `xsrftoken` with `HTTP 400` |
| Raw `SESSION` and `XSRF-TOKEN` cookies echoed in responses | Session hijacking | Masked read APIs only (`PAYTM-************9876`); secrets never returned in API responses or logs |
| `.paytm_csrf_token.php` calls `access.rechpay.net` with TLS verification disabled | MITM & third-party supply-chain exposure | Helper quarantined; external integrations require strict TLS verification and hostname allowlisting |
| Fabricated `X-Forwarded-For` / `X-Real-Ip` headers to `dashboard.paytm.com` | Spoofing & ToS/policy violation | Only official Paytm Partner/Merchant APIs may be called |
| Shared key in local `../tokens.txt` | Flat trust boundary, no tenant isolation | HKDF-SHA256 per-environment (`SANDBOX` / `LIVE`) encrypted secret vault + tenant-scoped API tokens |
| Uncontrolled upstream payloads returned to callers | Data leakage & contract breakage | Strict normalization to allowed DTO fields; redacted evidence + SHA-256 hash |
| Hard-coded QR list page 1, size 100 in `get-qr-list.php` | Incomplete inventory / wrong payment mapping | Read-only QR inventory disabled until officially approved with pagination spec |

---

## 2. Credential Vault & Environment Isolation

- Implemented in `apps/api/src/vault/vault.module.ts` and `packages/db/src/crypto.ts`.
- **Per-environment derivation:** HKDF-SHA256 derives isolated keys for `SANDBOX` and `LIVE`; cross-environment decryption throws `Environment key boundary`.
- **Key rotation:** `POST /api/v1/providers/connections/:id/rotate-credentials` increments `credentialKeyVersion` and re-verifies before overwriting ciphertext.
- **Disconnect / revoke:** `DELETE /api/v1/providers/connections/:id` revokes vault secrets, sets `credentialsRevokedAt`, clears `isDefault`, sets `status = DISCONNECTED`, and preserves audit logs. Reconnecting requires fresh authorized credentials.

---

## 3. Access Control & Tenant Isolation

- **Merchant API (`/api/v1/*`):** `MerchantAuthGuard` + `PermissionsGuard` (`PROVIDERS_READ`, `PROVIDERS_MANAGE`, `ORDERS_READ`, `ORDERS_EXPORT`, `DASHBOARD_READ`).
- **Database scoping:** Every query scopes by `organizationId` (and `environment`). Composite FKs (`[organizationId, providerConnectionId]`) prevent cross-tenant links at the DB level.
- **Admin boundary:** Platform admins inspect audit logs and manage reconciliation cases without decrypting secrets into responses or marking orders paid.

---

## 4. Monitoring & Incident Response

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Liveness check (`brandName`, `environment`, `mockProviderEnabled`) |
| `GET /api/ready` | Readiness check (PostgreSQL + queue health) |
| `GET /api/metrics` | Prometheus metrics (`payorch_organizations_active`, `payorch_orders_total`, `payorch_reconciliation_open`, `payorch_webhooks_failed_total`, `payorch_webhooks_dlq_total`, `payorch_queue_healthy`) |
| `GET /api/docs/openapi.json` | Live OpenAPI 3.1 JSON for the frozen PayIN contract |

- **`BLOCKED` status on `paytm`:** Expected until official Paytm API docs & authorized credentials are provisioned. Never bypass with legacy scripts.
- **Open reconciliation issues:** Review via `GET /api/v1/admin/reconciliation/issues` and reverify only via approved provider status APIs.
- **Webhook DLQ growth:** Review `GET /api/v1/admin/webhooks/failed`, verify merchant HTTPS endpoint (SSRF guards block private IPs), then replay via `POST /api/v1/admin/webhooks/:id/replay`.
- **Suspected credential leak:** Call `DELETE /api/v1/providers/connections/:id`, rotate at Paytm, and inspect `GET /api/v1/organization/audit-logs`.

---

## 5. Pre-Production Checklist

- [ ] Official Paytm API docs & authorized credentials approved and stored in vault
- [ ] Outbound TLS verification enabled; only approved Paytm hostnames allowlisted
- [ ] No mock adapters enabled in production (`NODE_ENV=production` boot guard)
- [ ] `required files ` quarantined outside web root and excluded from git/Docker builds
- [ ] Secret scan clean across repo, fixtures, docs, and logs
- [ ] Full unit, integration, and backup/restore tests passing
- [ ] Explicit owner sign-off recorded before enabling `LIVE` traffic
