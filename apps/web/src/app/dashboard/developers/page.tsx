'use client';

import { useEffect, useState } from 'react';
import { Copy, KeyRound, Play, Plus, RotateCcw, Send, Trash2, Webhook } from 'lucide-react';
import { MerchantShell } from '@/components/merchant-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch, APP_BASE_URL } from '@/lib/api';

interface ApiKeyRow {
  id: string;
  name: string;
  environment: 'SANDBOX' | 'LIVE';
  maskedKey: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

interface WebhookEndpointRow {
  id: string;
  environment: string;
  url: string;
  isActive: boolean;
  circuitState: string;
  signingSecretMasked: string;
}

interface DeliveryRow {
  id: string;
  eventId: string;
  orderId: string;
  url: string;
  status: string;
  responseStatus: number | null;
  latencyMs: number | null;
  errorCategory: string | null;
  attemptNumber: number;
  isTestEvent: boolean;
  createdAt: string;
}

export default function DevelopersPage() {
  const [environment, setEnvironment] = useState<'SANDBOX' | 'LIVE'>('SANDBOX');
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [endpoints, setEndpoints] = useState<WebhookEndpointRow[]>([]);
  const [deliveries, setDeliveries] = useState<DeliveryRow[]>([]);
  const [keyName, setKeyName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [revealedSecret, setRevealedSecret] = useState<{ label: string; value: string; warning: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const [kRes, wRes, dRes] = await Promise.all([
      apiFetch<{ apiKeys: ApiKeyRow[] }>('/api/v1/api-keys'),
      apiFetch<{ endpoints: WebhookEndpointRow[] }>('/api/v1/webhooks/endpoints'),
      apiFetch<{ deliveries: DeliveryRow[] }>('/api/v1/webhooks/deliveries'),
    ]);
    setKeys(kRes.apiKeys);
    setEndpoints(wRes.endpoints);
    setDeliveries(dRes.deliveries);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const createKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{
        apiKey: { plainTokenOnce: string; warning: string; name: string };
      }>('/api/v1/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name: keyName, environment }),
      });
      setRevealedSecret({
        label: `New ${environment} API Token (${res.apiKey.name})`,
        value: res.apiKey.plainTokenOnce,
        warning: res.apiKey.warning,
      });
      setKeyName('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create API key');
    }
  };

