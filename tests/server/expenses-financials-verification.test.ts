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

const BIZ_A = '10000000-0000-4000-8000-0000000000a1';
const LOC_A = '10000000-0000-4000-8000-0000000000a2';
const BIZ_TAX = '20000000-0000-4000-8000-0000000000b1';
const LOC_TAX = '20000000-0000-4000-8000-0000000000b2';
const BIZ_B = '30000000-0000-4000-8000-0000000000c1';
const LOC_B = '30000000-0000-4000-8000-0000000000c2';

const USER_A_OWNER = '40000000-0000-4000-8000-000000000001';
const USER_A_MANAGER = '40000000-0000-4000-8000-000000000002';
const USER_A_CASHIER = '40000000-0000-4000-8000-000000000003';
const USER_B_OWNER = '50000000-0000-4000-8000-000000000001';

// Minimal valid 1x1 PNG and PDF binary fixtures
const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');

const VALID_PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8').toString(
  'base64',
);

function createFinancialsHarness() {
  const commerceRepo = new InMemoryCommerceRepository();

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_A,
    businessName: 'Festola Retail Hub (No Tax)',
    currencyCode: 'NGN',
    taxEnabled: false,
    taxMode: 'exclusive',
    taxRate: '0.0000',
    allowNegativeStock: false,
    receiptFooter: 'Thank you for shopping.',
    defaultLocationId: LOC_A,
    locationName: 'Main Store',
    locationAddress: '10 Marina Road, Lagos',
    locationPhone: '+2348011112222',
  });

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_TAX,
    businessName: 'Festola VAT Enterprise',
    currencyCode: 'NGN',
    taxEnabled: true,
    taxMode: 'exclusive',
    taxRate: '7.5000',
    allowNegativeStock: false,
    receiptFooter: 'VAT Invoice.',
    defaultLocationId: LOC_TAX,
    locationName: 'Victoria Island Branch',
    locationAddress: '22 Adeola Odeku, Lagos',
    locationPhone: '+2348022223333',
  });

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_B,
    businessName: 'Other Tenant Trading',
    currencyCode: 'NGN',
    taxEnabled: false,
    taxMode: 'exclusive',
    taxRate: '0.0000',
    allowNegativeStock: false,
    receiptFooter: 'Other Tenant.',
    defaultLocationId: LOC_B,
    locationName: 'Other Store',
    locationAddress: '45 Allen Avenue, Ikeja',
    locationPhone: '+2348033334444',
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
        planCode: 'growth',
        displayName: 'Growth',
        maxStaff: 10,
        maxProducts: 1000,
        maxOfflineDevices: 5,
      },
    });
  };

  addMember(BIZ_A, 'Festola Retail Hub (No Tax)', LOC_A, USER_A_OWNER, 'owner');
  addMember(BIZ_A, 'Festola Retail Hub (No Tax)', LOC_A, USER_A_MANAGER, 'manager');
  addMember(BIZ_A, 'Festola Retail Hub (No Tax)', LOC_A, USER_A_CASHIER, 'cashier');
  addMember(BIZ_TAX, 'Festola VAT Enterprise', LOC_TAX, USER_A_OWNER, 'owner');
  addMember(BIZ_B, 'Other Tenant Trading', LOC_B, USER_B_OWNER, 'owner');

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

  const env = loadServerEnv({ NODE_ENV: 'test', PORT: '3000' });
  const app = createApiApp(env, {
    authVerifier,
    identityRepository: identityRepo,
    commerceRepository: commerceRepo,
    rateLimitMaxOverrides: {
      standardRead: 1000,
      financialWrite: 1000,
      reports: 1000,
    },
  });

  const headers = (token: string, businessId: string, idempotencyKey?: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Business-ID': businessId,
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
  });

  return { app, commerceRepo, headers };
}

