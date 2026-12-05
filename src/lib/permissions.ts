export type ClientBusinessRole =
  | 'owner'
  | 'manager'
  | 'cashier'
  | 'inventory_officer'
  | 'finance_officer';

export type ClientInvitableRole = Exclude<ClientBusinessRole, 'owner'>;

export type ClientPermissionAction = 'view' | 'create' | 'edit' | 'approve' | 'reverse' | 'export';

export type ClientPermissionModule =
  | 'sales'
  | 'products'
  | 'inventory'
  | 'customers'
  | 'expenses'
  | 'reports'
  | 'sync'
  | 'staff'
  | 'devices'
  | 'audit'
  | 'settings';

export type ClientPermission =
  | 'receipts.view'
  | 'pos.sell'
  | 'sales.apply_discount'
  | 'sales.authorize_credit_override'
  | 'sales.void_or_return'
  | 'products.view_selling'
  | 'products.view_cost'
  | 'products.manage'
  | 'inventory.view'
  | 'inventory.receive_and_adjust'
  | 'customers.view'
  | 'customers.manage'
  | 'debts.collect'
  | 'debts.approve_adjustment'
  | 'debts.reverse'
  | 'expenses.view'
  | 'expenses.create'
  | 'expenses.edit'
  | 'expenses.reverse'
  | 'expenses.manage'
  | 'attachments.manage'
  | 'reports.view_basic'
  | 'reports.view_inventory'
  | 'reports.export'
  | 'sync_conflicts.resolve'
  | 'staff.view'
  | 'staff.invite'
  | 'staff.suspend_operational'
  | 'staff.manage'
  | 'staff.permissions_manage'
  | 'devices.view'
  | 'devices.register'
  | 'devices.revoke_operational'
  | 'devices.revoke'
  | 'audit_logs.view'
  | 'audit_logs.export'
  | 'settings.manage'
  | 'billing.manage';

export const CLIENT_ROLE_LABELS: Record<ClientBusinessRole, string> = {
  owner: 'Owner',
  manager: 'Manager',
  cashier: 'Cashier',
  inventory_officer: 'Inventory Officer',
  finance_officer: 'Finance Officer',
};

export const CLIENT_OPERATIONAL_ROLES: readonly ClientInvitableRole[] = [
  'cashier',
  'inventory_officer',
];

export const CLIENT_INVITABLE_ROLES: readonly ClientInvitableRole[] = [
  'manager',
  'cashier',
  'inventory_officer',
  'finance_officer',
];

export const OWNER_CEILING_CLIENT_PERMISSIONS: ReadonlySet<ClientPermission> = new Set<ClientPermission>([
  'settings.manage',
  'billing.manage',
  'staff.manage',
  'staff.permissions_manage',
  'devices.revoke',
]);

export function formatRoleLabel(role: string | null | undefined): string {
  if (!role) return 'Unknown';
  if (role === 'system') return 'System';
  if (role in CLIENT_ROLE_LABELS) {
    return CLIENT_ROLE_LABELS[role as ClientBusinessRole];
  }
  return role.replace(/_/g, ' ');
}

export function isOperationalRole(role: ClientBusinessRole): boolean {
  return role === 'cashier' || role === 'inventory_officer';
}

