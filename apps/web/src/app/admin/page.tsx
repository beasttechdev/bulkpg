'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface AdminStatus {
  services: {
    database: { healthy: boolean };
    queue: { healthy: boolean; driver: string };
    heartbeats: Array<{ serviceName: string; status: string; lastSeenAt: string }>;
  };
  metrics: {
    organizations: number;
    totalOrders: number;
  };
}

export default function AdminOverviewPage() {
  const [data, setData] = useState<AdminStatus | null>(null);

  useEffect(() => {
    apiFetch<AdminStatus>('/api/v1/admin/status')
      .then(setData)
      .catch(() => {});
  }, []);

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Platform Service Status
        </h1>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">PostgreSQL</div>
            <div className="mt-2">
              <StatusBadge status={data?.services.database.healthy ? 'HEALTHY' : 'UNKNOWN'} />
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Queue ({data?.services.queue.driver ?? '—'})</div>
            <div className="mt-2">
              <StatusBadge status={data?.services.queue.healthy ? 'HEALTHY' : 'UNHEALTHY'} />
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Total Organizations</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              {data?.metrics.organizations ?? 0}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="text-xs text-slate-500">Total Orders Orchestrated</div>
            <div className="mt-2 tabular-nums text-2xl font-semibold text-slate-900">
              {data?.metrics.totalOrders ?? 0}
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">Service Heartbeats</h2>
          <div className="mt-3 space-y-2 text-sm">
            {(data?.services.heartbeats ?? []).map((hb) => (
              <div
                key={hb.serviceName}
                className="flex items-center justify-between rounded-lg border border-slate-200 px-4 py-2.5"
              >
                <span className="font-mono text-xs font-medium text-slate-900">
                  {hb.serviceName}
                </span>
                <div className="flex items-center gap-3">
                  <StatusBadge status={hb.status} />
                  <span className="text-xs text-slate-500">
                    {new Date(hb.lastSeenAt).toLocaleString()}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </AdminShell>
  );
}
