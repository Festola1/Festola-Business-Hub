// @vitest-environment node
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadServerEnv } from '../../server/config/env.ts';
import { createApiApp } from '../../server/index.ts';
import type { AuthTokenVerifier, VerifiedAuthUser } from '../../server/lib/supabase-admin.ts';
import { InMemoryCommerceRepository } from '../../server/modules/commerce/commerce.repository.ts';
import type { IdentityRepository } from '../../server/modules/identity/identity.repository.ts';
import type {
  ActiveTenantMembership,
  BusinessRole,
  SubscriptionStatus,
} from '../../server/modules/identity/identity.types.ts';

const BIZ_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const LOC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const BIZ_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const LOC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

const USER_A_OWNER = '44444444-4444-4444-8444-444444444401';
const USER_A_MANAGER = '44444444-4444-4444-8444-444444444402';
const USER_A_CASHIER = '44444444-4444-4444-8444-444444444403';
const USER_B_OWNER = '55555555-5555-4555-8555-555555555501';

function createCatalogInventoryHarness(options?: { allowNegativeStock?: boolean }) {
  const commerceRepo = new InMemoryCommerceRepository();

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_A,
    businessName: 'Tenant A Wholesale',
    currencyCode: 'NGN',
    taxEnabled: false,
    taxMode: 'exclusive',
    taxRate: '0.0000',
    allowNegativeStock: options?.allowNegativeStock ?? false,
    receiptFooter: 'Thank you.',
    defaultLocationId: LOC_A,
    locationName: 'Tenant A Main Store',
    locationAddress: '12 Broad Street, Lagos',
    locationPhone: '+2348011110001',
  });

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_B,
    businessName: 'Tenant B Supermarket',
    currencyCode: 'NGN',
    taxEnabled: false,
    taxMode: 'exclusive',
    taxRate: '0.0000',
    allowNegativeStock: false,
    receiptFooter: 'Thank you.',
    defaultLocationId: LOC_B,
    locationName: 'Tenant B Main Store',
    locationAddress: '88 Allen Avenue, Ikeja',
    locationPhone: '+2348022220002',
  });

  const actors: Record<string, VerifiedAuthUser> = {
    'jwt-a-owner': {
      id: USER_A_OWNER,
      email: 'owner-a@festola.test',
      fullName: 'Owner A',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-a-manager': {
      id: USER_A_MANAGER,
      email: 'manager-a@festola.test',
      fullName: 'Manager A',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-a-cashier': {
      id: USER_A_CASHIER,
      email: 'cashier-a@festola.test',
      fullName: 'Cashier A',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-b-owner': {
      id: USER_B_OWNER,
      email: 'owner-b@festola.test',
      fullName: 'Owner B',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
  };

  const memberships = new Map<string, ActiveTenantMembership>();
  const addMember = (
    businessId: string,
    businessName: string,
    defaultLocationId: string,
    userId: string,
    role: BusinessRole,
  ) => {
    memberships.set(`${businessId}:${userId}`, {
      businessId,
      businessName,
      userId,
      role,
      membershipStatus: 'active',
      subscriptionStatus: 'active' as SubscriptionStatus,
      defaultLocationId,
      limits: {
        planId: '00000000-0000-4000-8000-000000000001',
        planCode: 'trial_14d',
        displayName: '14-Day Free Trial',
        maxStaff: 10,
        maxProducts: 500,
        maxOfflineDevices: 5,
      },
    });
  };

  addMember(BIZ_A, 'Tenant A Wholesale', LOC_A, USER_A_OWNER, 'owner');
  addMember(BIZ_A, 'Tenant A Wholesale', LOC_A, USER_A_MANAGER, 'manager');
  addMember(BIZ_A, 'Tenant A Wholesale', LOC_A, USER_A_CASHIER, 'cashier');
  addMember(BIZ_B, 'Tenant B Supermarket', LOC_B, USER_B_OWNER, 'owner');

  const authVerifier: AuthTokenVerifier = {
    async verifyAccessToken(token: string) {
      return actors[token] ?? null;
    },
  };

  const identityRepo = {
    async ensureUserProfile(input: { id: string; email: string; fullName: string }) {
      const now = new Date().toISOString();
      return {
        id: input.id,
        email: input.email,
        fullName: input.fullName,
        phone: null,
        acceptedTermsAt: now,
        createdAt: now,
        updatedAt: now,
      };
    },
    async getActiveTenantMembership(userId: string, businessId: string) {
      return memberships.get(`${businessId}:${userId}`) ?? null;
    },
  } as unknown as IdentityRepository;

  const env = loadServerEnv({
    NODE_ENV: 'test',
    APP_ENV: 'test',
    APP_URL: 'http://localhost:3000',
  });
  const app = createApiApp(env, {
    authVerifier,
    identityRepository: identityRepo,
    commerceRepository: commerceRepo,
    rateLimitMaxOverrides: {
      standardRead: 500,
      financialWrite: 500,
    },
  });

  const headersFor = (token: string, businessId = BIZ_A, includeIdempotency = false) => {
    const h: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'X-Business-ID': businessId,
    };
    if (includeIdempotency) {
      h['Idempotency-Key'] = randomUUID();
    }
    return h;
  };

  return { app, commerceRepo, headersFor };
}

