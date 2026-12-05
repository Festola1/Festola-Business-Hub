import 'fake-indexeddb/auto';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../../src/components/layout/AppShell';
import { ToastProvider } from '../../src/components/ui/ToastProvider';
import { AuthContext, type AuthContextValue } from '../../src/contexts/AuthContext';
import { OfflineSyncProvider } from '../../src/contexts/OfflineSyncContext';
import {
  clearEphemeralCachesOnLogout,
  enqueueDexieOperation,
  evaluateGrantAuthorization,
  getLastActiveOfflineGrant,
  getPartitionQueueCounts,
  listPartitionLocalReceipts,
  listPartitionQueueItems,
  loadPartitionCatalogCache,
  markDeviceGrantExpired,
  markDeviceGrantRevokedAndWipeCache,
  nextDexieOfflineReceiptNumber,
  resetOfflineDbForTests,
  retryRejectedQueueItem,
  savePartitionCatalogCache,
  upsertDeviceGrant,
} from '../../src/lib/offline-db';
import { setRegisteredLocalDevice } from '../../src/lib/offline-store';
import { runPartitionSyncCycle } from '../../src/lib/sync-engine';
import SubscriptionPage from '../../src/pages/app/SubscriptionPage';
import SyncPage from '../../src/pages/app/SyncPage';

const BIZ_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BIZ_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const USER_1 = '11111111-1111-4111-8111-111111111101';
const USER_2 = '22222222-2222-4222-8222-222222222202';
const DEV_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const DEV_2 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';

function setNavigatorOnline(online: boolean) {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online,
  });
}

