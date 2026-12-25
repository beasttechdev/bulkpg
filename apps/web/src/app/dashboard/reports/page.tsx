'use client';

import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { API_URL, apiFetch } from '@/lib/api';

interface ReportSummary {
  timezone: string;
  totalOrders: number;
  verifiedCount: number;
  verifiedVolumeInr: string;
  successRatePct: number;
  openReconciliationIssues: number;
  byProvider: Array<{
    providerCode: string;
    totalCount: number;
    verifiedCount: number;
    failedCount: number;
    verifiedVolumeInr: string;
  }>;
  byStatus: Array<{
    status: string;
    count: number;
    volumeInr: string;
  }>;
}

export default function ReportsPage() {
  const [environment, setEnvironment] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState<ReportSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams({ environment });
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    apiFetch<ReportSummary>(`/api/v1/reports/summary?${params.toString()}`)
      .then((res) => {
        setData(res);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Unable to load reports'));
  }, [environment, from, to]);

  const exportUrl = `${API_URL}/api/v1/orders/export.csv?environment=${environment}${from ? `&from=${from}` : ''}${to ? `&to=${to}` : ''}`;

  return (
    <MerchantShell environment={environment} onEnvironmentChange={setEnvironment}>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Payment Reports
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Verified orchestration summary by provider and status ({data?.timezone ?? 'IST'}).
            </p>
          </div>
          <a
            href={exportUrl}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-4 w-4" /> Export CSV Report
          </a>
        </div>

        <div className="flex flex-wrap gap-3 rounded-xl border border-slate-200 bg-white p-4">
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            aria-label="From date"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            aria-label="To date"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Total Orders</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              {data?.totalOrders ?? 0}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Verified Volume</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-emerald-700">
              ₹{data?.verifiedVolumeInr ?? '0.00'}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Verification Rate</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              {data?.successRatePct ?? 0}%
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Open Reconciliation</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-amber-700">
              {data?.openReconciliationIssues ?? 0}
            </div>
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="text-base font-semibold text-slate-900">Breakdown by Provider</h2>
            <table className="mt-4 min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-3 py-2">Provider</th>
                  <th className="px-3 py-2">Orders</th>
                  <th className="px-3 py-2">Verified</th>
                  <th className="px-3 py-2">Volume (INR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {(data?.byProvider ?? []).map((p) => (
                  <tr key={p.providerCode}>
                    <td className="px-3 py-2 font-mono text-slate-900">{p.providerCode}</td>
                    <td className="px-3 py-2 tabular-nums">{p.totalCount}</td>
                    <td className="px-3 py-2 tabular-nums text-emerald-700">{p.verifiedCount}</td>
                    <td className="px-3 py-2 tabular-nums font-medium">₹{p.verifiedVolumeInr}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="text-base font-semibold text-slate-900">Breakdown by Status</h2>
            <table className="mt-4 min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-3 py-2">Internal Status</th>
                  <th className="px-3 py-2">Count</th>
                  <th className="px-3 py-2">Volume (INR)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {(data?.byStatus ?? []).map((s) => (
                  <tr key={s.status}>
                    <td className="px-3 py-2">
                      <StatusBadge status={s.status} />
                    </td>
                    <td className="px-3 py-2 tabular-nums">{s.count}</td>
                    <td className="px-3 py-2 tabular-nums font-medium">₹{s.volumeInr}</td>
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
