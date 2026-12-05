import type { NextFunction, Response } from 'express';
import { ApiError } from '../middleware/error-handler.ts';
import type { TenantContextRequest } from '../middleware/tenant-context.ts';
import type {
  ActiveTenantMembership,
  BusinessRole,
  InvitableRole,
  StaffPermissionOverrideRecord,
  SubscriptionStatus,
} from '../modules/identity/identity.types.ts';

/**
 * Platform-level privileged roles. Strictly isolated from business roles
 * (public.platform_admins vs public.business_memberships).
 */
export type PlatformAdminRole = 'super_admin' | 'support_readonly';

export type PermissionModule =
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

export type PermissionAction = 'view' | 'create' | 'edit' | 'approve' | 'reverse' | 'export';

/**
 * Approved 5-Role Granular Module Permission Matrix.
 * Enforced strictly on backend API and PostgreSQL RLS/triggers (never UI-only).
 */
export type Permission =
  // Sales & POS
  | 'receipts.view'
  | 'pos.sell'
  | 'sales.apply_discount'
  | 'sales.authorize_credit_override'
  | 'sales.void_or_return'
  // Catalog & Products
  | 'products.view_selling'
  | 'products.view_cost'
  | 'products.manage'
  // Inventory
  | 'inventory.view'
  | 'inventory.receive_and_adjust'
  // Customers & Receivables
  | 'customers.view'
  | 'customers.manage'
  | 'debts.collect'
  | 'debts.approve_adjustment'
  | 'debts.reverse'
  // Expenses & Attachments
  | 'expenses.view'
  | 'expenses.create'
  | 'expenses.edit'
  | 'expenses.reverse'
  | 'expenses.manage'
  | 'attachments.manage'
  // Reports & Analytics
  | 'reports.view_basic'
  | 'reports.view_inventory'
  | 'reports.export'
  // Offline Sync
  | 'sync_conflicts.resolve'
  // Staff & Governance
  | 'staff.view'
  | 'staff.invite'
  | 'staff.suspend_operational'
  | 'staff.manage'
  | 'staff.permissions_manage'
  // Devices
  | 'devices.view'
  | 'devices.register'
  | 'devices.revoke_operational'
  | 'devices.revoke'
  // Audit & Activity Logs
  | 'audit_logs.view'
  | 'audit_logs.export'
  // Settings & Billing
  | 'settings.manage'
  | 'billing.manage';

export interface PermissionDefinition {
  code: Permission;
  module: PermissionModule;
  action: PermissionAction;
  label: string;
  description: string;
  ownerCeiling: boolean;
}

