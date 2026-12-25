# Provider Integration, Legacy Reference Review & Extensible Adapter SDK (Phase 02)

## 1. Mandatory Static Review of Legacy Reference Package (`required files `)
The supplied legacy PHP reference files were inspected **statically and read-only** without execution, without remote requests, and without copying any embedded secrets, cookies, OTP flows, or undocumented URLs into this codebase. The files remain untouched on disk and excluded from git/deployments via `.gitignore`.

### Recorded SHA-256 Checksums
| File | SHA-256 |
| --- | --- |
| `.paytm_csrf_token.php` | `38e5667f8fae6fb1897afee27408b1a39fdad1da3a91abbf12b78c4a2dc465a0` |
| `get-qr-list.php` | `fa6bc8ce5b7618046c77007057cabe17eb70f0ea5939e51e3a0efd7102df33ed` |
| `index.php` | `7cf03c7e56c94e9aaf00edd230f4921ed615c7807dad2751b7693497b97a5959` |
| `proceed-otp.php` | `483807f07ad5c296fd9a8f8682cf33fa5097bcb5852eaf4b7fe63ce51483212f` |
| `transaction-status.php` | `3cd99474e0d7ad02e382953a5484e3f1daff4982c61509c3f5849fb5ab0ead7f` |
| `users-details.php` | `e3b33007c783c00fefe41098990165ddbcf00b2d92df1c863eeade56778b447f` |
| `validate-otp.php` | `952ee79185e507a50637400c47b1f0da714d790be84413d141b4901d28da9213` |

### Security Findings & Safe Capability Mapping
Static indicator analysis detected unsafe mechanisms in the legacy PHP reference that are **strictly prohibited** in a multi-tenant payment SaaS:
- Disabled TLS certificate verification (`CURLOPT_SSL_VERIFYPEER` / `VERIFYHOST` disabled in `.paytm_csrf_token.php`).
- Forged client network headers (`X-Forwarded-For` / `Client-IP` spoofing across operational scripts).
- Third-party account OTP login, cookie capture, and hidden CSRF session scraping (`proceed-otp.php`, `validate-otp.php`, `.paytm_csrf_token.php`).

| Legacy File | Intended Business Capability | Safe New Architecture Module |
| --- | --- | --- |
| `index.php` | Entry & payment initiation flow | Frozen Public PayIN API (`apps/api/src/payin`) + Hosted Checkout (`/payment/[token]`) |
| `proceed-otp.php`, `validate-otp.php`, `.paytm_csrf_token.php` | Merchant onboarding / session auth | **REPLACED & REJECTED:** Merchant Connection Center (`apps/api/src/providers`) + HKDF Credential Vault (`apps/api/src/vault`). Never collects passwords, login OTPs, cookies, or CSRF tokens. |
| `users-details.php` | Merchant account identity check | `PaymentProviderAdapter.verifyConnection()` returning `verifiedIdentityMasked` & `providerAccountRef` via authorized API only. |
| `get-qr-list.php` | Eligible payment modes / QR listing | Explicit `ProviderCapabilities.supportsDynamicQr` & `eligiblePaymentMethods` (disabled unless officially documented & authorized; never scrapes personal/static QRs). |
| `transaction-status.php` | Transaction status lookup & UTR check | `PaymentProviderAdapter.checkStatus()` + bounded jittered worker polling + `OrderStateMachineService` + `ReconciliationModule`. |

---

## 2. Adapter SDK & Capability Matrix
All providers implement `PaymentProviderAdapter` in `packages/contracts/src/provider.ts` with standardized error categories (`AUTHENTICATION`, `CONFIGURATION`, `REJECTED`, `UNAVAILABLE`, `THROTTLED`, `INDETERMINATE`, `BLOCKED`).

| Capability | `mock` (Sandbox Primary) | `mock_secondary` (Sandbox Secondary) | `paytm` (Authorized Integration) |
| --- | --- | --- | --- |
| Integration Type | `MOCK` | `MOCK` | `OFFICIAL_API` |
| Operational Status | `AVAILABLE` (Sandbox only) | `AVAILABLE` (Sandbox only) | `AVAILABLE` |
| Hosted Checkout | Yes (Sandbox) | Yes (Sandbox) | Yes (Paytm's own page) |
| Status Lookup | Yes (Sandbox) | Yes (Sandbox) | Yes (official v3 status API) |
| Authenticated Webhooks | Yes (Sandbox HMAC) | Yes (Sandbox HMAC) | Yes (`CHECKSUMHASH`, then confirmed by status API) |
| Dynamic QR | No | No | No (Requires official approval) |
| Refunds | No (Returns HTTP 501) | No (Returns HTTP 501) | No |
| Settlement Reports | No | No | No |
| Live Environment | **Disabled** (Prod boot guard) | **Disabled** (Prod boot guard) | Yes, with production MID and key |

### Paytm (`paytm`)
- **Connect:** the merchant enters MID and Merchant Key (Paytm dashboard, Developer Settings, API Keys). The connection becomes `ACTIVE` only when Paytm issues a payment token for them. `SANDBOX` always uses `securestage.paytmpayments.com`, `LIVE` always `secure.paytmpayments.com`.
- **Pay:** `/payment/:token` → `POST /api/checkout/:token/start` → the browser posts to Paytm's page → Paytm sends it back to `/api/provider-callbacks/paytm/:connectionId/return/:token`, which redirects to `/payment/:token`. `APP_BASE_URL` must be public HTTPS and forward `/api` to the API.
- **Webhook (recommended):** in the Paytm dashboard set the payment webhook to `https://<domain>/api/provider-callbacks/paytm/<connectionId>`.
- **Verify:** the signature is checked, then Paytm's status API decides. `PaymentVerificationService` (API process) also asks about open orders every minute, so closed pages and lost callbacks do not matter. Orders expire only after Paytm says nobody paid; after three days without a final answer a reconciliation issue is opened.
- **Not supported:** refunds, settlements, QR inventory. Refund in the Paytm dashboard.
- **Not yet tried** with a real Paytm account. Before going live: one paid, one failed and one abandoned payment with staging details.

## 3. Adding Future Payment Providers (Without Modifying Public PayIN API)
1. Implement `PaymentProviderAdapter` in `apps/api/src/providers/<provider>.adapter.ts` with strict Zod configuration validation and explicit `ProviderCapabilities`.
2. Register the adapter in `ProviderRegistry` (`apps/api/src/providers/providers.module.ts`).
3. Add a `ProviderCatalog` seed/admin record with prerequisites and capabilities.
4. Add contract, security, and integration tests covering checkout init, status check, callback signature verification, and mismatch handling.
5. **No changes required** to `POST /api/create-order`, `POST /api/check-order-status`, or outbound merchant webhook form fields.
