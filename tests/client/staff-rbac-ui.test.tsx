import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/ToastProvider';
import { AuthContext, type AuthContextValue } from '../../src/contexts/AuthContext';
import { FirebaseContext, type FirebaseContextValue } from '../../src/contexts/FirebaseContext';
import {
  canMembershipAccess,
  getVisibleNavItems,
  type ClientBusinessRole,
  type ClientPermission,
} from '../../src/lib/permissions';
import AuditLogsPage from '../../src/pages/app/AuditLogsPage';
import DevicesPage from '../../src/pages/app/DevicesPage';
import StaffPage from '../../src/pages/app/StaffPage';

function makeAuthValue(
  role: ClientBusinessRole,
  effectivePermissions?: ClientPermission[],
  userId = 'user-actor-1',
): AuthContextValue {
  const membership = {
    businessId: 'biz-rbac-1',
    businessName: 'Festola Approved Store',
    userId,
    role,
    membershipStatus: 'active' as const,
    subscriptionStatus: 'active' as const,
    limits: {
      planId: 'plan-growth',
      planCode: 'growth_monthly',
      displayName: 'Growth Monthly',
      maxStaff: 20,
      maxProducts: 10000,
      maxOfflineDevices: 10,
    },
    defaultLocationId: 'loc-1',
    effectivePermissions,
  };

  return {
    supabaseConfigured: false,
    isLoading: false,
    session: null,
    accessToken: 'actor-jwt',
    profile: {
      id: userId,
      email: `${role}@festola.ng`,
      fullName: `Actor ${role}`,
      phone: null,
      acceptedTermsAt: '2026-01-01T00:00:00.000Z',
    },
    memberships: [membership],
    activeMembership: membership,
    tenantEpoch: 0,
    emailNotVerified: false,
    authError: null,
    selectBusiness: vi.fn().mockReturnValue(true),
    refreshAccount: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
  };
}