export const PERMISSION_CATALOG: readonly PermissionDefinition[] = [
  // Sales & POS
  {
    code: 'receipts.view',
    module: 'sales',
    action: 'view',
    label: 'View Sales & Receipts',
    description: 'Inspect completed sales history and reprint receipts',
    ownerCeiling: false,
  },
  {
    code: 'pos.sell',
    module: 'sales',
    action: 'create',
    label: 'Create POS Sales',
    description: 'Process POS checkouts and issue customer receipts',
    ownerCeiling: false,
  },
  {
    code: 'sales.apply_discount',
    module: 'sales',
    action: 'approve',
    label: 'Approve Sales Discounts',
    description: 'Apply authorized line or cart discounts during checkout',
    ownerCeiling: false,
  },
  {
    code: 'sales.authorize_credit_override',
    module: 'sales',
    action: 'approve',
    label: 'Approve Credit Overrides',
    description: 'Set customer credit limits and authorize credit limit overrides',
    ownerCeiling: false,
  },
  {
    code: 'sales.void_or_return',
    module: 'sales',
    action: 'reverse',
    label: 'Void & Return Sales',
    description: 'Void sales and process full or partial sales returns/refunds',
    ownerCeiling: false,
  },
  // Catalog & Products
  {
    code: 'products.view_selling',
    module: 'products',
    action: 'view',
    label: 'View Catalog & Selling Prices',
    description: 'View product listings, stock status, and selling prices',
    ownerCeiling: false,
  },
  {
    code: 'products.view_cost',
    module: 'products',
    action: 'view',
    label: 'View Cost Prices & COGS',
    description: 'View weighted-average cost prices, COGS snapshots, and margins',
    ownerCeiling: false,
  },
  {
    code: 'products.manage',
    module: 'products',
    action: 'edit',
    label: 'Create & Edit Products',
    description: 'Create, update, and archive products and categories',
    ownerCeiling: false,
  },
  // Inventory
  {
    code: 'inventory.view',
    module: 'inventory',
    action: 'view',
    label: 'View Inventory Ledgers',
    description: 'View stock balances, movements, restock batches, and reconciliation',
    ownerCeiling: false,
  },
  {
    code: 'inventory.receive_and_adjust',
    module: 'inventory',
    action: 'create',
    label: 'Restock & Adjust Inventory',
    description: 'Post restock batches, stock adjustments, and physical stock counts',
    ownerCeiling: false,
  },
  // Customers & Receivables
  {
    code: 'customers.view',
    module: 'customers',
    action: 'view',
    label: 'View Customers & Statements',
    description: 'Search customers and inspect purchase/payment statements',
    ownerCeiling: false,
  },
  {
    code: 'customers.manage',
    module: 'customers',
    action: 'edit',
    label: 'Create & Edit Customers',
    description: 'Create customer profiles and update contact details',
    ownerCeiling: false,
  },
  {
    code: 'debts.collect',
    module: 'customers',
    action: 'create',
    label: 'Collect Debt Repayments',
    description: 'Post partial or full repayments and log payment reminders',
    ownerCeiling: false,
  },
  {
    code: 'debts.approve_adjustment',
    module: 'customers',
    action: 'approve',
    label: 'Approve Debt Adjustments',
    description: 'Approve customer credit notes, write-offs, and receivable adjustments',
    ownerCeiling: false,
  },
  {
    code: 'debts.reverse',
    module: 'customers',
    action: 'reverse',
    label: 'Reverse Debt Entries',
    description: 'Reverse posted debt repayments and receivable adjustments',
    ownerCeiling: false,
  },
  // Expenses & Attachments
  {
    code: 'expenses.view',
    module: 'expenses',
    action: 'view',
    label: 'View Operating Expenses',
    description: 'View expense ledger, categories, receipts, and expense audit trails',
    ownerCeiling: false,
  },
  {
    code: 'expenses.create',
    module: 'expenses',
    action: 'create',
    label: 'Record Expenses',
    description: 'Create operating expense records and expense categories',
    ownerCeiling: false,
  },
  {
    code: 'expenses.edit',
    module: 'expenses',
    action: 'edit',
    label: 'Post Expense Corrections',
    description: 'Create authorized corrective reversals/replacements for expenses',
    ownerCeiling: false,
  },
  {
    code: 'expenses.reverse',
    module: 'expenses',
    action: 'reverse',
    label: 'Reverse Expenses',
    description: 'Reverse posted operating expenses with mandatory audit reason',
    ownerCeiling: false,
  },
  {
    code: 'expenses.manage',
    module: 'expenses',
    action: 'approve',
    label: 'Approve Expense Lifecycle',
    description: 'Full operational approval for business operating expenses',
    ownerCeiling: false,
  },
  {
    code: 'attachments.manage',
    module: 'expenses',
    action: 'create',
    label: 'Upload Controlled Attachments',
    description: 'Upload receipt, expense, product, and restock proof files',
    ownerCeiling: false,
  },
  // Reports & Analytics
  {
    code: 'reports.view_basic',
    module: 'reports',
    action: 'view',
    label: 'View Financial Reports & P&L',
    description: 'View gross/net sales, COGS, operating expenses, profit, and debtors aging',
    ownerCeiling: false,
  },
  {
    code: 'reports.view_inventory',
    module: 'reports',
    action: 'view',
    label: 'View Inventory Valuation',
    description: 'View inventory stock valuation and unit cost totals',
    ownerCeiling: false,
  },
  {
    code: 'reports.export',
    module: 'reports',
    action: 'export',
    label: 'Export CSV Reports',
    description: 'Download formula-safe CSV financial and operational exports',
    ownerCeiling: false,
  },
  // Offline Sync
  {
    code: 'sync_conflicts.resolve',
    module: 'sync',
    action: 'approve',
    label: 'Resolve Sync Conflicts',
    description: 'Review and resolve offline sales/stock sync conflicts',
    ownerCeiling: false,
  },
  // Staff & Governance
  {
    code: 'staff.view',
    module: 'staff',
    action: 'view',
    label: 'View Staff & Roles',
    description: 'View team roster, assigned roles, overrides, and pending invitations',
    ownerCeiling: false,
  },
  {
    code: 'staff.invite',
    module: 'staff',
    action: 'create',
    label: 'Invite Staff Members',
    description: 'Send scoped staff invitations (Owner: all; Manager: operational roles)',
    ownerCeiling: false,
  },
  {
    code: 'staff.suspend_operational',
    module: 'staff',
    action: 'edit',
    label: 'Suspend Operational Staff',
    description: 'Suspend or reactivate Cashier and Inventory Officer accounts',
    ownerCeiling: false,
  },
  {
    code: 'staff.manage',
    module: 'staff',
    action: 'edit',
    label: 'Full Staff Governance',
    description: 'Owner-only: manage all non-owner roles and permanently revoke staff',
    ownerCeiling: true,
  },
  {
    code: 'staff.permissions_manage',
    module: 'staff',
    action: 'approve',
    label: 'Manage Permission Overrides',
    description: 'Owner-only: grant or deny bounded per-staff permission overrides',
    ownerCeiling: true,
  },
  // Devices
  {
    code: 'devices.view',
    module: 'devices',
    action: 'view',
    label: 'View Registered Devices',
    description: 'Inspect registered counter devices and offline expiry windows',
    ownerCeiling: false,
  },
  {
    code: 'devices.register',
    module: 'devices',
    action: 'create',
    label: 'Register Offline Device',
    description: 'Register an authenticated browser or counter terminal',
    ownerCeiling: false,
  },
  {
    code: 'devices.revoke_operational',
    module: 'devices',
    action: 'reverse',
    label: 'Revoke Operational Devices',
    description: 'Immediately revoke devices belonging to operational staff',
    ownerCeiling: false,
  },
  {
    code: 'devices.revoke',
    module: 'devices',
    action: 'reverse',
    label: 'Revoke Any Device',
    description: 'Owner-only: immediately revoke any registered business device',
    ownerCeiling: true,
  },
  // Audit Logs
  {
    code: 'audit_logs.view',
    module: 'audit',
    action: 'view',
    label: 'View Activity & Audit Logs',
    description: 'Inspect immutable staff, financial, and security activity logs',
    ownerCeiling: false,
  },
  {
    code: 'audit_logs.export',
    module: 'audit',
    action: 'export',
    label: 'Export Activity & Audit Logs',
    description: 'Export immutable business activity logs as CSV',
    ownerCeiling: false,
  },
  // Settings & Billing
  {
    code: 'settings.manage',
    module: 'settings',
    action: 'edit',
    label: 'Manage Business Settings',
    description: 'Owner-only: modify business profile, tax settings, and negative stock policy',
    ownerCeiling: true,
  },
  {
    code: 'billing.manage',
    module: 'settings',
    action: 'approve',
    label: 'Manage Subscription & Billing',
    description: 'Owner-only: manage subscription tiers, checkout, and billing invoices',
    ownerCeiling: true,
  },
] as const;