describe('Operating Expenses & Authoritative Financial P&L Verification Gate', () => {
  it('matches exact P&L verification gate (500k gross, 10k disc, 20k returns, 300k adj COGS, 50k OpEx -> 470k net sales, 170k GP, 120k NP) and preserves historical cost immutability', async () => {
    const { app, headers } = createFinancialsHarness();

    // 1. Create product with opening stock 200 @ historical cost NGN 3,125.00, selling price NGN 5,000.00
    const prodRes = await request(app)
      .post('/api/v1/products')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        name: 'Premium Cooking Oil 25L',
        unit: 'keg',
        sellingPrice: '5000.00',
        costPrice: '3125.00',
        openingStock: '200.000',
        reorderLevel: '20.000',
      });
    expect(prodRes.status).toBe(201);
    const productId = prodRes.body.data.product.id as string;

    // 2. Sale 1: 80 units @ 5,000 = 400,000 gross, 10,000 discount -> 390,000 net (COGS = 80 * 3,125 = 250,000)
    const sale1Res = await request(app)
      .post('/api/v1/sales')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        clientSaleUuid: randomUUID(),
        items: [{ productId, quantity: '80.000', discountAmount: '10000.00' }],
        payments: [{ method: 'transfer', amount: '390000.00' }],
      });
    expect(sale1Res.status).toBe(201);

    // 3. Sale 2: 20 units @ 5,000 = 100,000 gross, 0 discount -> 100,000 net (COGS = 20 * 3,125 = 62,500)
    // Combined before return: Gross 500,000.00, Discounts 10,000.00, COGS 312,500.00
    const sale2Res = await request(app)
      .post('/api/v1/sales')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        clientSaleUuid: randomUUID(),
        items: [{ productId, quantity: '20.000', discountAmount: '0.00' }],
        payments: [{ method: 'cash', amount: '100000.00' }],
      });
    expect(sale2Res.status).toBe(201);
    const sale2Id = sale2Res.body.data.sale.id as string;
    const sale2ItemId = sale2Res.body.data.sale.items[0].id as string;

    // 4. Approved restocked return of 4 units from Sale 2:
    // Returns = 4 * 5,000 = 20,000.00; COGS reduction = 4 * 3,125 = 12,500.00 -> Adjusted COGS = 300,000.00
    const returnRes = await request(app)
      .post(`/api/v1/sales/${sale2Id}/returns`)
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        reason: 'Customer returned 4 unopened kegs',
        refundMethod: 'cash',
        items: [{ saleItemId: sale2ItemId, quantity: '4.000', disposition: 'restock' }],
      });
    expect(returnRes.status).toBe(201);

    // 5. Record Operating Expense of NGN 50,000.00
    const catRes = await request(app)
      .post('/api/v1/expense-categories')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({ name: 'Shop Rent & Power' });
    expect(catRes.status).toBe(201);
    const categoryId = catRes.body.data.category.id as string;

    const today = new Date().toISOString().slice(0, 10);
    const expRes = await request(app)
      .post('/api/v1/expenses')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '50000.00',
        paymentMethod: 'transfer',
        description: 'Monthly shop rent & generator diesel',
        incurredOn: today,
      });
    expect(expRes.status).toBe(201);

    // 6. Verify exact P&L summary numbers
    const summaryRes = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(summaryRes.status).toBe(200);
    const s = summaryRes.body.data.summary;
    expect(s.grossSales).toBe('500000.00');
    expect(s.discounts).toBe('10000.00');
    expect(s.returnsAndVoids).toBe('20000.00');
    expect(s.netSales).toBe('470000.00');
    expect(s.cogs).toBe('300000.00');
    expect(s.grossProfit).toBe('170000.00');
    expect(s.operatingExpenses).toBe('50000.00');
    expect(s.otherRecognizedCosts).toBe('0.00');
    expect(s.netOperatingProfit).toBe('120000.00');
    expect(s.taxCollected).toBe('0.00');

    // Verify daily sales series reconciles with summary
    const byDayRes = await request(app)
      .get('/api/v1/reports/sales-by-day')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(byDayRes.status).toBe(200);
    expect(byDayRes.body.data.series).toHaveLength(1);
    expect(byDayRes.body.data.series[0].grossSales).toBe('500000.00');
    expect(byDayRes.body.data.series[0].netSales).toBe('470000.00');

    // 7. Historical Cost Immutability Test:
    // Restock 100 new units at a MUCH higher unit cost (NGN 9,000.00) raising current Moving WAC
    const restockRes = await request(app)
      .post('/api/v1/restocks')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        supplierNote: 'Price surge shipment',
        items: [{ productId, quantityReceived: '100.000', unitCost: '9000.00' }],
      });
    expect(restockRes.status).toBe(201);
    const updatedProd = await request(app)
      .get(`/api/v1/products/${productId}`)
      .set(headers('jwt-a-owner', BIZ_A));
    expect(Number(updatedProd.body.data.product.weightedAvgCost)).toBeGreaterThan(5900);

    // Re-query P&L: historical COGS, Gross Profit, and Net Profit MUST NOT change!
    const afterRestockSummary = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(afterRestockSummary.status).toBe(200);
    expect(afterRestockSummary.body.data.summary.cogs).toBe('300000.00');
    expect(afterRestockSummary.body.data.summary.grossProfit).toBe('170000.00');
    expect(afterRestockSummary.body.data.summary.netOperatingProfit).toBe('120000.00');
  });

  it('tracks tax separately, excludes debt repayments from sales revenue, and distinguishes damaged vs restocked returns in COGS', async () => {
    const { app, headers } = createFinancialsHarness();

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set(headers('jwt-a-owner', BIZ_TAX, randomUUID()))
      .send({
        name: 'Commercial Inverter Battery',
        unit: 'pcs',
        sellingPrice: '10000.00',
        costPrice: '6000.00',
        openingStock: '50.000',
      });
    expect(prodRes.status).toBe(201);
    const productId = prodRes.body.data.product.id as string;

    const custRes = await request(app)
      .post('/api/v1/customers')
      .set(headers('jwt-a-owner', BIZ_TAX, randomUUID()))
      .send({ fullName: 'Amina Wholesale Ltd', phone: '08030001111' });
    expect(custRes.status).toBe(201);
    const customerId = custRes.body.data.customer.id as string;

    // Credit sale of 10 units @ 10,000 ex-tax + 7.5% VAT = 107,500.00 total
    const saleRes = await request(app)
      .post('/api/v1/sales')
      .set(headers('jwt-a-owner', BIZ_TAX, randomUUID()))
      .send({
        clientSaleUuid: randomUUID(),
        customerId,
        items: [{ productId, quantity: '10.000', discountAmount: '0.00' }],
        payments: [{ method: 'credit', amount: '107500.00' }],
      });
    expect(saleRes.status).toBe(201);
    const saleId = saleRes.body.data.sale.id as string;
    const saleItemId = saleRes.body.data.sale.items[0].id as string;

    // Collect NGN 40,000 debt repayment — MUST NOT inflate sales revenue
    const repayRes = await request(app)
      .post(`/api/v1/customers/${customerId}/debt-payments`)
      .set(headers('jwt-a-owner', BIZ_TAX, randomUUID()))
      .send({ amount: '40000.00', method: 'transfer', referenceNote: 'NIP-100' });
    expect(repayRes.status).toBe(201);

    let sumRes = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_TAX));
    expect(sumRes.body.data.summary.grossSales).toBe('100000.00');
    expect(sumRes.body.data.summary.netSales).toBe('100000.00');
    expect(sumRes.body.data.summary.taxCollected).toBe('7500.00');
    expect(sumRes.body.data.summary.cogs).toBe('60000.00');
    expect(sumRes.body.data.summary.grossProfit).toBe('40000.00');
    expect(sumRes.body.data.summary.debtRepaymentsCollected).toBe('40000.00');

    // Return 2 units as DAMAGED: reduces ex-tax net sales by 20,000 and tax by 1,500,
    // but COGS STAYS 60,000 because damaged goods are written off!
    const damagedReturn = await request(app)
      .post(`/api/v1/sales/${saleId}/returns`)
      .set(headers('jwt-a-owner', BIZ_TAX, randomUUID()))
      .send({
        reason: 'Two batteries cracked in transit',
        refundMethod: 'cash',
        items: [{ saleItemId, quantity: '2.000', disposition: 'damaged' }],
      });
    expect(damagedReturn.status).toBe(201);

    sumRes = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_TAX));
    expect(sumRes.body.data.summary.returnsAndVoids).toBe('20000.00');
    expect(sumRes.body.data.summary.netSales).toBe('80000.00');
    expect(sumRes.body.data.summary.taxCollected).toBe('6000.00');
    expect(sumRes.body.data.summary.cogs).toBe('60000.00');
    expect(sumRes.body.data.summary.grossProfit).toBe('20000.00');

    // Return 1 unit as RESTOCK: reduces ex-tax net sales by 10,000, tax by 750, AND COGS by 6,000!
    const restockReturn = await request(app)
      .post(`/api/v1/sales/${saleId}/returns`)
      .set(headers('jwt-a-owner', BIZ_TAX, randomUUID()))
      .send({
        reason: 'One sealed unit returned to shelf',
        refundMethod: 'cash',
        items: [{ saleItemId, quantity: '1.000', disposition: 'restock' }],
      });
    expect(restockReturn.status).toBe(201);

    sumRes = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_TAX));
    expect(sumRes.body.data.summary.returnsAndVoids).toBe('30000.00');
    expect(sumRes.body.data.summary.netSales).toBe('70000.00');
    expect(sumRes.body.data.summary.taxCollected).toBe('5250.00');
    expect(sumRes.body.data.summary.cogs).toBe('54000.00');
    expect(sumRes.body.data.summary.grossProfit).toBe('16000.00');
  });

  it('enforces atomic reverse-and-repost expense corrections, idempotency, standalone reversals, and immutable audit trails', async () => {
    const { app, headers } = createFinancialsHarness();

    const catRes = await request(app)
      .post('/api/v1/expense-categories')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({ name: 'Utilities' });
    const categoryId = catRes.body.data.category.id as string;

    const today = new Date().toISOString().slice(0, 10);
    const idempKey = randomUUID();
    const createPayload = {
      categoryId,
      amount: '50000.00',
      paymentMethod: 'cash',
      description: 'PHCN electricity prepaid meter token',
      incurredOn: today,
    };

    const exp1 = await request(app)
      .post('/api/v1/expenses')
      .set(headers('jwt-a-manager', BIZ_A, idempKey))
      .send(createPayload);
    expect(exp1.status).toBe(201);
    const originalId = exp1.body.data.expense.id as string;

    // Duplicate retry with same Idempotency-Key replays the exact expense without double-counting
    const exp1Replay = await request(app)
      .post('/api/v1/expenses')
      .set(headers('jwt-a-manager', BIZ_A, idempKey))
      .send(createPayload);
    expect(exp1Replay.status).toBe(201);
    expect(exp1Replay.body.data.expense.id).toBe(originalId);

    // Atomic reverse-and-repost correction: 50,000.00 -> 42,500.00
    const corrRes = await request(app)
      .post(`/api/v1/expenses/${originalId}/correct`)
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '42500.00',
        paymentMethod: 'transfer',
        description: 'PHCN electricity prepaid meter token (verified receipt)',
        incurredOn: today,
        reason: 'Receipt confirmed 42,500 transfer instead of 50,000 cash',
      });
    expect(corrRes.status).toBe(200);
    expect(corrRes.body.data.originalExpense.status).toBe('reversed');
    expect(corrRes.body.data.originalExpense.correctedByExpenseId).toBe(
      corrRes.body.data.correctedExpense.id,
    );
    expect(corrRes.body.data.correctedExpense.status).toBe('posted');
    expect(corrRes.body.data.correctedExpense.correctedFromExpenseId).toBe(originalId);
    expect(corrRes.body.data.correctedExpense.amount).toBe('42500.00');

    const correctedId = corrRes.body.data.correctedExpense.id as string;

    // Cannot correct an already-reversed original entry again
    const doubleCorr = await request(app)
      .post(`/api/v1/expenses/${originalId}/correct`)
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '40000.00',
        paymentMethod: 'transfer',
        description: 'Attempt second correction',
        incurredOn: today,
        reason: 'Should be rejected as already reversed',
      });
    expect(doubleCorr.status).toBe(409);

    // P&L summary reflects ONLY the posted corrected amount (42,500.00)
    const sumAfterCorr = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(sumAfterCorr.body.data.summary.operatingExpenses).toBe('42500.00');

    // Audit trail on replacement entry links back to original and contains immutable events
    const auditRes = await request(app)
      .get(`/api/v1/expenses/${correctedId}/audit`)
      .set(headers('jwt-a-owner', BIZ_A));
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.data.correctedFromExpense.id).toBe(originalId);
    const actions = auditRes.body.data.auditLogs.map((l: { action: string }) => l.action);
    expect(actions).toContain('expense.posted');
    expect(actions).toContain('expense.corrected');

    // Standalone reversal excludes the corrected entry from P&L
    const revRes = await request(app)
      .post(`/api/v1/expenses/${correctedId}/reverse`)
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({ reason: 'Personal bill entered under business account' });
    expect(revRes.status).toBe(200);

    const sumAfterRev = await request(app)
      .get('/api/v1/reports/summary')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(sumAfterRev.body.data.summary.operatingExpenses).toBe('0.00');
  });

  it('validates controlled attachments, enforces date/search/method filters, blocks cashiers (403), and isolates tenants', async () => {
    const { app, headers } = createFinancialsHarness();

    const catRes = await request(app)
      .post('/api/v1/expense-categories')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({ name: 'Transport' });
    const categoryId = catRes.body.data.category.id as string;

    // 1. Valid PNG & PDF attachment uploads succeed
    const pngUpload = await request(app)
      .post('/api/v1/expenses/attachments')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        fileName: 'diesel-receipt.png',
        mimeType: 'image/png',
        contentBase64: VALID_PNG_BASE64,
      });
    expect(pngUpload.status).toBe(201);
    const pngId = pngUpload.body.data.attachment.id as string;
    expect(pngUpload.body.data.attachment.sha256Checksum).toMatch(/^[a-f0-9]{64}$/);

    const pdfUpload = await request(app)
      .post('/api/v1/expenses/attachments')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        fileName: 'waybill-invoice.pdf',
        mimeType: 'application/pdf',
        contentBase64: VALID_PDF_BASE64,
      });
    expect(pdfUpload.status).toBe(201);

    // 2. Reject invalid MIME, spoofed magic bytes, path traversal, and > 5 MB file
    const badMime = await request(app)
      .post('/api/v1/expenses/attachments')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        fileName: 'xss.html',
        mimeType: 'text/html',
        contentBase64: Buffer.from('<html><body>disallowed html payload</body></html>').toString('base64'),
      });
    expect(badMime.status).toBe(400);

    const spoofedPng = await request(app)
      .post('/api/v1/expenses/attachments')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        fileName: 'spoof.png',
        mimeType: 'image/png',
        contentBase64: Buffer.from('<svg onload=alert(1)></svg>').toString('base64'),
      });
    expect(spoofedPng.status).toBe(400);

    const traversalName = await request(app)
      .post('/api/v1/expenses/attachments')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        fileName: '../../etc/passwd.png',
        mimeType: 'image/png',
        contentBase64: VALID_PNG_BASE64,
      });
    expect(traversalName.status).toBe(400);

    const oversizedBuf = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.alloc(5 * 1024 * 1024 + 64, 0x41),
    ]);
    const oversizedRes = await request(app)
      .post('/api/v1/expenses/attachments')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        fileName: 'huge.pdf',
        mimeType: 'application/pdf',
        contentBase64: oversizedBuf.toString('base64'),
      });
    expect(oversizedRes.status).toBe(400);

    // 3. Create two expenses on different dates & methods to test filters
    const expJan = await request(app)
      .post('/api/v1/expenses')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '15000.00',
        paymentMethod: 'pos_card',
        description: 'January haulage dispatch',
        incurredOn: '2026-01-15',
        attachmentId: pngId,
      });
    expect(expJan.status).toBe(201);
    const expJanId = expJan.body.data.expense.id as string;

    const expFeb = await request(app)
      .post('/api/v1/expenses')
      .set(headers('jwt-a-owner', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '25000.00',
        paymentMethod: 'cash',
        description: 'February courier van fuel',
        incurredOn: '2026-02-20',
      });
    expect(expFeb.status).toBe(201);

    // Authenticated attachment download returns exact PNG bytes & nosniff header
    const dlRes = await request(app)
      .get(`/api/v1/expenses/attachments/${pngId}`)
      .set(headers('jwt-a-owner', BIZ_A));
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-type']).toContain('image/png');
    expect(dlRes.headers['x-content-type-options']).toBe('nosniff');

    // Date range & search & paymentMethod filters
    const janOnly = await request(app)
      .get('/api/v1/expenses?from=2026-01-01&to=2026-01-31&paymentMethod=pos_card&search=haulage')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(janOnly.status).toBe(200);
    expect(janOnly.body.data.expenses).toHaveLength(1);
    expect(janOnly.body.data.expenses[0].id).toBe(expJanId);
    expect(janOnly.body.data.expenses[0].attachment.fileName).toBe('diesel-receipt.png');

    // Report summary date filter respects incurredOn for both ISO timestamps and YYYY-MM-DD dates
    const febSummary = await request(app)
      .get('/api/v1/reports/summary?from=2026-02-01T00:00:00.000Z&to=2026-02-28T23:59:59.999Z')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(febSummary.status).toBe(200);
    expect(febSummary.body.data.summary.operatingExpenses).toBe('25000.00');

    const janSummaryDateOnly = await request(app)
      .get('/api/v1/reports/summary?from=2026-01-01&to=2026-01-31')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(janSummaryDateOnly.status).toBe(200);
    expect(janSummaryDateOnly.body.data.summary.operatingExpenses).toBe('15000.00');

    const badSummaryRange = await request(app)
      .get('/api/v1/reports/summary?from=2026-03-01&to=2026-02-01')
      .set(headers('jwt-a-owner', BIZ_A));
    expect(badSummaryRange.status).toBe(400);

    // 4. RBAC: Cashier is strictly blocked (403) on all expense & attachment endpoints
    const cashierList = await request(app)
      .get('/api/v1/expenses')
      .set(headers('jwt-a-cashier', BIZ_A));
    expect(cashierList.status).toBe(403);

    const cashierCreate = await request(app)
      .post('/api/v1/expenses')
      .set(headers('jwt-a-cashier', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '5000.00',
        paymentMethod: 'cash',
        description: 'Unauthorized cashier expense',
        incurredOn: '2026-02-21',
      });
    expect(cashierCreate.status).toBe(403);

    const cashierCorrect = await request(app)
      .post(`/api/v1/expenses/${expJanId}/correct`)
      .set(headers('jwt-a-cashier', BIZ_A, randomUUID()))
      .send({
        categoryId,
        amount: '1000.00',
        paymentMethod: 'cash',
        description: 'Tamper attempt',
        incurredOn: '2026-01-15',
        reason: 'Unauthorized cashier edit',
      });
    expect(cashierCorrect.status).toBe(403);

    const cashierAttachment = await request(app)
      .get(`/api/v1/expenses/attachments/${pngId}`)
      .set(headers('jwt-a-cashier', BIZ_A));
    expect(cashierAttachment.status).toBe(403);

    // 5. Cross-Business Isolation: Tenant B cannot access Tenant A's expenses, audit, or attachments
    const crossList = await request(app)
      .get('/api/v1/expenses')
      .set(headers('jwt-b-owner', BIZ_B));
    expect(crossList.status).toBe(200);
    expect(crossList.body.data.expenses).toHaveLength(0);

    const crossAudit = await request(app)
      .get(`/api/v1/expenses/${expJanId}/audit`)
      .set(headers('jwt-b-owner', BIZ_B));
    expect(crossAudit.status).toBe(404);

    const crossAttachment = await request(app)
      .get(`/api/v1/expenses/attachments/${pngId}`)
      .set(headers('jwt-b-owner', BIZ_B));
    expect(crossAttachment.status).toBe(404);

    const crossReverse = await request(app)
      .post(`/api/v1/expenses/${expJanId}/reverse`)
      .set(headers('jwt-b-owner', BIZ_B, randomUUID()))
      .send({ reason: 'Cross-tenant attack' });
    expect(crossReverse.status).toBe(404);
  });
});
