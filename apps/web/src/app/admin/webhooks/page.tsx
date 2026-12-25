'use client';

import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface FailedWebhookRow {
  id: string;
  organizationName: string;
  eventId: string;
  orderId: string;
  url: string;
  status: string;
  responseStatus: number | null;
  errorCategory: string | null;
  attemptNumber: number;
  deadLetteredAt: string | null;
  createdAt: string;
}

export default function AdminWebhooksPage() {
  const [rows, setRows] = useState<FailedWebhookRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    const res = await apiFetch<{ failedWebhooks: FailedWebhookRow[] }>(
      '/api/v1/admin/webhooks/failed',
    );
    setRows(res.failedWebhooks);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const replay = async (id: string) => {
    setNotice(null);
    const res = await apiFetch<{ delivered: boolean; statusCode: number | null }>(
      `/api/v1/admin/webhooks/${encodeURIComponent(id)}/replay`,
      { method: 'POST' },
    );
    setNotice(
      res.delivered
        ? `Webhook replayed and delivered (HTTP ${res.statusCode}).`
        : `Replay attempted; destination returned HTTP ${res.statusCode ?? 'network error'}.`,
    );
    await load();
  };

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Failed & Dead-Lettered Webhooks
        </h1>
        {notice && (
          <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
            {notice}
          </div>
        )}
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-slate-500">
              <tr>
                <th className="px-4 py-3">Tenant / Order</th>
                <th className="px-4 py-3">Destination</th>
                <th className="px-4 py-3">Error / HTTP</th>
                <th className="px-4 py-3">Attempts</th>
                <th className="px-4 py-3">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                    No failed or dead-lettered webhooks.
                  </td>
                </tr>
              )}
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{r.organizationName}</div>
                    <div className="font-mono text-slate-500">{r.orderId}</div>
                  </td>
                  <td className="px-4 py-3 max-w-xs truncate font-mono text-slate-600">{r.url}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1.5">
                      <StatusBadge status={r.deadLetteredAt ? 'DLQ' : r.status} />
                      <span>{r.errorCategory ?? r.responseStatus ?? '—'}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 tabular-nums">{r.attemptNumber}</td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => void replay(r.id)}
                      className="inline-flex items-center gap-1 rounded border border-slate-300 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <RotateCcw className="h-3 w-3" /> Replay
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </AdminShell>
  );
}
