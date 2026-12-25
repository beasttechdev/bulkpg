'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { CheckCircle2, Circle } from 'lucide-react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface SummaryData {
  totals: {
    totalOrders: number;
    verifiedCount: number;
    verifiedVolumeInr: string;
    pendingCount: number;
    pendingVolumeInr: string;
    failedCount: number;
    failedVolumeInr: string;
  };
  trend: Array<{ date: string; verifiedCount: number; volumeInr: number }>;
  setupChecklist: {
    providerConnected: boolean;
    apiKeyCreated: boolean;
    webhookConfigured: boolean;
    subscriptionStatus: string;
    planName: string;
  };
}

export default function DashboardOverviewPage() {
  const [environment, setEnvironment] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const [data, setData] = useState<SummaryData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    apiFetch<SummaryData>(`/api/v1/dashboard/summary?environment=${environment}`)
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load summary'));
  }, [environment]);

  const maxVol = Math.max(1, ...(data?.trend.map((t) => t.volumeInr) ?? [1]));

  return (
    <MerchantShell environment={environment} onEnvironmentChange={setEnvironment}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Merchant Overview
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Authoritative payment orchestration telemetry for {environment} environment.
            </p>
          </div>
          {data && <StatusBadge status={data.setupChecklist.subscriptionStatus} />}
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs font-medium text-slate-500">Verified Volume</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              ₹{data?.totals.verifiedVolumeInr ?? '0.00'}
            </div>
            <div className="mt-1 text-xs text-emerald-700">
              {data?.totals.verifiedCount ?? 0} verified transactions
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs font-medium text-slate-500">Pending Orders</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              {data?.totals.pendingCount ?? 0}
            </div>
            <div className="mt-1 tabular-nums text-xs text-amber-700">
              ₹{data?.totals.pendingVolumeInr ?? '0.00'} awaiting provider confirmation
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs font-medium text-slate-500">Failed / Expired</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              {data?.totals.failedCount ?? 0}
            </div>
            <div className="mt-1 tabular-nums text-xs text-slate-500">
              ₹{data?.totals.failedVolumeInr ?? '0.00'} non-completed
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs font-medium text-slate-500">Current Plan</div>
            <div className="mt-2 text-lg font-semibold text-slate-900">
              {data?.setupChecklist.planName ?? '—'}
            </div>
            <Link
              href="/dashboard/billing"
              className="mt-1 inline-block text-xs font-medium text-indigo-600 hover:text-indigo-700"
            >
              View limits & invoices →
            </Link>
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-white p-6 lg:col-span-2">
            <h2 className="text-sm font-semibold text-slate-900">7-Day Verified Volume (INR)</h2>
            <div className="mt-6 flex h-44 items-end gap-3">
              {(data?.trend ?? []).map((day) => {
                const heightPct = Math.max(4, Math.round((day.volumeInr / maxVol) * 100));
                return (
                  <div key={day.date} className="flex flex-1 flex-col items-center gap-2">
                    <div className="tabular-nums text-[11px] text-slate-500">
                      ₹{day.volumeInr}
                    </div>
                    <div className="flex h-28 w-full items-end rounded-md bg-slate-100 p-1">
                      <div
                        className="w-full rounded bg-indigo-600 transition-all"
                        style={{ height: `${heightPct}%` }}
                      />
                    </div>
                    <div className="text-[11px] text-slate-500">{day.date.slice(5)}</div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="text-sm font-semibold text-slate-900">Quick Setup Checklist</h2>
            <p className="mt-1 text-xs text-slate-500">
              Complete these steps to test end-to-end orchestration in Sandbox.
            </p>
            <ul className="mt-4 space-y-3 text-sm">
              {[
                {
                  done: data?.setupChecklist.providerConnected ?? false,
                  label: 'Connect Sandbox Provider',
                  href: '/dashboard/providers',
                },
                {
                  done: data?.setupChecklist.apiKeyCreated ?? false,
                  label: 'Generate API Token',
                  href: '/dashboard/developers',
                },
                {
                  done: data?.setupChecklist.webhookConfigured ?? false,
                  label: 'Register Webhook URL',
                  href: '/dashboard/developers',
                },
              ].map((step) => (
                <li key={step.label} className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    {step.done ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    ) : (
                      <Circle className="h-4 w-4 text-slate-300" />
                    )}
                    <span className={step.done ? 'text-slate-600 line-through' : 'text-slate-900'}>
                      {step.label}
                    </span>
                  </div>
                  <Link
                    href={step.href}
                    className="text-xs font-medium text-indigo-600 hover:text-indigo-700"
                  >
                    Open
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </MerchantShell>
  );
}