export const VALID_PERMISSION_SET: ReadonlySet<Permission> = new Set<Permission>(
  PERMISSION_CATALOG.map((p) => p.code),
);

/**
 * Owner-only ceiling permissions that can NEVER be granted via per-staff overrides
 * to any non-owner role (enforced in middleware, service, and PostgreSQL triggers).
 */
export const OWNER_CEILING_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>(
  PERMISSION_CATALOG.filter((p) => p.ownerCeiling).map((p) => p.code),
);

export const ROLE_METADATA: Record<
  BusinessRole,
  { code: BusinessRole; displayName: string; description: string; tier: 'owner' | 'management' | 'specialist' | 'operational' }
> = {
  owner: {
    code: 'owner',
    displayName: 'Owner',
    description: 'Full business administration, governance, permission overrides, settings, billing, and audit logs.',
    tier: 'owner',
  },
  manager: {
    code: 'manager',
    displayName: 'Manager',
    description: 'Store operations, sales approvals/reversals, inventory, expenses, reports, and operational staff supervision.',
    tier: 'management',
  },
  cashier: {
    code: 'cashier',
    displayName: 'Cashier',
    description: 'Front-counter POS sales, receipts, customer lookup/edits, debt collection, and counter device registration.',
    tier: 'operational',
  },
  inventory_officer: {
    code: 'inventory_officer',
    displayName: 'Inventory Officer',
    description: 'Product catalog, cost valuation, restocks, stock adjustments, stock counts, and inventory reports.',
    tier: 'operational',
  },
  finance_officer: {
    code: 'finance_officer',
    displayName: 'Finance Officer',
    description: 'Operating expenses, receivables adjustments/reversals, financial P&L reports, CSV exports, and audit log review.',
    tier: 'specialist',
  },
};

