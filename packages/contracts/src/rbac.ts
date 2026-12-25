export const ORG_ROLES = [
  'OWNER',
  'ADMIN',
  'DEVELOPER',
  'FINANCE',
  'VIEWER',
] as const;

export type OrgRole = (typeof ORG_ROLES)[number];

export const PERMISSIONS = {
  DASHBOARD_READ: 'dashboard:read',
  ORDERS_READ: 'orders:read',
  ORDERS_EXPORT: 'orders:export',
  API_KEYS_READ: 'api_keys:read',
  API_KEYS_MANAGE_TEST: 'api_keys:manage_test',
  API_KEYS_MANAGE_LIVE: 'api_keys:manage_live',
  WEBHOOKS_READ: 'webhooks:read',
  WEBHOOKS_MANAGE: 'webhooks:manage',
  PROVIDERS_READ: 'providers:read',
  PROVIDERS_MANAGE: 'providers:manage',
  BILLING_READ: 'billing:read',
  BILLING_MANAGE: 'billing:manage',
  TEAM_READ: 'team:read',
  TEAM_MANAGE: 'team:manage',
  SETTINGS_READ: 'settings:read',
  SETTINGS_MANAGE: 'settings:manage',
  AUDIT_READ: 'audit:read',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ROLE_PERMISSIONS: Record<OrgRole, readonly Permission[]> = {
  OWNER: Object.values(PERMISSIONS),
  ADMIN: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.ORDERS_EXPORT,
    PERMISSIONS.API_KEYS_READ,
    PERMISSIONS.API_KEYS_MANAGE_TEST,
    PERMISSIONS.API_KEYS_MANAGE_LIVE,
    PERMISSIONS.WEBHOOKS_READ,
    PERMISSIONS.WEBHOOKS_MANAGE,
    PERMISSIONS.PROVIDERS_READ,
    PERMISSIONS.PROVIDERS_MANAGE,
    PERMISSIONS.BILLING_READ,
    PERMISSIONS.TEAM_READ,
    PERMISSIONS.TEAM_MANAGE,
    PERMISSIONS.SETTINGS_READ,
    PERMISSIONS.SETTINGS_MANAGE,
    PERMISSIONS.AUDIT_READ,
  ],
  DEVELOPER: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.API_KEYS_READ,
    PERMISSIONS.API_KEYS_MANAGE_TEST,
    PERMISSIONS.WEBHOOKS_READ,
    PERMISSIONS.WEBHOOKS_MANAGE,
    PERMISSIONS.PROVIDERS_READ,
    PERMISSIONS.SETTINGS_READ,
  ],
  FINANCE: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.ORDERS_EXPORT,
    PERMISSIONS.BILLING_READ,
    PERMISSIONS.AUDIT_READ,
  ],
  VIEWER: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.ORDERS_READ,
    PERMISSIONS.PROVIDERS_READ,
    PERMISSIONS.SETTINGS_READ,
  ],
};

export function roleHasPermissions(
  role: OrgRole,
  required: readonly Permission[],
): boolean {
  const granted = ROLE_PERMISSIONS[role];
  if (!granted) return false;
  return required.every((perm) => granted.includes(perm));
}
