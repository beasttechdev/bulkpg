import Link from 'next/link';
import { ArrowRight, Code2, Lock, ShieldCheck } from 'lucide-react';
import { BRAND_NAME } from '@/lib/api';

export default function HomePage() {
  return (
    <div className="min-h-screen bg-white">
      <header className="border-b border-slate-200">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-white">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <span className="text-base font-semibold text-slate-900">{BRAND_NAME}</span>
          </div>
          <div className="flex items-center gap-3">
            <Link
              href="/login"
              className="rounded-lg px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
            >
              Merchant Sign In
            </Link>
            <Link
              href="/register"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
            >
              Create Account
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-16">
        <div className="max-w-3xl">
          <span className="inline-flex items-center rounded-full border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-700">
            Phase 01 — Sandbox Orchestration Foundation
          </span>
          <h1 className="mt-5 text-4xl font-semibold tracking-tight text-slate-900 sm:text-5xl">
            Multi-tenant payment orchestration with a drop-in PayIN API.
          </h1>
          <p className="mt-5 text-lg leading-relaxed text-slate-600">
            Connect your own authorized payment provider account, generate scoped API tokens, and
            serve hosted payment links using the exact form-encoded PayIN API contract.
            Technology-only orchestration: funds settle directly into your verified merchant
            provider account.
          </p>

          <div className="mt-8 flex flex-wrap gap-3">
            <Link
              href="/register"
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-indigo-700"
            >
              Start in Sandbox
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              href="/login"
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Open Merchant Console
            </Link>
            <Link
              href="/admin/login"
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-100"
            >
              Super-Admin Console
            </Link>
          </div>
        </div>

        <div className="mt-16 grid gap-6 sm:grid-cols-3">
          <div className="rounded-xl border border-slate-200 bg-slate-50/50 p-6">
            <Code2 className="h-5 w-5 text-indigo-600" />
            <h2 className="mt-3 text-base font-semibold text-slate-900">
              Exact PayIN Compatibility
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Switch base URL and API token without changing legacy form-encoded fields or response
              parsing.
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-slate-50/50 p-6">
            <Lock className="h-5 w-5 text-indigo-600" />
            <h2 className="mt-3 text-base font-semibold text-slate-900">
              Strict Tenant Isolation
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Separate sandbox and live environments, centralized RBAC, encrypted credentials, and
              immutable audit trails.
            </p>
          </div>
          <div className="rounded-xl border border-slate-200 bg-slate-50/50 p-6">
            <ShieldCheck className="h-5 w-5 text-indigo-600" />
            <h2 className="mt-3 text-base font-semibold text-slate-900">
              Zero Fund Custody
            </h2>
            <p className="mt-2 text-sm text-slate-600">
              Software-only orchestration layer. No pooled wallets, no PayOUT, and no card or OTP
              collection on platform surfaces.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}