const CLIENT_ROLE_PERMISSIONS: Record<ClientBusinessRole, ReadonlySet<ClientPermission>> = {
  owner: new Set<ClientPermission>([
    'receipts.view',
    'pos.sell',
    'sales.apply_discount',
    'sales.authorize_credit_override',
    'sales.void_or_return',
    'products.view_selling',
    'products.view_cost',
    'products.manage',
    'inventory.view',
    'inventory.receive_and_adjust',
    'customers.view',
    'customers.manage',
    'debts.collect',
    'debts.approve_adjustment',
    'debts.reverse',
    'expenses.view',
    'expenses.create',
    'expenses.edit',
    'expenses.reverse',
    'expenses.manage',
    'attachments.manage',
    'reports.view_basic',
    'reports.view_inventory',
    'reports.export',
    'sync_conflicts.resolve',
    'staff.view',
    'staff.invite',
    'staff.suspend_operational',
    'staff.manage',
    'staff.permissions_manage',
    'devices.view',
    'devices.register',
    'devices.revoke_operational',
    'devices.revoke',
    'audit_logs.view',
    'audit_logs.export',
    'settings.manage',
    'billing.manage',
  ]),
  manager: new Set<ClientPermission>([
    'receipts.view',
    'pos.sell',
    'sales.apply_discount',
    'sales.authorize_credit_override',
    'sales.void_or_return',
    'products.view_selling',
    'products.view_cost',
    'products.manage',
    'inventory.view',
    'inventory.receive_and_adjust',
    'customers.view',
    'customers.manage',
    'debts.collect',
    'debts.approve_adjustment',
    'debts.reverse',
    'expenses.view',
    'expenses.create',
    'expenses.edit',
    'expenses.reverse',
    'expenses.manage',
    'attachments.manage',
    'reports.view_basic',
    'reports.view_inventory',
    'reports.export',
    'sync_conflicts.resolve',
    'staff.view',
    'staff.invite',
    'staff.suspend_operational',
    'devices.view',
    'devices.register',
    'devices.revoke_operational',
  ]),
  cashier: new Set<ClientPermission>([
    'receipts.view',
    'pos.sell',
    'products.view_selling',
    'customers.view',
    'customers.manage',
    'debts.collect',
    'devices.register',
  ]),
  inventory_officer: new Set<ClientPermission>([
    'products.view_selling',
    'products.view_cost',
    'products.manage',
    'inventory.view',
    'inventory.receive_and_adjust',
    'attachments.manage',
    'reports.view_inventory',
    'devices.register',
  ]),
  finance_officer: new Set<ClientPermission>([
    'receipts.view',
    'sales.authorize_credit_override',
    'products.view_selling',
    'products.view_cost',
    'inventory.view',
    'customers.view',
    'customers.manage',
    'debts.collect',
    'debts.approve_adjustment',
    'debts.reverse',
    'expenses.view',
    'expenses.create',
    'expenses.edit',
    'expenses.reverse',
    'expenses.manage',
    'attachments.manage',
    'reports.view_basic',
    'reports.view_inventory',
    'reports.export',
    'audit_logs.view',
    'audit_logs.export',
  ]),
};

export interface PermissionBearingMembership {
  role: ClientBusinessRole;
  effectivePermissions?: ReadonlyArray<string>;
}

/**
 * UI display convenience helper mirroring the authoritative backend 5-role RBAC matrix.
 * All enforcement happens independently on /api/v1/* and PostgreSQL RLS/triggers.
 */
