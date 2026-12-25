'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  liveApproved: boolean;
  subscriptionStatus: string;
  planName: string | null;
  memberCount: number;
  orderCount: number;
}

export default function AdminTenantsPage() {
  const [tenants, setTenants] = useState<TenantRow[]>([]);

  const load = async () => {
    const res = await apiFetch<{ tenants: TenantRow[] }>('/api/v1/admin/tenants');
    setTenants(res.tenants);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const updateTenant = async (id: string, patch: Record<string, unknown>) => {
    await apiFetch(`/api/v1/admin/tenants/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    await load();
  };

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Tenant Lifecycle</h1>
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500">
              <tr>
                <th className="px-4 py-3">Organization</th>
                <th className="px-4 py-3">Account State</th>
                <th className="px-4 py-3">Subscription</th>
                <th className="px-4 py-3">Orders</th>
                <th className="px-4 py-3">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {tenants.map((t) => (
                <tr key={t.id}>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{t.name}</div>
                    <div className="font-mono text-xs text-slate-500">{t.slug}</div>
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={t.status} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-700">{t.planName ?? 'None'}</span>
                      <StatusBadge status={t.subscriptionStatus} />
                    </div>
                  </td>
                  <td className="px-4 py-3 tabular-nums text-xs text-slate-700">{t.orderCount}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          void updateTenant(t.id, {
                            status: t.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE',
                          })
                        }
                        className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {t.status === 'ACTIVE' ? 'Suspend' : 'Activate'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void updateTenant(t.id, { liveApproved: !t.liveApproved })
                        }
                        className="rounded border border-indigo-300 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                      >
                        {t.liveApproved ? 'Revoke Live' : 'Approve Live'}
                      </button>
                    </div>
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
