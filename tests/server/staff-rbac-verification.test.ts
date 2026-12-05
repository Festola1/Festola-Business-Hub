// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { loadServerEnv } from '../../server/config/env.ts';
import { createApiApp } from '../../server/index.ts';
import { createLocalPersistentRepositories } from '../../server/lib/local-store.ts';
import { OWNER_CEILING_PERMISSIONS } from '../../server/lib/rbac.ts';
import type { AuthTokenVerifier } from '../../server/lib/supabase-admin.ts';

const USERS = {
  owner: {
    userId: '20000000-0000-4000-8000-000000000001',
    email: 'owner@matrix.example',
    fullName: 'Adaeze Owner',
    token: 'jwt-owner',
  },
  manager: {
    userId: '20000000-0000-4000-8000-000000000002',
    email: 'manager@matrix.example',
    fullName: 'Chidi Manager',
    token: 'jwt-manager',
  },
  cashier: {
    userId: '20000000-0000-4000-8000-000000000003',
    email: 'cashier@matrix.example',
    fullName: 'Bola Cashier',
    token: 'jwt-cashier',
  },
  inventoryOfficer: {
    userId: '20000000-0000-4000-8000-000000000004',
    email: 'inventory@matrix.example',
    fullName: 'Tunde Inventory',
    token: 'jwt-inventory',
  },
  financeOfficer: {
    userId: '20000000-0000-4000-8000-000000000005',
    email: 'finance@matrix.example',
    fullName: 'Ngozi Finance',
    token: 'jwt-finance',
  },
  extraStaff: {
    userId: '20000000-0000-4000-8000-000000000006',
    email: 'extra@matrix.example',
    fullName: 'Emeka Extra',
    token: 'jwt-extra',
  },
  platformAdmin: {
    userId: '20000000-0000-4000-8000-000000000099',
    email: 'superadmin@festola.example',
    fullName: 'Platform Super Admin',
    token: 'jwt-platform-admin',
  },
} as const;

const tempFiles: string[] = [];

afterAll(() => {
  for (const file of tempFiles) {
    try {
      rmSync(file, { force: true });
    } catch (err) {
      void err;
    }
  }
});

