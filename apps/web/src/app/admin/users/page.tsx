'use client';

import { useEffect, useState } from 'react';
import { AdminShell } from '@/components/admin-shell';
import { StatusBadge } from '@/components/status-badge';
import { apiFetch } from '@/lib/api';

interface AdminUserRow {
  id: string;
  email: string;
  fullName: string;
  status: string;
  mfaEnabled: boolean;
  isPlatformSuperAdmin: boolean;
  memberships: Array<{ organizationName: string; role: string }>;
}

export default function AdminUsersPage() {
  const [users, setUsers] = useState<AdminUserRow[]>([]);

  const load = async () => {
    const res = await apiFetch<{ users: AdminUserRow[] }>('/api/v1/admin/users');
    setUsers(res.users);
  };

  useEffect(() => {
    void load().catch(() => {});
  }, []);

  const toggleStatus = async (u: AdminUserRow) => {
    await apiFetch(`/api/v1/admin/users/${encodeURIComponent(u.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: u.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' }),
    });
    await load();
  };

  return (
    <AdminShell>
      <div className="space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Platform Users</h1>
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-slate-500">
              <tr>
                <th className="px-4 py-3">User</th>
                <th className="px-4 py-3">Scope / Memberships</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {users.map((u) => (
                <tr key={u.id}>
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">{u.fullName}</div>
                    <div className="text-slate-500">{u.email}</div>
                  </td>
                  <td className="px-4 py-3 text-slate-600">
                    {u.isPlatformSuperAdmin
                      ? 'PLATFORM_SUPER_ADMIN'
                      : u.memberships.map((m) => `${m.organizationName} (${m.role})`).join(', ') || 'None'}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={u.status} />
                  </td>
                  <td className="px-4 py-3">
                    {!u.isPlatformSuperAdmin && (
                      <button
                        type="button"
                        onClick={() => void toggleStatus(u)}
                        className="rounded border border-slate-300 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {u.status === 'ACTIVE' ? 'Suspend' : 'Activate'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </AdminShell>
  );
}
