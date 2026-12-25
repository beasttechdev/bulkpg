'use client';

import { useParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Clock, ExternalLink, ShieldCheck, XCircle } from 'lucide-react';
import { ApiError, apiFetch, BRAND_NAME } from '@/lib/api';
import { StatusBadge } from '@/components/status-badge';

interface CheckoutSession {
  merchantName: string;
  orderId: string;
  amountInr: string;
  currency: string;
  environment: 'SANDBOX' | 'LIVE';
  internalStatus: string;
  txnStatus: 'PENDING' | 'SUCCESS' | 'FAILED';
  verifiedUtr: string | null;
  providerCode: string;
  providerName: string;
  expiresAt: string;
  createdAtIst: string;
  isSandboxMock: boolean;
  redirectUrl: string | null;
  canPay: boolean;
  paymentStarted: boolean;
}

const MOCK_SCENARIOS = [
  { id: 'success', label: 'Simulate Verified Success', style: 'bg-emerald-600 text-white hover:bg-emerald-700' },
  { id: 'failure', label: 'Simulate Verified Failure', style: 'bg-red-600 text-white hover:bg-red-700' },
  { id: 'pending', label: 'Keep Pending', style: 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50' },
  { id: 'timeout', label: 'Simulate Provider Timeout', style: 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50' },
  { id: 'duplicate_callback', label: 'Simulate Duplicate Callback', style: 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50' },
  { id: 'invalid_signature', label: 'Simulate Invalid Signature', style: 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100' },
  { id: 'amount_mismatch', label: 'Simulate Amount Mismatch (Reconciliation)', style: 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100' },
  { id: 'account_mismatch', label: 'Simulate Account Mismatch (Reconciliation)', style: 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100' },
] as const;

export default function HostedCheckoutPage() {
  const params = useParams<{ token: string }>();
  const [session, setSession] = useState<CheckoutSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadSession = useCallback(async () => {
    try {
      const data = await apiFetch<CheckoutSession>(
        `/api/checkout/${encodeURIComponent(params.token)}`,
      );
      setSession(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Payment session unavailable');
      setSession(null);
    } finally {
      setLoading(false);
    }
  }, [params.token]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  // The server asks the provider; this page only waits for its answer
  const waiting = Boolean(session?.paymentStarted && session.txnStatus === 'PENDING');
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void loadSession(), 11_000);
    return () => clearInterval(timer);
  }, [waiting, loadSession]);

  const payNow = async () => {
    setActing(true);
    setNotice(null);
    try {
      const page = await apiFetch<{ action: string; fields: Record<string, string> }>(
        `/api/checkout/${encodeURIComponent(params.token)}/start`,
        { method: 'POST' },
      );
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = page.action;
      for (const [name, value] of Object.entries(page.fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    } catch (err) {
      setNotice(
        err instanceof ApiError && err.status < 500
          ? err.message
          : 'The payment page could not be opened. You have not been charged. Please try again.',
      );
      setActing(false);
    }
  };

  const runMockScenario = async (scenario: string) => {
    setActing(true);
    setNotice(null);
    try {
      const res = await apiFetch<{
        session: CheckoutSession;
        callbackResult?: { accepted?: boolean; reason?: string };
      }>(`/api/checkout/${encodeURIComponent(params.token)}/mock-action`, {
        method: 'POST',
        body: JSON.stringify({ scenario }),
      });
      setSession(res.session);
      if (scenario === 'invalid_signature') {
        setNotice('Invalid provider callback signature was rejected safely; payment remains PENDING.');
      } else if (scenario === 'duplicate_callback') {
        setNotice('Duplicate provider callback processed idempotently without double-transition.');
      } else if (scenario === 'timeout') {
        setNotice('Provider timeout recorded; status remains PENDING until authoritative verification.');
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Simulation failed');
    } finally {
      setActing(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 py-8">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-indigo-600" />
            <span className="text-sm font-semibold text-slate-900">{BRAND_NAME} Checkout</span>
          </div>
          {session && <StatusBadge status={session.environment} />}
        </div>

        <div className="p-6">
          {loading && (
            <div className="py-12 text-center text-sm text-slate-500">
              Loading secure payment session...
            </div>
          )}

          {!loading && error && (
            <div className="py-8 text-center">
              <XCircle className="mx-auto h-10 w-10 text-red-500" />
              <h1 className="mt-3 text-lg font-semibold text-slate-900">Payment Link Unavailable</h1>
              <p className="mt-1 text-sm text-slate-600">{error}</p>
            </div>
          )}

          {!loading && session && (
            <div className="space-y-6">
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                <div className="text-xs font-medium text-slate-500">Paying Merchant</div>
                <div className="mt-0.5 text-base font-semibold text-slate-900">
                  {session.merchantName}
                </div>
                <div className="mt-4 flex items-baseline justify-between border-t border-slate-200 pt-3">
                  <span className="text-xs text-slate-500">Amount Due</span>
                  <span className="tabular-nums text-2xl font-semibold text-slate-900">
                    ₹{session.amountInr}{' '}
                    <span className="text-xs font-normal text-slate-500">{session.currency}</span>
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between text-xs text-slate-600">
                  <span>Order Reference</span>
                  <span className="font-mono text-slate-900">{session.orderId}</span>
                </div>
                <div className="mt-1 flex items-center justify-between text-xs text-slate-600">
                  <span>Provider</span>
                  <span>{session.providerName}</span>
                </div>
                <div className="mt-2 flex items-center justify-between text-xs text-slate-600">
                  <span>Status</span>
                  <StatusBadge status={session.internalStatus} />
                </div>
              </div>

              {session.txnStatus === 'SUCCESS' && (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-center">
                  <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-600" />
                  <h2 className="mt-2 text-base font-semibold text-emerald-900">
                    Payment Verified
                  </h2>
                  {session.verifiedUtr && (
                    <p className="mt-1 font-mono text-xs text-emerald-800">
                      UTR: {session.verifiedUtr}
                    </p>
                  )}
                </div>
              )}

              {session.txnStatus === 'FAILED' && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-center">
                  <XCircle className="mx-auto h-8 w-8 text-red-600" />
                  <h2 className="mt-2 text-base font-semibold text-red-900">
                    Payment Not Completed
                  </h2>
                  <p className="mt-1 text-xs text-red-700">
                    Final status: {session.internalStatus.replace(/_/g, ' ')}
                  </p>
                </div>
              )}

              {session.txnStatus === 'PENDING' && (
                <div className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="flex items-start gap-2.5 text-xs text-slate-600">
                    <Clock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                    <p>
                      {session.internalStatus === 'REVIEW_REQUIRED'
                        ? 'This payment is being checked by hand. Please do not pay again; contact the merchant.'
                        : session.paymentStarted
                          ? 'Waiting for the payment to be confirmed. If money was already taken, do not pay again: this page updates by itself.'
                          : session.canPay
                            ? 'You pay on the secure page of the payment provider. This page never asks for card numbers, passwords or OTPs.'
                            : 'Waiting for confirmation from the payment provider. This page never asks for card numbers, passwords or OTPs.'}
                    </p>
                  </div>
                </div>
              )}

              {notice && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2.5 text-xs text-indigo-900">
                  {notice}
                </div>
              )}

              {session.canPay && (
                <button
                  type="button"
                  disabled={acting}
                  onClick={() => void payNow()}
                  className={`w-full rounded-lg px-4 py-2.5 text-sm font-medium transition-colors disabled:opacity-50 ${
                    session.paymentStarted
                      ? 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                      : 'bg-indigo-600 text-white hover:bg-indigo-700'
                  }`}
                >
                  {acting
                    ? 'Opening payment page...'
                    : session.paymentStarted
                      ? 'I have not paid yet, open the payment page again'
                      : `Pay ₹${session.amountInr}`}
                </button>
              )}

              {session.isSandboxMock && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-4">
                  <div className="text-xs font-semibold text-amber-900">
                    Sandbox Deterministic Simulator
                  </div>
                  <p className="mt-1 text-xs text-amber-800">
                    Routes through signed provider callback verification and the authoritative order
                    state machine. Disabled in production.
                  </p>
                  <div className="mt-3 grid gap-2">
                    {MOCK_SCENARIOS.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        disabled={acting}
                        onClick={() => void runMockScenario(s.id)}
                        className={`w-full rounded-lg px-3 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${s.style}`}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {session.redirectUrl && (
                <a
                  href={session.redirectUrl}
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-800"
                >
                  Return to {session.merchantName}
                  <ExternalLink className="h-4 w-4" />
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      <p className="mt-4 max-w-md text-center text-xs text-slate-500">
        Powered by {BRAND_NAME} orchestration. Payments settle directly into the verified merchant
        provider account.
      </p>
    </div>
  );
}
