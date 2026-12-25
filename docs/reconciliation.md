# Transaction Control Center & Reconciliation (Phase 02)

## 1. Reconciliation Issue Categories
`OrderStateMachineService`, `OrdersService`, and `apps/worker` open immutable `ReconciliationIssue` cases for any anomaly instead of silently overwriting verified state or manufacturing `SUCCESS`:

| Category | Trigger | Public `txnStatus` Behavior |
| --- | --- | --- |
| `AMOUNT_MISMATCH` | Provider success event amount != expected `PaymentOrder.amountPaise` | Held at `PENDING` (`REVIEW_REQUIRED`) |
| `CURRENCY_MISMATCH` | Provider success event currency != `INR` | Held at `PENDING` (`REVIEW_REQUIRED`) |
| `ACCOUNT_MISMATCH` | Provider event `providerAccountRef` != expected connection account | Held at `PENDING` (`REVIEW_REQUIRED`) |
| `LATE_SUCCESS` | Verified provider success arrives after `EXPIRED` or `CANCELED` | Held at `PENDING` (`REVIEW_REQUIRED`) |
| `CONFLICTING_OR_LATE_EVENT` | Conflicting failure after `VERIFIED_SUCCESS` or success after `VERIFIED_FAILURE` | Protects `VERIFIED_SUCCESS`; flags review |
| `PENDING_TOO_LONG` | Order remained pending past bounded polling budget (6 polls) | Remains `PENDING` until resolved/expired |
| `DISCONNECTED_PROVIDER` | Status verification attempted while provider connection is disconnected/revoked | Verification visibly flagged as blocked |

## 2. Bounded Jittered Status Polling (`apps/worker/src/processors.ts`)
- Active orders (`CHECKOUT_READY` / `PENDING`) are scheduled with `nextPollAt` and polled using bounded exponential backoff + random jitter: `60s -> 180s -> 300s -> 600s -> 1200s -> 1800s` (max 6 attempts).
- Polling stops immediately when an order reaches a terminal state (`VERIFIED_SUCCESS`, `VERIFIED_FAILURE`, `EXPIRED`, `CANCELED`).
- If still unresolved after 6 polls, `nextPollAt` is cleared and a `PENDING_TOO_LONG` `ReconciliationIssue` is created for review.

## 3. Manual Review & Immutability Controls
- **Merchant Console (`/dashboard/reconciliation`):** Merchants can inspect issues, append investigation notes (`ReconciliationNote`), and trigger throttled authorized re-verification (`POST /api/v1/reconciliation/issues/:id/reverify` / `POST /api/v1/orders/:id/refresh-status`). No UI or API action allows manually marking an order paid or editing a UTR.
- **Super-Admin Console (`/admin/reconciliation`):** Support staff can assign cases, move case workflow status (`OPEN -> INVESTIGATING -> RESOLVED`), and add support annotations. Support cannot alter financial evidence (`PaymentEvent`, `OrderStateTransition`, `verifiedUtr`, or `PaymentOrder.internalStatus`).

## 4. Settlements & Refunds Capability Gating
- **Settlements:** Read-only provider settlement tracking is gated behind `ProviderCapabilities.supportsSettlements` (currently `false` for all Phase 02 adapters). There is no platform funds ledger or settlement wallet.
- **Refunds:** `POST /api/v1/orders/:id/refund` checks `adapter.capabilities.supportsRefunds` and cleanly returns HTTP `501 Not Implemented` (`supported: false`) when unsupported.
