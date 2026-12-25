import 'reflect-metadata';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { hashPassword, PrismaClient, SEED_FIXTURES, seedDatabase } from '@payorch/db';
import { AppModule } from '../dist/app.module';
import { configureApp } from '../dist/configure-app';
import type { PaymentVerificationService as Verification } from '../dist/orders/payment-verification.service';
import { runBoundedStatusPollingSweep, runOrderExpirySweep } from '../../worker/dist/processors';

// The app loads its own modules with require; an import here would create second copies of these classes
const load = createRequire(import.meta.url);
const { ProviderRegistry } = load('../dist/providers/providers.module') as typeof import('../dist/providers/providers.module');
const { PaytmProviderAdapter } = load('../dist/providers/paytm.adapter') as typeof import('../dist/providers/paytm.adapter');
const { paytmParamString, signPaytm, verifyPaytm } = load('../dist/providers/paytm-checksum') as typeof import('../dist/providers/paytm-checksum');
const { PaymentVerificationService } = load('../dist/orders/payment-verification.service') as typeof import('../dist/orders/payment-verification.service');

const MID = 'ShopPaytmMid01';
const KEY = 'shop-key-1234567';
const MINUTE = 60_000;
const form = (data: Record<string, string>) => new URLSearchParams(data).toString();