export function canRoleAccess(role: ClientBusinessRole, permission: ClientPermission): boolean {
  return CLIENT_ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

/**
 * Evaluates effective permissions for an authenticated membership, preferring
 * server-hydrated `effectivePermissions` (including Owner-authorized overrides)
 * while enforcing the Owner-ceiling invariant on non-owner accounts.
 */
export function canMembershipAccess(
  membership: PermissionBearingMembership | null | undefined,
  permission: ClientPermission,
): boolean {
  if (!membership) {
    return false;
  }
  if (membership.role === 'owner') {
    return CLIENT_ROLE_PERMISSIONS.owner.has(permission);
  }
  if (Array.isArray(membership.effectivePermissions)) {
    if (OWNER_CEILING_CLIENT_PERMISSIONS.has(permission)) {
      return false;
    }
    return membership.effectivePermissions.includes(permission);
  }
  return canRoleAccess(membership.role, permission);
}

export function canMembershipAccessAny(
  membership: PermissionBearingMembership | null | undefined,
  permissions: ReadonlyArray<ClientPermission>,
): boolean {
  return permissions.some((p) => canMembershipAccess(membership, p));
}

export type NavIconKey =
  | 'dashboard'
  | 'pos'
  | 'sales'
  | 'inventory'
  | 'products'
  | 'purchases'
  | 'customers'
  | 'suppliers'
  | 'expenses'
  | 'debts'
  | 'reports'
  | 'staff'
  | 'notifications'
  | 'settings'
  | 'subscription'
  | 'sync'
  | 'devices'
  | 'audit';

export interface NavItemDefinition {
  path: string;
  label: string;
  shortLabel: string;
  icon: NavIconKey;
  section?: 'primary' | 'system';
  release?: 1 | 2;
  requiredPermission?: ClientPermission;
  requiredAnyPermissions?: ClientPermission[];
  mobilePrimary?: boolean;
  stageBadge?: string;
}

export const APP_NAV_ITEMS: NavItemDefinition[] = [
  {
    path: '/app/dashboard',
    label: 'Dashboard',
    shortLabel: 'Home',
    icon: 'dashboard',
    section: 'primary',
    mobilePrimary: true,
  },
  {
    path: '/app/pos',
    label: 'POS',
    shortLabel: 'POS',
    icon: 'pos',
    section: 'primary',
    requiredPermission: 'pos.sell',
    mobilePrimary: true,
  },
  {
    path: '/app/sales',
    label: 'Sales',
    shortLabel: 'Sales',
    icon: 'sales',
    section: 'primary',
    requiredPermission: 'receipts.view',
    mobilePrimary: true,
  },
  {
    path: '/app/inventory',
    label: 'Inventory',
    shortLabel: 'Stock',
    icon: 'inventory',
    section: 'primary',
    requiredPermission: 'inventory.view',
  },
  {
    path: '/app/products',
    label: 'Products',
    shortLabel: 'Products',
    icon: 'products',
    section: 'primary',
    requiredPermission: 'products.view_selling',
  },
  {
    path: '/app/purchases',
    label: 'Purchases',
    shortLabel: 'Purchases',
    icon: 'purchases',
    section: 'primary',
    release: 2,
    requiredPermission: 'inventory.receive_and_adjust',
  },
  {
    path: '/app/customers',
    label: 'Customers',
    shortLabel: 'Customers',
    icon: 'customers',
    section: 'primary',
    release: 1,
    requiredPermission: 'customers.view',
  },
  {
    path: '/app/suppliers',
    label: 'Suppliers',
    shortLabel: 'Suppliers',
    icon: 'suppliers',
    section: 'primary',
    release: 2,
    requiredPermission: 'inventory.receive_and_adjust',
  },
  {
    path: '/app/expenses',
    label: 'Expenses',
    shortLabel: 'Expenses',
    icon: 'expenses',
    section: 'primary',
    requiredPermission: 'expenses.view',
  },
  {
    path: '/app/debts',
    label: 'Debts & Credit',
    shortLabel: 'Debts',
    icon: 'debts',
    section: 'primary',
    requiredPermission: 'debts.collect',
  },
  {
    path: '/app/reports',
    label: 'Reports & Analytics',
    shortLabel: 'Reports',
    icon: 'reports',
    section: 'primary',
    requiredAnyPermissions: ['reports.view_basic', 'reports.view_inventory'],
  },
  {
    path: '/app/staff',
    label: 'Staff Management',
    shortLabel: 'Staff',
    icon: 'staff',
    section: 'primary',
    requiredPermission: 'staff.view',
  },
  {
    path: '/app/notifications',
    label: 'Notifications',
    shortLabel: 'Alerts',
    icon: 'notifications',
    section: 'primary',
  },
  {
    path: '/app/settings',
    label: 'Settings',
    shortLabel: 'Settings',
    icon: 'settings',
    section: 'primary',
    requiredPermission: 'settings.manage',
    mobilePrimary: true,
  },
  {
    path: '/app/subscription',
    label: 'Subscription & Billing',
    shortLabel: 'Plan',
    icon: 'subscription',
    section: 'primary',
    requiredPermission: 'billing.manage',
  },
  {
    path: '/app/sync',
    label: 'Offline Sync',
    shortLabel: 'Sync',
    icon: 'sync',
    section: 'system',
    requiredAnyPermissions: [
      'pos.sell',
      'expenses.create',
      'debts.collect',
      'inventory.receive_and_adjust',
      'sync_conflicts.resolve',
    ],
  },
  {
    path: '/app/devices',
    label: 'Offline Devices',
    shortLabel: 'Devices',
    icon: 'devices',
    section: 'system',
    requiredAnyPermissions: ['devices.view', 'devices.register'],
  },
  {
    path: '/app/audit-logs',
    label: 'Audit Logs',
    shortLabel: 'Audit',
    icon: 'audit',
    section: 'system',
    requiredPermission: 'audit_logs.view',
  },
];

export function isRelease2NavEnabled(): boolean {
  return import.meta.env.VITE_ENABLE_RELEASE_2 === 'true';
}

export function getVisibleNavItems(
  roleOrMembership: ClientBusinessRole | PermissionBearingMembership,
  options?: { includeRelease2?: boolean },
): NavItemDefinition[] {
  const allowRelease2 = options?.includeRelease2 ?? isRelease2NavEnabled();
  const membership: PermissionBearingMembership =
    typeof roleOrMembership === 'string' ? { role: roleOrMembership } : roleOrMembership;

  return APP_NAV_ITEMS.filter((item) => {
    if (item.release === 2 && !allowRelease2) {
      return false;
    }
    if (item.requiredAnyPermissions && item.requiredAnyPermissions.length > 0) {
      return canMembershipAccessAny(membership, item.requiredAnyPermissions);
    }
    return !item.requiredPermission || canMembershipAccess(membership, item.requiredPermission);
  });
}
