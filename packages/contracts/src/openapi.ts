import { LEGACY_MESSAGES } from './payin';
import { WEBHOOK_HEADERS, WEBHOOK_SIGNATURE_VERSION } from './webhook';

export function buildOpenApiDocument(options: {
  baseUrl?: string;
  brandName?: string;
} = {}): Record<string, unknown> {
  const baseUrl = (options.baseUrl ?? 'https://gateway.example').replace(/\/$/, '');
  const brandName = options.brandName ?? 'PayOrch';

  return {
    openapi: '3.1.0',
    info: {
      title: `${brandName} PayIN Compatibility API`,
      version: '1.0.0',
      description:
        'Backward-compatible form-encoded PayIN orchestration API. Drop-in migration requires updating only the base URL and merchant API token (user_token). Technology-only payment orchestration; external providers process and settle directly into verified merchant accounts.',
    },
    servers: [
      {
        url: baseUrl,
        description: 'Configured platform base URL',
      },
    ],
    paths: {
      '/api/create-order': {
        post: {
          operationId: 'createOrder',
          summary: 'Create a hosted payment order',
          description:
            'Creates an idempotent payment order and returns an opaque hosted checkout link. Success means the order and checkout session were persisted; it never means payment succeeded.',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: [
                    'customer_mobile',
                    'user_token',
                    'amount',
                    'order_id',
                    'redirect_url',
                  ],
                  properties: {
                    customer_mobile: {
                      type: 'string',
                      pattern: '^[0-9]{10,15}$',
                      description: 'Customer phone digits as validated string (never integer arithmetic).',
                      example: '9876543210',
                    },
                    user_token: {
                      type: 'string',
                      description: 'Merchant server-side API token determining tenant and environment.',
                      example: 'tok_test_replace_with_your_token',
                    },
                    amount: {
                      type: 'string',
                      pattern: '^(?:0|[1-9][0-9]*)(?:\\.[0-9]{1,2})?$',
                      description: 'Positive INR decimal string with at most 2 decimal places.',
                      example: '1',
                    },
                    order_id: {
                      type: 'string',
                      pattern: '^[A-Za-z0-9_-]{1,64}$',
                      description: 'Merchant-defined unique order ID per tenant and environment.',
                      example: '8787772321800',
                    },
                    redirect_url: {
                      type: 'string',
                      format: 'uri',
                      description: 'Approved HTTPS merchant redirect URL.',
                      example: 'https://merchant.example/payment-return',
                    },
                    remark1: {
                      type: 'string',
                      maxLength: 255,
                      description: 'Opaque merchant metadata preserved verbatim.',
                      example: 'invoice-2026-01',
                    },
                    remark2: {
                      type: 'string',
                      maxLength: 255,
                      description: 'Opaque merchant metadata preserved verbatim.',
                      example: 'web-checkout',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Order created (or idempotent replay returned)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['status', 'message', 'result'],
                    properties: {
                      status: { type: 'boolean', const: true },
                      message: { type: 'string', example: LEGACY_MESSAGES.ORDER_CREATED },
                      result: {
                        type: 'object',
                        required: ['orderId', 'payment_url'],
                        properties: {
                          orderId: { type: 'string', example: '8787772321800' },
                          payment_url: {
                            type: 'string',
                            format: 'uri',
                            example: `${baseUrl}/payment/opaque-random-checkout-token`,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': {
              description: 'Validation error',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PayinErrorResponse' },
                },
              },
            },
            '401': {
              description: 'Invalid or revoked user_token',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PayinErrorResponse' },
                },
              },
            },
            '403': {
              description: 'Plan expired, suspended, or quota exceeded',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PayinErrorResponse' },
                  example: {
                    status: false,
                    message: LEGACY_MESSAGES.PLAN_EXPIRED,
                  },
                },
              },
            },
            '409': {
              description: 'Idempotency conflict (same order_id with different parameters)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PayinErrorResponse' },
                },
              },
            },
          },
          callbacks: {
            merchantPaymentWebhook: {
              '{$request.body#/webhook_endpoint_in_settings}': {
                post: {
                  summary: 'Outbound Merchant Webhook (configured in merchant settings)',
                  description:
                    'Form-encoded POST with exact legacy fields and additive HMAC-SHA256 verification headers.',
                  parameters: [
                    {
                      name: WEBHOOK_HEADERS.EVENT_ID,
                      in: 'header',
                      required: true,
                      schema: { type: 'string' },
                    },
                    {
                      name: WEBHOOK_HEADERS.TIMESTAMP,
                      in: 'header',
                      required: true,
                      schema: { type: 'string', description: 'Unix epoch seconds' },
                    },
                    {
                      name: WEBHOOK_HEADERS.SIGNATURE,
                      in: 'header',
                      required: true,
                      schema: {
                        type: 'string',
                        description: 'HMAC-SHA256 hex digest of `${timestamp}.${rawBody}`',
                      },
                    },
                    {
                      name: WEBHOOK_HEADERS.SIGNATURE_VERSION,
                      in: 'header',
                      required: true,
                      schema: { type: 'string', enum: [WEBHOOK_SIGNATURE_VERSION] },
                    },
                  ],
                  requestBody: {
                    required: true,
                    content: {
                      'application/x-www-form-urlencoded': {
                        schema: {
                          type: 'object',
                          required: [
                            'status',
                            'order_id',
                            'customer_mobile',
                            'amount',
                            'remark1',
                            'remark2',
                          ],
                          properties: {
                            status: { type: 'string', enum: ['SUCCESS', 'PENDING', 'FAILED'] },
                            order_id: { type: 'string', example: '8787772321800' },
                            customer_mobile: { type: 'string', example: '9876543210' },
                            amount: { type: 'string', example: '1' },
                            remark1: { type: 'string', example: 'invoice-2026-01' },
                            remark2: { type: 'string', example: 'web-checkout' },
                          },
                        },
                      },
                    },
                  },
                  responses: {
                    '200': { description: 'Merchant acknowledged webhook' },
                  },
                },
              },
            },
          },
        },
      },
      '/api/check-order-status': {
        post: {
          operationId: 'checkOrderStatus',
          summary: 'Check authoritative payment order status',
          description:
            'Returns authoritative payment state for the merchant order. Remains available even if the merchant subscription plan expires. Timestamps are returned in Asia/Kolkata (IST) format YYYY-MM-DD HH:mm:ss.',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: ['user_token', 'order_id'],
                  properties: {
                    user_token: {
                      type: 'string',
                      example: 'tok_test_replace_with_your_token',
                    },
                    order_id: {
                      type: 'string',
                      example: '8787772321800',
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Order status returned',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['status', 'message', 'result'],
                    properties: {
                      status: { type: 'boolean', const: true },
                      message: { type: 'string', example: LEGACY_MESSAGES.TXN_SUCCESS },
                      result: {
                        type: 'object',
                        required: ['txnStatus', 'orderId', 'amount', 'date'],
                        properties: {
                          txnStatus: { type: 'string', enum: ['SUCCESS', 'PENDING', 'FAILED'] },
                          orderId: { type: 'string', example: '8787772321800' },
                          amount: { type: 'string', example: '1' },
                          date: {
                            type: 'string',
                            description: 'IST (Asia/Kolkata) timestamp YYYY-MM-DD HH:mm:ss',
                            example: '2024-01-12 13:22:08',
                          },
                          utr: {
                            type: 'string',
                            description:
                              'Included ONLY for verified SUCCESS transactions when supplied by the provider.',
                            example: '454525454245',
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            '401': {
              description: 'Invalid or revoked user_token',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PayinErrorResponse' },
                },
              },
            },
            '404': {
              description: 'Order not found for tenant and environment',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PayinErrorResponse' },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        PayinErrorResponse: {
          type: 'object',
          required: ['status', 'message'],
          properties: {
            status: { type: 'boolean', const: false },
            message: { type: 'string', example: LEGACY_MESSAGES.PLAN_EXPIRED },
          },
        },
      },
    },
  };
}
