// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  OWNER_CEILING_PERMISSIONS,
  canActorManageTarget,
  hasPermission,
  isSubscriptionWritable,
  resolveEffectivePermissions,
  tenantHasPermission,
} from '../../server/lib/rbac.ts';

describe('Approved 5-Role Business RBAC Matrix, Overrides & Governance', () => {
  it('grants Owner full business, staff, override, settings, billing, device-revoke, and audit permissions', () => {
    expect(hasPermission('owner', 'pos.sell')).toBe(true);
    expect(hasPermission('owner', 'products.view_cost')).toBe(true);
    expect(hasPermission('owner', 'sales.void_or_return')).toBe(true);
    expect(hasPermission('owner', 'sync_conflicts.resolve')).toBe(true);
    expect(hasPermission('owner', 'staff.manage')).toBe(true);
    expect(hasPermission('owner', 'staff.permissions_manage')).toBe(true);
    expect(hasPermission('owner', 'devices.revoke')).toBe(true);
    expect(hasPermission('owner', 'settings.manage')).toBe(true);
    expect(hasPermission('owner', 'billing.manage')).toBe(true);
    expect(hasPermission('owner', 'audit_logs.view')).toBe(true);
    expect(hasPermission('owner', 'audit_logs.export')).toBe(true);
    expect(hasPermission('owner', 'attachments.manage')).toBe(true);
  });

  it('grants Manager store operations & operational staff supervision while blocking Owner-ceiling & audit permissions', () => {
    expect(hasPermission('manager', 'pos.sell')).toBe(true);
    expect(hasPermission('manager', 'products.view_cost')).toBe(true);
    expect(hasPermission('manager', 'products.manage')).toBe(true);
    expect(hasPermission('manager', 'inventory.view')).toBe(true);
    expect(hasPermission('manager', 'inventory.receive_and_adjust')).toBe(true);
    expect(hasPermission('manager', 'expenses.view')).toBe(true);
    expect(hasPermission('manager', 'expenses.create')).toBe(true);
    expect(hasPermission('manager', 'expenses.edit')).toBe(true);
    expect(hasPermission('manager', 'expenses.reverse')).toBe(true);
    expect(hasPermission('manager', 'expenses.manage')).toBe(true);
    expect(hasPermission('manager', 'sync_conflicts.resolve')).toBe(true);
    expect(hasPermission('manager', 'sales.void_or_return')).toBe(true);
    expect(hasPermission('manager', 'reports.view_basic')).toBe(true);
    expect(hasPermission('manager', 'reports.export')).toBe(true);
    expect(hasPermission('manager', 'staff.view')).toBe(true);
    expect(hasPermission('manager', 'staff.invite')).toBe(true);
    expect(hasPermission('manager', 'staff.suspend_operational')).toBe(true);
    expect(hasPermission('manager', 'devices.revoke_operational')).toBe(true);
    expect(hasPermission('manager', 'attachments.manage')).toBe(true);

    // Strictly blocked for Manager
    expect(hasPermission('manager', 'staff.manage')).toBe(false);
    expect(hasPermission('manager', 'staff.permissions_manage')).toBe(false);
    expect(hasPermission('manager', 'devices.revoke')).toBe(false);
    expect(hasPermission('manager', 'settings.manage')).toBe(false);
    expect(hasPermission('manager', 'billing.manage')).toBe(false);
    expect(hasPermission('manager', 'audit_logs.view')).toBe(false);
    expect(hasPermission('manager', 'audit_logs.export')).toBe(false);
  });

  it('restricts Cashier strictly to front-counter execution and blocks cost, reports, voids, expenses, and governance', () => {
    expect(hasPermission('cashier', 'pos.sell')).toBe(true);
    expect(hasPermission('cashier', 'receipts.view')).toBe(true);
    expect(hasPermission('cashier', 'customers.view')).toBe(true);
    expect(hasPermission('cashier', 'customers.manage')).toBe(true);
    expect(hasPermission('cashier', 'debts.collect')).toBe(true);
    expect(hasPermission('cashier', 'products.view_selling')).toBe(true);
    expect(hasPermission('cashier', 'devices.register')).toBe(true);

    expect(hasPermission('cashier', 'products.view_cost')).toBe(false);
    expect(hasPermission('cashier', 'products.manage')).toBe(false);
    expect(hasPermission('cashier', 'inventory.view')).toBe(false);
    expect(hasPermission('cashier', 'inventory.receive_and_adjust')).toBe(false);
    expect(hasPermission('cashier', 'expenses.view')).toBe(false);
    expect(hasPermission('cashier', 'expenses.create')).toBe(false);
    expect(hasPermission('cashier', 'sync_conflicts.resolve')).toBe(false);
    expect(hasPermission('cashier', 'sales.void_or_return')).toBe(false);
    expect(hasPermission('cashier', 'sales.apply_discount')).toBe(false);
    expect(hasPermission('cashier', 'debts.reverse')).toBe(false);
    expect(hasPermission('cashier', 'reports.view_basic')).toBe(false);
    expect(hasPermission('cashier', 'staff.view')).toBe(false);
    expect(hasPermission('cashier', 'settings.manage')).toBe(false);
    expect(hasPermission('cashier', 'billing.manage')).toBe(false);
    expect(hasPermission('cashier', 'audit_logs.view')).toBe(false);
  });

  it('scopes Inventory Officer to catalog, cost/valuation, restocks/adjustments, and blocks POS, debts, expenses, P&L, and staff', () => {
    expect(hasPermission('inventory_officer', 'products.view_selling')).toBe(true);
    expect(hasPermission('inventory_officer', 'products.view_cost')).toBe(true);
    expect(hasPermission('inventory_officer', 'products.manage')).toBe(true);
    expect(hasPermission('inventory_officer', 'inventory.view')).toBe(true);
    expect(hasPermission('inventory_officer', 'inventory.receive_and_adjust')).toBe(true);
    expect(hasPermission('inventory_officer', 'attachments.manage')).toBe(true);
    expect(hasPermission('inventory_officer', 'reports.view_inventory')).toBe(true);
    expect(hasPermission('inventory_officer', 'devices.register')).toBe(true);

    expect(hasPermission('inventory_officer', 'pos.sell')).toBe(false);
    expect(hasPermission('inventory_officer', 'receipts.view')).toBe(false);
    expect(hasPermission('inventory_officer', 'customers.view')).toBe(false);
    expect(hasPermission('inventory_officer', 'debts.collect')).toBe(false);
    expect(hasPermission('inventory_officer', 'expenses.view')).toBe(false);
    expect(hasPermission('inventory_officer', 'reports.view_basic')).toBe(false);
    expect(hasPermission('inventory_officer', 'reports.export')).toBe(false);
    expect(hasPermission('inventory_officer', 'staff.view')).toBe(false);
    expect(hasPermission('inventory_officer', 'audit_logs.view')).toBe(false);
  });

  it('scopes Finance Officer to expenses, receivables, P&L/exports, and audit logs while blocking POS, stock mutations, and staff governance', () => {
    expect(hasPermission('finance_officer', 'receipts.view')).toBe(true);
    expect(hasPermission('finance_officer', 'sales.authorize_credit_override')).toBe(true);
    expect(hasPermission('finance_officer', 'products.view_selling')).toBe(true);
    expect(hasPermission('finance_officer', 'products.view_cost')).toBe(true);
    expect(hasPermission('finance_officer', 'inventory.view')).toBe(true);
    expect(hasPermission('finance_officer', 'customers.view')).toBe(true);
    expect(hasPermission('finance_officer', 'customers.manage')).toBe(true);
    expect(hasPermission('finance_officer', 'debts.collect')).toBe(true);
    expect(hasPermission('finance_officer', 'debts.approve_adjustment')).toBe(true);
    expect(hasPermission('finance_officer', 'debts.reverse')).toBe(true);
    expect(hasPermission('finance_officer', 'expenses.view')).toBe(true);
    expect(hasPermission('finance_officer', 'expenses.create')).toBe(true);
    expect(hasPermission('finance_officer', 'expenses.edit')).toBe(true);
    expect(hasPermission('finance_officer', 'expenses.reverse')).toBe(true);
    expect(hasPermission('finance_officer', 'reports.view_basic')).toBe(true);
    expect(hasPermission('finance_officer', 'reports.view_inventory')).toBe(true);
    expect(hasPermission('finance_officer', 'reports.export')).toBe(true);
    expect(hasPermission('finance_officer', 'audit_logs.view')).toBe(true);
    expect(hasPermission('finance_officer', 'audit_logs.export')).toBe(true);

    expect(hasPermission('finance_officer', 'pos.sell')).toBe(false);
    expect(hasPermission('finance_officer', 'sales.void_or_return')).toBe(false);
    expect(hasPermission('finance_officer', 'products.manage')).toBe(false);
    expect(hasPermission('finance_officer', 'inventory.receive_and_adjust')).toBe(false);
    expect(hasPermission('finance_officer', 'staff.view')).toBe(false);
    expect(hasPermission('finance_officer', 'staff.manage')).toBe(false);
    expect(hasPermission('finance_officer', 'settings.manage')).toBe(false);
    expect(hasPermission('finance_officer', 'billing.manage')).toBe(false);
  });

  it('computes bounded per-staff grant/deny overrides while enforcing the Owner-ceiling invariant', () => {
    const effective = resolveEffectivePermissions('cashier', [
      { permissionCode: 'sales.apply_discount', effect: 'grant' },
      { permissionCode: 'debts.collect', effect: 'deny' },
      // Tampered Owner-ceiling grants MUST be ignored unconditionally
      { permissionCode: 'settings.manage', effect: 'grant' },
      { permissionCode: 'billing.manage', effect: 'grant' },
      { permissionCode: 'staff.manage', effect: 'grant' },
      { permissionCode: 'staff.permissions_manage', effect: 'grant' },
      { permissionCode: 'devices.revoke', effect: 'grant' },
    ]);

    expect(effective).toContain('sales.apply_discount');
    expect(effective).not.toContain('debts.collect');
    for (const ceilingPerm of OWNER_CEILING_PERMISSIONS) {
      expect(effective).not.toContain(ceilingPerm);
      expect(
        tenantHasPermission({ role: 'cashier', effectivePermissions: [ceilingPerm] }, ceilingPerm),
      ).toBe(false);
    }
  });

  it('enforces staff & device management authority hierarchy (Owner full; Manager operational only)', () => {
    // Owner can manage all 4 non-owner roles, never another Owner
    expect(canActorManageTarget({ actorRole: 'owner', action: 'invite', targetRole: 'manager' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'owner', action: 'invite', targetRole: 'finance_officer' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'owner', action: 'revoke_staff', targetRole: 'manager' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'owner', action: 'manage_permissions', targetRole: 'cashier' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'owner', action: 'suspend', targetRole: 'owner' })).toBe(false);

    // Manager can manage operational roles (cashier, inventory_officer) only
    expect(canActorManageTarget({ actorRole: 'manager', action: 'invite', targetRole: 'cashier' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'invite', targetRole: 'inventory_officer' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'invite', targetRole: 'manager' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'invite', targetRole: 'finance_officer' })).toBe(false);
    expect(
      canActorManageTarget({
        actorRole: 'manager',
        action: 'change_role',
        targetRole: 'cashier',
        newRole: 'inventory_officer',
      }),
    ).toBe(true);
    expect(
      canActorManageTarget({
        actorRole: 'manager',
        action: 'change_role',
        targetRole: 'cashier',
        newRole: 'manager',
      }),
    ).toBe(false);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'suspend', targetRole: 'cashier' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'suspend', targetRole: 'finance_officer' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'revoke_staff', targetRole: 'cashier' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'manage_permissions', targetRole: 'cashier' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'revoke_device', targetRole: 'cashier' })).toBe(true);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'revoke_device', targetRole: 'finance_officer' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'manager', action: 'revoke_device', targetRole: 'owner' })).toBe(false);

    // Operational & specialist roles cannot manage any staff
    expect(canActorManageTarget({ actorRole: 'finance_officer', action: 'invite', targetRole: 'cashier' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'inventory_officer', action: 'suspend', targetRole: 'cashier' })).toBe(false);
    expect(canActorManageTarget({ actorRole: 'cashier', action: 'invite', targetRole: 'cashier' })).toBe(false);
  });

  it('allows writes during trialing, active, and grace_period and blocks writes in read_only/cancelled (D-01)', () => {
    expect(isSubscriptionWritable('trialing')).toBe(true);
    expect(isSubscriptionWritable('active')).toBe(true);
    expect(isSubscriptionWritable('grace_period')).toBe(true);
    expect(isSubscriptionWritable('read_only')).toBe(false);
    expect(isSubscriptionWritable('cancelled')).toBe(false);
  });
});
