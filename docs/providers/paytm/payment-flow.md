# FreeGateway.in — Paytm Payment Flow, Status Normalization & Reconciliation

## 1. End-to-End Flow

```mermaid
sequenceDiagram
    participant M as Merchant Server
    participant G as FreeGateway API
    participant R as Routing & PaytmProviderAdapter
    participant P as Approved Paytm API
    participant D as PostgreSQL
    participant W as Worker Queue

    M->>G: POST /api/create-order (form-urlencoded)
    G->>D: Check idempotency (org, env, order_id)
    G->>R: selectRoute(org, env) -> ACTIVE connection
    R->>P: initializeCheckout() [currently BLOCKED for paytm]
    P-->>R: providerOrderRef / checkoutRef
    G->>D: Persist Order + RoutingDecision + ProviderAttempt + OutboxEvent
    G-->>M: { status: true, result: { orderId, payment_url } }

    Note over P,G: Async verification (when approved)
    P->>G: POST /api/provider-callbacks/paytm/:connectionId
    G->>R: verifyAndNormalizeEvent(ctx, rawBody, headers)
    G->>D: OrderStateMachineService.applyTransition() (FOR UPDATE lock)
    W->>D: Poll pending orders (bounded jittered backoff)
    W->>M: Signed outbound webhook (6-field form + HMAC-SHA256 headers)
```

---

## 2. Canonical Status Mapping

Internal statuses in `PaymentOrder.internalStatus` (`apps/api/src/orders/order-state-machine.service.ts`) map to the frozen external `txnStatus` via `mapInternalStatusToLegacyTxnStatus()`:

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

> A legacy outer envelope `status: "SUCCESS"` is **never** accepted as settled payment evidence.

---

## 3. Verification Invariants Before `VERIFIED_SUCCESS`

Executed inside a PostgreSQL transaction with `SELECT ... FOR UPDATE`:

1. **Tenant ownership** — row locked strictly by `id` AND `organizationId`.
2. **Exact amount match** — `expectedAmountPaise === order.amountPaise` (`BigInt`; mismatch → `AMOUNT_MISMATCH` reconciliation issue + `REVIEW_REQUIRED`).
3. **Exact currency match** — case-insensitive equality against `order.currency` (mismatch → `CURRENCY_MISMATCH`).
4. **Provider account match** — when both `expectedProviderAccountRef` and `receivedProviderAccountRef` exist, they must match (mismatch → `ACCOUNT_MISMATCH`).
5. **Immutable evidence** — every transition writes a `PaymentEvent` row with `rawEvidenceHash` (SHA-256) and redacted JSON payload.
6. **Terminal state protection** — `VERIFIED_SUCCESS` is never overwritten by later `VERIFIED_FAILURE`, `CANCELED`, `EXPIRED`, or timeout; conflicts open `CONFLICTING_OR_LATE_EVENT`.
7. **Late success handling** — `VERIFIED_SUCCESS` after `EXPIRED`/`CANCELED`/`VERIFIED_FAILURE` moves to `REVIEW_REQUIRED` and opens a `LATE_SUCCESS` or `CONFLICTING_OR_LATE_EVENT` issue.
8. **Database uniqueness** — `PaymentOrder` enforces `@@unique([organizationId, environment, merchantOrderId])`; `ProviderAttempt` enforces `@@unique([providerCode, providerOrderRef])`.

---

## 4. Outgoing Merchant Webhooks

Queued via `OutboxEvent` **only** on authoritative transitions to `VERIFIED_SUCCESS` or `VERIFIED_FAILURE`:

- **Content-Type:** `application/x-www-form-urlencoded`
- **Fields:** `status`, `order_id`, `customer_mobile`, `amount`, `remark1`, `remark2`
- **Headers:** `X-Webhook-Event-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature` (hex `HMAC-SHA256(secret, "${timestamp}.${rawBody}")`), `X-Webhook-Signature-Version: v1`
- **Safety:** SSRF guards (`packages/contracts/src/ssrf.ts`), bounded timeouts, retry backoff, and DLQ replay.
- **Separation:** Incoming Paytm callbacks (`POST /api/provider-callbacks/paytm/:connectionId`) are strictly separate from outgoing merchant webhooks.

---

## 5. Reconciliation Workflow

- **Merchant API:** `GET /api/v1/reconciliation/issues`, `POST /api/v1/reconciliation/issues/:id/notes`, `POST /api/v1/reconciliation/issues/:id/reverify`
- **Admin API:** `GET /api/v1/admin/reconciliation/issues`, `PATCH /api/v1/admin/reconciliation/issues/:id`, `POST /api/v1/admin/reconciliation/issues/:id/notes`
- **Guardrail:** Support and Super-Admin roles can assign and annotate cases, never edit financial evidence or manually mark orders paid.
- **Categories:** `PENDING_TOO_LONG`, `UNKNOWN_ATTEMPT`, `AMOUNT_MISMATCH`, `CURRENCY_MISMATCH`, `ACCOUNT_MISMATCH`, `DUPLICATE_EVIDENCE`, `LATE_SUCCESS`, `DISPUTED_OBSERVATION`, `MISSING_REPORT`, `DISCONNECTED_PROVIDER`, `CONFLICTING_OR_LATE_EVENT`.