async function setupFullFiveRoleTenant() {
  const storePath = join(tmpdir(), `festola-rbac-verify-${randomUUID()}.json`);
  tempFiles.push(storePath);

  const repos = createLocalPersistentRepositories(storePath, {
    defaultLimits: {
      maxStaff: 15,
      maxProducts: 500,
      maxOfflineDevices: 10,
    },
    seedPlatformAdmins: [
      {
        userId: USERS.platformAdmin.userId,
        email: USERS.platformAdmin.email,
        role: 'super_admin',
        isActive: true,
      },
    ],
  });

  const tokenMap = new Map<
    string,
    { id: string; email: string; fullName: string; emailConfirmedAt: string }
  >();
  for (const u of Object.values(USERS)) {
    tokenMap.set(u.token, {
      id: u.userId,
      email: u.email,
      fullName: u.fullName,
      emailConfirmedAt: '2026-01-01T00:00:00.000Z',
    });
  }

  const authVerifier: AuthTokenVerifier = {
    async verifyAccessToken(token: string) {
      // Simulate expired / tampered sessions returning null (401 UNAUTHENTICATED)
      if (token === 'jwt-expired' || token === 'jwt-forged') {
        return null;
      }
      return tokenMap.get(token) ?? null;
    },
    async signOutUser() {
      return;
    },
  };

  const env = loadServerEnv({
    NODE_ENV: 'test',
    PORT: '3000',
    APP_ORIGIN: 'http://localhost:3000',
  });

  const app = createApiApp(env, {
    authVerifier,
    identityRepository: repos.identityRepository,
    platformAdminRepository: repos.platformAdminRepository,
    commerceRepository: repos.commerceRepository,
    idempotencyStore: repos.idempotencyStore,
    rateLimitMaxOverrides: {
      standardRead: 5000,
      financialWrite: 5000,
      reports: 5000,
      syncPush: 5000,
    },
  });

  // 1. Bootstrap all user profiles via /auth/me
  for (const u of Object.values(USERS)) {
    const meRes = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${u.token}`);
    expect(meRes.status).toBe(200);
  }

  // 2. Owner creates business
  const bizRes = await request(app)
    .post('/api/v1/businesses')
    .set('Authorization', `Bearer ${USERS.owner.token}`)
    .send({
      name: 'Festola Approved RBAC Store',
      currencyCode: 'NGN',
      timezone: 'Africa/Lagos',
      locationName: 'Lagos Main Store',
    });
  expect(bizRes.status).toBe(201);
  const businessId = bizRes.body.data.business.id as string;

  // 3. Owner invites and activates all 4 non-owner approved roles
  const rolesToSeed: Array<{
    user: (typeof USERS)[keyof typeof USERS];
    role: 'manager' | 'cashier' | 'inventory_officer' | 'finance_officer';
  }> = [
    { user: USERS.manager, role: 'manager' },
    { user: USERS.cashier, role: 'cashier' },
    { user: USERS.inventoryOfficer, role: 'inventory_officer' },
    { user: USERS.financeOfficer, role: 'finance_officer' },
  ];

  for (const entry of rolesToSeed) {
    const inv = await request(app)
      .post('/api/v1/staff/invitations')
      .set('Authorization', `Bearer ${USERS.owner.token}`)
      .set('X-Business-ID', businessId)
      .send({ email: entry.user.email, role: entry.role });
    expect(inv.status).toBe(201);
    const accept = await request(app)
      .post('/api/v1/staff/invitations/accept')
      .set('Authorization', `Bearer ${entry.user.token}`)
      .send({ token: inv.body.data.inviteToken });
    expect(accept.status).toBe(200);
    expect(accept.body.data.membership.role).toBe(entry.role);
  }

  // 4. Seed baseline product, restock, customer, credit sale, debt payment, and expense
  const prodRes = await request(app)
    .post('/api/v1/products')
    .set('Authorization', `Bearer ${USERS.owner.token}`)
    .set('X-Business-ID', businessId)
    .set('Idempotency-Key', randomUUID())
    .send({
      sku: 'RBAC-001',
      name: 'Premium Cooking Oil 5L',
      unit: 'bottle',
      sellingPrice: 12000,
      costPrice: 8000,
      openingStock: 50,
      reorderLevel: 5,
    });
  expect(prodRes.status).toBe(201);
  const productId = prodRes.body.data.product.id as string;

  const custRes = await request(app)
    .post('/api/v1/customers')
    .set('Authorization', `Bearer ${USERS.owner.token}`)
    .set('X-Business-ID', businessId)
    .set('Idempotency-Key', randomUUID())
    .send({
      fullName: 'Kemi Adeyemi',
      phone: '+2348011112222',
      creditLimit: 200000,
    });
  expect(custRes.status).toBe(201);
  const customerId = custRes.body.data.customer.id as string;

  const creditSaleRes = await request(app)
    .post('/api/v1/sales')
    .set('Authorization', `Bearer ${USERS.owner.token}`)
    .set('X-Business-ID', businessId)
    .set('Idempotency-Key', randomUUID())
    .send({
      customerId,
      items: [{ productId, quantity: 3, discountAmount: 0 }],
      payments: [{ method: 'credit', amount: 36000 }],
    });
  expect(creditSaleRes.status).toBe(201);
  const saleId = creditSaleRes.body.data.sale.id as string;

  const expCatRes = await request(app)
    .post('/api/v1/expense-categories')
    .set('Authorization', `Bearer ${USERS.owner.token}`)
    .set('X-Business-ID', businessId)
    .set('Idempotency-Key', randomUUID())
    .send({ name: 'Utilities' });
  expect(expCatRes.status).toBe(201);
  const expenseCategoryId = expCatRes.body.data.category.id as string;

  const expRes = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${USERS.owner.token}`)
    .set('X-Business-ID', businessId)
    .set('Idempotency-Key', randomUUID())
    .send({
      categoryId: expenseCategoryId,
      amount: 15000,
      paymentMethod: 'transfer',
      incurredOn: '2026-11-20',
      description: 'Shop electricity bill',
    });
  expect(expRes.status).toBe(201);
  const expenseId = expRes.body.data.expense.id as string;

  return { app, businessId, productId, customerId, saleId, expenseCategoryId, expenseId };
}

