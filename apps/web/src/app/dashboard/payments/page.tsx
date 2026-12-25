'use client';

import { useCallback, useEffect, useState } from 'react';
import { Download, RefreshCw, Search, X } from 'lucide-react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { API_URL, apiFetch } from '@/lib/api';

interface OrderRow {
  id: string;
  merchantOrderId: string;
  branchCode: string;
  environment: string;
  providerCode: string;
  providerOrderRef: string | null;
  amountInr: string;
  currency: string;
  customerMobileMasked: string;
  internalStatus: string;
  externalTxnStatus: string;
  verifiedUtr: string | null;
  remark1: string;
  remark2: string;
  createdAtIst: string;
}

interface OrderDetail {
  order: OrderRow & {
    redirectUrl: string;
    checkoutExpiresAt: string;
    refundsSupported: boolean;
    settlementsSupported: boolean;
  };
  routingDecision: {
    providerCode: string;
    selectedConnectionId: string;
    connectionVersion: number;
    reason: string;
    createdAt: string;
  } | null;
  attempts: Array<{ id: string; providerCode: string; providerOrderRef: string; status: string; createdAt: string }>;
  observations: Array<{ id: string; providerCode: string; observedStatus: string; observedAt: string }>;
  timeline: Array<{ id: string; fromStatus: string; toStatus: string; reason: string; actorType: string; createdAt: string }>;
  webhookDeliveries: Array<{
    id: string;
    eventId: string;
    url: string;
    status: string;
    responseStatus: number | null;
    latencyMs: number | null;
    errorCategory: string | null;
    createdAt: string;
  }>;
}

