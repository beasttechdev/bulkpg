# Reliable Signed Merchant Webhooks (Phase 02)

## 1. Backward-Compatible Body Contract (Frozen)
Outbound webhooks are sent via `POST` with `Content-Type: application/x-www-form-urlencoded` to the merchant's verified webhook endpoint (registered separately from `redirect_url`) using the exact 6 legacy form fields:
```text
status=SUCCESS&order_id=8787772321800&customer_mobile=9876543210&amount=1&remark1=testremark&remark2=testremark2
```
- All values come exclusively from authoritative stored `PaymentOrder` state.
- `status=SUCCESS` is emitted **only** on `VERIFIED_SUCCESS`.
- `status=FAILED` is emitted on `VERIFIED_FAILURE`.
- No authentication tokens or extra form fields are injected into the body.

## 2. Additive Signed HTTP Headers
| Header | Description |
| --- | --- |
| `X-Webhook-Event-Id` | Stable unique event ID (use for consumer-side idempotent deduplication). |
| `X-Webhook-Timestamp` | Unix epoch seconds when the request was signed. |
| `X-Webhook-Signature` | Lowercase hex `HMAC-SHA256(signingSecret, "${timestamp}.${rawFormBody}")`. |
| `X-Webhook-Signature-Version` | `v1` |

## 3. SSRF & Egress Hardening (`packages/contracts/src/ssrf.ts`)
Before every endpoint registration and every outbound HTTP delivery:
- Enforces HTTPS (`http://localhost` / `http://127.0.0.1` permitted ONLY in non-production `SANDBOX` when `ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX=true`).
- Blocks embedded URL credentials, `.internal`/`.local`/cloud-metadata hostnames, loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), and unique-local IPv6 (`fc00::/7`).
- Performs `dns.lookup(..., { all: true })` at delivery time to prevent DNS rebinding to private IPs.
- Sets `redirect: 'manual'` (blocking 3xx redirect-based SSRF), 5-second timeout (`AbortSignal.timeout(5000)`), and 512-byte redacted response snippet capture.

## 4. Reliability, Retries, Circuit Breaker & Replay
- **Transactional Outbox:** `OrderStateMachineService` writes `OutboxEvent` in the same PostgreSQL transaction as the verified order transition.
- **Unique Dedupe Key:** `WebhookDeliveryAttempt.dedupeKey = "${organizationId}:${eventId}:${webhookEndpointId}"`.
- **Bounded Exponential Backoff + Jitter:** Retries scheduled at `30s -> 2m -> 10m -> 30m` (+ jitter), after which `deadLetteredAt` is recorded.
- **Circuit Breaker:** Opens (`circuitState = OPEN`) after 5 consecutive failures for a 5-minute cooldown.
- **Merchant Controls (`/dashboard/developers`):**
  - Explicit sandbox test event (`POST /api/v1/webhooks/endpoints/:id/test`, tagged `isTestEvent: true`).
  - Secret rotation (`POST /api/v1/webhooks/endpoints/:id/rotate-secret`).
  - Enable/disable endpoint (`PATCH /api/v1/webhooks/endpoints/:id`).
  - Audited replay (`POST /api/v1/webhooks/deliveries/:id/replay`, requires `WEBHOOKS_MANAGE` permission; preserves original `eventId` with a fresh timestamp/signature).

## 5. PHP Receiver Verification Example (With Status-API Fallback)
```php
<?php
$rawBody   = file_get_contents('php://input');
$eventId   = $_SERVER['HTTP_X_WEBHOOK_EVENT_ID'] ?? '';
$timestamp = $_SERVER['HTTP_X_WEBHOOK_TIMESTAMP'] ?? '';
$signature = $_SERVER['HTTP_X_WEBHOOK_SIGNATURE'] ?? '';
$secret    = getenv('PAYORCH_WEBHOOK_SECRET');

// 1. Replay window check (300 seconds)
if (!ctype_digit($timestamp) || abs(time() - (int)$timestamp) > 300) {
    http_response_code(400);
    exit('Timestamp outside replay window');
}

// 2. Constant-time HMAC-SHA256 verification over "${timestamp}.${rawBody}"
$expected = hash_hmac('sha256', $timestamp . '.' . $rawBody, $secret);
if (!hash_equals($expected, $signature)) {
    // Independent fallback: query POST /api/check-order-status before trusting any state
    http_response_code(401);
    exit('Invalid webhook signature');
}

// 3. Consumer-side idempotent deduplication on $eventId (unique DB constraint)
// if (alreadyProcessedEvent($eventId)) { http_response_code(200); exit('Duplicate'); }

// 4. Read exact 6 legacy form fields
$status         = $_POST['status'] ?? '';
$orderId        = $_POST['order_id'] ?? '';
$customerMobile = $_POST['customer_mobile'] ?? '';
$amount         = $_POST['amount'] ?? '';
$remark1        = $_POST['remark1'] ?? '';
$remark2        = $_POST['remark2'] ?? '';

if ($status === 'SUCCESS') {
    // Fulfill order idempotently (keyed by $orderId)
}
http_response_code(200);
echo 'OK';
```
