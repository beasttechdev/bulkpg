'use client';

import { useEffect, useState } from 'react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface BillingOverview {
  subscription: {
    status: string;
    currentPeriodStart: string;
    currentPeriodEnd: string;
    plan: {
      name: string;
      code: string;
      priceInr: string;
      monthlyOrderLimit: number;
      rateLimitPerMinute: number;
      liveAccessEnabled: boolean;
    };
  } | null;
  usage: {
    periodKey: string;
    sandboxOrders: number;
    liveOrders: number;
  };
  invoices: Array<{
    id: string;
    invoiceNumber: string;
    amountInr: string;
    currency: string;
    status: string;
    issuedAt: string;
  }>;
  availablePlans: Array<{
    id: string;
    code: string;
    name: string;
    description: string;
    priceInr: string;
    monthlyOrderLimit: number;
    rateLimitPerMinute: number;
    liveAccessEnabled: boolean;
  }>;
}

export default function BillingPage() {
  const [data, setData] = useState<BillingOverview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const res = await apiFetch<BillingOverview>('/api/v1/billing/overview');
    setData(res);
  };

  useEffect(() => {
    void load().catch((err) => setError(err instanceof Error ? err.message : 'Unable to load billing'));
  }, []);

  const changePlan = async (planCode: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ invoice: { invoiceNumber: string } }>(
        '/api/v1/billing/change-plan',
        {
          method: 'POST',
          body: JSON.stringify({ planCode }),
        },
      );
      setNotice(`Subscription updated to "${planCode}" (Invoice ${res.invoice.invoiceNumber}).`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to change plan');
    }
  };

  const limit = data?.subscription?.plan.monthlyOrderLimit ?? 1;
  const used = (data?.usage.sandboxOrders ?? 0) + (data?.usage.liveOrders ?? 0);
  const pct = Math.min(100, Math.round((used / limit) * 100));

  return (
    <MerchantShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Subscription & Usage Limits
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            SaaS subscription billing is completely separate from merchant payment settlement.
            Existing orders remain trackable even if a plan expires.
          </p>
        </div>

        {notice && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            {notice}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        {data?.subscription && (
          <div className="grid gap-6 md:grid-cols-2">
            <div className="rounded-xl border border-slate-200 bg-white p-6">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold text-slate-900">
                  {data.subscription.plan.name}
                </h2>
                <StatusBadge status={data.subscription.status} />
              </div>
              <div className="mt-3 tabular-nums text-2xl font-semibold text-slate-900">
                ₹{data.subscription.plan.priceInr}{' '}
                <span className="text-xs font-normal text-slate-500">/ 30 days</span>
              </div>
              <dl className="mt-4 space-y-1.5 text-xs text-slate-600">
                <div className="flex justify-between">
                  <dt>Period ends</dt>
                  <dd className="tabular-nums text-slate-900">
                    {new Date(data.subscription.currentPeriodEnd).toLocaleDateString()}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt>Rate limit</dt>
                  <dd className="tabular-nums text-slate-900">
                    {data.subscription.plan.rateLimitPerMinute} req/min
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt>Live environment entitlement</dt>
                  <dd className="text-slate-900">
                    {data.subscription.plan.liveAccessEnabled
                      ? 'Included (pending approval)'
                      : 'Sandbox only'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-6">
              <h2 className="text-base font-semibold text-slate-900">
                Monthly Order Quota ({data.usage.periodKey})
              </h2>
              <div className="mt-3 flex items-baseline justify-between">
                <span className="tabular-nums text-2xl font-semibold text-slate-900">{used}</span>
                <span className="tabular-nums text-xs text-slate-500">of {limit} orders</span>
              </div>
              <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div className="h-full rounded-full bg-indigo-600" style={{ width: `${pct}%` }} />
              </div>
              <div className="mt-3 flex justify-between text-xs text-slate-500">
                <span>Sandbox: {data.usage.sandboxOrders}</span>
                <span>Live: {data.usage.liveOrders}</span>
              </div>
            </div>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">Available Plans</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            {(data?.availablePlans ?? []).map((p) => (
              <div key={p.id} className="rounded-lg border border-slate-200 p-4">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900">{p.name}</span>
                  <span className="tabular-nums text-sm font-semibold text-slate-900">
                    ₹{p.priceInr}
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-600">{p.description}</p>
                <div className="mt-2 text-xs text-slate-500">
                  {p.monthlyOrderLimit} orders/mo • {p.rateLimitPerMinute} req/min
                </div>
                <button
                  type="button"
                  onClick={() => void changePlan(p.code)}
                  className="mt-3 rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-800 hover:bg-indigo-100"
                >
                  {data?.subscription?.plan.code === p.code ? 'Renew Current Plan' : 'Switch Plan'}
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">Billing History & Invoices</h2>
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th className="px-4 py-2.5">Invoice</th>
                  <th className="px-4 py-2.5">Amount</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Issued</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {(data?.invoices ?? []).map((inv) => (
                  <tr key={inv.id}>
                    <td className="px-4 py-3 font-mono text-xs">{inv.invoiceNumber}</td>
                    <td className="px-4 py-3 tabular-nums">₹{inv.amountInr}</td>
                    <td className="px-4 py-3">
                      <StatusBadge status={inv.status} />
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {new Date(inv.issuedAt).toLocaleDateString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </MerchantShell>
  );
}
