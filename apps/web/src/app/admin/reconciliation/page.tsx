'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface AdminReconIssue {
  id: string;
  organizationName: string;
  category: string;
  severity: string;
  status: string;
  orderId: string;
  amountInr: string;
  environment: string;
  internalStatus: string;
  notes: Array<{ id: string; authorScope: string; note: string; createdAt: string }>;
  createdAt: string;
}

export default function AdminReconciliationPage() {
  const [issues, setIssues] = useState<AdminReconIssue[]>([]);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});

  const load = async () => {
    const res = await apiFetch<{ issues: AdminReconIssue[] }>(
      '/api/v1/admin/reconciliation/issues',
    );
    setIssues(res.issues);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const updateStatus = async (id: string, status: string) => {
    await apiFetch(`/api/v1/admin/reconciliation/issues/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
    await load();
  };

  const addNote = async (id: string) => {
    const note = (noteDrafts[id] ?? '').trim();
    if (!note) return;
    await apiFetch(`/api/v1/admin/reconciliation/issues/${encodeURIComponent(id)}/notes`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
    setNoteDrafts((d) => ({ ...d, [id]: '' }));
    await load();
  };

  return (
    <AdminShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Platform Reconciliation Queue
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Support can assign and annotate reconciliation cases. Financial evidence and payment
            success status are immutable and cannot be overridden here.
          </p>
        </div>

        <div className="space-y-4">
          {issues.length === 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              No reconciliation incidents across tenants.
            </div>
          )}
          {issues.map((i) => (
            <div key={i.id} className="rounded-xl border border-slate-200 bg-white p-5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900">
                      {i.organizationName}
                    </span>
                    <span className="font-mono text-slate-600">{i.orderId}</span>
                    <StatusBadge status={i.category} />
                    <StatusBadge status={i.status} />
                  </div>
                  <div className="mt-1 text-slate-600">
                    ₹{i.amountInr} • {i.environment} • Order state: {i.internalStatus}
                  </div>
                </div>
                <select
                  value={i.status}
                  onChange={(e) => void updateStatus(i.id, e.target.value)}
                  className="rounded-md border border-slate-300 px-2.5 py-1 text-xs"
                >
                  <option value="OPEN">OPEN</option>
                  <option value="INVESTIGATING">INVESTIGATING</option>
                  <option value="RESOLVED">RESOLVED</option>
                </select>
              </div>

              {i.notes.length > 0 && (
                <div className="mt-3 space-y-1 border-t border-slate-100 pt-2.5">
                  {i.notes.map((n) => (
                    <div key={n.id} className="rounded bg-slate-50 px-2.5 py-1.5 text-slate-700">
                      <span className="font-semibold">{n.authorScope}:</span> {n.note}
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-3 flex gap-2">
                <input
                  type="text"
                  placeholder="Add support annotation..."
                  value={noteDrafts[i.id] ?? ''}
                  onChange={(e) => setNoteDrafts((d) => ({ ...d, [i.id]: e.target.value }))}
                  className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <button
                  type="button"
                  onClick={() => void addNote(i.id)}
                  className="rounded-lg bg-slate-900 px-3 py-1.5 font-medium text-white hover:bg-slate-800"
                >
                  Annotate
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </AdminShell>
  );
}
