'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Code2,
  CreditCard,
  LayoutDashboard,
  LogOut,
  Plug,
  Settings,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { apiFetch, BRAND_NAME } from '@/lib/api';

export interface MerchantSession {
  userId: string;
  email: string;
  fullName: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  role: string;
  liveApproved: boolean;
}

const NAV_ITEMS = [
  { href: '/dashboard', label: 'Overview', icon: LayoutDashboard },
  { href: '/dashboard/payments', label: 'Payments', icon: Activity },
  { href: '/dashboard/reports', label: 'Reports', icon: BarChart3 },
  { href: '/dashboard/reconciliation', label: 'Reconciliation', icon: AlertTriangle },
  { href: '/dashboard/providers', label: 'Providers', icon: Plug },
  { href: '/dashboard/developers', label: 'Developers & API', icon: Code2 },
  { href: '/dashboard/billing', label: 'Billing & Plan', icon: CreditCard },
  { href: '/dashboard/team', label: 'Team & RBAC', icon: Users },
  { href: '/dashboard/settings', label: 'Settings & Audit', icon: Settings },
];

export function MerchantShell({
  children,
  environment = 'SANDBOX',
  onEnvironmentChange,
}: {
  children: React.ReactNode;
  environment?: 'SANDBOX' | 'LIVE';
  onEnvironmentChange?: (env: 'SANDBOX' | 'LIVE') => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [session, setSession] = useState<MerchantSession | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiFetch<{ session: MerchantSession }>('/api/v1/auth/me')
      .then((res) => setSession(res.session))
      .catch(() => router.replace('/login'))
      .finally(() => setLoading(false));
  }, [router]);

  const handleLogout = async () => {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    router.replace('/login');
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-500">
        Loading workspace...
      </div>
    );
  }

  if (!session) return null;

  return (
    <div className="flex min-h-screen bg-slate-50">
      <aside className="hidden w-64 shrink-0 border-r border-slate-200 bg-white lg:flex lg:flex-col">
        <div className="flex h-16 items-center gap-2.5 border-b border-slate-200 px-5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-white">
            <ShieldCheck className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-slate-900">{BRAND_NAME}</div>
            <div className="truncate text-xs text-slate-500">{session.organizationName}</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const active =
              item.href === '/dashboard'
                ? pathname === '/dashboard'
                : pathname.startsWith(item.href);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? 'bg-indigo-50 text-indigo-700'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4">
          <div className="mb-2 text-xs text-slate-500">
            <div className="font-medium text-slate-800">{session.fullName}</div>
            <div className="truncate">{session.email}</div>
            <div className="mt-1 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
              {session.role}
            </div>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between border-b border-slate-200 bg-white px-6">
          <div className="flex items-center gap-3">
            <span className="text-sm font-semibold text-slate-900 lg:hidden">{BRAND_NAME}</span>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs font-medium">
              <button
                type="button"
                onClick={() => onEnvironmentChange?.('SANDBOX')}
                className={`rounded-md px-2.5 py-1 transition-colors ${
                  environment === 'SANDBOX'
                    ? 'bg-amber-100 text-amber-900'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Sandbox
              </button>
              <button
                type="button"
                onClick={() => onEnvironmentChange?.('LIVE')}
                className={`rounded-md px-2.5 py-1 transition-colors ${
                  environment === 'LIVE'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Live {session.liveApproved ? '' : '(Locked)'}
              </button>
            </div>
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-500">
            <span className="hidden sm:inline">
              Technology-only orchestration • Direct merchant settlement
            </span>
          </div>
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