describe('Approved Catalog & Inventory Verification Gate', () => {
  it('1. Opening 50 -> Receive 20 (70, WAC updated, opening cost preserved) -> Approved Reduction 10 (60) reconciles to ledger', async () => {
    const { app, commerceRepo, headersFor } = createCatalogInventoryHarness();

    // Create approved category
    const catRes = await request(app)
      .post('/api/v1/product-categories')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ name: 'Dairy & Milk', description: 'Evaporated and powdered milk' });
    expect(catRes.status).toBe(201);
    const categoryId = catRes.body.data.category.id as string;

    // Create product: opening 50 units at cost NGN 1,000, selling price NGN 1,500
    const createRes = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        categoryId,
        sku: 'MILK-50',
        barcode: '6150000100050',
        name: 'Peak Milk Tin 160g',
        unit: 'tin',
        imageUrl: 'https://cdn.festola.example/products/peak-milk.jpg',
        sellingPrice: '1500.00',
        costPrice: '1000.00',
        openingStock: '50.000',
        reorderLevel: '15.000',
      });
    expect(createRes.status).toBe(201);
    const product = createRes.body.data.product;
    expect(product.onHand).toBe('50.000');
    expect(product.weightedAvgCost).toBe('1000.00');
    expect(product.imageUrl).toBe('https://cdn.festola.example/products/peak-milk.jpg');

    // Receive 20 units at NGN 1,350 -> balance 70, moving WAC = (50*1000 + 20*1350)/70 = 77000/70 = 1100.00
    const restockRes = await request(app)
      .post('/api/v1/restocks')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        supplierNote: 'Apapa Depot Receipt #44',
        items: [{ productId: product.id, quantityReceived: '20.000', unitCost: '1350.00' }],
      });
    expect(restockRes.status).toBe(201);
    expect(restockRes.body.data.restock.totalCost).toBe('27000.00');
    expect(restockRes.body.data.restock.items[0].wacBefore).toBe('1000.00');
    expect(restockRes.body.data.restock.items[0].wacAfter).toBe('1100.00');

    const afterRestock = await request(app)
      .get(`/api/v1/products/${product.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(afterRestock.status).toBe(200);
    expect(afterRestock.body.data.product.onHand).toBe('70.000');
    expect(afterRestock.body.data.product.weightedAvgCost).toBe('1100.00');

    // Approved reduction of 10 units by Manager -> balance 60, WAC remains 1100.00
    const adjRes = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(headersFor('jwt-a-manager', BIZ_A, true))
      .send({
        productId: product.id,
        direction: 'out',
        quantity: '10.000',
        reason: 'Damaged cartons written off after leak inspection',
      });
    expect(adjRes.status).toBe(201);
    expect(adjRes.body.data.product.onHand).toBe('60.000');
    expect(adjRes.body.data.product.weightedAvgCost).toBe('1100.00');
    expect(adjRes.body.data.movement.quantityDelta).toBe('-10.000');
    expect(adjRes.body.data.movement.balanceAfter).toBe('60.000');
    expect(adjRes.body.data.movement.unitCostSnapshot).toBe('1100.00');
    expect(adjRes.body.data.movement.createdBy).toBe(USER_A_MANAGER);

    // Verify full ledger movement history retains historical cost snapshots and responsible users
    const movRes = await request(app)
      .get(`/api/v1/inventory/movements?productId=${product.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(movRes.status).toBe(200);
    const movements = movRes.body.data.movements as Array<Record<string, unknown>>;
    expect(movements).toHaveLength(3);

    const openingMov = movements.find((m) => m.movementType === 'opening_stock');
    const restockMov = movements.find((m) => m.movementType === 'restock_in');
    const adjMov = movements.find((m) => m.movementType === 'adjustment_out');

    expect(openingMov).toMatchObject({
      businessId: BIZ_A,
      productId: product.id,
      quantityDelta: '50.000',
      balanceAfter: '50.000',
      unitCostSnapshot: '1000.00',
      createdBy: USER_A_OWNER,
    });
    expect(restockMov).toMatchObject({
      businessId: BIZ_A,
      productId: product.id,
      quantityDelta: '20.000',
      balanceAfter: '70.000',
      unitCostSnapshot: '1350.00',
      createdBy: USER_A_OWNER,
    });
    expect(adjMov).toMatchObject({
      businessId: BIZ_A,
      productId: product.id,
      quantityDelta: '-10.000',
      balanceAfter: '60.000',
      unitCostSnapshot: '1100.00',
      reason: 'Damaged cartons written off after leak inspection',
      createdBy: USER_A_MANAGER,
    });
    expect(typeof openingMov?.createdAt).toBe('string');

    // Reconcile balance to ledger and verify WAC valuation (60 * 1100 = 66,000.00)
    const reconRes = await request(app)
      .get('/api/v1/inventory/reconciliation')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(reconRes.status).toBe(200);
    const recon = reconRes.body.data.reconciliation;
    expect(recon.reconciled).toBe(true);
    expect(recon.discrepancyCount).toBe(0);
    expect(recon.totalValuation).toBe('66000.00');
    expect(recon.items[0]).toMatchObject({
      productId: product.id,
      onHand: '60.000',
      ledgerSum: '60.000',
      discrepancy: '0.000',
      isReconciled: true,
      weightedAvgCost: '1100.00',
      valuationValue: '66000.00',
    });

    // Verify audit trail recorded every mutation
    const audits = commerceRepo.getAuditLogs(BIZ_A);
    expect(audits.some((a) => a.action === 'product.created' && a.entityId === product.id)).toBe(
      true,
    );
    expect(audits.some((a) => a.action === 'restock.posted')).toBe(true);
    expect(audits.some((a) => a.action === 'inventory.adjusted')).toBe(true);
  });

  it('2. Blocks duplicate SKU within same tenant (case-insensitive) while allowing same SKU in another tenant', async () => {
    const { app, headersFor } = createCatalogInventoryHarness();

    const firstA = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'SUGAR-1KG',
        name: 'Dangote Sugar 1kg',
        unit: 'pack',
        sellingPrice: '1800.00',
        costPrice: '1400.00',
      });
    expect(firstA.status).toBe(201);

    const dupA = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'sugar-1kg',
        name: 'Duplicate Sugar SKU',
        unit: 'pack',
        sellingPrice: '1900.00',
        costPrice: '1400.00',
      });
    expect(dupA.status).toBe(409);
    expect(dupA.body.error.code).toBe('DUPLICATE_TRANSACTION');

    // Updating another product in Tenant A to collide with SUGAR-1KG also fails with 409
    const otherA = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'SALT-500G',
        name: 'Dangote Salt 500g',
        unit: 'pack',
        sellingPrice: '450.00',
        costPrice: '300.00',
      });
    expect(otherA.status).toBe(201);

    const collidePatch = await request(app)
      .patch(`/api/v1/products/${otherA.body.data.product.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A))
      .send({ sku: 'SUGAR-1KG' });
    expect(collidePatch.status).toBe(409);

    // Same SKU in Tenant B succeeds (strictly tenant-scoped uniqueness)
    const firstB = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({
        sku: 'SUGAR-1KG',
        name: 'Tenant B Sugar 1kg',
        unit: 'pack',
        sellingPrice: '1750.00',
        costPrice: '1350.00',
      });
    expect(firstB.status).toBe(201);
  });

  it('3. Blocks cross-tenant product read, update, adjustment, restock, and stock count with zero impact on Tenant A', async () => {
    const { app, headersFor } = createCatalogInventoryHarness();

    const prodARes = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'TENANT-A-ONLY',
        name: 'Tenant A Protected Oil 5L',
        unit: 'keg',
        sellingPrice: '14500.00',
        costPrice: '12000.00',
        openingStock: '25.000',
      });
    expect(prodARes.status).toBe(201);
    const prodAId = prodARes.body.data.product.id as string;

    // Tenant B trying to spoof Tenant A's X-Business-ID -> 403
    const spoofedHeader = await request(app)
      .get(`/api/v1/products/${prodAId}`)
      .set(headersFor('jwt-b-owner', BIZ_A));
    expect(spoofedHeader.status).toBe(403);

    // Tenant B using their own X-Business-ID to access/mutate Tenant A's productId -> 404
    const readCross = await request(app)
      .get(`/api/v1/products/${prodAId}`)
      .set(headersFor('jwt-b-owner', BIZ_B));
    expect(readCross.status).toBe(404);

    const patchCross = await request(app)
      .patch(`/api/v1/products/${prodAId}`)
      .set(headersFor('jwt-b-owner', BIZ_B))
      .send({ sellingPrice: '1.00' });
    expect(patchCross.status).toBe(404);

    const adjustCross = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({
        productId: prodAId,
        direction: 'out',
        quantity: '10.000',
        reason: 'Cross-tenant hijack attempt',
      });
    expect(adjustCross.status).toBe(404);

    const restockCross = await request(app)
      .post('/api/v1/restocks')
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({
        items: [{ productId: prodAId, quantityReceived: '10.000', unitCost: '1.00' }],
      });
    expect(restockCross.status).toBe(404);

    const countCross = await request(app)
      .post('/api/v1/inventory/stock-counts')
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({
        reason: 'Cross-tenant count hijack',
        items: [{ productId: prodAId, countedQuantity: '0.000' }],
      });
    expect(countCross.status).toBe(404);

    // Verify Tenant A product is completely intact
    const verifyA = await request(app)
      .get(`/api/v1/products/${prodAId}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(verifyA.status).toBe(200);
    expect(verifyA.body.data.product.onHand).toBe('25.000');
    expect(verifyA.body.data.product.sellingPrice).toBe('14500.00');
  });

  it('4. Blocks unauthorized Cashier catalog/inventory mutations (403) and strips cost/WAC on Cashier reads', async () => {
    const { app, headersFor } = createCatalogInventoryHarness();

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'MALT-24',
        name: 'Maltina Crate 24pk',
        unit: 'crate',
        sellingPrice: '11000.00',
        costPrice: '8500.00',
        openingStock: '30.000',
      });
    expect(prodRes.status).toBe(201);
    const prodId = prodRes.body.data.product.id as string;

    // Cashier read strips cost/WAC fields completely
    const cashierGet = await request(app)
      .get(`/api/v1/products/${prodId}`)
      .set(headersFor('jwt-a-cashier', BIZ_A));
    expect(cashierGet.status).toBe(200);
    expect(cashierGet.body.data.product.sellingPrice).toBe('11000.00');
    expect(cashierGet.body.data.product.onHand).toBe('30.000');
    expect(cashierGet.body.data.product.costPrice).toBeUndefined();
    expect(cashierGet.body.data.product.weightedAvgCost).toBeUndefined();
    expect(cashierGet.body.data.product.lastPositiveWac).toBeUndefined();

    // Cashier cannot create/update products, restock, adjust, count, or read reconciliation/movements
    const createDenied = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ name: 'Unauthorized Item', unit: 'pcs', sellingPrice: '500.00' });
    expect(createDenied.status).toBe(403);
    expect(createDenied.body.error.code).toBe('PERMISSION_DENIED');

    const patchDenied = await request(app)
      .patch(`/api/v1/products/${prodId}`)
      .set(headersFor('jwt-a-cashier', BIZ_A))
      .send({ sellingPrice: '100.00' });
    expect(patchDenied.status).toBe(403);

    const adjDenied = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ productId: prodId, direction: 'out', quantity: '5.000', reason: 'Cashier test' });
    expect(adjDenied.status).toBe(403);

    const restockDenied = await request(app)
      .post('/api/v1/restocks')
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ items: [{ productId: prodId, quantityReceived: '5.000', unitCost: '8500.00' }] });
    expect(restockDenied.status).toBe(403);

    const countDenied = await request(app)
      .post('/api/v1/inventory/stock-counts')
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ reason: 'Cashier count', items: [{ productId: prodId, countedQuantity: '20.000' }] });
    expect(countDenied.status).toBe(403);

    const reconDenied = await request(app)
      .get('/api/v1/inventory/reconciliation')
      .set(headersFor('jwt-a-cashier', BIZ_A));
    expect(reconDenied.status).toBe(403);
  });

  it('5. Triggers persistent low-stock alert and surfaces item in lowStockOnly filter and reconciliation when onHand <= reorderLevel', async () => {
    const { app, headersFor } = createCatalogInventoryHarness();

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'RICE-10KG',
        name: 'Royal Stallion Rice 10kg',
        unit: 'bag',
        sellingPrice: '18500.00',
        costPrice: '15000.00',
        openingStock: '25.000',
        reorderLevel: '15.000',
      });
    expect(prodRes.status).toBe(201);
    const prodId = prodRes.body.data.product.id as string;

    // Initially NOT low stock
    const lowBefore = await request(app)
      .get('/api/v1/products?lowStockOnly=true')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(lowBefore.body.data.products).toHaveLength(0);

    // Reduce by 12 -> 13 <= 15 triggers low-stock alert
    const adjRes = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        productId: prodId,
        direction: 'out',
        quantity: '12.000',
        reason: 'Damaged bags removed from shelf',
      });
    expect(adjRes.status).toBe(201);
    expect(adjRes.body.data.product.onHand).toBe('13.000');

    // Surfaces in lowStockOnly filter
    const lowAfter = await request(app)
      .get('/api/v1/products?lowStockOnly=true')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(lowAfter.body.data.products).toHaveLength(1);
    expect(lowAfter.body.data.products[0].id).toBe(prodId);

    // Surfaces in reconciliation report
    const reconRes = await request(app)
      .get('/api/v1/inventory/reconciliation')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(reconRes.body.data.reconciliation.lowStockCount).toBe(1);
    expect(reconRes.body.data.reconciliation.items[0].isLowStock).toBe(true);

    // Persisted in-app low_stock notification
    const notifRes = await request(app)
      .get('/api/v1/notifications')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(notifRes.status).toBe(200);
    const lowStockNotif = (notifRes.body.data.notifications as Array<Record<string, unknown>>).find(
      (n) => n.category === 'low_stock',
    );
    expect(lowStockNotif).toBeDefined();
    expect(String(lowStockNotif?.title)).toContain('Royal Stallion Rice 10kg');
  });

  it('6. Reconciles physical stock counts to ledger with audit evidence, enforces negative-stock policy, and supports active/inactive lifecycle', async () => {
    const { app, commerceRepo, headersFor } = createCatalogInventoryHarness({
      allowNegativeStock: false,
    });

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        sku: 'NOODLES-CTN',
        name: 'Indomie Carton 40pk',
        unit: 'carton',
        sellingPrice: '12000.00',
        costPrice: '1000.00',
        openingStock: '60.000',
        reorderLevel: '10.000',
      });
    expect(prodRes.status).toBe(201);
    const prodId = prodRes.body.data.product.id as string;

    // Physical stock count finds 58 instead of 60 -> variance -2.000
    const countRes = await request(app)
      .post('/api/v1/inventory/stock-counts')
      .set(headersFor('jwt-a-manager', BIZ_A, true))
      .send({
        reason: 'Monthly physical warehouse count',
        items: [{ productId: prodId, countedQuantity: '58.000' }],
      });
    expect(countRes.status).toBe(201);
    const stockCount = countRes.body.data.stockCount;
    expect(stockCount.totalItemsCounted).toBe(1);
    expect(stockCount.adjustedItemCount).toBe(1);
    expect(stockCount.netVarianceValue).toBe('-2000.00');
    expect(stockCount.items[0]).toMatchObject({
      productId: prodId,
      systemQuantity: '60.000',
      countedQuantity: '58.000',
      varianceQuantity: '-2.000',
      unitCostSnapshot: '1000.00',
      varianceValue: '-2000.00',
      movementType: 'adjustment_out',
    });
    expect(stockCount.items[0].movementId).toBeTruthy();

    // Verify ledger reconciliation matches 58.000 exactly
    const reconRes = await request(app)
      .get('/api/v1/inventory/reconciliation')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(reconRes.body.data.reconciliation.reconciled).toBe(true);
    expect(reconRes.body.data.reconciliation.items[0]).toMatchObject({
      onHand: '58.000',
      ledgerSum: '58.000',
      discrepancy: '0.000',
      isReconciled: true,
    });

    // Verify audit log evidence for stock count reconciliation
    const countAudit = commerceRepo
      .getAuditLogs(BIZ_A)
      .find((a) => a.action === 'inventory.stock_count_reconciled');
    expect(countAudit).toBeDefined();
    expect(countAudit?.actorUserId).toBe(USER_A_MANAGER);
    expect(countAudit?.actorRole).toBe('manager');
    expect(countAudit?.metadata).toMatchObject({
      reason: 'Monthly physical warehouse count',
      totalItemsCounted: 1,
      adjustedItemCount: 1,
      netVarianceValue: '-2000.00',
    });

    // Zero-variance recount posts zero movements
    const recountRes = await request(app)
      .post('/api/v1/inventory/stock-counts')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        reason: 'Follow-up verification count',
        items: [{ productId: prodId, countedQuantity: '58.000' }],
      });
    expect(recountRes.status).toBe(201);
    expect(recountRes.body.data.stockCount.adjustedItemCount).toBe(0);
    expect(recountRes.body.data.stockCount.items[0].movementId).toBeNull();

    // Negative-stock policy enforcement: reduction exceeding onHand blocked with 409
    const overDeduct = await request(app)
      .post('/api/v1/inventory/adjustments')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        productId: prodId,
        direction: 'out',
        quantity: '100.000',
        reason: 'Invalid over-deduction test',
      });
    expect(overDeduct.status).toBe(409);
    expect(overDeduct.body.error.code).toBe('INSUFFICIENT_STOCK');

    // Active/Inactive lifecycle preserves ledger while filtering active catalog
    const deactivate = await request(app)
      .patch(`/api/v1/products/${prodId}`)
      .set(headersFor('jwt-a-owner', BIZ_A))
      .send({ isActive: false });
    expect(deactivate.status).toBe(200);
    expect(deactivate.body.data.product.isActive).toBe(false);

    const activeOnly = await request(app)
      .get('/api/v1/products?isActive=true')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(activeOnly.body.data.products).toHaveLength(0);

    const inactiveOnly = await request(app)
      .get('/api/v1/products?isActive=false')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(inactiveOnly.body.data.products).toHaveLength(1);
  });

  it('7. Enforces approved HTTPS image URL validation and prevents destructive deletes of catalog/ledger records', async () => {
    const { app, headersFor } = createCatalogInventoryHarness();

    const unsafeUrls = [
      'javascript:alert(1)',
      'data:image/png;base64,iVBORw0KGgo=',
      'http://cdn.festola.example/insecure.png',
      'https://127.0.0.1/internal.png',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/private.png',
    ];

    for (const badUrl of unsafeUrls) {
      const res = await request(app)
        .post('/api/v1/products')
        .set(headersFor('jwt-a-owner', BIZ_A, true))
        .send({
          name: 'Unsafe Image Product',
          unit: 'pcs',
          sellingPrice: '500.00',
          imageUrl: badUrl,
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }

    // Valid HTTPS URL succeeds
    const validRes = await request(app)
      .post('/api/v1/products')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        name: 'Approved Image Product',
        unit: 'pcs',
        sellingPrice: '500.00',
        imageUrl: 'https://images.festola.example/catalog/soap.webp',
      });
    expect(validRes.status).toBe(201);
    const prodId = validRes.body.data.product.id as string;

    // Hard-delete routes are not exposed on products or stock movements
    const delProd = await request(app)
      .delete(`/api/v1/products/${prodId}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(delProd.status).toBe(404);

    const delMov = await request(app)
      .delete(`/api/v1/inventory/movements/${randomUUID()}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(delMov.status).toBe(404);
  });
});
