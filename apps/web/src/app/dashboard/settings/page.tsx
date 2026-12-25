'use client';

import { useEffect, useState } from 'react';
import { MerchantShell } from '@/components/merchant-shell';
import { apiFetch } from '@/lib/api';

interface OrgSettings {
  name: string;
  brandName: string;
  allowedRedirectDomains: string[];
  liveApproved: boolean;
}

interface AuditRow {
  id: string;
  action: string;
  actorScope: string;
  actorEmail: string | null;
  targetType: string;
  createdAt: string;
}

export default function SettingsPage() {
  const [name, setName] = useState('');
  const [brandName, setBrandName] = useState('');
  const [domainsText, setDomainsText] = useState('');
  const [auditEvents, setAuditEvents] = useState<AuditRow[]>([]);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<{ organization: OrgSettings }>('/api/v1/organization/settings')
      .then((res) => {
        setName(res.organization.name);
        setBrandName(res.organization.brandName);
        setDomainsText(res.organization.allowedRedirectDomains.join(', '));
      })
      .catch(() => {});

    apiFetch<{ auditEvents: AuditRow[] }>('/api/v1/organization/audit-logs')
      .then((res) => setAuditEvents(res.auditEvents))
      .catch(() => {});
  }, []);

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaved(false);
    setError(null);
    try {
      const allowedRedirectDomains = domainsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await apiFetch('/api/v1/organization/settings', {
        method: 'PATCH',
        body: JSON.stringify({ name, brandName, allowedRedirectDomains }),
      });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    }
  };

  return (
    <MerchantShell>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Organization Settings & Audit Log
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Configure checkout branding, approved HTTPS redirect domains, and inspect tenant audit
            trails.
          </p>
        </div>

        {saved && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
            Organization settings saved.
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <form onSubmit={onSave} className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700">Legal Organization Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700">Checkout Display Brand</label>
              <input
                type="text"
                required
                value={brandName}
                onChange={(e) => setBrandName(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700">
              Approved Redirect Domains (comma-separated, prevents open redirects)
            </label>
            <input
              type="text"
              value={domainsText}
              onChange={(e) => setDomainsText(e.target.value)}
              placeholder="merchant.example, checkout.merchant.example"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs"
            />
          </div>

          <button
            type="submit"
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
          >
            Save Settings
          </button>
        </form>

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">Tenant Audit Log</h2>
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-3 py-2">Action</th>
                  <th className="px-3 py-2">Actor</th>
                  <th className="px-3 py-2">Target</th>
                  <th className="px-3 py-2">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {auditEvents.map((ev) => (
                  <tr key={ev.id}>
                    <td className="px-3 py-2 font-mono text-slate-900">{ev.action}</td>
                    <td className="px-3 py-2 text-slate-600">
                      {ev.actorEmail ?? ev.actorScope}
                    </td>
                    <td className="px-3 py-2 text-slate-600">{ev.targetType}</td>
                    <td className="px-3 py-2 text-slate-500">
                      {new Date(ev.createdAt).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </MerchantShell>
  );
}
