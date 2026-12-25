# Merchant Onboarding, Connection Lifecycle & Credential Vault (Phase 02)

## 1. Merchant Connection Center Workflow
Merchants manage authorized provider accounts in `/dashboard/providers` via `/api/v1/providers/*`:
1. Select environment (`SANDBOX` or `LIVE`) and target business unit / `merchantEntityRef` (multiple connections per tenant and environment are supported).
2. Review provider prerequisites and capability matrix from `GET /api/v1/providers/catalog`.
3. Submit only permitted provider configuration and authorized credentials (never third-party login passwords, OTPs, session cookies, or CSRF tokens).
4. Server runs `adapter.verifyConnection()` before activating, records `verifiedIdentityMasked`, `providerAccountRef`, and `lastVerifiedAt`, and stores credentials in `SecretVaultEntry`.
5. Choose default connection (`isDefault`) or configure priority for deterministic server-side routing.

## 2. Connection Lifecycle States
- `DRAFT` — Connection record initialized, not yet submitted for verification.
- `AWAITING_AUTHORIZATION` — Authorized config recorded, awaiting external provider approval/prerequisites (e.g., Paytm while official API docs/credentials are pending).
- `VERIFYING` — Active verification in flight.
- `ACTIVE` — Verified and eligible for deterministic routing (subject to health & catalog enablement).
- `ACTION_REQUIRED` — Configuration invalid or credentials need merchant remediation.
- `SUSPENDED` — Temporarily paused by merchant or admin; excluded from new routing.
- `DISCONNECTED` — Disconnected by merchant; vault credentials revoked (`credentialsRevokedAt` set), new orders blocked, existing orders remain inspectable with explicit `DISCONNECTED_PROVIDER` verification warning.
- `ERROR` — Upstream verification/runtime error.

Health status (`HEALTHY`, `DEGRADED`, `UNHEALTHY`, `BLOCKED`) and `lastCheckedAt` are tracked independently of lifecycle state so UI indicators never show misleading green states.

## 3. Credential Vault & Key Boundaries
Implemented in `apps/api/src/vault/vault.module.ts` and `packages/db/src/crypto.ts`:
- **Per-Environment Key Derivation:** Uses `HKDF-SHA256` with environment salt (`payorch-vault:SANDBOX` vs `payorch-vault:LIVE`) and key version info (`v1`, `v2`, ...) + AES-256-GCM authenticated encryption with AAD bound to `${environment}:v${keyVersion}`. A `SANDBOX` ciphertext cannot be decrypted in `LIVE` context.
- **Zero Secret Leakage:** Read APIs return only masked metadata (`verifiedIdentityMasked`, `credentialKeyVersion`, `credentialsRevoked`). Secrets never appear in client bundles, query strings, error responses, or audit payloads.
- **Audit Trail:** Every `storeSecret`, `readSecret`, `rotateCredentials`, and `revokeSecret` operation emits a redacted `AuditEvent` (`vault.secret_stored`, `vault.secret_accessed`, `vault.secret_rotated`, `vault.secret_revoked`).
- **Emergency Rotation:** Call `POST /api/v1/providers/connections/:id/rotate-credentials` (increments `credentialKeyVersion` and re-encrypts with a new derived key) or `PATCH /api/v1/providers/connections/:id/lifecycle` with `{"action":"disconnect"}` to immediately revoke vault access.

## 4. Deterministic Routing Engine (`apps/api/src/routing/routing.module.ts`)
For every new `POST /api/create-order`:
1. Tenant and environment are derived exclusively from the authenticated `user_token`.
2. Plan entitlement and monthly quota are checked.
3. Eligible connections are filtered (`status = ACTIVE`, `deletedAt = null`, `credentialsRevokedAt = null`, `healthStatus != UNHEALTHY/BLOCKED`, catalog globally enabled & supports environment, adapter supports `hostedCheckout`).
4. Selection prefers `isDefault = true`, then `RoutingPolicy.primaryConnectionId`, then deterministic `(priority ASC, createdAt ASC)`.
5. An immutable `RoutingDecision` row is persisted with `connectionVersion`, `reason`, and candidate snapshot. No silent cross-tenant routing or blind failover after a provider attempt has been created.