function makeFirebaseValue(): FirebaseContextValue {
  return {
    firebaseReady: true,
    firebaseUser: null,
    firebaseDisplayName: null,
    firebaseDefaultBusinessId: null,
    firebaseBusinesses: [],
    firebaseError: null,
    gmailAccessToken: 'gmail-token',
    gmailSenderEmail: 'owner@festola.ng',
    signInWithGoogle: vi.fn().mockResolvedValue(null),
    connectGmailSender: vi.fn().mockResolvedValue(null),
    clearGmailAccessToken: vi.fn(),
    signOutFirebase: vi.fn().mockResolvedValue(undefined),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Approved 5-Role UI Visibility, Overrides & Governance Screens', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('shows exact authorized navigation items for all 5 approved roles and respects per-staff overrides while enforcing Owner ceiling', () => {
    const pathsFor = (role: ClientBusinessRole) =>
      getVisibleNavItems(role, { includeRelease2: false }).map((i) => i.path);

    expect(pathsFor('owner')).toEqual(
      expect.arrayContaining([
        '/app/pos',
        '/app/sales',
        '/app/inventory',
        '/app/expenses',
        '/app/reports',
        '/app/staff',
        '/app/settings',
        '/app/subscription',
        '/app/audit-logs',
      ]),
    );

    expect(pathsFor('manager')).toContain('/app/staff');
    expect(pathsFor('manager')).toContain('/app/reports');
    expect(pathsFor('manager')).not.toContain('/app/settings');
    expect(pathsFor('manager')).not.toContain('/app/subscription');
    expect(pathsFor('manager')).not.toContain('/app/audit-logs');

    expect(pathsFor('cashier')).toContain('/app/pos');
    expect(pathsFor('cashier')).toContain('/app/debts');
    expect(pathsFor('cashier')).not.toContain('/app/inventory');
    expect(pathsFor('cashier')).not.toContain('/app/expenses');
    expect(pathsFor('cashier')).not.toContain('/app/reports');
    expect(pathsFor('cashier')).not.toContain('/app/staff');

    expect(pathsFor('inventory_officer')).toContain('/app/inventory');
    expect(pathsFor('inventory_officer')).toContain('/app/products');
    expect(pathsFor('inventory_officer')).toContain('/app/reports');
    expect(pathsFor('inventory_officer')).not.toContain('/app/pos');
    expect(pathsFor('inventory_officer')).not.toContain('/app/sales');
    expect(pathsFor('inventory_officer')).not.toContain('/app/expenses');
    expect(pathsFor('inventory_officer')).not.toContain('/app/debts');

    expect(pathsFor('finance_officer')).toContain('/app/expenses');
    expect(pathsFor('finance_officer')).toContain('/app/reports');
    expect(pathsFor('finance_officer')).toContain('/app/audit-logs');
    expect(pathsFor('finance_officer')).toContain('/app/inventory');
    expect(pathsFor('finance_officer')).not.toContain('/app/pos');
    expect(pathsFor('finance_officer')).not.toContain('/app/staff');
    expect(pathsFor('finance_officer')).not.toContain('/app/settings');

    // Per-staff override honored; Owner-ceiling permissions NEVER allowed for non-owners
    expect(
      canMembershipAccess(
        {
          role: 'cashier',
          effectivePermissions: ['pos.sell', 'sales.apply_discount', 'settings.manage'],
        },
        'sales.apply_discount',
      ),
    ).toBe(true);
    expect(
      canMembershipAccess(
        {
          role: 'cashier',
          effectivePermissions: ['pos.sell', 'sales.apply_discount', 'settings.manage'],
        },
        'settings.manage',
      ),
    ).toBe(false);
  });

  it('scopes StaffPage controls for Manager (operational roles only; hides Permissions & Revoke) vs Owner (full governance + Role Matrix)', async () => {
    const membersPayload = [
      {
        id: 'm-owner',
        businessId: 'biz-rbac-1',
        userId: 'u-owner',
        role: 'owner',
        status: 'active',
        email: 'owner@festola.ng',
        fullName: 'Adaeze Owner',
        revokedAt: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        permissionOverrides: [],
      },
      {
        id: 'm-fin',
        businessId: 'biz-rbac-1',
        userId: 'u-fin',
        role: 'finance_officer',
        status: 'active',
        email: 'finance@festola.ng',
        fullName: 'Ngozi Finance',
        revokedAt: null,
        createdAt: '2026-11-02T00:00:00.000Z',
        permissionOverrides: [],
      },
      {
        id: 'm-cashier',
        businessId: 'biz-rbac-1',
        userId: 'u-cashier',
        role: 'cashier',
        status: 'active',
        email: 'cashier@festola.ng',
        fullName: 'Bola Cashier',
        revokedAt: null,
        createdAt: '2026-11-03T00:00:00.000Z',
        permissionOverrides: [],
      },
    ];

    global.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/staff/role-matrix')) {
        return jsonResponse({
          success: true,
          data: {
            roles: [
              { code: 'owner', displayName: 'Owner', description: '', tier: 'owner', permissions: ['settings.manage', 'pos.sell'] },
              { code: 'manager', displayName: 'Manager', description: '', tier: 'management', permissions: ['pos.sell'] },
              { code: 'cashier', displayName: 'Cashier', description: '', tier: 'operational', permissions: ['pos.sell'] },
              { code: 'inventory_officer', displayName: 'Inventory Officer', description: '', tier: 'operational', permissions: [] },
              { code: 'finance_officer', displayName: 'Finance Officer', description: '', tier: 'specialist', permissions: [] },
            ],
            permissions: [
              { code: 'pos.sell', module: 'sales', action: 'create', label: 'Create POS Sales', description: '', ownerCeiling: false },
              { code: 'settings.manage', module: 'settings', action: 'edit', label: 'Manage Business Settings', description: '', ownerCeiling: true },
            ],
            ownerCeilingPermissions: ['settings.manage'],
            operationalRoles: ['cashier', 'inventory_officer'],
          },
        });
      }
      return jsonResponse({
        success: true,
        data: { members: membersPayload, pendingInvitations: [] },
      });
    }) as unknown as typeof fetch;

    // 1. Render as Manager
    const { unmount } = render(
      <MemoryRouter>
        <FirebaseContext.Provider value={makeFirebaseValue()}>
          <AuthContext.Provider value={makeAuthValue('manager', undefined, 'u-manager')}>
            <ToastProvider>
              <StaffPage />
            </ToastProvider>
          </AuthContext.Provider>
        </FirebaseContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Bola Cashier')).toBeInTheDocument();
    // Manager invite dropdown only lists Cashier & Inventory Officer (NOT Manager or Finance Officer)
    const inviteSelect = screen.getByLabelText(/approved role/i) as HTMLSelectElement;
    const optionValues = Array.from(inviteSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['cashier', 'inventory_officer']);

    // Manager sees Suspend on Cashier, does NOT see Owner-only Permissions or Revoke buttons
    expect(screen.getAllByRole('button', { name: /suspend/i })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /permissions/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^revoke$/i })).not.toBeInTheDocument();
    unmount();

    // 2. Render as Owner
    render(
      <MemoryRouter>
        <FirebaseContext.Provider value={makeFirebaseValue()}>
          <AuthContext.Provider value={makeAuthValue('owner', undefined, 'u-owner')}>
            <ToastProvider>
              <StaffPage />
            </ToastProvider>
          </AuthContext.Provider>
        </FirebaseContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Ngozi Finance')).toBeInTheDocument();
    const ownerInviteSelect = screen.getByLabelText(/approved role/i) as HTMLSelectElement;
    expect(Array.from(ownerInviteSelect.options).map((o) => o.value)).toEqual([
      'manager',
      'cashier',
      'inventory_officer',
      'finance_officer',
    ]);
    // Owner sees Permissions & Revoke buttons on non-owner rows
    expect(screen.getAllByRole('button', { name: /permissions/i })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /^revoke$/i })).toHaveLength(2);

    // Switch to Approved Role Matrix tab
    fireEvent.click(screen.getByRole('tab', { name: /approved role matrix/i }));
    expect(await screen.findByText('Create POS Sales')).toBeInTheDocument();
    expect(screen.getByText('Owner only')).toBeInTheDocument();
  });

  it('scopes DevicesPage revocation controls for Manager to operational staff devices only', async () => {
    global.fetch = vi.fn().mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          devices: [
            {
              id: 'dev-owner',
              businessId: 'biz-rbac-1',
              userId: 'u-owner',
              userRole: 'owner',
              userFullName: 'Adaeze Owner',
              deviceCode: 'OWN1',
              deviceName: 'Owner MacBook',
              status: 'active',
              lastVerifiedAt: '2026-11-25T00:00:00.000Z',
              offlineExpiresAt: '2026-12-02T00:00:00.000Z',
              revokedAt: null,
              createdAt: '2026-11-20T00:00:00.000Z',
            },
            {
              id: 'dev-cashier',
              businessId: 'biz-rbac-1',
              userId: 'u-cashier',
              userRole: 'cashier',
              userFullName: 'Bola Cashier',
              deviceCode: 'CSH1',
              deviceName: 'Counter Tablet 1',
              status: 'active',
              lastVerifiedAt: '2026-11-25T00:00:00.000Z',
              offlineExpiresAt: '2026-12-02T00:00:00.000Z',
              revokedAt: null,
              createdAt: '2026-11-20T00:00:00.000Z',
            },
          ],
        },
      }),
    ) as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthContext.Provider value={makeAuthValue('manager', undefined, 'u-manager')}>
          <DevicesPage />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Owner MacBook')).toBeInTheDocument();
    expect(screen.getByText('Counter Tablet 1')).toBeInTheDocument();
    // Only the Cashier's operational device gets a Revoke button for Manager
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /^revoke$/i })).toHaveLength(1);
    });
  });

  it('renders AuditLogsPage filters and permission-gated CSV export for Finance Officer', async () => {
    global.fetch = vi.fn().mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          logs: [
            {
              id: 'log-1',
              actorUserId: 'u-owner',
              actorRole: 'owner',
              action: 'staff.permissions_updated',
              entityType: 'staff_permission_override',
              entityId: 'u-cashier',
              metadata: { reason: 'Weekend discount approval' },
              createdAt: '2026-11-25T10:00:00.000Z',
            },
          ],
          limit: 25,
          offset: 0,
        },
      }),
    ) as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <AuthContext.Provider value={makeAuthValue('finance_officer', undefined, 'u-fin')}>
          <AuditLogsPage />
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByText('staff.permissions_updated')).toBeInTheDocument();
    expect(screen.getByLabelText(/actor role/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/entity type/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /export csv/i })).toBeInTheDocument();
  });
});