export default function PaymentsPage() {
  const [environment, setEnvironment] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const [status, setStatus] = useState('');
  const [provider, setProvider] = useState('');
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<OrderDetail | null>(null);
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null);

  const loadOrders = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams({
      environment,
      page: String(page),
      pageSize: '15',
    });
    if (status) params.set('status', status);
    if (provider) params.set('provider', provider);
    if (search.trim()) params.set('search', search.trim());
    if (from) params.set('from', from);
    if (to) params.set('to', to);

    try {
      const res = await apiFetch<{
        orders: OrderRow[];
        pagination: { totalPages: number };
      }>(`/api/v1/orders?${params.toString()}`);
      setOrders(res.orders);
      setTotalPages(res.pagination.totalPages);
    } finally {
      setLoading(false);
    }
  }, [environment, status, provider, search, from, to, page]);

  useEffect(() => {
    void loadOrders();
  }, [loadOrders]);

  const openDetail = async (id: string) => {
    setRefreshMsg(null);
    const res = await apiFetch<OrderDetail>(`/api/v1/orders/${encodeURIComponent(id)}`);
    setSelected(res);
  };

  const refreshOrder = async (id: string) => {
    setRefreshMsg(null);
    try {
      const res = await apiFetch<{ message?: string; observedStatus?: string }>(
        `/api/v1/orders/${encodeURIComponent(id)}/refresh-status`,
        { method: 'POST' },
      );
      setRefreshMsg(res.message ?? `Authoritative refresh complete (observed: ${res.observedStatus ?? 'PENDING'}).`);
      await openDetail(id);
      await loadOrders();
    } catch (err) {
      setRefreshMsg(err instanceof Error ? err.message : 'Refresh failed');
    }
  };

  const exportUrl = `${API_URL}/api/v1/orders/export.csv?environment=${environment}${status ? `&status=${status}` : ''}${provider ? `&provider=${provider}` : ''}${from ? `&from=${from}` : ''}${to ? `&to=${to}` : ''}`;

  return (
    <MerchantShell environment={environment} onEnvironmentChange={setEnvironment}>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Transaction Control Center
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Authoritative orders with routing audit, masked customer mobiles, and IST timestamps
              (Asia/Kolkata).
            </p>
          </div>
          <a
            href={exportUrl}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-4 w-4" />
            Export CSV
          </a>
        </div>

        <div className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-5">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              placeholder="Search order_id..."
              value={search}
              onChange={(e) => {
                setPage(1);
                setSearch(e.target.value);
              }}
              className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <select
            value={provider}
            onChange={(e) => {
              setPage(1);
              setProvider(e.target.value);
            }}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700"
          >
            <option value="">All Providers</option>
            <option value="mock">Sandbox Mock</option>
            <option value="mock_secondary">Sandbox Mock Secondary</option>
            <option value="paytm">Paytm (Blocked)</option>
          </select>
          <select
            value={status}
            onChange={(e) => {
              setPage(1);
              setStatus(e.target.value);
            }}
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700"
          >
            <option value="">All Statuses</option>
            <option value="VERIFIED_SUCCESS">Verified Success</option>
            <option value="CHECKOUT_READY">Checkout Ready</option>
            <option value="PENDING">Pending</option>
            <option value="VERIFIED_FAILURE">Verified Failure</option>
            <option value="EXPIRED">Expired</option>
            <option value="REVIEW_REQUIRED">Review Required</option>
          </select>
          <input
            type="date"
            value={from}
            onChange={(e) => {
              setPage(1);
              setFrom(e.target.value);
            }}
            aria-label="From date"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700"
          />
          <input
            type="date"
            value={to}
            onChange={(e) => {
              setPage(1);
              setTo(e.target.value);
            }}
            aria-label="To date"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700"
          />
        </div>

        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs font-medium text-slate-500">
              <tr>
                <th className="px-4 py-3">Order ID</th>
                <th className="px-4 py-3">Provider</th>
                <th className="px-4 py-3">Amount</th>
                <th className="px-4 py-3">Customer Mobile</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">UTR</th>
                <th className="px-4 py-3">Created (IST)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {loading && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    Loading orders...
                  </td>
                </tr>
              )}
              {!loading && orders.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    No payment orders found for current filters.
                  </td>
                </tr>
              )}
              {!loading &&
                orders.map((o) => (
                  <tr
                    key={o.id}
                    onClick={() => void openDetail(o.id)}
                    className="cursor-pointer hover:bg-slate-50"
                  >
                    <td className="px-4 py-3 font-mono text-xs font-medium text-indigo-700">
                      {o.merchantOrderId}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">{o.providerCode}</td>
                    <td className="px-4 py-3 tabular-nums font-medium text-slate-900">
                      ₹{o.amountInr}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">
                      {o.customerMobileMasked}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={o.internalStatus} />
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">
                      {o.verifiedUtr ?? '—'}
                    </td>
                    <td className="px-4 py-3 tabular-nums text-xs text-slate-600">
                      {o.createdAtIst}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between text-xs text-slate-600">
          <span>
            Page {page} of {totalPages}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-medium disabled:opacity-40"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-medium disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/30">
          <div className="h-full w-full max-w-lg overflow-y-auto border-l border-slate-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 pb-4">
              <div>
                <h2 className="font-mono text-base font-semibold text-slate-900">
                  {selected.order.merchantOrderId}
                </h2>
                <div className="mt-1 flex items-center gap-2">
                  <StatusBadge status={selected.order.internalStatus} />
                  <StatusBadge status={selected.order.environment} />
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="Close drawer"
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshOrder(selected.order.id)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-800 hover:bg-indigo-100"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh Authoritative Status
              </button>
              <span className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-500">
                Refunds: {selected.order.refundsSupported ? 'Enabled' : 'Unsupported by provider'}
              </span>
            </div>

            {refreshMsg && (
              <div className="mt-3 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
                {refreshMsg}
              </div>
            )}

            <div className="mt-5 space-y-5 text-sm">
              <div className="grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs">
                <div>
                  <div className="text-slate-500">Amount</div>
                  <div className="mt-0.5 tabular-nums font-semibold text-slate-900">
                    ₹{selected.order.amountInr} {selected.order.currency}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Customer Mobile</div>
                  <div className="mt-0.5 font-mono text-slate-900">
                    {selected.order.customerMobileMasked}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Verified UTR</div>
                  <div className="mt-0.5 font-mono text-slate-900">
                    {selected.order.verifiedUtr ?? 'Not available'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Created (IST)</div>
                  <div className="mt-0.5 tabular-nums text-slate-900">
                    {selected.order.createdAtIst}
                  </div>
                </div>
                {selected.routingDecision && (
                  <div className="col-span-2 border-t border-slate-200 pt-2">
                    <div className="text-slate-500">Immutable Routing Decision</div>
                    <div className="mt-0.5 text-slate-800">
                      <span className="font-mono">{selected.routingDecision.providerCode}</span> (v
                      {selected.routingDecision.connectionVersion}) —{' '}
                      {selected.routingDecision.reason}
                    </div>
                  </div>
                )}
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  State Timeline
                </h3>
                <ol className="mt-2 space-y-2 border-l-2 border-slate-200 pl-4">
                  {selected.timeline.map((t) => (
                    <li key={t.id} className="text-xs">
                      <div className="font-medium text-slate-900">
                        {t.fromStatus} → {t.toStatus}
                      </div>
                      <div className="text-slate-600">{t.reason}</div>
                      <div className="text-[11px] text-slate-400">
                        {t.actorType} • {new Date(t.createdAt).toLocaleString()}
                      </div>
                    </li>
                  ))}
                </ol>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Redacted Webhook Deliveries
                </h3>
                {selected.webhookDeliveries.length === 0 ? (
                  <p className="mt-1 text-xs text-slate-500">No webhook attempts recorded yet.</p>
                ) : (
                  <ul className="mt-2 space-y-2">
                    {selected.webhookDeliveries.map((w) => (
                      <li key={w.id} className="rounded-lg border border-slate-200 p-2.5 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-slate-700">{w.eventId}</span>
                          <StatusBadge status={w.status} />
                        </div>
                        <div className="mt-1 truncate text-slate-500">{w.url}</div>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          HTTP {w.responseStatus ?? '—'} • {w.latencyMs ?? 0}ms
                          {w.errorCategory ? ` • ${w.errorCategory}` : ''}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </MerchantShell>
  );
}
