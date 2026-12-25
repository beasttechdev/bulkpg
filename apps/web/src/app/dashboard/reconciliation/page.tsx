'use client';

import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface ReconIssue {
  id: string;
  category: string;
  severity: string;
  status: string;
  details: Record<string, unknown>;
  order: {
    id: string;
    merchantOrderId: string;
    amountInr: string;
    environment: string;
    internalStatus: string;
    externalTxnStatus: string;
  };
  notes: Array<{ id: string; authorScope: string; note: string; createdAt: string }>;
  createdAt: string;
}

export default function ReconciliationPage() {
  const [issues, setIssues] = useState<ReconIssue[]>([]);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const res = await apiFetch<{ issues: ReconIssue[] }>('/api/v1/reconciliation/issues');
    setIssues(res.issues);
  };

  useEffect(() => {
    void load().catch((err) => setError(err instanceof Error ? err.message : 'Unable to load issues'));
  }, []);

  const addNote = async (issueId: string) => {
    const note = (noteDrafts[issueId] ?? '').trim();
    if (!note) return;
    setError(null);
    await apiFetch(`/api/v1/reconciliation/issues/${encodeURIComponent(issueId)}/notes`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
    setNoteDrafts((d) => ({ ...d, [issueId]: '' }));
    setNotice('Case note appended to audit trail.');
    await load();
  };

  const reverify = async (issueId: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ refreshResult: { message?: string; observedStatus?: string } }>(
        `/api/v1/reconciliation/issues/${encodeURIComponent(issueId)}/reverify`,
        { method: 'POST' },
      );
      setNotice(
        res.refreshResult.message ??
          `Authorized re-verification executed (observed: ${res.refreshResult.observedStatus ?? 'PENDING'}).`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Re-verification failed');
    }
  };

  return (
    <MerchantShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Reconciliation Control Center
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Track pending-too-long, amount/account mismatch, late success, and disconnected
            provider cases. Manual review requests authorized provider re-verification and never
            silently declares a payment paid.
          </p>
        </div>

        {notice && (
          <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
            {notice}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="space-y-4">
          {issues.length === 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
              No reconciliation issues open. All verified transactions match expected order terms.
            </div>
          )}

          {issues.map((issue) => (
            <div key={issue.id} className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-slate-900">
                      {issue.order.merchantOrderId}
                    </span>
                    <StatusBadge status={issue.category} />
                    <StatusBadge status={issue.status} />
                  </div>
                  <div className="mt-1 text-xs text-slate-600">
                    Amount: ₹{issue.order.amountInr} • Public Status:{' '}
                    <span className="font-medium">{issue.order.externalTxnStatus}</span> • Internal:{' '}
                    {issue.order.internalStatus}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void reverify(issue.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-medium text-indigo-800 hover:bg-indigo-100"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Request Authorized Re-verification
                </button>
              </div>

              {issue.notes.length > 0 && (
                <div className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
                  {issue.notes.map((n) => (
                    <div key={n.id} className="rounded bg-slate-50 px-3 py-2 text-xs text-slate-700">
                      <span className="font-semibold text-slate-900">{n.authorScope}:</span>{' '}
                      {n.note}
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-3 flex gap-2">
                <input
                  type="text"
                  placeholder="Add investigation note (does not alter financial evidence)..."
                  value={noteDrafts[issue.id] ?? ''}
                  onChange={(e) =>
                    setNoteDrafts((prev) => ({ ...prev, [issue.id]: e.target.value }))
                  }
                  className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                />
                <button
                  type="button"
                  onClick={() => void addNote(issue.id)}
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                >
                  Add Note
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </MerchantShell>
  );
}