export const ROLE_PERMISSIONS: Record<BusinessRole, ReadonlySet<Permission>> = {
  owner: new Set<Permission>(PERMISSION_CATALOG.map((p) => p.code)),
  manager: new Set<Permission>([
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
  cashier: new Set<Permission>([
    'receipts.view',
    'pos.sell',
    'products.view_selling',
    'customers.view',
    'customers.manage',
    'debts.collect',
    'devices.register',
  ]),
  inventory_officer: new Set<Permission>([
    'products.view_selling',
    'products.view_cost',
    'products.manage',
    'inventory.view',
    'inventory.receive_and_adjust',
    'attachments.manage',
    'reports.view_inventory',
    'devices.register',
  ]),
  finance_officer: new Set<Permission>([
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

export function isValidPermission(code: string): code is Permission {
  return VALID_PERMISSION_SET.has(code as Permission);
}

export function isOwnerCeilingPermission(permission: Permission): boolean {
  return OWNER_CEILING_PERMISSIONS.has(permission);
}

export function isOperationalRole(role: BusinessRole): boolean {
  return role === 'cashier' || role === 'inventory_officer';
}

export function hasPermission(role: BusinessRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/**
 * Computes effective permissions from base role + authorized per-staff overrides.
 * Defense-in-depth: Owner always keeps full Owner set; non-owners can NEVER receive
 * any OWNER_CEILING_PERMISSIONS via override even if tampered at rest.
 */
export function resolveEffectivePermissions(
  role: BusinessRole,
  overrides: ReadonlyArray<Pick<StaffPermissionOverrideRecord, 'permissionCode' | 'effect'>> = [],
): Permission[] {
  const effective = new Set<Permission>(ROLE_PERMISSIONS[role]);
  if (role === 'owner') {
    return [...effective];
  }

  for (const override of overrides) {
    if (!isValidPermission(override.permissionCode)) {
      continue;
    }
    if (override.effect === 'deny') {
      effective.delete(override.permissionCode);
    } else if (
      override.effect === 'grant' &&
      !OWNER_CEILING_PERMISSIONS.has(override.permissionCode)
    ) {
      effective.add(override.permissionCode);
    }
  }

  return [...effective];
}

export function tenantHasPermission(
  tenant: Pick<ActiveTenantMembership, 'role' | 'effectivePermissions' | 'permissionOverrides'> | undefined,
  permission: Permission,
): boolean {
  if (!tenant) {
    return false;
  }
  if (tenant.role === 'owner') {
    return ROLE_PERMISSIONS.owner.has(permission);
  }
  if (Array.isArray(tenant.effectivePermissions)) {
    if (OWNER_CEILING_PERMISSIONS.has(permission)) {
      return false;
    }
    return tenant.effectivePermissions.includes(permission);
  }
  if (Array.isArray(tenant.permissionOverrides) && tenant.permissionOverrides.length > 0) {
    return resolveEffectivePermissions(tenant.role, tenant.permissionOverrides).includes(permission);
  }
  return ROLE_PERMISSIONS[tenant.role].has(permission);
}

/**
 * Enforces Staff & Device Authority Hierarchy (Approved Policy):
 * - Owner: full control over all non-owner roles (manager, cashier, inventory_officer, finance_officer).
 * - Manager: operational staff only (cashier, inventory_officer) for invite, role reassign between
 *   operational roles, suspend/reactivate, and revoking operational staff devices.
 *   Manager CANNOT permanently revoke staff, modify permission overrides, or touch owner/manager/finance_officer.
 */
export function canActorManageTarget(params: {
  actorRole: BusinessRole;
  actorEffectivePermissions?: ReadonlyArray<string>;
  action: 'invite' | 'change_role' | 'suspend' | 'reactivate' | 'revoke_staff' | 'revoke_device' | 'manage_permissions';
  targetRole: BusinessRole;
  newRole?: InvitableRole;
}): boolean {
  const { actorRole, action, targetRole, newRole } = params;

  // Owner accounts are never modifiable by anyone via staff management endpoints
  if (targetRole === 'owner') {
    return false;
  }

  if (actorRole === 'owner') {
    return true;
  }

  if (actorRole === 'manager') {
    if (action === 'revoke_staff' || action === 'manage_permissions') {
      return false;
    }
    if (action === 'invite') {
      return isOperationalRole(targetRole);
    }
    if (action === 'change_role') {
      return isOperationalRole(targetRole) && Boolean(newRole && isOperationalRole(newRole));
    }
    if (action === 'suspend' || action === 'reactivate' || action === 'revoke_device') {
      return isOperationalRole(targetRole);
    }
  }

  return false;
}

export function getApprovedRoleMatrixSnapshot() {
  const roles = (Object.keys(ROLE_METADATA) as BusinessRole[]).map((role) => ({
    ...ROLE_METADATA[role],
    permissions: [...ROLE_PERMISSIONS[role]],
  }));

  return {
    roles,
    permissions: PERMISSION_CATALOG.map((p) => ({ ...p })),
    ownerCeilingPermissions: [...OWNER_CEILING_PERMISSIONS],
    operationalRoles: ['cashier', 'inventory_officer'] as const,
  };
}

export function isSubscriptionWritable(status: SubscriptionStatus): boolean {
  return status === 'trialing' || status === 'active' || status === 'grace_period';
}

export function requireRole(...allowedRoles: BusinessRole[]) {
  const allowed = new Set<BusinessRole>(allowedRoles);
  return (req: TenantContextRequest, _res: Response, next: NextFunction): void => {
    const role = req.tenantContext?.role;
    if (!role) {
      next(new ApiError(403, 'PERMISSION_DENIED', 'Active tenant membership is required.'));
      return;
    }

    if (!allowed.has(role)) {
      next(
        new ApiError(
          403,
          'PERMISSION_DENIED',
          'Your role does not have permission to perform this action.',
        ),
      );
      return;
    }

    next();
  };
}

export function requirePermission(permission: Permission) {
  return (req: TenantContextRequest, _res: Response, next: NextFunction): void => {
    if (!tenantHasPermission(req.tenantContext, permission)) {
      next(
        new ApiError(403, 'PERMISSION_DENIED', `Account lacks required permission: ${permission}.`),
      );
      return;
    }

    next();
  };
}

export function requireAnyPermission(...permissions: Permission[]) {
  return (req: TenantContextRequest, _res: Response, next: NextFunction): void => {
    const allowed = permissions.some((permission) =>
      tenantHasPermission(req.tenantContext, permission),
    );
    if (!allowed) {
      next(
        new ApiError(
          403,
          'PERMISSION_DENIED',
          `Account lacks required permissions: ${permissions.join(' or ')}.`,
        ),
      );
      return;
    }

    next();
  };
}

/**
 * Enforces D-01: expired subscriptions enter read_only mode (zero data deletion;
 * reads and exports remain available, while write mutations are blocked server-side).
 */
export function requireWritableSubscription(
  req: TenantContextRequest,
  _res: Response,
  next: NextFunction,
): void {
  const status = req.tenantContext?.subscriptionStatus;
  if (!status || !isSubscriptionWritable(status)) {
    next(
      new ApiError(
        403,
        'SUBSCRIPTION_LIMIT_REACHED',
        'Business subscription is currently read-only. Renew your plan to create or modify records.',
        { subscriptionStatus: status ?? 'unknown' },
      ),
    );
    return;
  }

  next();
}