  const revokeKey = async (id: string) => {
    await apiFetch(`/api/v1/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await load();
  };

  const createWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const res = await apiFetch<{
        endpoint: { signingSecretOnce: string; warning: string; url: string };
      }>('/api/v1/webhooks/endpoints', {
        method: 'POST',
        body: JSON.stringify({ environment, url: webhookUrl }),
      });
      setRevealedSecret({
        label: `Webhook Signing Secret (${res.endpoint.url})`,
        value: res.endpoint.signingSecretOnce,
        warning: res.endpoint.warning,
      });
      setWebhookUrl('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register webhook');
    }
  };

  const toggleWebhook = async (ep: WebhookEndpointRow) => {
    await apiFetch(`/api/v1/webhooks/endpoints/${encodeURIComponent(ep.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ isActive: !ep.isActive }),
    });
    await load();
  };

  const testWebhook = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ delivered: boolean; statusCode: number | null; errorCategory?: string }>(
        `/api/v1/webhooks/endpoints/${encodeURIComponent(id)}/test`,
        { method: 'POST' },
      );
      setNotice(
        res.delivered
          ? `Test webhook delivered cleanly (HTTP ${res.statusCode}).`
          : `Test webhook failed (${res.errorCategory ?? 'ERROR'}, HTTP ${res.statusCode ?? 'none'}).`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test event failed');
    }
  };

  const replayDelivery = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ delivered: boolean; statusCode: number | null }>(
        `/api/v1/webhooks/deliveries/${encodeURIComponent(id)}/replay`,
        { method: 'POST' },
      );
      setNotice(
        res.delivered
          ? `Webhook replayed successfully (HTTP ${res.statusCode}).`
          : `Webhook replay failed (HTTP ${res.statusCode ?? 'none'}).`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Replay failed');
    }
  };

  const curlCreateExample = `curl -X POST "${APP_BASE_URL}/api/create-order" \\
  -H "Content-Type: application/x-www-form-urlencoded" \\
  --data-urlencode "customer_mobile=9876543210" \\
  --data-urlencode "user_token=tok_test_replace_with_your_token" \\
  --data-urlencode "amount=1" \\
  --data-urlencode "order_id=8787772321800" \\
  --data-urlencode "redirect_url=https://merchant.example/payment-return" \\
  --data-urlencode "remark1=invoice-2026" \\
  --data-urlencode "remark2=web"`;

  const phpWebhookReceiverExample = `<?php
// Verify HMAC-SHA256 webhook signature over raw body before reading the 6 legacy $_POST fields.
$rawBody   = file_get_contents('php://input');
$timestamp = $_SERVER['HTTP_X_WEBHOOK_TIMESTAMP'] ?? '';
$signature = $_SERVER['HTTP_X_WEBHOOK_SIGNATURE'] ?? '';
$eventId   = $_SERVER['HTTP_X_WEBHOOK_EVENT_ID'] ?? '';
$secret    = getenv('PAYORCH_WEBHOOK_SECRET');

if (abs(time() - (int)$timestamp) > 300) { http_response_code(400); exit('Expired'); }
$expected = hash_hmac('sha256', $timestamp . '.' . $rawBody, $secret);
if (!hash_equals($expected, $signature)) {
  // Fallback: verify independently via POST ${APP_BASE_URL}/api/check-order-status
  http_response_code(401); exit('Invalid signature');
}
// Deduplicate $eventId in your DB, then read the exact 6 legacy fields:
$status = $_POST['status']; $orderId = $_POST['order_id'];
$mobile = $_POST['customer_mobile']; $amount = $_POST['amount'];
$remark1 = $_POST['remark1']; $remark2 = $_POST['remark2'];`;

  return (
    <MerchantShell environment={environment} onEnvironmentChange={setEnvironment}>
      <div className="space-y-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Developers, API Keys & Reliable Webhooks
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Manage API tokens, SSRF-protected signed webhook endpoints, test/replay deliveries, and
            drop-in PayIN documentation.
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

        {revealedSecret && (
          <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-5">
            <div className="text-sm font-semibold text-amber-950">{revealedSecret.label}</div>
            <p className="mt-1 text-xs text-amber-800">{revealedSecret.warning}</p>
            <div className="mt-3 flex items-center gap-2">
              <code className="flex-1 overflow-x-auto rounded-lg border border-amber-300 bg-white px-3 py-2 font-mono text-xs text-slate-900">
                {revealedSecret.value}
              </code>
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(revealedSecret.value)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800"
              >
                <Copy className="h-3.5 w-3.5" /> Copy
              </button>
              <button
                type="button"
                onClick={() => setRevealedSecret(null)}
                className="rounded-lg border border-amber-300 px-3 py-2 text-xs font-medium text-amber-900"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-indigo-600" />
              <h2 className="text-base font-semibold text-slate-900">API Tokens</h2>
            </div>
            <form onSubmit={createKey} className="mt-4 flex gap-2">
              <input
                type="text"
                required
                placeholder={`New ${environment} key label`}
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700"
              >
                <Plus className="h-4 w-4" /> Create {environment}
              </button>
            </form>

            <div className="mt-4 space-y-2">
              {keys.map((k) => (
                <div
                  key={k.id}
                  className={`flex items-center justify-between rounded-lg border p-3 ${
                    k.environment === 'LIVE'
                      ? 'border-indigo-200 bg-indigo-50/40'
                      : 'border-amber-200 bg-amber-50/30'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-slate-900">{k.name}</span>
                      <StatusBadge status={k.environment} />
                      {k.revokedAt && <StatusBadge status="REVOKED" />}
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-slate-600">{k.maskedKey}</div>
                  </div>
                  {!k.revokedAt && (
                    <button
                      type="button"
                      onClick={() => void revokeKey(k.id)}
                      className="rounded-lg p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-600"
                      title="Revoke token"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex items-center gap-2">
              <Webhook className="h-4 w-4 text-indigo-600" />
              <h2 className="text-base font-semibold text-slate-900">Webhook Endpoints</h2>
            </div>
            <form onSubmit={createWebhook} className="mt-4 flex gap-2">
              <input
                type="url"
                required
                placeholder="https://merchant.example/webhooks/payin"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <button
                type="submit"
                className="rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-slate-800"
              >
                Add URL
              </button>
            </form>

            <div className="mt-4 space-y-2.5">
              {endpoints.map((ep) => (
                <div key={ep.id} className="rounded-lg border border-slate-200 p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-slate-900">{ep.url}</span>
                    <div className="flex gap-1.5">
                      <StatusBadge status={ep.environment} />
                      <StatusBadge status={ep.isActive ? 'ACTIVE' : 'DISABLED'} />
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-slate-500">
                    <span className="font-mono">
                      {ep.signingSecretMasked} • circuit: {ep.circuitState}
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => void testWebhook(ep.id)}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Send className="h-3 w-3" /> Test
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleWebhook(ep)}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-50"
                      >
                        <Play className="h-3 w-3" /> {ep.isActive ? 'Disable' : 'Enable'}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">
            PayIN Drop-In Guide & PHP Signed Webhook Receiver
          </h2>
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <div>
              <div className="mb-1.5 text-xs font-semibold text-slate-700">
                Create Order (cURL — Exact Legacy Contract)
              </div>
              <pre className="overflow-x-auto rounded-lg bg-slate-950 p-4 font-mono text-xs text-slate-100">
                {curlCreateExample}
              </pre>
            </div>
            <div>
              <div className="mb-1.5 text-xs font-semibold text-slate-700">
                PHP Webhook Receiver (6 Legacy $_POST Fields + HMAC + Status Fallback)
              </div>
              <pre className="overflow-x-auto rounded-lg bg-slate-950 p-4 font-mono text-xs text-slate-100">
                {phpWebhookReceiverExample}
              </pre>
            </div>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">
            Outbound Webhook Delivery Log & Replay
          </h2>
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-3 py-2">Event ID</th>
                  <th className="px-3 py-2">Order ID</th>
                  <th className="px-3 py-2">Status / HTTP</th>
                  <th className="px-3 py-2">Latency / Error</th>
                  <th className="px-3 py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {deliveries.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-slate-500">
                      No webhook deliveries recorded yet.
                    </td>
                  </tr>
                )}
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <td className="px-3 py-2 font-mono">
                      {d.eventId} {d.isTestEvent && <span className="text-amber-700">(TEST)</span>}
                    </td>
                    <td className="px-3 py-2 font-mono">{d.orderId}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <StatusBadge status={d.status} />
                        <span className="tabular-nums text-slate-600">
                          {d.responseStatus ?? '—'}
                        </span>
                      </div>
                    </td>
                    <td className="px-3 py-2 text-slate-600">
                      {d.latencyMs ?? 0}ms {d.errorCategory ? `• ${d.errorCategory}` : ''}
                    </td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => void replayDelivery(d.id)}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 font-medium text-slate-700 hover:bg-slate-50"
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
      </div>
    </MerchantShell>
  );
}