/** A local server that answers like Paytm and refuses everything that is not signed with the right key. */
describe('Paytm end to end (local Paytm stand-in, real PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let verification: Verification;
  let paytm: http.Server;
  let shop: http.Server;
  let connectionId = '';
  let userToken = '';
  let n = 0;
  let down = false;
  let statusCalls = 0;
  const payments = new Map<string, { status: string; code: string; amount: string; mid?: string }>();
  const shopHooks: string[] = [];
  let agent: ReturnType<typeof request.agent>;

  const read = (req: http.IncomingMessage) =>
    new Promise<string>((resolve) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => resolve(b));
    });
  const listen = (s: http.Server) =>
    new Promise<string>((resolve) => s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

  beforeAll(async () => {
    prisma = new PrismaClient();
    await seedDatabase(prisma);
    paytm = http.createServer(async (req, res) => {
      const raw = await read(req);
      const send = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ head: {}, body }));
      if (down) return void res.writeHead(502).end('bad gateway');
      const { body, head } = JSON.parse(raw);
      const text = raw.slice('{"body":'.length, raw.lastIndexOf(',"head":'));
      const ok = body.mid === MID && verifyPaytm(text, KEY, head.signature);
      if (req.url?.startsWith('/theia/')) {
        return ok
          ? send({ resultInfo: { resultStatus: 'S', resultCode: '0000' }, txnToken: `token-${body.orderId}` })
          : send({ resultInfo: { resultStatus: 'F', resultCode: '2005', resultMsg: 'Checksum provided is invalid' } });
      }
      statusCalls++;
      if (!ok) return send({ resultInfo: { resultStatus: 'TXN_FAILURE', resultCode: '501' } });
      const p = payments.get(body.orderId);
      if (!p) return send({ resultInfo: { resultStatus: 'NO_RECORD_FOUND', resultCode: '331' } });
      return send({
        resultInfo: { resultStatus: p.status, resultCode: p.code },
        orderId: body.orderId,
        mid: p.mid ?? MID,
        txnId: `T${body.orderId}`,
        bankTxnId: `UTR${body.orderId.slice(-8)}`,
        txnAmount: p.amount,
      });
    });
    shop = http.createServer(async (req, res) => {
      shopHooks.push(await read(req));
      res.end('ok');
    });
    const paytmUrl = await listen(paytm);
    const shopUrl = await listen(shop);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    configureApp(app);
    await app.init();
    app.get(ProviderRegistry).registerAdapter(new PaytmProviderAdapter({ SANDBOX: paytmUrl, LIVE: paytmUrl }));
    verification = app.get(PaymentVerificationService);

    // An organisation of its own, so no other suite shares its connections and webhooks
    const email = `owner-${Date.now()}@paytm-test.local`;
    const user = await prisma.user.create({
      data: { email, fullName: 'Paytm Test Owner', passwordHash: hashPassword(SEED_FIXTURES.merchantPassword), emailVerifiedAt: new Date(), status: 'ACTIVE' },
    });
    const plan = await prisma.plan.findFirstOrThrow({ where: { subscriptions: { some: { organization: { slug: 'acme-commerce' } } } } });
    await prisma.organization.create({
      data: {
        name: 'Paytm Test Shop',
        slug: `paytm-test-${Date.now()}`,
        brandName: 'Paytm Test Shop',
        allowedRedirectDomains: ['merchant.example'],
        status: 'ACTIVE',
        memberships: { create: { userId: user.id, role: 'OWNER' } },
        subscriptions: {
          create: { planId: plan.id, status: 'ACTIVE', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * MINUTE) },
        },
      },
    });
    agent = request.agent(app.getHttpServer());
    await agent.post('/api/v1/auth/login').send({ email, password: SEED_FIXTURES.merchantPassword });
    const key = await agent.post('/api/v1/api-keys').send({ environment: 'SANDBOX', name: 'Paytm test' });
    userToken = JSON.stringify(key.body).match(/"plainTokenOnce":"([^"]+)"/)?.[1] ?? '';
    expect(userToken).not.toBe('');
    await agent.post('/api/v1/webhooks/endpoints').send({ environment: 'SANDBOX', url: `${shopUrl}/hook` });
    const connected = await connect({ merchantKey: KEY });
    expect(connected.body.connection).toMatchObject({ status: 'ACTIVE', healthStatus: 'HEALTHY' });
    connectionId = connected.body.connection.id;
  });

  afterAll(async () => {
    if (connectionId) await agent.patch(`/api/v1/providers/connections/${connectionId}/lifecycle`).send({ action: 'disconnect' });
    await app?.close();
    await prisma?.$disconnect();
    paytm?.close();
    shop?.close();
  });
  beforeEach(() => {
    down = false;
  });

  const connect = (credentials: Record<string, string>, merchantId = MID, merchantEntityRef = 'paytm-main') =>
    agent.post('/api/v1/providers/connections').send({
      environment: 'SANDBOX',
      providerCode: 'paytm',
      merchantEntityRef,
      displayLabel: 'Paytm test',
      isDefault: true,
      config: { merchantId },
      credentials,
    });

  const order = async (amount = '199.00') => {
    const orderId = `PTM_${Date.now()}_${n++}`;
    const res = await request(app.getHttpServer())
      .post('/api/create-order')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(form({ customer_mobile: '9876543210', user_token: userToken, amount, order_id: orderId, redirect_url: 'https://merchant.example/return' }));
    expect(res.body).toMatchObject({ status: true });
    const row = await prisma.paymentOrder.findFirstOrThrow({ where: { merchantOrderId: orderId }, include: { attempts: true } });
    expect(row.attempts[0]!.providerCode).toBe('paytm');
    return { orderId, id: row.id, ref: row.attempts[0]!.providerOrderRef, token: String(res.body.result.payment_url).split('/payment/')[1]! };
  };
  const start = (token: string) => request(app.getHttpServer()).post(`/api/checkout/${token}/start`);
  const session = async (token: string) => (await request(app.getHttpServer()).get(`/api/checkout/${token}`)).body;
  const get = (id: string) => prisma.paymentOrder.findUniqueOrThrow({ where: { id } });
  const callback = (path: string, fields: Record<string, string>) =>
    request(app.getHttpServer()).post(path).set('Content-Type', 'application/x-www-form-urlencoded').send(form(fields));
  const signed = (o: { ref: string }, status = 'TXN_SUCCESS') => {
    const f = { ORDERID: o.ref, MID, TXNID: `T${o.ref}`, STATUS: status, TXNAMOUNT: '199.00' };
    return { ...f, CHECKSUMHASH: signPaytm(paytmParamString(f), KEY) };
  };
  const due = (id: string, data: object = {}) =>
    prisma.paymentOrder.update({ where: { id }, data: { nextPollAt: new Date(Date.now() - 1000), lastPolledAt: null, ...data } });

  it('refuses a wrong key, never shows the key, and keeps one connection for one account', async () => {
    const wrong = await connect({ merchantKey: 'wrong-key-123456' }, MID, 'paytm-wrong');
    expect(wrong.body.connection).toMatchObject({ status: 'ACTION_REQUIRED', errorCategory: 'AUTHENTICATION' });
    const list = await agent.get('/api/v1/providers/connections');
    expect(JSON.stringify(list.body)).not.toContain(KEY);
    const other = await connect({ merchantKey: KEY }, 'AnotherMid0001');
    expect(other.status).toBe(400);
  });

  it('customer pays, comes back, order is verified and the merchant is told once', async () => {
    const o = await order();
    expect(await session(o.token)).toMatchObject({ canPay: true, paymentStarted: false, txnStatus: 'PENDING' });
    const page = await start(o.token);
    expect(page.body.action).toContain('/theia/api/v1/showPaymentPage?');
    expect(page.body.fields).toEqual({ mid: MID, orderId: o.ref, txnToken: `token-${o.ref}` });

    payments.set(o.ref, { status: 'TXN_SUCCESS', code: '01', amount: '199.00' });
    const back = await callback(`/api/provider-callbacks/paytm/${connectionId}/return/${o.token}`, signed(o));
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(`https://gateway.example/payment/${o.token}`);
    await callback(`/api/provider-callbacks/paytm/${connectionId}`, signed(o));

    expect(await get(o.id)).toMatchObject({ internalStatus: 'VERIFIED_SUCCESS', externalTxnStatus: 'SUCCESS', verifiedUtr: `UTR${o.ref.slice(-8)}` });
    expect(await session(o.token)).toMatchObject({ canPay: false, txnStatus: 'SUCCESS', redirectUrl: 'https://merchant.example/return' });
    expect(shopHooks.filter((h) => h.includes(o.orderId))).toHaveLength(1);
    expect((await start(o.token)).status).toBe(400);
  });

  it('a forged return changes nothing, and a signed one is not believed before Paytm confirms', async () => {
    const o = await order();
    await start(o.token);
    const path = `/api/provider-callbacks/paytm/${connectionId}/return/${o.token}`;
    expect((await callback(path, { ...signed(o), CHECKSUMHASH: 'forged' })).status).toBe(303);
    payments.set(o.ref, { status: 'PENDING', code: '402', amount: '199.00' });
    await callback(path, signed(o));
    expect((await get(o.id)).externalTxnStatus).toBe('PENDING');
  });

  it('customer closed the page: the schedule finds the payment, two servers at once ask only once', async () => {
    const o = await order();
    await start(o.token);
    payments.set(o.ref, { status: 'TXN_SUCCESS', code: '01', amount: '199.00' });
    await due(o.id);
    const before = statusCalls;
    await Promise.all([verification.verify(o.id), verification.verify(o.id), verification.verify(o.id)]);
    expect(statusCalls - before).toBe(1);
    expect((await get(o.id)).internalStatus).toBe('VERIFIED_SUCCESS');
    expect(shopHooks.filter((h) => h.includes(o.orderId))).toHaveLength(1);
  });

  it("the merchant's own status request gets the current answer", async () => {
    const o = await order();
    await start(o.token);
    payments.set(o.ref, { status: 'TXN_SUCCESS', code: '01', amount: '199.00' });
    const res = await request(app.getHttpServer())
      .post('/api/check-order-status')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(form({ user_token: userToken, order_id: o.orderId }));
    expect(res.body.result).toMatchObject({ txnStatus: 'SUCCESS', amount: '199' });
  });

  it('a wrong amount or another account is held for review, never paid', async () => {
    for (const p of [{ amount: '1.00' }, { amount: '199.00', mid: 'SomebodyElse' }]) {
      const o = await order();
      await start(o.token);
      payments.set(o.ref, { status: 'TXN_SUCCESS', code: '01', ...p });
      await verification.verify(o.id);
      expect(await get(o.id)).toMatchObject({ internalStatus: 'REVIEW_REQUIRED', externalTxnStatus: 'PENDING' });
    }
  });

  it('a failed try stays open while the customer can retry, and an outage is never a failure', async () => {
    const o = await order();
    await start(o.token);
    payments.set(o.ref, { status: 'TXN_FAILURE', code: '227', amount: '199.00' });
    await verification.verify(o.id);
    expect((await get(o.id)).externalTxnStatus).toBe('PENDING');
    down = true;
    await due(o.id);
    await prisma.providerAttempt.updateMany({ where: { paymentOrderId: o.id }, data: { updatedAt: new Date(Date.now() - 30 * MINUTE) } });
    await verification.verify(o.id);
    expect((await get(o.id)).externalTxnStatus).toBe('PENDING');
    down = false;
    await due(o.id);
    await verification.verify(o.id);
    expect((await get(o.id)).internalStatus).toBe('VERIFIED_FAILURE');
  });

  it('expires only after Paytm says nobody paid; the worker leaves these orders alone', async () => {
    const late = await order();
    const never = await order();
    await start(late.token);
    payments.set(late.ref, { status: 'TXN_SUCCESS', code: '01', amount: '199.00' });
    for (const o of [late, never]) await due(o.id, { checkoutExpiresAt: new Date(Date.now() - 5 * MINUTE) });
    await runOrderExpirySweep(prisma);
    await runBoundedStatusPollingSweep(prisma);
    expect((await get(late.id)).internalStatus).toBe('CHECKOUT_READY');
    expect((await start(never.token)).status).toBe(410);
    await verification.sweep();
    expect((await get(late.id)).internalStatus).toBe('VERIFIED_SUCCESS');
    // The provider's page could still be open for a few minutes
    expect((await get(never.id)).internalStatus).toBe('CHECKOUT_READY');
    await due(never.id, { checkoutExpiresAt: new Date(Date.now() - 21 * MINUTE) });
    await verification.sweep();
    expect((await get(never.id)).internalStatus).toBe('EXPIRED');
  });

  it('hands an order without a final answer to a person after three days', async () => {
    const o = await order();
    payments.set(o.ref, { status: 'PENDING', code: '402', amount: '199.00' });
    await due(o.id, { checkoutExpiresAt: new Date(Date.now() - 73 * 60 * MINUTE) });
    await verification.verify(o.id);
    expect((await get(o.id)).nextPollAt).toBeNull();
    expect(await prisma.reconciliationIssue.count({ where: { paymentOrderId: o.id, category: 'PENDING_TOO_LONG' } })).toBe(1);
  });
});
