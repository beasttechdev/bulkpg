import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaClient, SEED_FIXTURES, seedDatabase } from '@payorch/db';
import {
  LEGACY_MESSAGES,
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

describe('PayOrch Platform Integration Suite (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
    await seedDatabase(prisma);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  describe('1. Public PayIN API Compatibility Contract', () => {
    it('creates an order with exact legacy JSON shape, boolean status, and opaque payment_url', async () => {
      const orderId = `INT_ORD_${Date.now()}_01`;
      const res = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876543210',
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            amount: '1.50',
            order_id: orderId,
            redirect_url: 'https://merchant.example/return',
            remark1: 'inv-42',
            remark2: '',
          }),
        );

      expect(res.status).toBe(200);
      expect(res.body.status).toBe(true);
      expect(typeof res.body.status).toBe('boolean');
      expect(res.body.message).toBe(LEGACY_MESSAGES.ORDER_CREATED);
      expect(res.body.result.orderId).toBe(orderId);
      expect(res.body.result.payment_url).toMatch(/\/payment\/[A-Za-z0-9_-]{32,}$/);

      // Check pending status right away: status:true, txnStatus:"PENDING", no utr, stripped amount "1.5", IST date
      const statusRes = await request(app.getHttpServer())
        .post('/api/check-order-status')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            order_id: orderId,
          }),
        );

      expect(statusRes.status).toBe(200);
      expect(statusRes.body.status).toBe(true);
      expect(statusRes.body.result.txnStatus).toBe('PENDING');
      expect(statusRes.body.result.orderId).toBe(orderId);
      expect(statusRes.body.result.amount).toBe('1.5');
      expect(statusRes.body.result.date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect('utr' in statusRes.body.result).toBe(false);
    });

    it('rejects duplicate form parameters and invalid amounts / open redirects', async () => {
      const dupRes = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          `customer_mobile=9876543210&user_token=${SEED_FIXTURES.acmeSandboxApiKey}&amount=1&amount=100&order_id=DUP_PARAM_1&redirect_url=https://merchant.example/cb`,
        );
      expect(dupRes.status).toBe(400);
      expect(dupRes.body.status).toBe(false);
      expect(dupRes.body.message).toMatch(/Duplicate form parameter/i);

      const badRedirect = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876543210',
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            amount: '10',
            order_id: 'BAD_REDIRECT_1',
            redirect_url: 'https://evil-unapproved.example/phish',
            remark1: '',
            remark2: '',
          }),
        );
      expect(badRedirect.status).toBe(400);
      expect(badRedirect.body.status).toBe(false);

      const badAmount = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876543210',
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            amount: '1.005',
            order_id: 'BAD_AMT_1',
            redirect_url: 'https://merchant.example/cb',
          }),
        );
      expect(badAmount.status).toBe(400);
      expect(badAmount.body.status).toBe(false);
    });

    it('returns exact legacy message on plan expiry while allowing check-order-status on existing orders', async () => {
      // Beta Retail has an EXPIRED subscription in seed fixtures
      const createRes = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876543210',
            user_token: SEED_FIXTURES.betaSandboxApiKey,
            amount: '10',
            order_id: `BETA_NEW_${Date.now()}`,
            redirect_url: 'https://beta.example/return',
            remark1: '',
            remark2: '',
          }),
        );

      expect(createRes.status).toBe(403);
      expect(createRes.body).toEqual({
        status: false,
        message: 'Your Plan Expired Please Renew',
      });

      // Existing order for Beta Retail MUST still remain trackable via check-order-status!
      const statusRes = await request(app.getHttpServer())
        .post('/api/check-order-status')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            user_token: SEED_FIXTURES.betaSandboxApiKey,
            order_id: SEED_FIXTURES.betaExpiredOrderId,
          }),
        );

      expect(statusRes.status).toBe(200);
      expect(statusRes.body.status).toBe(true);
      expect(statusRes.body.message).toBe('Transaction Successfully');
      expect(statusRes.body.result.txnStatus).toBe('SUCCESS');
      expect(statusRes.body.result.orderId).toBe(SEED_FIXTURES.betaExpiredOrderId);
      expect(statusRes.body.result.amount).toBe('1');
      expect(statusRes.body.result.utr).toBe('999988887777');
    });
  });

  describe('2. Idempotency & Parallel Concurrency', () => {
    it('returns identical payment_url on retry, rejects changed fields, and deduplicates 10 parallel requests', async () => {
      const orderId = `PAR_ORD_${Date.now()}`;
      const payload = formEncode({
        customer_mobile: '9876543210',
        user_token: SEED_FIXTURES.acmeSandboxApiKey,
        amount: '250',
        order_id: orderId,
        redirect_url: 'https://merchant.example/return',
        remark1: 'parallel-test',
        remark2: 'v1',
      });

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          request(app.getHttpServer())
            .post('/api/create-order')
            .set('Content-Type', 'application/x-www-form-urlencoded')
            .send(payload),
        ),
      );

      for (const r of responses) {
        expect(r.status).toBe(200);
        expect(r.body.status).toBe(true);
        expect(r.body.result.orderId).toBe(orderId);
      }

      const uniqueUrls = new Set(responses.map((r) => r.body.result.payment_url));
      expect(uniqueUrls.size).toBe(1);

      const dbOrder = await prisma.paymentOrder.findFirstOrThrow({
        where: { merchantOrderId: orderId },
        include: { attempts: true },
      });
      expect(dbOrder.attempts.length).toBe(1);

      // Changed amount with same order_id must conflict (409)
      const conflictRes = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876543210',
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            amount: '999',
            order_id: orderId,
            redirect_url: 'https://merchant.example/return',
            remark1: 'parallel-test',
            remark2: 'v1',
          }),
        );
      expect(conflictRes.status).toBe(409);
      expect(conflictRes.body.status).toBe(false);
    });
  });

  describe('3. Hosted Checkout, Mock Provider Scenarios & Signed Outbound Webhooks', () => {
    it('handles invalid signature safely, verifies success with UTR, deduplicates callbacks, and signs outbound webhook', async () => {
      const orderId = `MOCK_FLOW_${Date.now()}`;
      const createRes = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876500001',
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            amount: '100',
            order_id: orderId,
            redirect_url: 'https://merchant.example/return',
            remark1: 'r1-test',
            remark2: 'r2-test',
          }),
        );
      expect(createRes.status).toBe(200);
      const token = String(createRes.body.result.payment_url).split('/payment/')[1] ?? '';

      // Invalid/random checkout token returns 404
      const unknownRes = await request(app.getHttpServer()).get(
        '/api/checkout/nonexistent_random_token_1234567890',
      );
      expect(unknownRes.status).toBe(404);

      // Invalid signature scenario must NOT mark order successful
      const badSigRes = await request(app.getHttpServer())
        .post(`/api/checkout/${token}/mock-action`)
        .send({ scenario: 'invalid_signature' });
      expect(badSigRes.status).toBe(201);
      expect(badSigRes.body.callbackResult.signatureValid).toBe(false);
      expect(badSigRes.body.session.txnStatus).toBe('PENDING');

      // Duplicate callback scenario -> VERIFIED_SUCCESS once, second call duplicate:true
      const dupCbRes = await request(app.getHttpServer())
        .post(`/api/checkout/${token}/mock-action`)
        .send({ scenario: 'duplicate_callback', utr: '454525454999' });
      expect(dupCbRes.status).toBe(201);
      expect(dupCbRes.body.first.accepted).toBe(true);
      expect(dupCbRes.body.second.duplicate).toBe(true);
      expect(dupCbRes.body.session.txnStatus).toBe('SUCCESS');
      expect(dupCbRes.body.session.verifiedUtr).toBe('454525454999');

      // Verify check-order-status reflects authoritative verified state & UTR
      const statusRes = await request(app.getHttpServer())
        .post('/api/check-order-status')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            order_id: orderId,
          }),
        );
      expect(statusRes.status).toBe(200);
      expect(statusRes.body).toMatchObject({
        status: true,
        message: 'Transaction Successfully',
        result: {
          txnStatus: 'SUCCESS',
          orderId,
          amount: '100',
          utr: '454525454999',
        },
      });

      // Verify signed outbound webhook delivery record has exact legacy form body & valid HMAC signature
      const order = await prisma.paymentOrder.findFirstOrThrow({
        where: { merchantOrderId: orderId },
        include: { webhookDeliveries: true },
      });
      expect(order.webhookDeliveries.length).toBeGreaterThanOrEqual(1);
      const delivery = order.webhookDeliveries[0]!;
      const bodyParams = new URLSearchParams(delivery.requestBody);
      expect(Array.from(bodyParams.keys())).toEqual([
        'status',
        'order_id',
        'customer_mobile',
        'amount',
        'remark1',
        'remark2',
      ]);
      expect(bodyParams.get('status')).toBe('SUCCESS');
      expect(bodyParams.get('order_id')).toBe(orderId);
      expect(bodyParams.get('amount')).toBe('100');

      const hdrs = delivery.requestHeadersJson as Record<string, string>;
      const sigCheck = verifyWebhookSignature({
        rawBody: delivery.requestBody,
        signature: hdrs[WEBHOOK_HEADERS.SIGNATURE] ?? '',
        timestamp: hdrs[WEBHOOK_HEADERS.TIMESTAMP] ?? '',
        secret: SEED_FIXTURES.acmeWebhookSecret,
      });
      expect(sigCheck).toEqual({ valid: true });
    });

    it('rejects expired checkout tokens safely with 410 Gone', async () => {
      const orderId = `EXP_ORD_${Date.now()}`;
      const createRes = await request(app.getHttpServer())
        .post('/api/create-order')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            customer_mobile: '9876500002',
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            amount: '50',
            order_id: orderId,
            redirect_url: 'https://merchant.example/return',
          }),
        );
      const token = String(createRes.body.result.payment_url).split('/payment/')[1] ?? '';

      await prisma.paymentOrder.updateMany({
        where: { merchantOrderId: orderId },
        data: { checkoutExpiresAt: new Date(Date.now() - 60_000) },
      });

      const expiredRes = await request(app.getHttpServer()).get(`/api/checkout/${token}`);
      expect(expiredRes.status).toBe(410);
    });
  });

  describe('4. Multi-Tenant Isolation, RBAC & API Key Lifecycle', () => {
    it('prevents cross-tenant access across PayIN status, order listing, detail, and CSV export', async () => {
      // Merchant A cannot look up Merchant B order via PayIN check-order-status
      const crossPayin = await request(app.getHttpServer())
        .post('/api/check-order-status')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            user_token: SEED_FIXTURES.acmeSandboxApiKey,
            order_id: SEED_FIXTURES.betaExpiredOrderId,
          }),
        );
      expect(crossPayin.status).toBe(404);
      expect(crossPayin.body.status).toBe(false);

      // Login as Acme Owner
      const acmeAgent = request.agent(app.getHttpServer());
      const loginRes = await acmeAgent.post('/api/v1/auth/login').send({
        email: SEED_FIXTURES.acmeOwnerEmail,
        password: SEED_FIXTURES.merchantPassword,
      });
      expect(loginRes.status).toBe(201);

      const betaOrder = await prisma.paymentOrder.findFirstOrThrow({
        where: { merchantOrderId: SEED_FIXTURES.betaExpiredOrderId },
      });

      // Acme cannot fetch Beta's order detail by ID
      const crossDetail = await acmeAgent.get(`/api/v1/orders/${betaOrder.id}`);
      expect(crossDetail.status).toBe(404);

      // Acme CSV export must never contain Beta's order ID
      const csvRes = await acmeAgent.get('/api/v1/orders/export.csv');
      expect(csvRes.status).toBe(200);
      expect(csvRes.text).not.toContain(SEED_FIXTURES.betaExpiredOrderId);
      expect(csvRes.text).toContain(SEED_FIXTURES.acmeSuccessOrderId);

      // API key lifecycle: create (one-time reveal), use, revoke -> immediately rejected
      const createKeyRes = await acmeAgent.post('/api/v1/api-keys').send({
        name: 'Ephemeral Lifecycle Key',
        environment: 'SANDBOX',
      });
      expect(createKeyRes.status).toBe(201);
      const newToken = createKeyRes.body.apiKey.plainTokenOnce as string;
      const newKeyId = createKeyRes.body.apiKey.id as string;
      expect(newToken.startsWith('tok_test_')).toBe(true);

      const useKeyRes = await request(app.getHttpServer())
        .post('/api/check-order-status')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            user_token: newToken,
            order_id: SEED_FIXTURES.acmeSuccessOrderId,
          }),
        );
      expect(useKeyRes.status).toBe(200);

      const revokeRes = await acmeAgent.delete(`/api/v1/api-keys/${newKeyId}`);
      expect(revokeRes.status).toBe(200);

      const afterRevokeRes = await request(app.getHttpServer())
        .post('/api/check-order-status')
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(
          formEncode({
            user_token: newToken,
            order_id: SEED_FIXTURES.acmeSuccessOrderId,
          }),
        );
      expect(afterRevokeRes.status).toBe(401);
      expect(afterRevokeRes.body.status).toBe(false);
    });

    it('enforces RBAC for VIEWER, DEVELOPER, and isolated PLATFORM_SUPER_ADMIN', async () => {
      // VIEWER cannot export orders or create API keys
      const viewerAgent = request.agent(app.getHttpServer());
      await viewerAgent.post('/api/v1/auth/login').send({
        email: SEED_FIXTURES.acmeViewerEmail,
        password: SEED_FIXTURES.merchantPassword,
      });

      const viewerExport = await viewerAgent.get('/api/v1/orders/export.csv');
      expect(viewerExport.status).toBe(403);

      const viewerKey = await viewerAgent.post('/api/v1/api-keys').send({
        name: 'Forbidden Key',
        environment: 'SANDBOX',
      });
      expect(viewerKey.status).toBe(403);

      // DEVELOPER cannot access billing or create LIVE keys
      const devAgent = request.agent(app.getHttpServer());
      await devAgent.post('/api/v1/auth/login').send({
        email: SEED_FIXTURES.acmeDevEmail,
        password: SEED_FIXTURES.merchantPassword,
      });
      expect((await devAgent.get('/api/v1/billing/overview')).status).toBe(403);
      expect(
        (
          await devAgent
            .post('/api/v1/api-keys')
            .send({ name: 'Live Attempt', environment: 'LIVE' })
        ).status,
      ).toBe(403);

      // Merchant session cannot access Super-Admin routes
      expect((await devAgent.get('/api/v1/admin/tenants')).status).toBe(401);

      // Super-Admin login (separate auth) can view tenants without raw secrets
      const adminAgent = request.agent(app.getHttpServer());
      const adminLogin = await adminAgent.post('/api/v1/admin/auth/login').send({
        email: SEED_FIXTURES.superAdminEmail,
        password: SEED_FIXTURES.superAdminPassword,
      });
      expect(adminLogin.status).toBe(201);

      const tenantsRes = await adminAgent.get('/api/v1/admin/tenants');
      expect(tenantsRes.status).toBe(200);
      expect(JSON.stringify(tenantsRes.body)).not.toContain('credentialsEnc');
      expect(JSON.stringify(tenantsRes.body)).not.toContain('keyHash');
    });
  });
});
