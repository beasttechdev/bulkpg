import 'reflect-metadata';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaClient, SEED_FIXTURES, seedDatabase } from '@payorch/db';
import {
  verifyWebhookSignature,
  WEBHOOK_HEADERS,
} from '@payorch/contracts';
import { AppModule } from '../dist/app.module';
import { configureApp } from '../dist/configure-app';

function formEncode(data: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(data)) {
    params.set(k, v);
  }
  return params.toString();
}

describe('Phase 02 Integration Suite — Providers, Routing, Signed Webhooks, Security & Reconciliation', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let webhookServer: http.Server;
  let webhookPort: number;
  const receivedWebhooks: Array<{
    headers: http.IncomingHttpHeaders;
    rawBody: string;
  }> = [];

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
    await seedDatabase(prisma);

    // Local receiver server to test real HTTP signed webhook delivery & replay
    webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedWebhooks.push({
          headers: req.headers,
          rawBody: Buffer.concat(chunks).toString('utf8'),
        });
        res.statusCode = 200;
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => {
      webhookServer.listen(0, '127.0.0.1', () => {
        const addr = webhookServer.address();
        webhookPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    await app?.close();
    await prisma?.$disconnect();
  });

  it('1. Paytm connection wizard rejects OTP/password fields and saves a MID without its key as AWAITING_AUTHORIZATION', async () => {
    const ownerAgent = request.agent(app.getHttpServer());
    await ownerAgent.post('/api/v1/auth/login').send({
      email: SEED_FIXTURES.acmeOwnerEmail,
      password: SEED_FIXTURES.merchantPassword,
    });

    // Must reject unsafe OTP credential attempt
    const otpReject = await ownerAgent.post('/api/v1/providers/connections').send({
      environment: 'SANDBOX',
      providerCode: 'paytm',
      merchantEntityRef: 'branch-a',
      displayLabel: 'Paytm Bad OTP',
      config: { merchantId: 'MERCH_OTP_001' },
      credentials: { otp: '123456' },
    });
    expect(otpReject.status).toBe(400);
    expect(otpReject.body.message).toMatch(/never collects Paytm passwords, login OTPs/i);

    // Valid authorized MID config -> stored in AWAITING_AUTHORIZATION until the key is added
    const paytmRes = await ownerAgent.post('/api/v1/providers/connections').send({
      environment: 'SANDBOX',
      providerCode: 'paytm',
      merchantEntityRef: 'branch-a',
      displayLabel: 'Paytm Authorized Slot',
      config: { merchantId: 'MERCH_AUTH_5566', integrationMode: 'OFFICIAL_API' },
      credentials: {},
    });
    expect(paytmRes.status).toBe(201);
    expect(paytmRes.body.connection.status).toBe('AWAITING_AUTHORIZATION');
    expect(paytmRes.body.connection.errorCategory).toBe('CONFIGURATION');
    expect(paytmRes.body.connection.verifiedIdentityMasked).toContain('5566');
    expect(paytmRes.body.connection.missingPrerequisites).toEqual(['PAYTM_MERCHANT_KEY_REQUIRED']);
  });

  it('2. Extensible second adapter (mock_secondary) routes via RoutingDecision and delivers real signed HTTP webhook + replay', async () => {
    const ownerAgent = request.agent(app.getHttpServer());
    await ownerAgent.post('/api/v1/auth/login').send({
      email: SEED_FIXTURES.acmeOwnerEmail,
      password: SEED_FIXTURES.merchantPassword,
    });

    // Register local sandbox webhook endpoint pointing to our live test HTTP server
    const whCreate = await ownerAgent.post('/api/v1/webhooks/endpoints').send({
      environment: 'SANDBOX',
      url: `http://127.0.0.1:${webhookPort}/webhook-receiver`,
    });
    expect(whCreate.status).toBe(201);
    const webhookSecret = whCreate.body.endpoint.signingSecretOnce as string;

    // Connect second adapter mock_secondary and set it as default for SANDBOX
    const secConn = await ownerAgent.post('/api/v1/providers/connections').send({
      environment: 'SANDBOX',
      providerCode: 'mock_secondary',
      merchantEntityRef: 'secondary-unit',
      displayLabel: 'Acme Secondary Sandbox Mock',
      isDefault: true,
      credentials: { callbackSigningSecret: 'mock_secondary_secret_1234' },
    });
    expect(secConn.status).toBe(201);
    expect(secConn.body.connection.status).toBe('ACTIVE');

    // Create order through UNCHANGED legacy PayIN API -> should route to mock_secondary!
    const orderId = `P2_SEC_${Date.now()}`;
    const createRes = await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          customer_mobile: '9876543210',
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          amount: '49.50',
          order_id: orderId,
          redirect_url: 'https://merchant.example/return',
          remark1: 'sec-test',
          remark2: 'phase02',
        }),
      );
    expect(createRes.status).toBe(200);
    expect(createRes.body.status).toBe(true);

    const dbOrder = await prisma.paymentOrder.findFirstOrThrow({
      where: { merchantOrderId: orderId },
      include: { routingDecision: true, attempts: true },
    });
    expect(dbOrder.routingDecision?.providerCode).toBe('mock_secondary');
    expect(dbOrder.attempts[0]?.providerCode).toBe('mock_secondary');

    // Trigger verified success through hosted checkout mock action
    const token = String(createRes.body.result.payment_url).split('/payment/')[1] ?? '';
    const beforeCount = receivedWebhooks.length;
    const payRes = await request(app.getHttpServer())
      .post(`/api/checkout/${token}/mock-action`)
      .send({ scenario: 'success', utr: 'UTRSEC2026001' });
    expect(payRes.status).toBe(201);
    expect(payRes.body.session.txnStatus).toBe('SUCCESS');

    // Verify our real HTTP receiver received exact 6 legacy form fields + valid HMAC signature!
    expect(receivedWebhooks.length).toBeGreaterThan(beforeCount);
    const delivered = receivedWebhooks[receivedWebhooks.length - 1]!;
    const params = new URLSearchParams(delivered.rawBody);
    expect(Array.from(params.keys())).toEqual([
      'status',
      'order_id',
      'customer_mobile',
      'amount',
      'remark1',
      'remark2',
    ]);
    expect(params.get('status')).toBe('SUCCESS');
    expect(params.get('order_id')).toBe(orderId);
    expect(params.get('amount')).toBe('49.5');

    const sigVerify = verifyWebhookSignature({
      rawBody: delivered.rawBody,
      signature: String(delivered.headers[WEBHOOK_HEADERS.SIGNATURE.toLowerCase()] ?? ''),
      timestamp: String(delivered.headers[WEBHOOK_HEADERS.TIMESTAMP.toLowerCase()] ?? ''),
      secret: webhookSecret,
    });
    expect(sigVerify).toEqual({ valid: true });

    // Verify delivery log recorded HTTP 200 and replay works for OWNER, denied for VIEWER
    const deliveriesRes = await ownerAgent.get('/api/v1/webhooks/deliveries');
    const matching = (deliveriesRes.body.deliveries as Array<{ id: string; orderId: string; status: string }>).find(
      (d) => d.orderId === orderId && d.status === 'DELIVERED',
    );
    expect(matching).toBeDefined();

    const replayRes = await ownerAgent.post(`/api/v1/webhooks/deliveries/${matching!.id}/replay`);
    expect(replayRes.status).toBe(201);
    expect(replayRes.body.delivered).toBe(true);

    const viewerAgent = request.agent(app.getHttpServer());
    await viewerAgent.post('/api/v1/auth/login').send({
      email: SEED_FIXTURES.acmeViewerEmail,
      password: SEED_FIXTURES.merchantPassword,
    });
    const viewerReplay = await viewerAgent.post(`/api/v1/webhooks/deliveries/${matching!.id}/replay`);
    expect(viewerReplay.status).toBe(403);

    // Refund endpoint rejects cleanly with 501 because mock_secondary.capabilities.refunds === false
    const refundRes = await ownerAgent.post(`/api/v1/orders/${dbOrder.id}/refund`);
    expect(refundRes.status).toBe(501);
    expect(refundRes.body.supported).toBe(false);
  });

  it('3. Security & Reconciliation matrix: amount mismatch, account mismatch, SSRF rejection, cross-tenant callback confusion, credential rotation & disconnect', async () => {
    const ownerAgent = request.agent(app.getHttpServer());
    await ownerAgent.post('/api/v1/auth/login').send({
      email: SEED_FIXTURES.acmeOwnerEmail,
      password: SEED_FIXTURES.merchantPassword,
    });

    // SSRF webhook URL rejection (AWS/GCP metadata & private RFC1918)
    for (const unsafeUrl of [
      'https://169.254.169.254/latest/meta-data',
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://10.0.0.5/internal-hook',
    ]) {
      const ssrfRes = await ownerAgent.post('/api/v1/webhooks/endpoints').send({
        environment: 'SANDBOX',
        url: unsafeUrl,
      });
      expect(ssrfRes.status).toBe(400);
    }

    // Amount mismatch -> REVIEW_REQUIRED, public txnStatus MUST stay PENDING, ReconciliationIssue created
    const amtOrderId = `P2_AMT_${Date.now()}`;
    const c1 = await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          customer_mobile: '9876543210',
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          amount: '25',
          order_id: amtOrderId,
          redirect_url: 'https://merchant.example/return',
        }),
      );
    const tok1 = String(c1.body.result.payment_url).split('/payment/')[1] ?? '';
    const mmRes = await request(app.getHttpServer())
      .post(`/api/checkout/${tok1}/mock-action`)
      .send({ scenario: 'amount_mismatch' });
    expect(mmRes.status).toBe(201);
    expect(mmRes.body.session.internalStatus).toBe('REVIEW_REQUIRED');
    expect(mmRes.body.session.txnStatus).toBe('PENDING');

    const status1 = await request(app.getHttpServer())
      .post('/api/check-order-status')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          order_id: amtOrderId,
        }),
      );
    expect(status1.body.result.txnStatus).toBe('PENDING');
    expect('utr' in status1.body.result).toBe(false);

    // Account mismatch -> REVIEW_REQUIRED + ACCOUNT_MISMATCH reconciliation issue
    const acctOrderId = `P2_ACCT_${Date.now()}`;
    const c2 = await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          customer_mobile: '9876543210',
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          amount: '30',
          order_id: acctOrderId,
          redirect_url: 'https://merchant.example/return',
        }),
      );
    const tok2 = String(c2.body.result.payment_url).split('/payment/')[1] ?? '';
    const amRes = await request(app.getHttpServer())
      .post(`/api/checkout/${tok2}/mock-action`)
      .send({ scenario: 'account_mismatch' });
    expect(amRes.body.session.internalStatus).toBe('REVIEW_REQUIRED');
    expect(amRes.body.session.txnStatus).toBe('PENDING');

    // Merchant reconciliation endpoint lists both issues & supports notes without changing paid state
    const issuesRes = await ownerAgent.get('/api/v1/reconciliation/issues');
    expect(issuesRes.status).toBe(200);
    const categories = (issuesRes.body.issues as Array<{ category: string; id: string }>).map(
      (i) => i.category,
    );
    expect(categories).toContain('AMOUNT_MISMATCH');
    expect(categories).toContain('ACCOUNT_MISMATCH');

    const firstIssueId = issuesRes.body.issues[0].id as string;
    const noteRes = await ownerAgent
      .post(`/api/v1/reconciliation/issues/${firstIssueId}/notes`)
      .send({ note: 'Investigating amount mismatch with provider statement.' });
    expect(noteRes.status).toBe(201);

    // Cross-tenant callback confusion: posting Acme's providerOrderRef against Beta's connectionId fails
    const betaConn = await prisma.providerConnection.findFirstOrThrow({
      where: {
        organization: { slug: 'beta-retail' },
        providerCode: 'mock',
      },
    });
    const acmeOrder = await prisma.paymentOrder.findFirstOrThrow({
      where: { merchantOrderId: amtOrderId },
      include: { attempts: true },
    });
    const crossCb = await request(app.getHttpServer())
      .post(`/api/provider-callbacks/mock/${betaConn.id}`)
      .send({
        eventId: `cross_${Date.now()}`,
        scenario: 'success',
        providerOrderRef: acmeOrder.attempts[0]!.providerOrderRef,
        merchantOrderId: amtOrderId,
        amountPaise: '2500',
      });
    expect(crossCb.body.accepted).toBe(false);

    // Credential rotation increments vault keyVersion and audits secret rotation
    const acmeSecConn = await prisma.providerConnection.findFirstOrThrow({
      where: {
        organization: { slug: 'acme-commerce' },
        providerCode: 'mock_secondary',
      },
    });
    const rotRes = await ownerAgent
      .post(`/api/v1/providers/connections/${acmeSecConn.id}/rotate-credentials`)
      .send({ credentials: { callbackSigningSecret: 'rotated_sec_secret_9999' } });
    expect(rotRes.status).toBe(201);
    expect(rotRes.body.credentialKeyVersion).toBeGreaterThanOrEqual(2);

    // Disconnect revokes credentials cleanly; existing order refresh flags DISCONNECTED_PROVIDER cleanly
    const discRes = await ownerAgent
      .patch(`/api/v1/providers/connections/${acmeSecConn.id}/lifecycle`)
      .send({ action: 'disconnect' });
    expect(discRes.status).toBe(200);
    expect(discRes.body.status).toBe('DISCONNECTED');

    const refreshAfterDisc = await ownerAgent.post(`/api/v1/orders/${acmeOrder.id}/refresh-status`);
    expect(refreshAfterDisc.status).toBe(201);
    expect(refreshAfterDisc.body.blocked).toBe(true);
  });
});
