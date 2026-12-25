# PayIN Compatibility API Reference

Frozen backward-compatible contract (`application/x-www-form-urlencoded`). Drop-in migration from legacy integrations requires updating only `APP_BASE_URL` and `user_token`. Full machine-readable specification: `docs/openapi.yaml` and `GET /api/docs/openapi.json`.

---

## 1. Create Payment Order — `POST /api/create-order`
- **Content-Type:** `application/x-www-form-urlencoded` (16 KB max; duplicate keys rejected).
- **Fields:** `customer_mobile` (10–15 digits string), `user_token`, `amount` (positive INR decimal string, max 2 decimal places), `order_id` (`^[A-Za-z0-9_-]{1,64}$`), `redirect_url` (approved HTTPS URL), `remark1` (optional, max 255), `remark2` (optional, max 255).
- **Idempotency:** Scoped to `(tenant, environment, order_id)`. Identical canonical fields return the original `payment_url`; modified fields return HTTP `409` `{"status": false, "message": "Order ID already exists with different parameters"}`.

### cURL Example
```bash
curl -X POST "https://gateway.example/api/create-order" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "customer_mobile=9876543210" \
  --data-urlencode "user_token=tok_test_replace_with_your_token" \
  --data-urlencode "amount=1" \
  --data-urlencode "order_id=8787772321800" \
  --data-urlencode "redirect_url=https://merchant.example/return" \
  --data-urlencode "remark1=inv-001" \
  --data-urlencode "remark2=web"
```

### PHP Example
```php
<?php
$ch = curl_init("https://gateway.example/api/create-order");
curl_setopt_array($ch, [
    CURLOPT_POST           => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT        => 15,
    CURLOPT_POSTFIELDS     => http_build_query([
        'customer_mobile' => '9876543210',
        'user_token'      => 'tok_test_replace_with_your_token',
        'amount'          => '1',
        'order_id'        => '8787772321800',
        'redirect_url'    => 'https://merchant.example/return',
        'remark1'         => 'inv-001',
        'remark2'         => 'web',
    ]),
]);
$res = json_decode(curl_exec($ch), true);
```

### Responses
```json
{
  "status": true,
  "message": "Order Created Successfully",
  "result": {
    "orderId": "8787772321800",
    "payment_url": "https://gateway.example/payment/opaque-random-checkout-token"
  }
}
```
Plan expired (`HTTP 403`):
```json
{
  "status": false,
  "message": "Your Plan Expired Please Renew"
}
```

---

## 2. Check Order Status — `POST /api/check-order-status`
Remains accessible for existing orders even if a subscription plan expires.
- **Fields:** `user_token`, `order_id`.

### cURL Example
```bash
curl -X POST "https://gateway.example/api/check-order-status" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "user_token=tok_test_replace_with_your_token" \
  --data-urlencode "order_id=8787772321800"
```

### Verified Success Response (`date` in IST `Asia/Kolkata`, `amount` trailing zeros stripped, `utr` only when verified)
```json
{
  "status": true,
  "message": "Transaction Successfully",
  "result": {
    "txnStatus": "SUCCESS",
    "orderId": "8787772321800",
    "amount": "1",
    "date": "2024-01-12 13:22:08",
    "utr": "454525454245"
  }
}
```
Pending omits `utr` (`"txnStatus": "PENDING"`); final failure returns `"txnStatus": "FAILED"` and omits `utr`.

---

## 3. Outbound Signed Merchant Webhook
- **Body (`application/x-www-form-urlencoded`):** `status`, `order_id`, `customer_mobile`, `amount`, `remark1`, `remark2`.
- **Headers:** `X-Webhook-Event-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature` (`HMAC-SHA256(secret, "${timestamp}.${rawBody}")`), `X-Webhook-Signature-Version: v1`.
- Never treat a browser redirect to `redirect_url` as confirmation of payment; verify either the HMAC webhook signature + event ID deduplication or call `POST /api/check-order-status` server-side.
