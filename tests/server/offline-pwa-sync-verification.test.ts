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

const BIZ_ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const LOC_ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

const USER_OWNER = '11111111-1111-4111-8111-111111111101';
const USER_CASHIER_1 = '11111111-1111-4111-8111-111111111103';
const USER_CASHIER_2 = '11111111-1111-4111-8111-111111111104';
const USER_FINANCE = '11111111-1111-4111-8111-111111111105';
const USER_INVENTORY = '11111111-1111-4111-8111-111111111106';

const DEV_CASHIER_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const DEV_CASHIER_2 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
const DEV_FINANCE = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd3';
const DEV_INVENTORY = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
const DEV_EXPIRED = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd5';
const DEV_REVOKED = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd6';

function createOfflineSyncHarness() {
  const commerceRepo = new InMemoryCommerceRepository();

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_ALPHA,
    businessName: 'Festola Retail Hub',
    currencyCode: 'NGN',
    taxEnabled: false,
    taxMode: 'exclusive',
    taxRate: '0.0000',
    allowNegativeStock: false,
    receiptFooter: 'Thanks for shopping!',
    defaultLocationId: LOC_ALPHA,
    locationName: 'Main Counter',
    locationAddress: '10 Broad St, Lagos',
    locationPhone: '+2348000000001',
  });

  const validExpiry = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const expiredAt = new Date(Date.now() - 2 * 86_400_000).toISOString();

  commerceRepo.seedDevice({
    id: DEV_CASHIER_1,
    businessId: BIZ_ALPHA,
    userId: USER_CASHIER_1,
    deviceCode: 'C001',
    status: 'active',
    offlineExpiresAt: validExpiry,
  });
  commerceRepo.seedDevice({
    id: DEV_CASHIER_2,
    businessId: BIZ_ALPHA,
    userId: USER_CASHIER_2,
    deviceCode: 'C002',
    status: 'active',
    offlineExpiresAt: validExpiry,
  });
  commerceRepo.seedDevice({
    id: DEV_FINANCE,
    businessId: BIZ_ALPHA,
    userId: USER_FINANCE,
    deviceCode: 'F001',
    status: 'active',
    offlineExpiresAt: validExpiry,
  });
  commerceRepo.seedDevice({
    id: DEV_INVENTORY,
    businessId: BIZ_ALPHA,
    userId: USER_INVENTORY,
    deviceCode: 'I001',
    status: 'active',
    offlineExpiresAt: validExpiry,
  });
  commerceRepo.seedDevice({
    id: DEV_EXPIRED,
    businessId: BIZ_ALPHA,
    userId: USER_CASHIER_1,
    deviceCode: 'EXP1',
    status: 'active',
    offlineExpiresAt: expiredAt,
  });
  commerceRepo.seedDevice({
    id: DEV_REVOKED,
    businessId: BIZ_ALPHA,
    userId: USER_CASHIER_1,
    deviceCode: 'REV1',
    status: 'revoked',
    offlineExpiresAt: validExpiry,
  });

  const actors: Record<string, VerifiedAuthUser> = {
    'jwt-owner': {
      id: USER_OWNER,
      email: 'owner@festola.example',
      fullName: 'Owner Ada',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-cashier-1': {
      id: USER_CASHIER_1,
      email: 'cashier1@festola.example',
      fullName: 'Cashier One',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-cashier-2': {
      id: USER_CASHIER_2,
      email: 'cashier2@festola.example',
      fullName: 'Cashier Two',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-finance': {
      id: USER_FINANCE,
      email: 'finance@festola.example',
      fullName: 'Finance Officer',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
    'jwt-inventory': {
      id: USER_INVENTORY,
      email: 'inventory@festola.example',
      fullName: 'Inventory Officer',
      emailConfirmedAt: '2026-11-01T00:00:00Z',
      aal: 'aal1',
    },
  };

  const memberships = new Map<string, ActiveTenantMembership>();
  const makeMember = (
    userId: string,
    role: BusinessRole,
    subscriptionStatus: SubscriptionStatus = 'active',
  ): ActiveTenantMembership => ({
    businessId: BIZ_ALPHA,
    businessName: 'Festola Retail Hub',
    userId,
    role,
    membershipStatus: 'active',
    subscriptionStatus,
    defaultLocationId: LOC_ALPHA,
    limits: {
      planId: '00000000-0000-4000-8000-000000000001',
      planCode: 'growth',
      displayName: 'Growth Plan',
      maxStaff: 10,
      maxProducts: 1000,
      maxOfflineDevices: 10,
    },
  });

  memberships.set(`${BIZ_ALPHA}:${USER_OWNER}`, makeMember(USER_OWNER, 'owner'));
  memberships.set(`${BIZ_ALPHA}:${USER_CASHIER_1}`, makeMember(USER_CASHIER_1, 'cashier'));
  memberships.set(`${BIZ_ALPHA}:${USER_CASHIER_2}`, makeMember(USER_CASHIER_2, 'cashier'));
  memberships.set(`${BIZ_ALPHA}:${USER_FINANCE}`, makeMember(USER_FINANCE, 'finance_officer'));
  memberships.set(`${BIZ_ALPHA}:${USER_INVENTORY}`, makeMember(USER_INVENTORY, 'inventory_officer'));

  const authVerifier: AuthTokenVerifier = {
    async verifyAccessToken(token) {
      return actors[token] ?? null;
    },
  };

  const identityRepository = {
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

  const app = createApiApp(
    loadServerEnv({
      NODE_ENV: 'test',
      APP_ENV: 'test',
    }),
    {
      authVerifier,
      identityRepository,
      commerceRepository: commerceRepo,
    },
  );

  return { app, commerceRepo };
}

async function seedProductWithStock10(app: ReturnType<typeof createApiApp>) {
  const prodRes = await request(app)
    .post('/api/v1/products')
    .set('Authorization', 'Bearer jwt-owner')
    .set('X-Business-ID', BIZ_ALPHA)
    .set('Idempotency-Key', randomUUID())
    .send({
      sku: 'RICE-50KG',
      name: 'Golden Rice 50kg',
      unit: 'bag',
      sellingPrice: '1000.00',
      costPrice: '750.00',
      reorderLevel: '2',
      openingStock: '10',
    });
  expect(prodRes.status).toBe(201);
  return prodRes.body.data.product as { id: string; name: string };
}

describe('Offline PWA Sync Verification Suite (Server)', () => {
  it('Stock 10 dual-cashier oversell: two offline cashiers each sell 7 -> posts both, flags conflict, retains until Owner resolves', async () => {
    const { app } = createOfflineSyncHarness();
    const product = await seedProductWithStock10(app);

    const opCashier1 = randomUUID();
    const idemCashier1 = randomUUID();
    const opCashier2 = randomUUID();
    const idemCashier2 = randomUUID();

    // Cashier 1 (Device 1) reconnects and pushes offline cash sale of 7 units
    const push1 = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_CASHIER_1)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_sale',
            clientOperationUuid: opCashier1,
            idempotencyKey: idemCashier1,
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: opCashier1,
              deviceId: DEV_CASHIER_1,
              offlineReceiptNumber: 'OFF-C001-0001',
              items: [{ productId: product.id, quantity: '7', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '7000.00' }],
            },
          },
        ],
      });

    expect(push1.status).toBe(200);
    expect(push1.body.data.appliedCount).toBe(1);
    expect(push1.body.data.conflictCount).toBe(0);
    expect(push1.body.data.results[0].status).toBe('applied');
    expect(push1.body.data.results[0].verdict).toBe('accepted');

    // Cashier 2 (Device 2) reconnects and pushes offline cash sale of 7 units (stock was 3 -> becomes -4)
    const push2 = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-2')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_CASHIER_2)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_sale',
            clientOperationUuid: opCashier2,
            idempotencyKey: idemCashier2,
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: opCashier2,
              deviceId: DEV_CASHIER_2,
              offlineReceiptNumber: 'OFF-C002-0001',
              items: [{ productId: product.id, quantity: '7', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '7000.00' }],
            },
          },
        ],
      });

    expect(push2.status).toBe(200);
    expect(push2.body.data.conflictCount).toBe(1);
    expect(push2.body.data.results[0].status).toBe('conflict');
    expect(push2.body.data.results[0].verdict).toBe('conflict');
    expect(push2.body.data.results[0].entityId).toBeTruthy();
    expect(push2.body.data.results[0].conflictId).toBeTruthy();

    // Verify both sales exist and stock reflects temporary negative balance (-4.000) per approved policy
    const prodList = await request(app)
      .get('/api/v1/products')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA);
    expect(prodList.status).toBe(200);
    const updatedProduct = prodList.body.data.products.find(
      (p: { id: string }) => p.id === product.id,
    );
    expect(Number(updatedProduct.onHand)).toBe(-4);

    // Verify durable conflict is visible in Owner Sync Conflicts queue
    const conflictsRes = await request(app)
      .get('/api/v1/sync/conflicts?status=open')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA);
    expect(conflictsRes.status).toBe(200);
    expect(conflictsRes.body.data.conflicts).toHaveLength(1);
    const conflict = conflictsRes.body.data.conflicts[0];
    expect(conflict.id).toBe(push2.body.data.results[0].conflictId);
    expect(conflict.status).toBe('open');
    expect(conflict.reason).toMatch(/oversell|stock/i);

    // Owner resolves the conflict with an audit note
    const resolveRes = await request(app)
      .post(`/api/v1/sync/conflicts/${conflict.id}/resolve`)
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('Idempotency-Key', randomUUID())
      .send({
        action: 'accept_with_adjustment',
        note: 'Verified 4 extra bags found in back store; stock adjustment logged.',
      });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.data.conflict.status).toBe('resolved');
  });

  it('supports all 5 approved offline write types, repeated idempotent replay, and interrupted sync', async () => {
    const { app } = createOfflineSyncHarness();
    const product = await seedProductWithStock10(app);

    // Seed an expense category & a customer with a credit balance for offline debt payment
    const catRes = await request(app)
      .post('/api/v1/expense-categories')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Utilities' });
    expect(catRes.status).toBe(201);
    const categoryId = catRes.body.data.category.id as string;

    const custRes = await request(app)
      .post('/api/v1/customers')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('Idempotency-Key', randomUUID())
      .send({
        fullName: 'Chidi Buyer',
        phone: '+2348011112222',
        email: 'chidi@private.example',
        address: '42 Secret Lane, Lagos',
        creditLimit: '50000.00',
      });
    expect(custRes.status).toBe(201);
    const customerId = custRes.body.data.customer.id as string;

    // Create an online credit sale so customer owes 2000.00
    const creditSaleRes = await request(app)
      .post('/api/v1/sales')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('Idempotency-Key', randomUUID())
      .send({
        clientSaleUuid: randomUUID(),
        customerId,
        items: [{ productId: product.id, quantity: '2', discountAmount: '0.00' }],
        payments: [{ method: 'credit', amount: '2000.00' }],
      });
    expect(creditSaleRes.status).toBe(201);

    // 1. Offline cash sale + offline customer + offline debt payment (Cashier 1)
    const saleOpId = randomUUID();
    const saleIdem = randomUUID();
    const custOpId = randomUUID();
    const custIdem = randomUUID();
    const debtOpId = randomUUID();
    const debtIdem = randomUUID();

    // Simulate interrupted sync: push only saleOpId first
    const firstPush = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_CASHIER_1)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_sale',
            clientOperationUuid: saleOpId,
            idempotencyKey: saleIdem,
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: saleOpId,
              deviceId: DEV_CASHIER_1,
              offlineReceiptNumber: 'OFF-C001-0002',
              items: [{ productId: product.id, quantity: '1', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '1000.00' }],
            },
          },
        ],
      });
    expect(firstPush.status).toBe(200);
    expect(firstPush.body.data.results[0].status).toBe('applied');

    // Now replay the ENTIRE queue including already-applied saleOpId under a NEW HTTP Idempotency-Key
    const replayPush = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_CASHIER_1)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_sale',
            clientOperationUuid: saleOpId,
            idempotencyKey: saleIdem,
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: saleOpId,
              deviceId: DEV_CASHIER_1,
              offlineReceiptNumber: 'OFF-C001-0002',
              items: [{ productId: product.id, quantity: '1', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '1000.00' }],
            },
          },
          {
            operationType: 'offline_customer_create',
            clientOperationUuid: custOpId,
            idempotencyKey: custIdem,
            occurredAt: new Date().toISOString(),
            payload: {
              fullName: 'Walk-in Ngozi',
              phone: '+2348099998888',
            },
          },
          {
            operationType: 'offline_debt_payment',
            clientOperationUuid: debtOpId,
            idempotencyKey: debtIdem,
            occurredAt: new Date().toISOString(),
            customerId,
            payload: {
              amount: '1500.00',
              method: 'cash',
              referenceNote: 'Offline debt cash receipt',
            },
          },
        ],
      });
    expect(replayPush.status).toBe(200);
    expect(replayPush.body.data.results[0].duplicate).toBe(true);
    expect(replayPush.body.data.results[1].status).toBe('applied');
    expect(replayPush.body.data.results[2].status).toBe('applied');

    // 2. Offline expense (Finance Officer)
    const expOpId = randomUUID();
    const expPush = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-finance')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_FINANCE)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_expense',
            clientOperationUuid: expOpId,
            idempotencyKey: randomUUID(),
            occurredAt: new Date().toISOString(),
            payload: {
              categoryId,
              amount: '5500.00',
              paymentMethod: 'cash',
              incurredOn: '2026-12-04',
              description: 'Generator fuel offline purchase',
            },
          },
        ],
      });
    expect(expPush.status).toBe(200);
    expect(expPush.body.data.results[0].status).toBe('applied');
    expect(expPush.body.data.results[0].entityId).toBeTruthy();

    // 3. Offline stock movement (Inventory Officer)
    const stockOpId = randomUUID();
    const stockPush = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-inventory')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_INVENTORY)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_stock_movement',
            clientOperationUuid: stockOpId,
            idempotencyKey: randomUUID(),
            occurredAt: new Date().toISOString(),
            payload: {
              productId: product.id,
              direction: 'out',
              quantity: '1',
              reason: 'Torn rice bag recorded offline',
            },
          },
        ],
      });
    expect(stockPush.status).toBe(200);
    expect(stockPush.body.data.results[0].status).toBe('applied');

    // Stock should be: 10 opening - 2 credit sale - 1 offline cash sale (NOT double deducted!) - 1 damage = 6
    const prodCheck = await request(app)
      .get('/api/v1/products')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA);
    const finalProd = prodCheck.body.data.products.find(
      (p: { id: string }) => p.id === product.id,
    );
    expect(Number(finalProd.onHand)).toBe(6);
  });

  it('enforces role-minimized /sync/bootstrap, 7-day device expiry, device revocation, and per-operation RBAC rejection', async () => {
    const { app } = createOfflineSyncHarness();
    const product = await seedProductWithStock10(app);

    await request(app)
      .post('/api/v1/customers')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('Idempotency-Key', randomUUID())
      .send({
        fullName: 'Ada Customer',
        phone: '+2348012345678',
        email: 'secret-pii@example.com',
        address: '1 Private Estate, Abuja',
      });

    await request(app)
      .post('/api/v1/expense-categories')
      .set('Authorization', 'Bearer jwt-owner')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('Idempotency-Key', randomUUID())
      .send({ name: 'Transport' });

    // Cashier bootstrap must redact costPrice/weightedAvgCost and customer email/address
    const cashierBoot = await request(app)
      .get('/api/v1/sync/bootstrap')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_CASHIER_1);
    expect(cashierBoot.status).toBe(200);
    expect(cashierBoot.body.data.device.id).toBe(DEV_CASHIER_1);
    expect(cashierBoot.body.data.products[0].costPrice).toBeUndefined();
    expect(cashierBoot.body.data.products[0].weightedAvgCost).toBeUndefined();
    expect(cashierBoot.body.data.customers[0].email).toBeNull();
    expect(cashierBoot.body.data.customers[0].address).toBeNull();
    expect(cashierBoot.body.data.expenseCategories).toEqual([]);

    // Finance Officer bootstrap receives expenseCategories
    const financeBoot = await request(app)
      .get('/api/v1/sync/bootstrap')
      .set('Authorization', 'Bearer jwt-finance')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_FINANCE);
    expect(financeBoot.status).toBe(200);
    expect(financeBoot.body.data.expenseCategories.length).toBeGreaterThanOrEqual(1);

    // Expired device (> 7 days) rejected on sync push
    const expiredOpUuid = randomUUID();
    const expiredRes = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_EXPIRED)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_sale',
            clientOperationUuid: expiredOpUuid,
            idempotencyKey: randomUUID(),
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: expiredOpUuid,
              deviceId: DEV_EXPIRED,
              offlineReceiptNumber: 'OFF-EXP1-0001',
              items: [{ productId: product.id, quantity: '1', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '1000.00' }],
            },
          },
        ],
      });
    expect(expiredRes.status).toBe(403);
    expect(expiredRes.body.error.code).toBe('DEVICE_REVOKED');
    expect(expiredRes.body.error.details.expired).toBe(true);

    // Revoked device rejected with wipeLocalData: true
    const revokedOpUuid = randomUUID();
    const revokedRes = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_REVOKED)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_sale',
            clientOperationUuid: revokedOpUuid,
            idempotencyKey: randomUUID(),
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: revokedOpUuid,
              deviceId: DEV_REVOKED,
              offlineReceiptNumber: 'OFF-REV1-0001',
              items: [{ productId: product.id, quantity: '1', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '1000.00' }],
            },
          },
        ],
      });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.body.error.code).toBe('DEVICE_REVOKED');
    expect(revokedRes.body.error.details.wipeLocalData).toBe(true);

    // Unauthorized offline operations: Cashier attempts offline_stock_movement + valid offline_sale in same batch
    const validSaleUuid = randomUUID();
    const unauthorizedStockUuid = randomUUID();
    const mixedPush = await request(app)
      .post('/api/v1/sync/push')
      .set('Authorization', 'Bearer jwt-cashier-1')
      .set('X-Business-ID', BIZ_ALPHA)
      .set('X-Device-ID', DEV_CASHIER_1)
      .set('Idempotency-Key', randomUUID())
      .send({
        operations: [
          {
            operationType: 'offline_stock_movement',
            clientOperationUuid: unauthorizedStockUuid,
            idempotencyKey: randomUUID(),
            occurredAt: new Date().toISOString(),
            payload: {
              productId: product.id,
              direction: 'out',
              quantity: '5',
              reason: 'Unauthorized stock tweak by cashier',
            },
          },
          {
            operationType: 'offline_sale',
            clientOperationUuid: validSaleUuid,
            idempotencyKey: randomUUID(),
            occurredAt: new Date().toISOString(),
            payload: {
              clientSaleUuid: validSaleUuid,
              deviceId: DEV_CASHIER_1,
              offlineReceiptNumber: 'OFF-C001-0099',
              items: [{ productId: product.id, quantity: '1', discountAmount: '0.00' }],
              payments: [{ method: 'cash', amount: '1000.00' }],
            },
          },
        ],
      });

    expect(mixedPush.status).toBe(200);
    expect(mixedPush.body.data.rejectedCount).toBe(1);
    expect(mixedPush.body.data.appliedCount).toBe(1);
    expect(mixedPush.body.data.results[0].status).toBe('rejected');
    expect(mixedPush.body.data.results[0].verdict).toBe('rejected');
    expect(mixedPush.body.data.results[0].errorCode).toBe('PERMISSION_DENIED');
    expect(mixedPush.body.data.results[1].status).toBe('applied');
  });
});
