'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { apiFetch } from '@/lib/api';

interface PlanRow {
  id: string;
  code: string;
  name: string;
  priceInr: string;
  monthlyOrderLimit: number;
  rateLimitPerMinute: number;
  liveAccessEnabled: boolean;
}

export default function AdminPlansPage() {
  const [plans, setPlans] = useState<PlanRow[]>([]);

  useEffect(() => {
    apiFetch<{ plans: PlanRow[] }>('/api/v1/admin/plans')
      .then((res) => setPlans(res.plans))
      .catch(() => {});
  }, []);

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Plans & Quotas</h1>
        <div className="grid gap-4 sm:grid-cols-2">
          {plans.map((p) => (
            <div key={p.id} className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-900">{p.name}</span>
                <span className="font-mono text-xs text-slate-500">{p.code}</span>
              </div>
              <div className="mt-2 tabular-nums text-xl font-semibold text-slate-900">
                ₹{p.priceInr}
              </div>
              <div className="mt-3 space-y-1 text-xs text-slate-600">
                <div>Monthly order limit: {p.monthlyOrderLimit}</div>
                <div>Rate limit: {p.rateLimitPerMinute} req/min</div>
                <div>Live access: {p.liveAccessEnabled ? 'Enabled' : 'Sandbox only'}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </AdminShell>
  );
}