function buildAuth(overrides?: Partial<AuthContextValue>): AuthContextValue {
  const activeMembership = overrides?.activeMembership ?? {
    businessId: BIZ_A,
    businessName: 'Alpha Supermarket',
    userId: USER_1,
    role: 'owner',
    membershipStatus: 'active',
    subscriptionStatus: 'active',
    limits: {
      planId: 'plan-1',
      planCode: 'growth',
      displayName: 'Growth',
      maxStaff: 10,
      maxProducts: 1000,
      maxOfflineDevices: 5,
    },
    defaultLocationId: 'loc-1',
  };

  return {
    supabaseConfigured: true,
    isLoading: false,
    session: null,
    accessToken: 'jwt-token',
    profile: {
      id: USER_1,
      email: 'owner@alpha.ng',
      fullName: 'Ada Owner',
      phone: null,
      acceptedTermsAt: '2026-01-01T00:00:00Z',
    },
    memberships: [activeMembership],
    activeMembership,
    offlineGrant: null,
    tenantEpoch: 0,
    emailNotVerified: false,
    authError: null,
    selectBusiness: vi.fn(() => true),
    refreshAccount: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderWithOfflineStack(
  ui: ReactNode,
  authOverrides?: Partial<AuthContextValue>,
  initialEntries: string[] = ['/app/sync'],
) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <AuthContext.Provider value={buildAuth(authOverrides)}>
        <ToastProvider>
          <OfflineSyncProvider>{ui}</OfflineSyncProvider>
        </ToastProvider>
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify({ success: true, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Offline-First PWA Dexie Queue, Isolation, Reopen & UI Verification', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    setNavigatorOnline(true);
    window.localStorage.clear();
    await resetOfflineDbForTests();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    setNavigatorOnline(true);
    window.localStorage.clear();
    await resetOfflineDbForTests();
    vi.restoreAllMocks();
  });

  it('persists offline cash sale, local receipt, expense, debt payment & stock movement across reopen and strict business/user/device isolation', async () => {
    const validExpiry = new Date(Date.now() + 7 * 86_400_000).toISOString();

    await upsertDeviceGrant({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      deviceCode: 'A001',
      deviceName: 'Front Counter',
      businessName: 'Alpha Supermarket',
      currencyCode: 'NGN',
      userFullName: 'Ada Owner',
      userEmail: 'owner@alpha.ng',
      role: 'owner',
      effectivePermissions: [
        'pos.sell',
        'expenses.create',
        'debts.collect',
        'inventory.receive_and_adjust',
      ],
      subscriptionStatus: 'active',
      verifiedAt: new Date().toISOString(),
      offlineExpiresAt: validExpiry,
      revokedAt: null,
      revokedReason: null,
    });

    // Save minimized catalog cache (must strip email/address)
    await savePartitionCatalogCache({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      syncCursor: new Date().toISOString(),
      businessConfig: { businessName: 'Alpha Supermarket', currencyCode: 'NGN' },
      products: [
        {
          id: 'prod-1',
          businessId: BIZ_A,
          categoryId: null,
          sku: 'RICE-1',
          barcode: null,
          name: 'Golden Rice 50kg',
          unit: 'bag',
          sellingPrice: '1000.00',
          onHand: '10.000',
          reorderLevel: '2.000',
          isTaxExempt: false,
          isActive: true,
          createdAt: '2026-11-01T00:00:00Z',
          updatedAt: '2026-11-01T00:00:00Z',
        },
      ],
      customers: [
        {
          id: 'cust-1',
          businessId: BIZ_A,
          fullName: 'Chidi Buyer',
          phone: '+2348011112222',
          email: 'must-be-stripped@example.com',
          address: 'Must be stripped address',
          creditLimit: '50000.00',
          outstandingBalance: '5000.00',
          isActive: true,
          createdAt: '2026-11-01T00:00:00Z',
          updatedAt: '2026-11-01T00:00:00Z',
        },
      ],
      expenseCategories: [
        {
          id: 'cat-1',
          name: 'Fuel',
          isActive: true,
          createdAt: '2026-11-01T00:00:00Z',
        },
      ],
    });

    const receiptNo = await nextDexieOfflineReceiptNumber(BIZ_A, DEV_1, 'A001');
    expect(receiptNo).toBe('OFF-A001-0001');

    // Queue offline cash sale + local receipt in Partition (BIZ_A, USER_1, DEV_1)
    const saleOp = await enqueueDexieOperation({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      operationType: 'offline_sale',
      summaryTitle: receiptNo,
      summaryDetail: 'Golden Rice 50kg × 2 (Cash)',
      amount: '2000.00',
      offlineReceiptNumber: receiptNo,
      payload: {
        operationType: 'offline_sale',
        clientOperationUuid: '10000000-0000-4000-8000-000000000001',
        idempotencyKey: '20000000-0000-4000-8000-000000000001',
        occurredAt: new Date().toISOString(),
        payload: {
          clientSaleUuid: '10000000-0000-4000-8000-000000000001',
          deviceId: DEV_1,
          offlineReceiptNumber: receiptNo,
          items: [{ productId: 'prod-1', quantity: '2', discountAmount: '0.00' }],
          payments: [{ method: 'cash', amount: '2000.00' }],
        },
      },
      localReceipt: {
        offlineReceiptNumber: receiptNo,
        businessId: BIZ_A,
        userId: USER_1,
        deviceId: DEV_1,
        businessName: 'Alpha Supermarket',
        currencyCode: 'NGN',
        cashierName: 'Ada Owner',
        customerName: 'Walk-in',
        occurredAt: new Date().toISOString(),
        items: [
          {
            productId: 'prod-1',
            productName: 'Golden Rice 50kg',
            quantity: '2',
            unitPrice: '1000.00',
            discountAmount: '0.00',
            lineTotal: '2000.00',
          },
        ],
        subtotalAmount: '2000.00',
        taxAmount: '0.00',
        totalAmount: '2000.00',
        cashTendered: '2000.00',
        changeDue: '0.00',
        receiptFooter: 'Thanks!',
      },
    });

    // Queue offline expense, debt payment, and stock movement in same partition
    await enqueueDexieOperation({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      operationType: 'offline_expense',
      summaryTitle: 'Fuel expense',
      summaryDetail: 'Generator diesel',
      amount: '4500.00',
      payload: {
        operationType: 'offline_expense',
        clientOperationUuid: '10000000-0000-4000-8000-000000000002',
        idempotencyKey: '20000000-0000-4000-8000-000000000002',
        occurredAt: new Date().toISOString(),
        payload: {
          categoryId: 'cat-1',
          amount: '4500.00',
          paymentMethod: 'cash',
          incurredOn: '2026-12-04',
          description: 'Generator diesel',
        },
      },
    });

    await enqueueDexieOperation({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      operationType: 'offline_debt_payment',
      summaryTitle: 'Chidi Buyer',
      summaryDetail: 'Cash debt repayment',
      amount: '2500.00',
      payload: {
        operationType: 'offline_debt_payment',
        clientOperationUuid: '10000000-0000-4000-8000-000000000003',
        idempotencyKey: '20000000-0000-4000-8000-000000000003',
        occurredAt: new Date().toISOString(),
        customerId: 'cust-1',
        payload: {
          amount: '2500.00',
          method: 'cash',
          referenceNote: 'Cash repayment',
        },
      },
    });

    await enqueueDexieOperation({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      operationType: 'offline_stock_movement',
      summaryTitle: 'Golden Rice 50kg',
      summaryDetail: 'Damaged bag (-1)',
      amount: null,
      payload: {
        operationType: 'offline_stock_movement',
        clientOperationUuid: '10000000-0000-4000-8000-000000000004',
        idempotencyKey: '20000000-0000-4000-8000-000000000004',
        occurredAt: new Date().toISOString(),
        payload: {
          productId: 'prod-1',
          direction: 'out',
          quantity: '1',
          reason: 'Damaged bag',
        },
      },
    });

    // Simulate reopening offline / browser restart: read directly from Dexie IndexedDB
    const reopenedGrant = await getLastActiveOfflineGrant();
    expect(reopenedGrant?.businessId).toBe(BIZ_A);
    expect(reopenedGrant?.deviceCode).toBe('A001');

    const cachedCatalog = await loadPartitionCatalogCache(BIZ_A, USER_1, DEV_1);
    expect(cachedCatalog?.products).toHaveLength(1);
    expect(cachedCatalog?.customers[0]?.email).toBeNull();
    expect(cachedCatalog?.customers[0]?.address).toBeNull();

    const itemsA = await listPartitionQueueItems(BIZ_A, USER_1, DEV_1);
    expect(itemsA).toHaveLength(4);
    expect(saleOp.clientOperationUuid).toBe('10000000-0000-4000-8000-000000000001');

    const receiptsA = await listPartitionLocalReceipts(BIZ_A, USER_1, DEV_1);
    expect(receiptsA).toHaveLength(1);
    expect(receiptsA[0]?.offlineReceiptNumber).toBe('OFF-A001-0001');

    // Strict business, user, and device isolation checks (zero leakage)
    expect(await listPartitionQueueItems(BIZ_B, USER_1, DEV_1)).toHaveLength(0);
    expect(await listPartitionQueueItems(BIZ_A, USER_2, DEV_1)).toHaveLength(0);
    expect(await listPartitionQueueItems(BIZ_A, USER_1, DEV_2)).toHaveLength(0);
    expect(await loadPartitionCatalogCache(BIZ_B, USER_1, DEV_1)).toBeNull();
    expect(await listPartitionLocalReceipts(BIZ_B, USER_1, DEV_1)).toHaveLength(0);
  });

  it('recovers safely from interrupted sync, preserves accepted/conflict/rejected verdicts without silent discard, and enforces expiry & revocation', async () => {
    const validExpiry = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const grant = await upsertDeviceGrant({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      deviceCode: 'A001',
      deviceName: 'Front Counter',
      businessName: 'Alpha Supermarket',
      currencyCode: 'NGN',
      userFullName: 'Ada Owner',
      userEmail: 'owner@alpha.ng',
      role: 'owner',
      effectivePermissions: ['pos.sell', 'expenses.create'],
      subscriptionStatus: 'active',
      verifiedAt: new Date().toISOString(),
      offlineExpiresAt: validExpiry,
      revokedAt: null,
      revokedReason: null,
    });
    expect(evaluateGrantAuthorization(grant).status).toBe('active');

    const op1 = '30000000-0000-4000-8000-000000000001';
    const op2 = '30000000-0000-4000-8000-000000000002';
    const op3 = '30000000-0000-4000-8000-000000000003';
    for (const [idx, uuid] of [op1, op2, op3].entries()) {
      await enqueueDexieOperation({
        businessId: BIZ_A,
        userId: USER_1,
        deviceId: DEV_1,
        operationType: 'offline_sale',
        clientOperationUuid: uuid,
        idempotencyKey: `40000000-0000-4000-8000-00000000000${idx + 1}`,
        summaryTitle: `OFF-A001-000${idx + 1}`,
        summaryDetail: `Sale ${idx + 1}`,
        amount: '1000.00',
        offlineReceiptNumber: `OFF-A001-000${idx + 1}`,
        payload: {
          operationType: 'offline_sale',
          clientOperationUuid: uuid,
          idempotencyKey: `40000000-0000-4000-8000-00000000000${idx + 1}`,
          occurredAt: new Date().toISOString(),
          payload: {
            clientSaleUuid: uuid,
            deviceId: DEV_1,
            offlineReceiptNumber: `OFF-A001-000${idx + 1}`,
            items: [{ productId: 'prod-1', quantity: '1', discountAmount: '0.00' }],
            payments: [{ method: 'cash', amount: '1000.00' }],
          },
        },
      });
    }

    const membership = buildAuth().activeMembership!;

    // 1. Interrupted sync: /sync/push fails with network drop
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/tenant/check')) {
        return jsonResponse({
          businessId: BIZ_A,
          role: 'owner',
          effectivePermissions: ['pos.sell', 'expenses.create'],
          subscriptionStatus: 'active',
        });
      }
      if (url.includes('/heartbeat')) {
        return jsonResponse({
          device: {
            id: DEV_1,
            businessId: BIZ_A,
            userId: USER_1,
            deviceCode: 'A001',
            deviceName: 'Front Counter',
            status: 'active',
            lastVerifiedAt: new Date().toISOString(),
            offlineExpiresAt: validExpiry,
            revokedAt: null,
            createdAt: '2026-11-01T00:00:00Z',
          },
          expiryWarning: false,
        });
      }
      if (url.includes('/sync/push')) {
        throw new TypeError('Failed to fetch');
      }
      return jsonResponse({});
    }) as typeof fetch;

    const interrupted = await runPartitionSyncCycle({
      accessToken: 'jwt-token',
      membership,
      userId: USER_1,
      userFullName: 'Ada Owner',
      userEmail: 'owner@alpha.ng',
      deviceId: DEV_1,
      deviceCode: 'A001',
    });
    expect(interrupted.ok).toBe(false);

    // Every operation must safely return to 'pending' with its original UUID & idempotencyKey intact
    const afterInterrupt = await listPartitionQueueItems(BIZ_A, USER_1, DEV_1);
    expect(afterInterrupt.every((i) => i.status === 'pending')).toBe(true);
    expect(afterInterrupt.map((i) => i.clientOperationUuid)).toEqual([op1, op2, op3]);

    // 2. Reconnect succeeds with mixed accepted, conflict, and rejected verdicts
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/tenant/check')) {
        return jsonResponse({
          businessId: BIZ_A,
          role: 'owner',
          effectivePermissions: ['pos.sell', 'expenses.create'],
          subscriptionStatus: 'active',
        });
      }
      if (url.includes('/heartbeat')) {
        return jsonResponse({
          device: {
            id: DEV_1,
            businessId: BIZ_A,
            userId: USER_1,
            deviceCode: 'A001',
            deviceName: 'Front Counter',
            status: 'active',
            lastVerifiedAt: new Date().toISOString(),
            offlineExpiresAt: validExpiry,
            revokedAt: null,
            createdAt: '2026-11-01T00:00:00Z',
          },
          expiryWarning: false,
        });
      }
      if (url.includes('/sync/push')) {
        return jsonResponse({
          appliedCount: 1,
          conflictCount: 1,
          rejectedCount: 1,
          results: [
            {
              clientOperationUuid: op1,
              status: 'applied',
              verdict: 'accepted',
              entityId: 'sale-1',
              receiptNumber: 'SL-2026-0001',
            },
            {
              clientOperationUuid: op2,
              status: 'conflict',
              verdict: 'conflict',
              entityId: 'sale-2',
              conflictId: 'conf-oversell-1',
              message: 'Oversell conflict: stock became -4',
            },
            {
              clientOperationUuid: op3,
              status: 'rejected',
              verdict: 'rejected',
              errorCode: 'PERMISSION_DENIED',
              message: 'Role does not permit this operation',
            },
          ],
        });
      }
      if (url.includes('/sync/bootstrap')) {
        return jsonResponse({
          syncCursor: new Date().toISOString(),
          business: { businessName: 'Alpha Supermarket' },
          products: [],
          customers: [],
          expenseCategories: [],
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const synced = await runPartitionSyncCycle({
      accessToken: 'jwt-token',
      membership,
      userId: USER_1,
      userFullName: 'Ada Owner',
      userEmail: 'owner@alpha.ng',
      deviceId: DEV_1,
      deviceCode: 'A001',
    });
    expect(synced.ok).toBe(true);
    expect(synced.acceptedCount).toBe(1);
    expect(synced.conflictCount).toBe(1);
    expect(synced.rejectedCount).toBe(1);

    // Zero silent discard: all 3 items remain visibly retained with exact status
    const counts = await getPartitionQueueCounts(BIZ_A, USER_1, DEV_1);
    expect(counts.synced).toBe(1);
    expect(counts.conflict).toBe(1);
    expect(counts.rejected).toBe(1);
    expect(counts.unresolvedFinancial).toBe(2);

    // Retry a rejected item returns it to pending
    expect(await retryRejectedQueueItem(op3)).toBe(true);
    expect((await getPartitionQueueCounts(BIZ_A, USER_1, DEV_1)).pending).toBe(1);

    // Expiry blocks offline writes
    await markDeviceGrantExpired(BIZ_A, USER_1, DEV_1);
    const expiredGrant = await getLastActiveOfflineGrant();
    expect(evaluateGrantAuthorization(expiredGrant).status).toBe('expired');
    expect(evaluateGrantAuthorization(expiredGrant).canWriteOffline).toBe(false);

    // Revocation wipes cached catalog while preserving unresolved financial queue items
    await savePartitionCatalogCache({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      syncCursor: new Date().toISOString(),
      businessConfig: null,
      products: [],
      customers: [],
      expenseCategories: [],
    });
    await markDeviceGrantRevokedAndWipeCache(BIZ_A, USER_1, DEV_1, 'Lost device');
    expect(await loadPartitionCatalogCache(BIZ_A, USER_1, DEV_1)).toBeNull();
    expect(await listPartitionQueueItems(BIZ_A, USER_1, DEV_1)).toHaveLength(3);
  });

  it('protects pending financial operations on logout with confirmation warning and preserves user-scoped Dexie queue', async () => {
    const signOutSpy = vi.fn(async () => {
      await clearEphemeralCachesOnLogout(USER_1);
    });
    setRegisteredLocalDevice(BIZ_A, { deviceId: DEV_1, deviceCode: 'A001' });

    await upsertDeviceGrant({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      deviceCode: 'A001',
      deviceName: 'Front Counter',
      businessName: 'Alpha Supermarket',
      currencyCode: 'NGN',
      userFullName: 'Ada Owner',
      userEmail: 'owner@alpha.ng',
      role: 'owner',
      effectivePermissions: ['pos.sell'],
      subscriptionStatus: 'active',
      verifiedAt: new Date().toISOString(),
      offlineExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      revokedAt: null,
      revokedReason: null,
    });

    await enqueueDexieOperation({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      operationType: 'offline_sale',
      summaryTitle: 'OFF-A001-0001',
      summaryDetail: 'Rice × 1',
      amount: '1000.00',
      offlineReceiptNumber: 'OFF-A001-0001',
      payload: {
        operationType: 'offline_sale',
        clientOperationUuid: '50000000-0000-4000-8000-000000000001',
        idempotencyKey: '60000000-0000-4000-8000-000000000001',
        occurredAt: new Date().toISOString(),
        payload: {
          clientSaleUuid: '50000000-0000-4000-8000-000000000001',
          deviceId: DEV_1,
          offlineReceiptNumber: 'OFF-A001-0001',
          items: [{ productId: 'prod-1', quantity: '1', discountAmount: '0.00' }],
          payments: [{ method: 'cash', amount: '1000.00' }],
        },
      },
    });

    globalThis.fetch = vi.fn(async () => jsonResponse({ notifications: [], unreadCount: 0 })) as typeof fetch;

    renderWithOfflineStack(
      <Routes>
        <Route path="/app" element={<AppShell />}>
          <Route path="dashboard" element={<div>Workspace Body</div>} />
        </Route>
      </Routes>,
      { signOut: signOutSpy },
      ['/app/dashboard'],
    );

    // Wait for pending status indicator to appear in AppShell top bar
    expect(await screen.findByText(/Pending \(1\)/i)).toBeInTheDocument();

    // Open user menu and click Sign out -> should NOT sign out immediately; must open protection dialog
    fireEvent.click(screen.getByRole('button', { name: /Ada Owner/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Sign out/i }));

    expect(
      await screen.findByText(/Unsynced offline operations detected/i),
    ).toBeInTheDocument();
    expect(signOutSpy).not.toHaveBeenCalled();

    // Confirm "Sign Out & Keep Pending Locally"
    fireEvent.click(screen.getByRole('button', { name: /Sign Out & Keep Pending Locally/i }));
    await waitFor(() => expect(signOutSpy).toHaveBeenCalledTimes(1));

    // Pending operation MUST still survive in Dexie after logout, while auto-reopen pointer is cleared
    expect(await listPartitionQueueItems(BIZ_A, USER_1, DEV_1)).toHaveLength(1);
    expect(await getLastActiveOfflineGrant()).toBeNull();
  });

  it('renders offline SyncPage status indicators, offline local receipt viewer, Storage Health table, and Cloud-Only Notice on SubscriptionPage', async () => {
    setNavigatorOnline(false);
    setRegisteredLocalDevice(BIZ_A, { deviceId: DEV_1, deviceCode: 'A001' });

    await upsertDeviceGrant({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      deviceCode: 'A001',
      deviceName: 'Front Counter',
      businessName: 'Alpha Supermarket',
      currencyCode: 'NGN',
      userFullName: 'Ada Owner',
      userEmail: 'owner@alpha.ng',
      role: 'owner',
      effectivePermissions: ['pos.sell', 'sync_conflicts.resolve'],
      subscriptionStatus: 'active',
      verifiedAt: new Date().toISOString(),
      offlineExpiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(), // 12h -> expiring_soon
      revokedAt: null,
      revokedReason: null,
    });

    await enqueueDexieOperation({
      businessId: BIZ_A,
      userId: USER_1,
      deviceId: DEV_1,
      operationType: 'offline_sale',
      summaryTitle: 'OFF-A001-0009',
      summaryDetail: 'Golden Rice 50kg × 1',
      amount: '1000.00',
      offlineReceiptNumber: 'OFF-A001-0009',
      payload: {
        operationType: 'offline_sale',
        clientOperationUuid: '70000000-0000-4000-8000-000000000001',
        idempotencyKey: '80000000-0000-4000-8000-000000000001',
        occurredAt: new Date().toISOString(),
        payload: {
          clientSaleUuid: '70000000-0000-4000-8000-000000000001',
          deviceId: DEV_1,
          offlineReceiptNumber: 'OFF-A001-0009',
          items: [{ productId: 'prod-1', quantity: '1', discountAmount: '0.00' }],
          payments: [{ method: 'cash', amount: '1000.00' }],
        },
      },
      localReceipt: {
        offlineReceiptNumber: 'OFF-A001-0009',
        businessId: BIZ_A,
        userId: USER_1,
        deviceId: DEV_1,
        businessName: 'Alpha Supermarket',
        currencyCode: 'NGN',
        cashierName: 'Ada Owner',
        customerName: 'Walk-in',
        occurredAt: new Date().toISOString(),
        items: [
          {
            productId: 'prod-1',
            productName: 'Golden Rice 50kg',
            quantity: '1',
            unitPrice: '1000.00',
            discountAmount: '0.00',
            lineTotal: '1000.00',
          },
        ],
        subtotalAmount: '1000.00',
        taxAmount: '0.00',
        totalAmount: '1000.00',
        cashTendered: '1000.00',
        changeDue: '0.00',
        receiptFooter: 'Keep receipt',
      },
    });

    const { unmount } = renderWithOfflineStack(<SyncPage />, undefined, ['/app/sync']);

    // Cloud-only notice, expiring authorization indicator, offline receipt row, and Storage Health table
    expect(
      await screen.findByText(/Cloud sync, device re-verification, and server conflict resolution requires an internet connection/i),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Authorization Expiring/i)).toBeInTheDocument();
    expect(await screen.findByText('OFF-A001-0009')).toBeInTheDocument();
    expect(screen.getByText(/Offline Storage Health & Browser Compatibility/i)).toBeInTheDocument();
    expect(screen.getByText(/Safari \(iOS \/ iPadOS\)/i)).toBeInTheDocument();

    // Open local receipt viewer offline
    fireEvent.click(screen.getByRole('button', { name: /Receipt/i }));
    expect(
      await screen.findByText(/Queued Offline · Pending Sync Verification/i),
    ).toBeInTheDocument();
    unmount();

    // SubscriptionPage offline explicitly marks Paystack billing & subscription verification as cloud-only
    renderWithOfflineStack(<SubscriptionPage />, undefined, ['/app/subscription']);
    expect(
      await screen.findByText(
        /Subscription verification & Paystack billing requires an internet connection/i,
      ),
    ).toBeInTheDocument();
  });
});
