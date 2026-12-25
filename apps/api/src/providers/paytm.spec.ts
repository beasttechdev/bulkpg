import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConnectionContext } from '@payorch/contracts';
import { PaytmProviderAdapter } from './paytm.adapter';
import { paytmParamString, signPaytm, verifyPaytm } from './paytm-checksum';

const KEY = 'abcdefgh12345678';
const MID = 'TestMid0001';
const ctx = (over: Partial<ProviderConnectionContext> = {}): ProviderConnectionContext => ({
  connectionId: 'c1',
  organizationId: 'org1',
  environment: 'SANDBOX',
  providerCode: 'paytm',
  connectionVersion: 1,
  merchantEntityRef: 'default',
  config: { merchantId: MID },
  credentials: { merchantKey: KEY },
  ...over,
});

describe('Paytm checksum', () => {
  it('signs and verifies, with a new salt each time', () => {
    const a = signPaytm('x|y', KEY);
    expect(a).not.toBe(signPaytm('x|y', KEY));
    expect(verifyPaytm('x|y', KEY, a)).toBe(true);
    expect(verifyPaytm('x|z', KEY, a)).toBe(false);
    expect(verifyPaytm('x|y', 'zzzzzzzz12345678', a)).toBe(false);
    for (const bad of [undefined, '', 'nonsense', 12, 'A'.repeat(600)]) expect(verifyPaytm('x|y', KEY, bad)).toBe(false);
  });

  it('joins form fields by sorted name, without the signature, null as empty', () => {
    expect(paytmParamString({ b: '2', a: '1', CHECKSUMHASH: 'q', c: 'null', B: '0' })).toBe('0|1|2|');
  });
});

describe('PaytmProviderAdapter', () => {
  const adapter = new PaytmProviderAdapter();
  const http = vi.fn();
  vi.stubGlobal('fetch', http);
  afterEach(() => http.mockReset());
  const reply = (body: unknown, status = 200) => http.mockResolvedValueOnce(new Response(JSON.stringify({ head: {}, body }), { status }));
  const status = (resultStatus: string, resultCode: string, rest = {}) => reply({ resultInfo: { resultStatus, resultCode }, ...rest });

  it('activates only when Paytm issues a token; test and live never share a server', async () => {
    reply({ resultInfo: { resultStatus: 'S', resultCode: '0000' }, txnToken: 't' });
    expect(await adapter.verifyConnection(ctx())).toMatchObject({ ok: true, lifecycleStatus: 'ACTIVE', providerAccountRef: `paytm_mid_${MID}` });
    const [url, init] = http.mock.calls[0]!;
    expect(url).toContain('https://securestage.paytmpayments.com/');
    const sent = init.body as string;
    expect(sent).not.toContain(KEY);
    const signed = sent.slice('{"body":'.length, sent.lastIndexOf(',"head":'));
    expect(verifyPaytm(signed, KEY, JSON.parse(sent).head.signature)).toBe(true);
    expect(JSON.parse(sent).body.txnAmount).toEqual({ value: '1.00', currency: 'INR' });

    reply({ resultInfo: { resultStatus: 'F', resultCode: '2005', resultMsg: 'Checksum provided is invalid' } });
    const bad = await adapter.verifyConnection(ctx({ environment: 'LIVE' }));
    expect(bad).toMatchObject({ ok: false, lifecycleStatus: 'ACTION_REQUIRED', errorCategory: 'AUTHENTICATION' });
    expect(http.mock.calls[1]![0]).toContain('https://secure.paytmpayments.com/');
    expect(JSON.stringify(bad)).not.toContain(KEY);
  });

  it('refuses a key of the wrong length without asking Paytm', async () => {
    expect(await adapter.verifyConnection(ctx({ credentials: { merchantKey: 'short' } }))).toMatchObject({ ok: false, errorCategory: 'CONFIGURATION' });
    expect(http).not.toHaveBeenCalled();
  });

  it('reads a paid order with amount, account and bank reference', async () => {
    status('TXN_SUCCESS', '01', { orderId: 'o1', mid: MID, txnAmount: '199.50', bankTxnId: '4545' });
    expect(await adapter.checkStatus(ctx(), 'o1')).toMatchObject({ outcome: 'VERIFIED_SUCCESS', amountPaise: 19950n, utr: '4545', providerAccountRef: `paytm_mid_${MID}` });
  });

  it('never turns a Paytm problem into a failed payment', async () => {
    status('TXN_FAILURE', '501');
    await expect(adapter.checkStatus(ctx(), 'o1')).rejects.toMatchObject({ category: 'UNAVAILABLE' });
    http.mockRejectedValueOnce(new Error('down'));
    await expect(adapter.checkStatus(ctx(), 'o1')).rejects.toMatchObject({ category: 'UNAVAILABLE' });
    status('TXN_FAILURE', '227', { orderId: 'other' });
    await expect(adapter.checkStatus(ctx(), 'o1')).rejects.toMatchObject({ category: 'INDETERMINATE' });
    status('TXN_SUCCESS', '01', { orderId: 'o1', mid: MID, txnAmount: '' });
    await expect(adapter.checkStatus(ctx(), 'o1')).rejects.toMatchObject({ category: 'INDETERMINATE' });
  });

  it('tells failed, pending and never tried apart', async () => {
    status('TXN_FAILURE', '227', { orderId: 'o1' });
    expect((await adapter.checkStatus(ctx(), 'o1')).outcome).toBe('VERIFIED_FAILURE');
    status('PENDING', '402', { orderId: 'o1' });
    const pending = await adapter.checkStatus(ctx(), 'o1');
    expect(pending.outcome).toBe('PENDING');
    expect(pending.noPaymentAttempt).toBeUndefined();
    status('NO_RECORD_FOUND', '331');
    expect(await adapter.checkStatus(ctx(), 'o1')).toMatchObject({ outcome: 'PENDING', noPaymentAttempt: true });
  });

  it('believes the status API, not a signed callback', async () => {
    const form: Record<string, string> = { ORDERID: 'o1', MID, TXNID: 'T1', STATUS: 'TXN_SUCCESS', TXNAMOUNT: '1.00' };
    const event = (f: Record<string, string>) => ({ headers: {}, rawBody: '', parsedBody: f });
    const signed = { ...form, CHECKSUMHASH: signPaytm(paytmParamString(form), KEY) };
    status('PENDING', '402', { orderId: 'o1' });
    expect(await adapter.verifyAndNormalizeEvent(ctx(), event(signed))).toMatchObject({ valid: true, outcome: 'PENDING' });
    expect(await adapter.verifyAndNormalizeEvent(ctx(), event({ ...signed, TXNAMOUNT: '9.00' }))).toMatchObject({ valid: false });
    expect(await adapter.verifyAndNormalizeEvent(ctx(), event(form))).toMatchObject({ valid: false });
    expect(http).toHaveBeenCalledTimes(1);
  });
});
