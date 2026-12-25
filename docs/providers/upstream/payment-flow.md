# FreeGateway — Payment Flow, Status Normalization & Reconciliation

## 1. End-to-End Flow

```mermaid
sequenceDiagram
    participant M as Merchant Server
    participant G as FreeGateway API
    participant R as Routing & Adapter
    participant P as Approved Provider
    participant D as PostgreSQL
    participant W as Worker Queue

    M->>G: POST /api/create-order (form-urlencoded)
    G->>D: Check idempotency (org, env, order_id)
    G->>R: selectRoute(org, env) -> ACTIVE connection
    R->>P: initializeCheckout() [only if supportsCheckout=true]
    P-->>R: providerOrderRef / checkoutRef
    G->>D: Persist Order + RoutingDecision + ProviderAttempt + OutboxEvent
    G-->>M: { status: true, result: { orderId, payment_url } }

    Note over P,G: Async verification (when approved)
    P->>G: POST /api/provider-callbacks/:providerCode/:connectionId
    G->>R: verifyAndNormalizeEvent(ctx, rawBody, headers)
    G->>D: OrderStateMachineService.applyTransition() (FOR UPDATE lock)
    W->>D: Poll pending orders (bounded jittered backoff)
    W->>M: Signed outbound webhook (6-field form + HMAC-SHA256 headers)
```

---

## 2. Canonical Status Mapping

Internal statuses in `PaymentOrder.internalStatus` (`OrderStateMachineService`) map to the frozen external `txnStatus` values via `mapInternalStatusToLegacyTxnStatus()`:

| Internal Status | External `txnStatus` | Meaning |
| --- | --- | --- |
| `CREATED` | `PENDING` | Order persisted locally; provider init not yet finalized |
| `CHECKOUT_READY` | `PENDING` | Hosted checkout token issued; awaiting customer payment |
| `PENDING` | `PENDING` | Payment attempt submitted or awaiting provider confirmation |
| `VERIFIED_SUCCESS` | `SUCCESS` | Final success verified with exact amount, currency, account, and order ref |
| `VERIFIED_FAILURE` | `FAILED` | Provider-confirmed final failure (never from a timeout/network error) |
| `EXPIRED` | `FAILED` | Checkout TTL elapsed without verified payment |
| `CANCELED` | `FAILED` | Canceled prior to verified success |
| `REVIEW_REQUIRED` | `PENDING` | Mismatch, late success, or conflicting event held for human reconciliation |

> **Critical Rule:** A legacy outer envelope `status: "SUCCESS"` is **never** accepted as proof of settled payment.

---

## 3. Verification Invariants Before `VERIFIED_SUCCESS`

Implemented inside `apps/api/src/orders/order-state-machine.service.ts` inside a PostgreSQL transaction with `SELECT ... FOR UPDATE`:

1. **Tenant ownership** — row locked strictly by `id` AND `organizationId`.
2. **Exact amount match** — `expectedAmountPaise === order.amountPaise` (`BigInt` comparison; mismatch creates `AMOUNT_MISMATCH` reconciliation issue and holds order at `REVIEW_REQUIRED`).
3. **Exact currency match** — case-insensitive equality against `order.currency` (mismatch creates `CURRENCY_MISMATCH`).
4. **Provider account match** — when `expectedProviderAccountRef` and `receivedProviderAccountRef` are both present, they must match (mismatch creates `ACCOUNT_MISMATCH`).
5. **Immutable evidence** — every transition records a `PaymentEvent` row with `rawEvidenceHash` (SHA-256) and redacted JSON payload.
6. **Terminal state protection** — `VERIFIED_SUCCESS` is never overwritten by a later `VERIFIED_FAILURE`, `CANCELED`, `EXPIRED`, or timeout; conflicts open a `CONFLICTING_OR_LATE_EVENT` reconciliation issue.
7. **Late success handling** — `VERIFIED_SUCCESS` arriving after `EXPIRED`/`CANCELED`/`VERIFIED_FAILURE` moves the order to `REVIEW_REQUIRED` and opens a `LATE_SUCCESS` or `CONFLICTING_OR_LATE_EVENT` issue.
8. **Database uniqueness** — `PaymentOrder` enforces `@@unique([organizationId, environment, merchantOrderId])`; `ProviderAttempt` enforces `@@unique([providerCode, providerOrderRef])`.

---

## 4. Outgoing Merchant Webhooks

Outgoing signed webhooks are queued via `OutboxEvent` **only** when the authoritative state transitions to `VERIFIED_SUCCESS` or `VERIFIED_FAILURE`:

- **Content-Type:** `application/x-www-form-urlencoded`
- **Fields:** `status`, `order_id`, `customer_mobile`, `amount`, `remark1`, `remark2`
- **Headers:**
  - `X-Webhook-Event-Id` — deduplication ID
  - `X-Webhook-Timestamp` — Unix epoch seconds
  - `X-Webhook-Signature` — hex `HMAC-SHA256(secret, "${timestamp}.${rawBody}")`
  - `X-Webhook-Signature-Version: v1`
- **Safety:** Outgoing delivery uses SSRF guards (`packages/contracts/src/ssrf.ts`), bounded timeouts, retry backoff, and dead-letter queue (DLQ) replay controls.
- **Separation:** Incoming provider callbacks (`POST /api/provider-callbacks/:providerCode/:connectionId`) are strictly separated from outgoing merchant webhooks.

---

## 5. Reconciliation Workflow

- **Merchant API:** `GET /api/v1/reconciliation/issues`, `POST /api/v1/reconciliation/issues/:id/notes`, `POST /api/v1/reconciliation/issues/:id/reverify`
- **Admin API:** `GET /api/v1/admin/reconciliation/issues`, `PATCH /api/v1/admin/reconciliation/issues/:id`, `POST /api/v1/admin/reconciliation/issues/:id/notes`
- **Guardrail:** Support and Super-Admin roles can assign and annotate cases, but can **never** edit financial evidence or manually mark an order as paid.
- **Categories:** `PENDING_TOO_LONG`, `UNKNOWN_ATTEMPT`, `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `ACCOUNT_MISMATCH`, `DUPLICATE_EVIDENCE`, `LATE_SUCCESS`, `DISPUTED_OBSERVATION`, `MISSING_REPORT`, `DISCONNECTED_PROVIDER`, `CONFLICTING_OR_LATE_EVENT`.
