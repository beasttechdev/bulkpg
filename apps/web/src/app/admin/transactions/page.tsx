'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface AdminTxnRow {
  id: string;
  organizationName: string;
  merchantOrderId: string;
  environment: string;
  providerCode: string;
  amountInr: string;
  customerMobileMasked: string;
  internalStatus: string;
  verifiedUtr: string | null;
  createdAtIst: string;
}

export default function AdminTransactionsPage() {
  const [txns, setTxns] = useState<AdminTxnRow[]>([]);
  const [status, setStatus] = useState('');

  useEffect(() => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    apiFetch<{ transactions: AdminTxnRow[] }>(`/api/v1/admin/transactions${qs}`)
      .then((res) => setTxns(res.transactions))
      .catch(() => {});
  }, [status]);

  return (
    <AdminShell>
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Cross-Tenant Transaction Monitor (Read-Only)
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Masked customer mobiles and immutable payment state. Super-admins cannot manually mark
              payments paid.
            </p>
          </div>
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
          >
            <option value="">All Statuses</option>
            <option value="VERIFIED_SUCCESS">Verified Success</option>
            <option value="PENDING">Pending</option>
            <option value="CHECKOUT_READY">Checkout Ready</option>
            <option value="VERIFIED_FAILURE">Verified Failure</option>
            <option value="REVIEW_REQUIRED">Review Required</option>
          </select>
        </div>

        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-slate-500">
              <tr>
                <th className="px-4 py-3">Tenant</th>
                <th className="px-4 py-3">Order ID</th>
                <th className="px-4 py-3">Provider</th>
                <th className="px-4 py-3">Amount</th>
                <th className="px-4 py-3">Mobile</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Created (IST)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {txns.map((t) => (
                <tr key={t.id}>
                  <td className="px-4 py-3 font-medium text-slate-900">{t.organizationName}</td>
                  <td className="px-4 py-3 font-mono">{t.merchantOrderId}</td>
                  <td className="px-4 py-3 font-mono text-slate-600">{t.providerCode}</td>
                  <td className="px-4 py-3 tabular-nums">₹{t.amountInr}</td>
                  <td className="px-4 py-3 font-mono text-slate-600">{t.customerMobileMasked}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={t.internalStatus} />
                  </td>
                  <td className="px-4 py-3 tabular-nums text-slate-500">{t.createdAtIst}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </AdminShell>
  );
}
