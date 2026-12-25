'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, Building2, FileText, Layers, LogOut, Plug, Server, ShieldAlert, Users, Webhook } from 'lucide-react';
import { apiFetch, BRAND_NAME } from '@/lib/api';

const ADMIN_NAV = [
  { href: '/admin', label: 'Service Status', icon: Server },
  { href: '/admin/tenants', label: 'Tenants', icon: Building2 },
  { href: '/admin/users', label: 'Users', icon: Users },
  { href: '/admin/transactions', label: 'Transactions', icon: Activity },
  { href: '/admin/plans', label: 'Plans & Quotas', icon: Layers },
  { href: '/admin/providers', label: 'Provider Catalog', icon: Plug },
  { href: '/admin/reconciliation', label: 'Reconciliation', icon: AlertTriangle },
  { href: '/admin/webhooks', label: 'Failed Webhooks', icon: Webhook },
  { href: '/admin/audit', label: 'Global Audit Log', icon: FileText },
];

export function AdminShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [admin, setAdmin] = useState<{ email: string; fullName: string } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiFetch<{ admin: { email: string; fullName: string } }>('/api/v1/admin/auth/me')
      .then((res) => setAdmin(res.admin))
      .catch(() => router.replace('/admin/login'))
      .finally(() => setLoading(false));
  }, [router]);

  const handleLogout = async () => {
    await apiFetch('/api/v1/admin/auth/logout', { method: 'POST' }).catch(() => {});
    router.replace('/admin/login');
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-500">
        Verifying platform admin session...
      </div>
    );
  }
  if (!admin) return null;

  return (
    <div className="flex min-h-screen bg-slate-50">
      <aside className="hidden w-64 shrink-0 border-r border-slate-200 bg-white lg:flex lg:flex-col">
        <div className="flex h-16 items-center gap-2.5 border-b border-slate-200 px-5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white">
            <ShieldAlert className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold text-slate-900">{BRAND_NAME} Admin</div>
            <div className="text-xs text-slate-500">Super-Admin Console</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {ADMIN_NAV.map((item) => {
            const active =
              item.href === '/admin' ? pathname === '/admin' : pathname.startsWith(item.href);
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-slate-200 p-4 text-xs text-slate-600">
          <div className="font-medium text-slate-900">{admin.fullName}</div>
          <div className="truncate text-slate-500">{admin.email}</div>
          <button
            type="button"
            onClick={handleLogout}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between border-b border-slate-200 bg-white px-6">
          <span className="text-sm font-medium text-slate-900">
            Platform Governance (Read-Restricted: No Raw Merchant Secrets)
          </span>
        </header>
        <main className="mx-auto w-full max-w-6xl flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
