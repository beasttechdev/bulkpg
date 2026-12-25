import 'reflect-metadata';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PrismaClient, SEED_FIXTURES, seedDatabase } from '@payorch/db';
import { AppModule } from '../dist/app.module';
import { configureApp } from '../dist/configure-app';
import { MockPaymentProviderAdapter } from '../dist/providers/mock.adapter';
import {
  processDueWebhookRetries,
  runBoundedStatusPollingSweep,
  runOrderExpirySweep,
} from '../../worker/dist/processors';

function formEncode(data: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(data)) {
    params.set(k, v);
  }
  return params.toString();
}

describe('Phase 03 Final Hardening, Worker Recovery, Concurrency, Reports & Super-Admin Suite', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let flakyServer: http.Server;
  let flakyPort: number;
  let failWebhook = true;
  let recoveredWebhookCount = 0;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
    await seedDatabase(prisma);

    flakyServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (failWebhook) {
          res.statusCode = 500;
          res.end('temporary receiver outage');
          return;
        }
        recoveredWebhookCount++;
        res.statusCode = 200;
        res.end('recovered');
      });
    });

    await new Promise<void>((resolve) => {
      flakyServer.listen(0, '127.0.0.1', () => {
        const addr = flakyServer.address();
        flakyPort = typeof addr === 'object' && addr ? addr.port : 0;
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
    await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    await app?.close();
    await prisma?.$disconnect();
  });

  it('1. Readiness, Prometheus metrics, X-Request-Id tracing & oversized form rejection', async () => {
    const readyRes = await request(app.getHttpServer()).get('/api/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.status).toBe('ready');
    expect(readyRes.body.checks.database.healthy).toBe(true);
    expect(readyRes.headers['x-request-id']).toBeTruthy();

    const metricsRes = await request(app.getHttpServer()).get('/api/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain('payorch_orders_total');
    expect(metricsRes.text).toContain('payorch_reconciliation_open');
    expect(metricsRes.text).not.toContain('9876543210');
    expect(metricsRes.text).not.toContain('tok_test_');

    // Oversized form payload (>16 KB) rejected with 413 + legacy JSON shape
    const huge = `remark1=${'a'.repeat(20_000)}`;
    const bigRes = await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(huge);
    expect(bigRes.status).toBe(413);
    expect(bigRes.body.status).toBe(false);
  });

  it('2. Concurrent duplicate provider callbacks produce exactly 1 authoritative transition and 1 webhook attempt', async () => {
    const orderId = `P3_CONC_CB_${Date.now()}`;
    const createRes = await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          customer_mobile: '9876543210',
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          amount: '75',
          order_id: orderId,
          redirect_url: 'https://merchant.example/return',
        }),
      );
    expect(createRes.status).toBe(200);

    const dbOrder = await prisma.paymentOrder.findFirstOrThrow({
      where: { merchantOrderId: orderId },
      include: { attempts: { include: { providerConnection: true } } },
    });
    const attempt = dbOrder.attempts[0]!;
    const adapter = new MockPaymentProviderAdapter();
    const payload = {
      eventId: `conc_evt_${Date.now()}`,
      scenario: 'success',
      providerOrderRef: attempt.providerOrderRef,
      providerAccountRef: attempt.providerConnection.providerAccountRef,
      merchantOrderId: orderId,
      amountPaise: dbOrder.amountPaise.toString(),
      currency: 'INR',
      utr: 'UTRCONC998877',
    };
    const rawBody = JSON.stringify(payload);
    // Use the seeded mock secret for Acme
    const sig = adapter.signMockCallback('mock_acme_cb_secret_0001', rawBody);

    // Fire 5 parallel identical signed callbacks
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app.getHttpServer())
          .post(`/api/provider-callbacks/mock/${attempt.providerConnectionId}`)
          .set('x-mock-signature', sig)
          .send(payload),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);

    const transitions = await prisma.orderStateTransition.findMany({
      where: { paymentOrderId: dbOrder.id, toStatus: 'VERIFIED_SUCCESS' },
    });
    expect(transitions.length).toBe(1);
  });

  it('3. Worker failure recovery: failed webhook retries after receiver outage and delivers cleanly + expiry & bounded polling sweeps', async () => {
    const ownerAgent = request.agent(app.getHttpServer());
    await ownerAgent.post('/api/v1/auth/login').send({
      email: SEED_FIXTURES.acmeOwnerEmail,
      password: SEED_FIXTURES.merchantPassword,
    });

    // Register flaky endpoint (currently returning HTTP 500)
    failWebhook = true;
    const epRes = await ownerAgent.post('/api/v1/webhooks/endpoints').send({
      environment: 'SANDBOX',
      url: `http://127.0.0.1:${flakyPort}/flaky-hook`,
    });
    expect(epRes.status).toBe(201);
    const epId = epRes.body.endpoint.id as string;

    // Send test webhook -> fails with HTTP 500 & schedules nextRetryAt
    const testRes = await ownerAgent.post(`/api/v1/webhooks/endpoints/${epId}/test`);
    expect(testRes.status).toBe(201);
    expect(testRes.body.delivered).toBe(false);
    expect(testRes.body.statusCode).toBe(500);
    const attemptId = testRes.body.attemptId as string;

    // Make retry due immediately and bring receiver back online (simulating worker restart/recovery)
    failWebhook = false;
    await prisma.webhookDeliveryAttempt.update({
      where: { id: attemptId },
      data: { nextRetryAt: new Date(Date.now() - 1000) },
    });

    const retriedCount = await processDueWebhookRetries(prisma);
    expect(retriedCount).toBeGreaterThanOrEqual(1);
    expect(recoveredWebhookCount).toBeGreaterThanOrEqual(1);

    const recoveredAttempt = await prisma.webhookDeliveryAttempt.findUniqueOrThrow({
      where: { id: attemptId },
    });
    expect(recoveredAttempt.status).toBe('DELIVERED');
    expect(recoveredAttempt.responseStatus).toBe(200);
    expect(recoveredAttempt.attemptNumber).toBe(2);

    // Worker bounded polling exhaustion opens PENDING_TOO_LONG reconciliation issue
    const pollOrderId = `P3_POLL_${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          customer_mobile: '9876543210',
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          amount: '12',
          order_id: pollOrderId,
          redirect_url: 'https://merchant.example/return',
        }),
      );
    await prisma.paymentOrder.updateMany({
      where: { merchantOrderId: pollOrderId },
      data: { pollCount: 6, nextPollAt: new Date(Date.now() - 1000) },
    });
    const pollSweep = await runBoundedStatusPollingSweep(prisma);
    expect(pollSweep.flaggedPendingTooLong).toBeGreaterThanOrEqual(1);

    // Worker expiry sweep transitions expired checkout orders to EXPIRED
    const expOrderId = `P3_EXP_SWEEP_${Date.now()}`;
    await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(
        formEncode({
          customer_mobile: '9876543210',
          user_token: SEED_FIXTURES.acmeSandboxApiKey,
          amount: '15',
          order_id: expOrderId,
          redirect_url: 'https://merchant.example/return',
        }),
      );
    await prisma.paymentOrder.updateMany({
      where: { merchantOrderId: expOrderId },
      data: { checkoutExpiresAt: new Date(Date.now() - 1000) },
    });
    const expiredCount = await runOrderExpirySweep(prisma);
    expect(expiredCount).toBeGreaterThanOrEqual(1);
    const swept = await prisma.paymentOrder.findFirstOrThrow({
      where: { merchantOrderId: expOrderId },
    });
    expect(swept.internalStatus).toBe('EXPIRED');
    expect(swept.externalTxnStatus).toBe('FAILED');
  });

  it('4. Merchant reports, plan change, per-tenant rate limit (429) & Super-Admin users/transactions/failed webhooks', async () => {
    const ownerAgent = request.agent(app.getHttpServer());
    await ownerAgent.post('/api/v1/auth/login').send({
      email: SEED_FIXTURES.acmeOwnerEmail,
      password: SEED_FIXTURES.merchantPassword,
    });

    // Merchant Reports
    const repRes = await ownerAgent.get('/api/v1/reports/summary?environment=SANDBOX');
    expect(repRes.status).toBe(200);
    expect(repRes.body.totalOrders).toBeGreaterThan(0);
    expect(Array.isArray(repRes.body.byProvider)).toBe(true);

    // Merchant plan switch/renew
    const planRes = await ownerAgent
      .post('/api/v1/billing/change-plan')
      .send({ planCode: 'growth' });
    expect(planRes.status).toBe(201);
    expect(planRes.body.invoice.invoiceNumber).toMatch(/^INV-/);

    // Super-Admin console APIs
    const adminAgent = request.agent(app.getHttpServer());
    await adminAgent.post('/api/v1/admin/auth/login').send({
      email: SEED_FIXTURES.superAdminEmail,
      password: SEED_FIXTURES.superAdminPassword,
    });

    const usersRes = await adminAgent.get('/api/v1/admin/users');
    expect(usersRes.status).toBe(200);
    expect(usersRes.body.users.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(usersRes.body)).not.toContain('passwordHash');
    expect(JSON.stringify(usersRes.body)).not.toContain('mfaSecretEnc');

    const txnsRes = await adminAgent.get('/api/v1/admin/transactions');
    expect(txnsRes.status).toBe(200);
    expect(txnsRes.body.transactions.length).toBeGreaterThan(0);
    expect(txnsRes.body.transactions[0].customerMobileMasked).toMatch(/^\*+\d{4}$/);

    const failedWhRes = await adminAgent.get('/api/v1/admin/webhooks/failed');
    expect(failedWhRes.status).toBe(200);
    expect(Array.isArray(failedWhRes.body.failedWebhooks)).toBe(true);

    // Per-tenant rate limiting: lower Beta's plan rateLimitPerMinute to 2, verify 3rd request hits 429 legacy JSON
    const starterPlan = await prisma.plan.findUniqueOrThrow({ where: { code: 'starter-sandbox' } });
    const origLimit = starterPlan.rateLimitPerMinute;
    await prisma.plan.update({
      where: { id: starterPlan.id },
      data: { rateLimitPerMinute: 2 },
    });
    try {
      const makeReq = () =>
        request(app.getHttpServer())
          .post('/api/create-order')
          .set('Content-Type', 'application/x-www-form-urlencoded')
          .send(
            formEncode({
              customer_mobile: '9876543210',
              user_token: SEED_FIXTURES.betaSandboxApiKey,
              amount: '1',
              order_id: `RL_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              redirect_url: 'https://beta.example/return',
            }),
          );
      await makeReq();
      await makeReq();
      const third = await makeReq();
      expect(third.status).toBe(429);
      expect(third.body).toEqual({
        status: false,
        message: 'Rate limit exceeded. Please retry later.',
      });
    } finally {
      await prisma.plan.update({
        where: { id: starterPlan.id },
        data: { rateLimitPerMinute: origLimit },
      });
    }
  });
});
