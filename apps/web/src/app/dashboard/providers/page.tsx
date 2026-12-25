'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, KeyRound, RefreshCw, Star, Unplug } from 'lucide-react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface CatalogItem {
  code: string;
  displayName: string;
  description: string;
  integrationType: string;
  operationalStatus: string;
  prerequisites: string[];
  isGloballyEnabled: boolean;
  supportsSandbox: boolean;
  supportsLive: boolean;
  capabilities: Record<string, unknown>;
}

interface ConnectionItem {
  id: string;
  environment: string;
  providerCode: string;
  providerName: string;
  merchantEntityRef: string;
  businessUnit: string;
  displayLabel: string;
  status: string;
  isDefault: boolean;
  priority: number;
  verifiedIdentityMasked: string | null;
  lastVerifiedAt: string | null;
  verificationBlockedReason: string | null;
  credentialKeyVersion: number;
  credentialsRevoked: boolean;
  healthStatus: string;
  lastCheckedAt: string | null;
}

export default function ProvidersPage() {
  const [environment, setEnvironment] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [connections, setConnections] = useState<ConnectionItem[]>([]);
  const [selectedProvider, setSelectedProvider] = useState('mock');
  const [merchantEntityRef, setMerchantEntityRef] = useState('default');
  const [displayLabel, setDisplayLabel] = useState('Primary Sandbox Mock');
  const [cbSecret, setCbSecret] = useState('mock_cb_secret_sandbox_1234');
  const [paytmMid, setPaytmMid] = useState('');
  const [paytmKey, setPaytmKey] = useState('');
  const [paytmWebsite, setPaytmWebsite] = useState('');
  const [isDefault, setIsDefault] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const [catRes, connRes] = await Promise.all([
      apiFetch<{ catalog: CatalogItem[] }>('/api/v1/providers/catalog'),
      apiFetch<{ connections: ConnectionItem[] }>('/api/v1/providers/connections'),
    ]);
    setCatalog(catRes.catalog);
    setConnections(connRes.connections);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const submitWizard = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setMessage(null);
    try {
      const payload =
        selectedProvider === 'paytm'
          ? {
              environment,
              providerCode: 'paytm',
              merchantEntityRef,
              displayLabel,
              isDefault,
              config: {
                merchantId: paytmMid.trim(),
                integrationMode: 'OFFICIAL_API',
                ...(paytmWebsite.trim() ? { websiteName: paytmWebsite.trim() } : {}),
              },
              credentials: { merchantKey: paytmKey.trim() },
            }
          : {
              environment: 'SANDBOX',
              providerCode: selectedProvider,
              merchantEntityRef,
              displayLabel,
              isDefault,
              config: { defaultScenario: 'pending' },
              credentials: { callbackSigningSecret: cbSecret },
            };

      const res = await apiFetch<{
        connection: { status: string; verificationMessage: string };
      }>('/api/v1/providers/connections', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const text = `Connection saved (${res.connection.status}): ${res.connection.verificationMessage}`;
      if (res.connection.status === 'ACTIVE') {
        setPaytmKey('');
        setMessage(text);
      } else {
        setError(text);
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connection wizard failed');
    }
  };

  const runLifecycle = async (id: string, action: string) => {
    setError(null);
    setMessage(null);
    try {
      await apiFetch(`/api/v1/providers/connections/${encodeURIComponent(id)}/lifecycle`, {
        method: 'PATCH',
        body: JSON.stringify({ action }),
      });
      setMessage(`Action "${action}" applied cleanly.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lifecycle action failed');
    }
  };

  const checkHealth = async (id: string) => {
    setMessage(null);
    const res = await apiFetch<{ status: string; message: string }>(
      `/api/v1/providers/connections/${encodeURIComponent(id)}/health`,
      { method: 'POST' },
    );
    setMessage(`Health check (${res.status}): ${res.message}`);
    await load();
  };

  const selectedCatalog = catalog.find((c) => c.code === selectedProvider);

  return (
    <MerchantShell environment={environment} onEnvironmentChange={setEnvironment}>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Merchant Connection Center
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Connect authorized merchant payment providers per environment and business entity.
            This platform never collects Paytm passwords, login OTPs, or account cookies.
          </p>
        </div>

        {message && (
          <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
            {message}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="grid gap-4 md:grid-cols-3">
          {catalog.map((item) => (
            <div
              key={item.code}
              className={`rounded-xl border p-5 ${
                selectedProvider === item.code
                  ? 'border-indigo-500 bg-indigo-50/30'
                  : 'border-slate-200 bg-white'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="text-sm font-semibold text-slate-900">{item.displayName}</div>
                <StatusBadge
                  status={
                    item.operationalStatus === 'BLOCKED_PREREQUISITES'
                      ? 'BLOCKED'
                      : item.operationalStatus
                  }
                />
              </div>
              <p className="mt-2 text-xs text-slate-600">{item.description}</p>
              <div className="mt-3 text-[11px] text-slate-500">
                Type: <span className="font-mono text-slate-700">{item.integrationType}</span> •
                Sandbox: {item.supportsSandbox ? 'Yes' : 'No'} • Live:{' '}
                {item.supportsLive ? 'Yes' : 'Blocked'}
              </div>
              {Array.isArray(item.prerequisites) && item.prerequisites.length > 0 && (
                <ul className="mt-3 space-y-1 border-t border-slate-200 pt-2.5 text-[11px] text-slate-600">
                  {item.prerequisites.slice(0, 3).map((p) => (
                    <li key={p}>• {p}</li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                onClick={() => {
                  setSelectedProvider(item.code);
                  setDisplayLabel(`${item.displayName.slice(0, 36)}`);
                }}
                className="mt-4 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                {selectedProvider === item.code ? 'Selected in Wizard' : 'Configure Provider'}
              </button>
            </div>
          ))}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="text-base font-semibold text-slate-900">
              Connection Onboarding Wizard — {selectedCatalog?.displayName ?? selectedProvider}
            </h2>

            {selectedProvider === 'paytm' && (
              <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-xs text-slate-700">
                <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                  <KeyRound className="h-4 w-4" />
                  Your Paytm Merchant ID and Merchant Key
                </div>
                <p className="mt-1">
                  Find both in the Paytm dashboard under Developer Settings, API Keys. This connection is for{' '}
                  <span className="font-semibold">{environment}</span>: use the{' '}
                  {environment === 'LIVE' ? 'production' : 'test (staging)'} details. We check them with Paytm
                  before the connection becomes active. Never enter your Paytm password or an OTP.
                </p>
              </div>
            )}

            <form onSubmit={submitWizard} className="mt-4 space-y-3.5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Merchant Entity / Branch Ref
                  </label>
                  <input
                    type="text"
                    required
                    value={merchantEntityRef}
                    onChange={(e) => setMerchantEntityRef(e.target.value)}
                    placeholder="default"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Connection Display Label
                  </label>
                  <input
                    type="text"
                    required
                    value={displayLabel}
                    onChange={(e) => setDisplayLabel(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>

              {selectedProvider === 'paytm' ? (
                <div className="space-y-3.5">
                  <div>
                  <label htmlFor="paytm-mid" className="block text-xs font-medium text-slate-700">
                    Paytm Merchant ID (MID)
                  </label>
                  <input
                    id="paytm-mid"
                    autoComplete="off"
                    spellCheck={false}
                    type="text"
                    required
                    minLength={4}
                    value={paytmMid}
                    onChange={(e) => setPaytmMid(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                  />
                  </div>
                  <div>
                    <label htmlFor="paytm-key" className="block text-xs font-medium text-slate-700">
                      Paytm Merchant Key (16 characters)
                    </label>
                    <input
                      id="paytm-key"
                      type="password"
                      required
                      autoComplete="new-password"
                      value={paytmKey}
                      onChange={(e) => setPaytmKey(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                    />
                    <p className="mt-1 text-[11px] text-slate-500">Stored encrypted and never shown again.</p>
                  </div>
                  <div>
                    <label htmlFor="paytm-website" className="block text-xs font-medium text-slate-700">
                      Website name (optional)
                    </label>
                    <input
                      id="paytm-website"
                      type="text"
                      autoComplete="off"
                      placeholder={environment === 'LIVE' ? 'DEFAULT' : 'WEBSTAGING'}
                      value={paytmWebsite}
                      onChange={(e) => setPaytmWebsite(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-slate-700">
                    Sandbox Callback Signing Secret (HKDF-Encrypted in Vault)
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={cbSecret}
                    onChange={(e) => setCbSecret(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              )}

              <label className="flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                />
                Set as default routing connection for {environment}
              </label>

              <button
                type="submit"
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
              >
                Validate & Save Connection
              </button>
            </form>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <h2 className="text-base font-semibold text-slate-900">
              Configured Tenant Connections
            </h2>
            <div className="mt-4 space-y-3">
              {connections.length === 0 && (
                <p className="text-sm text-slate-500">No provider connections configured yet.</p>
              )}
              {connections.map((c) => (
                <div key={c.id} className="rounded-lg border border-slate-200 p-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-slate-900">
                          {c.displayLabel}
                        </span>
                        {c.isDefault && (
                          <span className="inline-flex items-center gap-1 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-800">
                            <Star className="h-3 w-3" /> Default
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 font-mono text-slate-500">
                        {c.providerCode} • entity: {c.merchantEntityRef} • identity:{' '}
                        {c.verifiedIdentityMasked ?? 'Unverified'} • vault v{c.credentialKeyVersion}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <StatusBadge status={c.environment} />
                      <StatusBadge status={c.status} />
                      <StatusBadge status={c.healthStatus} />
                    </div>
                  </div>

                  {c.verificationBlockedReason && (
                    <div className="mt-2 rounded bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                      {c.verificationBlockedReason}
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void checkHealth(c.id)}
                      className="inline-flex items-center gap-1 rounded border border-slate-300 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                    >
                      <RefreshCw className="h-3 w-3" /> Health
                    </button>
                    {c.status === 'ACTIVE' && !c.isDefault && (
                      <button
                        type="button"
                        onClick={() => void runLifecycle(c.id, 'set_default')}
                        className="inline-flex items-center gap-1 rounded border border-indigo-300 px-2.5 py-1 font-medium text-indigo-700 hover:bg-indigo-50"
                      >
                        <CheckCircle2 className="h-3 w-3" /> Make Default
                      </button>
                    )}
                    {c.status === 'ACTIVE' && (
                      <button
                        type="button"
                        onClick={() => void runLifecycle(c.id, 'disconnect')}
                        className="inline-flex items-center gap-1 rounded border border-red-300 px-2.5 py-1 font-medium text-red-700 hover:bg-red-50"
                      >
                        <Unplug className="h-3 w-3" /> Disconnect
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </MerchantShell>
  );
}
