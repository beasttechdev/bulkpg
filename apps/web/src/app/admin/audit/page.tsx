'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { apiFetch } from '@/lib/api';

interface GlobalAuditRow {
  id: string;
  action: string;
  actorScope: string;
  actorEmail: string | null;
  organizationName: string | null;
  targetType: string;
  createdAt: string;
}

export default function AdminAuditPage() {
  const [events, setEvents] = useState<GlobalAuditRow[]>([]);

  useEffect(() => {
    apiFetch<{ auditEvents: GlobalAuditRow[] }>('/api/v1/admin/audit-logs')
      .then((res) => setEvents(res.auditEvents))
      .catch(() => {});
  }, []);

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Global Audit Log</h1>
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-slate-500">
              <tr>
                <th className="px-4 py-3">Action</th>
                <th className="px-4 py-3">Organization</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {events.map((ev) => (
                <tr key={ev.id}>
                  <td className="px-4 py-2.5 font-mono text-slate-900">{ev.action}</td>
                  <td className="px-4 py-2.5 text-slate-600">{ev.organizationName ?? 'Platform'}</td>
                  <td className="px-4 py-2.5 text-slate-600">{ev.actorEmail ?? ev.actorScope}</td>
                  <td className="px-4 py-2.5 text-slate-500">
                    {new Date(ev.createdAt).toLocaleString()}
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
