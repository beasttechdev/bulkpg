# Deployment, Operations & Backup/Restore Runbook

## 1. Architecture & Container Topology
Production deployment runs via [docker-compose.prod.yml](file:///Users/muzammil/Desktop/BulkSMSPG/docker-compose.prod.yml) using multi-stage Alpine Dockerfiles in `docker/`:
- `api` (`docker/api.Dockerfile`, port `4000`): Modular NestJS API (`NODE_ENV=production`, `ALLOW_MOCK_PROVIDER=false`, non-root `payorch` user).
- `worker` (`docker/worker.Dockerfile`): BullMQ Redis worker (bounded concurrency, outbox/retry/expiry/jittered polling sweeps).
- `web` (`docker/web.Dockerfile`, port `3000`): Next.js 15 SaaS UI & Hosted Checkout.
- `postgres` (`postgres:16-alpine`): Authoritative relational database with tenant-inclusive indexes.
- `redis` (`redis:7-alpine`, `--appendonly yes --maxmemory-policy noeviction`): BullMQ queues & sliding-window rate limiting.

`.dockerignore` strictly excludes `.env`, `*.zip`, `reference/`, and `required files /` so no legacy reference files or local secrets can enter container images.

## 2. Required Production Environment Variables
Generate cryptographically random secrets (never reuse dev values; `apps/api/src/config/env.ts` aborts production startup if default secrets, matching session secrets, missing `REDIS_URL`, or `ALLOW_MOCK_PROVIDER=true` are detected):
- `NODE_ENV=production`
- `ALLOW_MOCK_PROVIDER=false`
- `QUEUE_DRIVER=redis`
- `APP_BRAND_NAME`, `APP_BASE_URL` (HTTPS public base URL)
- `DATABASE_URL` (PostgreSQL 16 with TLS)
- `REDIS_URL` (Redis 7 with auth/TLS)
- `SESSION_SECRET` (32+ random bytes, distinct from admin secret)
- `ADMIN_SESSION_SECRET` (32+ random bytes, distinct from merchant secret)
- `ENCRYPTION_KEY` (64 hex chars / 32 bytes; used for HKDF-SHA256 per-environment vault key derivation)
- `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_APP_BASE_URL`, `NEXT_PUBLIC_APP_BRAND_NAME`

## 3. Deployment Steps
```bash
# 1. Run database migrations first (non-destructive, additive SQL)
DATABASE_URL="$PROD_DATABASE_URL" pnpm db:migrate

# 2. Build & start production services behind TLS reverse proxy (Nginx/Caddy/ALB)
docker compose -f docker-compose.prod.yml up -d --build

# 3. Verify health, readiness, and metrics
curl -fsS https://gateway.example/api/health
curl -fsS https://gateway.example/api/ready
curl -fsS https://gateway.example/api/metrics
```
> **Note:** Restrict `/api/metrics` at your reverse proxy / VPC ingress to your internal Prometheus scraper.

## 4. Monitoring, Health Checks & Rollback
- **Liveness:** `GET /api/health` (returns service status, `NODE_ENV`, and `mockProviderEnabled: false`).
- **Readiness:** `GET /api/ready` (verifies PostgreSQL `SELECT 1` and Redis `PING`; returns HTTP `503` if degraded).
- **Metrics:** `GET /api/metrics` (Prometheus text exposition: active orgs, orders by status, open reconciliation issues, failed/DLQ webhooks, queue health; zero PII/secrets).
- **Request Tracing:** Every response includes `X-Request-Id`; unhandled errors are intercepted by `SafeGlobalExceptionFilter` so stack traces/SQL errors never leak.

## 5. Encrypted Backups, Restore & Rollback Procedure
```bash
# Encrypted backup (pg_dump -> gzip -> OpenSSL AES-256-CBC PBKDF2 200k iters + SHA-256 manifest, chmod 600)
DATABASE_URL="$PROD_DATABASE_URL" BACKUP_PASSPHRASE="$BACKUP_PASSPHRASE" \
  ./scripts/backup-db.sh /var/backups/payorch

# Verified restore / rollback (validates SHA-256 before decrypting and restoring)
TARGET_DATABASE_URL="$TARGET_DB_URL" BACKUP_PASSPHRASE="$BACKUP_PASSPHRASE" \
  ./scripts/restore-db.sh /var/backups/payorch/payorch-<timestamp>.sql.gz.enc --confirm-restore
```
Automated restore verification is tested locally via `pnpm test:backup-restore` (`scripts/test-backup-restore.mjs`).

## 6. Readiness Separation
- **Sandbox Readiness:** **READY** — All migrations (`0001_init`, `0002_phase02`), deterministic fixtures, PayIN API contract, hosted checkout, `mock` & `mock_secondary` adapters, signed SSRF-safe webhooks + worker retry recovery, reconciliation, encrypted backup/restore, and full UI build are verified.
- **Production / Live Readiness:** **BLOCKED (Provider & Governance Gates)** — Requires:
  1. Official authorized payment provider specification & credentials (e.g., Paytm Partner/Merchant API docs & approved test procedure).
  2. External cloud KMS/Secrets Manager & transactional email provider integration.
  3. Security penetration test, legal/compliance sign-off, and explicit owner approval before enabling any live tenant (`liveApproved: true`).
