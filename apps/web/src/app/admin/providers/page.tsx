'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface ProviderRow {
  code: string;
  displayName: string;
  description: string;
  isGloballyEnabled: boolean;
  supportsSandbox: boolean;
  supportsLive: boolean;
}

export default function AdminProvidersPage() {
  const [providers, setProviders] = useState<ProviderRow[]>([]);

  const load = async () => {
    const res = await apiFetch<{ providers: ProviderRow[] }>('/api/v1/admin/providers');
    setProviders(res.providers);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const toggle = async (code: string, isGloballyEnabled: boolean) => {
    await apiFetch(`/api/v1/admin/providers/${encodeURIComponent(code)}`, {
      method: 'PATCH',
      body: JSON.stringify({ isGloballyEnabled }),
    });
    await load();
  };

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Global Provider Catalog
        </h1>
        <div className="space-y-3">
          {providers.map((p) => (
            <div
              key={p.code}
              className="flex items-center justify-between rounded-xl border border-slate-200 bg-white p-5"
            >
              <div className="max-w-2xl">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-900">{p.displayName}</span>
                  <StatusBadge status={p.isGloballyEnabled ? 'ACTIVE' : 'DISABLED'} />
                </div>
                <p className="mt-1 text-xs text-slate-600">{p.description}</p>
              </div>
              <button
                type="button"
                onClick={() => void toggle(p.code, !p.isGloballyEnabled)}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                {p.isGloballyEnabled ? 'Disable Globally' : 'Enable Globally'}
              </button>
            </div>
          ))}
        </div>
      </div>
    </AdminShell>
  );
}