describe('Approved 5-Role Staff RBAC Matrix — Independent Backend Enforcement Verification', () => {
  it('enforces module permissions for every approved role (Owner, Manager, Cashier, Inventory Officer, Finance Officer)', async () => {
    const { app, businessId, productId, customerId, saleId, expenseCategoryId } =
      await setupFullFiveRoleTenant();

    const asRole = (token: string) => ({
      Authorization: `Bearer ${token}`,
      'X-Business-ID': businessId,
    });

    // --- 1. CASHIER: POS + receipts + selling prices + customers + debt collect ONLY ---
    const cashierProducts = await request(app).get('/api/v1/products').set(asRole(USERS.cashier.token));
    expect(cashierProducts.status).toBe(200);
    // Cashier MUST NOT see costPrice / weightedAvgCost
    expect(cashierProducts.body.data.products[0].sellingPrice).toBe('12000.00');
    expect(cashierProducts.body.data.products[0].costPrice).toBeUndefined();
    expect(cashierProducts.body.data.products[0].weightedAvgCost).toBeUndefined();

    // Cashier can create regular POS sale (no discount)
    const cashierSale = await request(app)
      .post('/api/v1/sales')
      .set({ ...asRole(USERS.cashier.token), 'Idempotency-Key': randomUUID() })
      .send({
        items: [{ productId, quantity: 1, discountAmount: 0 }],
        payments: [{ method: 'cash', amount: 12000 }],
      });
    expect(cashierSale.status).toBe(201);
    expect(cashierSale.body.data.sale.totalCogs).toBeUndefined();

    // Cashier direct API bypass attempts for UI-hidden actions MUST all return 403
    expect(
      (
        await request(app)
          .post('/api/v1/sales')
          .set({ ...asRole(USERS.cashier.token), 'Idempotency-Key': randomUUID() })
          .send({
            items: [{ productId, quantity: 1, discountAmount: 1000 }],
            payments: [{ method: 'cash', amount: 11000 }],
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/sales/${saleId}/void`)
          .set({ ...asRole(USERS.cashier.token), 'Idempotency-Key': randomUUID() })
          .send({ reason: 'Unauthorized cashier void attempt' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/v1/products')
          .set({ ...asRole(USERS.cashier.token), 'Idempotency-Key': randomUUID() })
          .send({ sku: 'BAD-1', name: 'Blocked', unit: 'pcs', sellingPrice: 100, costPrice: 50 })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/inventory/movements').set(asRole(USERS.cashier.token)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/expenses').set(asRole(USERS.cashier.token))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/reports/summary').set(asRole(USERS.cashier.token)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/reports/export?type=sales').set(asRole(USERS.cashier.token)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/staff').set(asRole(USERS.cashier.token))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/audit-logs').set(asRole(USERS.cashier.token))).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch('/api/v1/businesses/current/settings')
          .set(asRole(USERS.cashier.token))
          .send({ allowNegativeStock: true })
      ).status,
    ).toBe(403);

    // --- 2. INVENTORY OFFICER: Catalog + cost + inventory mutations + inventory valuation ONLY ---
    const invProducts = await request(app)
      .get('/api/v1/products')
      .set(asRole(USERS.inventoryOfficer.token));
    expect(invProducts.status).toBe(200);
    expect(invProducts.body.data.products[0].weightedAvgCost).toBe('8000.00');

    const invRestock = await request(app)
      .post('/api/v1/restocks')
      .set({ ...asRole(USERS.inventoryOfficer.token), 'Idempotency-Key': randomUUID() })
      .send({
        supplierNote: 'Wholesale Depot',
        items: [{ productId, quantityReceived: 10, unitCost: 8500 }],
      });
    expect(invRestock.status).toBe(201);

    const invValReport = await request(app)
      .get('/api/v1/reports/inventory-valuation')
      .set(asRole(USERS.inventoryOfficer.token));
    expect(invValReport.status).toBe(200);

    // Inventory Officer blocked from POS, sales receipts, customers, debts, expenses, P&L, exports, staff, audit logs
    expect(
      (
        await request(app)
          .post('/api/v1/sales')
          .set({ ...asRole(USERS.inventoryOfficer.token), 'Idempotency-Key': randomUUID() })
          .send({
            items: [{ productId, quantity: 1, discountAmount: 0 }],
            payments: [{ method: 'cash', amount: 12000 }],
          })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/sales').set(asRole(USERS.inventoryOfficer.token))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/customers').set(asRole(USERS.inventoryOfficer.token)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/expenses').set(asRole(USERS.inventoryOfficer.token)))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get('/api/v1/reports/summary')
          .set(asRole(USERS.inventoryOfficer.token))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get('/api/v1/reports/export?type=inventory')
          .set(asRole(USERS.inventoryOfficer.token))
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/staff').set(asRole(USERS.inventoryOfficer.token))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/audit-logs').set(asRole(USERS.inventoryOfficer.token)))
        .status,
    ).toBe(403);

    // --- 3. FINANCE OFFICER: Expenses, receivables/adjustments/reversals, P&L/exports, audit logs (view & export), inventory view ---
    const finExpense = await request(app)
      .post('/api/v1/expenses')
      .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
      .send({
        categoryId: expenseCategoryId,
        amount: 7500,
        paymentMethod: 'cash',
        incurredOn: '2026-11-21',
        description: 'Generator diesel',
      });
    expect(finExpense.status).toBe(201);

    const finDebtPay = await request(app)
      .post(`/api/v1/customers/${customerId}/debt-payments`)
      .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
      .send({ amount: 10000, method: 'transfer' });
    expect(finDebtPay.status).toBe(201);

    const finDebtReverse = await request(app)
      .post(
        `/api/v1/customers/${customerId}/debt-payments/${finDebtPay.body.data.debtPayment.id}/reverse`,
      )
      .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
      .send({ reason: 'Bank transfer bounced on reconciliation' });
    expect(finDebtReverse.status).toBe(200);

    const finPnl = await request(app)
      .get('/api/v1/reports/summary')
      .set(asRole(USERS.financeOfficer.token));
    expect(finPnl.status).toBe(200);

    const finExport = await request(app)
      .get('/api/v1/reports/export?type=expenses')
      .set(asRole(USERS.financeOfficer.token));
    expect(finExport.status).toBe(200);

    const finInvRead = await request(app)
      .get('/api/v1/inventory/movements')
      .set(asRole(USERS.financeOfficer.token));
    expect(finInvRead.status).toBe(200);

    const finAuditRead = await request(app)
      .get('/api/v1/audit-logs?actorRole=finance_officer')
      .set(asRole(USERS.financeOfficer.token));
    expect(finAuditRead.status).toBe(200);

    const finAuditExport = await request(app)
      .get('/api/v1/audit-logs/export')
      .set(asRole(USERS.financeOfficer.token));
    expect(finAuditExport.status).toBe(200);
    expect(finAuditExport.text).toContain('Timestamp,Action,Actor Role');

    // Finance Officer MUST be blocked from POS sales, sale voids, stock mutations, product edits, staff, settings, billing
    expect(
      (
        await request(app)
          .post('/api/v1/sales')
          .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
          .send({
            items: [{ productId, quantity: 1, discountAmount: 0 }],
            payments: [{ method: 'cash', amount: 12000 }],
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/sales/${saleId}/void`)
          .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
          .send({ reason: 'Finance should not void POS sales' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/v1/inventory/adjustments')
          .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
          .send({ productId, direction: 'out', quantity: 1, reason: 'Blocked stock edit' })
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/staff').set(asRole(USERS.financeOfficer.token))).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch('/api/v1/businesses/current/settings')
          .set(asRole(USERS.financeOfficer.token))
          .send({ allowNegativeStock: true })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/v1/subscriptions/checkout')
          .set({ ...asRole(USERS.financeOfficer.token), 'Idempotency-Key': randomUUID() })
          .send({ planCode: 'starter_monthly' })
      ).status,
    ).toBe(403);

    // --- 4. MANAGER: Store operations + role matrix + operational staff supervision; blocked from Owner-only & audit logs ---
    const mgrMatrix = await request(app)
      .get('/api/v1/staff/role-matrix')
      .set(asRole(USERS.manager.token));
    expect(mgrMatrix.status).toBe(200);
    expect(mgrMatrix.body.data.roles.map((r: { code: string }) => r.code)).toEqual([
      'owner',
      'manager',
      'cashier',
      'inventory_officer',
      'finance_officer',
    ]);
    expect(
      (await request(app).get('/api/v1/audit-logs').set(asRole(USERS.manager.token))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/audit-logs/export').set(asRole(USERS.manager.token))).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch('/api/v1/businesses/current/settings')
          .set(asRole(USERS.manager.token))
          .send({ allowNegativeStock: true })
      ).status,
    ).toBe(403);
  });

  it('enforces bounded Owner-only permission overrides, blocks Owner-ceiling escalation & Manager hierarchy escalation', async () => {
    const { app, businessId, productId, expenseId } = await setupFullFiveRoleTenant();
    const ownerHeaders = {
      Authorization: `Bearer ${USERS.owner.token}`,
      'X-Business-ID': businessId,
    };
    const managerHeaders = {
      Authorization: `Bearer ${USERS.manager.token}`,
      'X-Business-ID': businessId,
    };
    const cashierHeaders = {
      Authorization: `Bearer ${USERS.cashier.token}`,
      'X-Business-ID': businessId,
    };

    // 1. Owner grants sales.apply_discount to Cashier -> Cashier can now apply a line discount!
    const grantRes = await request(app)
      .put(`/api/v1/staff/${USERS.cashier.userId}/permissions`)
      .set(ownerHeaders)
      .send({
        overrides: [{ permissionCode: 'sales.apply_discount', effect: 'grant' }],
        reason: 'Holiday weekend counter discount authorization',
      });
    expect(grantRes.status).toBe(200);
    expect(grantRes.body.data.membership.effectivePermissions).toContain('sales.apply_discount');

    const discountedSale = await request(app)
      .post('/api/v1/sales')
      .set({ ...cashierHeaders, 'Idempotency-Key': randomUUID() })
      .send({
        items: [{ productId, quantity: 1, discountAmount: 500 }],
        payments: [{ method: 'cash', amount: 11500 }],
      });
    expect(discountedSale.status).toBe(201);

    // 2. Owner denies expenses.reverse on Manager -> Manager is immediately blocked from reversing expenses!
    const denyRes = await request(app)
      .put(`/api/v1/staff/${USERS.manager.userId}/permissions`)
      .set(ownerHeaders)
      .send({
        overrides: [{ permissionCode: 'expenses.reverse', effect: 'deny' }],
        reason: 'Require Finance Officer or Owner approval for expense reversals',
      });
    expect(denyRes.status).toBe(200);
    expect(denyRes.body.data.membership.effectivePermissions).not.toContain('expenses.reverse');

    const blockedMgrReverse = await request(app)
      .post(`/api/v1/expenses/${expenseId}/reverse`)
      .set({ ...managerHeaders, 'Idempotency-Key': randomUUID() })
      .send({ reason: 'Should be blocked by deny override' });
    expect(blockedMgrReverse.status).toBe(403);

    // 3. Even Owner CANNOT grant Owner-ceiling permissions to non-owner roles
    for (const ceilingPerm of OWNER_CEILING_PERMISSIONS) {
      const ceilingAttempt = await request(app)
        .put(`/api/v1/staff/${USERS.manager.userId}/permissions`)
        .set(ownerHeaders)
        .send({
          overrides: [{ permissionCode: ceilingPerm, effect: 'grant' }],
          reason: `Attempt to delegate ceiling permission ${ceilingPerm}`,
        });
      expect(ceilingAttempt.status).toBe(403);
      expect(ceilingAttempt.body.error.details.permissionCode).toBe(ceilingPerm);
    }

    // 4. Manager CANNOT modify permission overrides, invite Manager/Finance, promote Cashier to Manager, suspend Finance, or revoke Cashier
    expect(
      (
        await request(app)
          .put(`/api/v1/staff/${USERS.cashier.userId}/permissions`)
          .set(managerHeaders)
          .send({
            overrides: [{ permissionCode: 'sales.apply_discount', effect: 'grant' }],
            reason: 'Unauthorized manager override attempt',
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/v1/staff/invitations')
          .set(managerHeaders)
          .send({ email: 'rogue-fin@matrix.example', role: 'finance_officer' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/v1/staff/${USERS.cashier.userId}/role`)
          .set(managerHeaders)
          .send({ role: 'manager' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/staff/${USERS.financeOfficer.userId}/suspend`)
          .set(managerHeaders)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/v1/staff/${USERS.cashier.userId}/revoke`)
          .set(managerHeaders)
      ).status,
    ).toBe(403);

    // 5. Self-modification & client-side privilege payload spoofing are strictly rejected
    expect(
      (
        await request(app)
          .post(`/api/v1/staff/${USERS.owner.userId}/suspend`)
          .set(ownerHeaders)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .put(`/api/v1/staff/${USERS.owner.userId}/permissions`)
          .set(ownerHeaders)
          .send({
            overrides: [{ permissionCode: 'sales.apply_discount', effect: 'deny' }],
            reason: 'Self edit attempt',
          })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch('/api/v1/businesses/current/settings')
          .set({ ...cashierHeaders, 'X-Role': 'owner' })
          .send({
            role: 'owner',
            effectivePermissions: ['settings.manage'],
            allowNegativeStock: true,
          })
      ).status,
    ).toBe(403);

    // 6. Manager CAN invite & manage operational roles (Cashier <-> Inventory Officer)
    const mgrInviteOp = await request(app)
      .post('/api/v1/staff/invitations')
      .set(managerHeaders)
      .send({ email: USERS.extraStaff.email, role: 'inventory_officer' });
    expect(mgrInviteOp.status).toBe(201);

    const mgrReassignOp = await request(app)
      .patch(`/api/v1/staff/${USERS.cashier.userId}/role`)
      .set(managerHeaders)
      .send({ role: 'inventory_officer' });
    expect(mgrReassignOp.status).toBe(200);
    expect(mgrReassignOp.body.data.membership.role).toBe('inventory_officer');
  });

  it('immediately blocks suspended staff, expired sessions, and revoked devices on every API request with immutable security audit logs, and isolates Platform Admins', async () => {
    const { app, businessId } = await setupFullFiveRoleTenant();
    const ownerHeaders = {
      Authorization: `Bearer ${USERS.owner.token}`,
      'X-Business-ID': businessId,
    };
    const managerHeaders = {
      Authorization: `Bearer ${USERS.manager.token}`,
      'X-Business-ID': businessId,
    };
    const cashierHeaders = {
      Authorization: `Bearer ${USERS.cashier.token}`,
      'X-Business-ID': businessId,
    };

    // --- 1. EXPIRED / INVALID SESSION -> 401 UNAUTHENTICATED ---
    const expiredRes = await request(app)
      .get('/api/v1/products')
      .set({ Authorization: 'Bearer jwt-expired', 'X-Business-ID': businessId });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('UNAUTHENTICATED');

    // --- 2. SUSPENDED STAFF -> IMMEDIATE 403 MEMBERSHIP_SUSPENDED + AUDIT LOG ---
    const suspendRes = await request(app)
      .post(`/api/v1/staff/${USERS.cashier.userId}/suspend`)
      .set(managerHeaders);
    expect(suspendRes.status).toBe(200);
    expect(suspendRes.body.data.membership.status).toBe('suspended');

    const suspendedProbe = await request(app).get('/api/v1/products').set(cashierHeaders);
    expect(suspendedProbe.status).toBe(403);
    expect(suspendedProbe.body.error.code).toBe('PERMISSION_DENIED');
    expect(suspendedProbe.body.error.details.reason).toBe('MEMBERSHIP_SUSPENDED');

    // Reactivate Cashier -> access restored immediately
    const reactivateRes = await request(app)
      .post(`/api/v1/staff/${USERS.cashier.userId}/reactivate`)
      .set(managerHeaders);
    expect(reactivateRes.status).toBe(200);
    expect((await request(app).get('/api/v1/products').set(cashierHeaders)).status).toBe(200);

    // --- 3. REVOKED DEVICE -> IMMEDIATE 403 DEVICE_REVOKED ON EVERY ENDPOINT + AUDIT LOG ---
    const ownerRegDev = await request(app)
      .post('/api/v1/devices/register')
      .set(ownerHeaders)
      .send({
        deviceName: 'Owner Office Laptop',
        deviceFingerprint: 'fp-owner-office-laptop-0001',
      });
    expect(ownerRegDev.status).toBe(201);
    const ownerDeviceId = ownerRegDev.body.data.device.id as string;

    const cashierRegDev = await request(app)
      .post('/api/v1/devices/register')
      .set(cashierHeaders)
      .send({
        deviceName: 'Front Counter POS #1',
        deviceFingerprint: 'fp-cashier-counter-pos-0001',
      });
    expect(cashierRegDev.status).toBe(201);
    const cashierDeviceId = cashierRegDev.body.data.device.id as string;

    // Active device works cleanly on normal API calls
    expect(
      (
        await request(app)
          .get('/api/v1/products')
          .set({ ...cashierHeaders, 'X-Device-ID': cashierDeviceId })
      ).status,
    ).toBe(200);

    // Manager CANNOT revoke Owner's device
    expect(
      (
        await request(app)
          .post(`/api/v1/devices/${ownerDeviceId}/revoke`)
          .set(managerHeaders)
      ).status,
    ).toBe(403);

    // Manager CAN revoke Cashier's operational device
    const revokeDevRes = await request(app)
      .post(`/api/v1/devices/${cashierDeviceId}/revoke`)
      .set(managerHeaders);
    expect(revokeDevRes.status).toBe(200);

    // Next API request on ANY business endpoint with the revoked X-Device-ID is IMMEDIATELY rejected
    for (const endpoint of ['/api/v1/products', '/api/v1/sales', '/api/v1/tenant/check']) {
      const revokedProbe = await request(app)
        .get(endpoint)
        .set({ ...cashierHeaders, 'X-Device-ID': cashierDeviceId });
      expect(revokedProbe.status).toBe(403);
      expect(revokedProbe.body.error.code).toBe('PERMISSION_DENIED');
      expect(revokedProbe.body.error.details.reason).toBe('DEVICE_REVOKED');
    }

    // Verify immutable security audit logs captured both suspended access block & revoked device block
    const auditLogsRes = await request(app)
      .get('/api/v1/audit-logs?limit=100')
      .set(ownerHeaders);
    expect(auditLogsRes.status).toBe(200);
    const actions = (auditLogsRes.body.data.logs as Array<{ action: string }>).map((l) => l.action);
    expect(actions).toContain('staff.suspended');
    expect(actions).toContain('auth.suspended_access_blocked');
    expect(actions).toContain('staff.reactivated');
    expect(actions).toContain('device.revoked');
    expect(actions).toContain('auth.revoked_device_blocked');
    expect(actions).toContain('security.privilege_escalation_blocked');

    // --- 4. STRICT PLATFORM ADMIN SEPARATION ---
    // Platform Super Admin can call /api/v1/platform-admin/tenants, NOT business tenant endpoints
    const adminTenants = await request(app)
      .get('/api/v1/platform-admin/tenants')
      .set('Authorization', `Bearer ${USERS.platformAdmin.token}`);
    expect(adminTenants.status).toBe(200);

    const adminAsTenant = await request(app)
      .get('/api/v1/products')
      .set({
        Authorization: `Bearer ${USERS.platformAdmin.token}`,
        'X-Business-ID': businessId,
      });
    expect(adminAsTenant.status).toBe(403);

    // Business Owner & Finance Officer CANNOT access /api/v1/platform-admin/*
    expect(
      (
        await request(app)
          .get('/api/v1/platform-admin/tenants')
          .set('Authorization', `Bearer ${USERS.owner.token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get('/api/v1/platform-admin/tenants')
          .set('Authorization', `Bearer ${USERS.financeOfficer.token}`)
      ).status,
    ).toBe(403);
  });
});
