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

function createCustomersCreditHarness() {
  const commerceRepo = new InMemoryCommerceRepository();

  commerceRepo.seedBusinessConfig({
    businessId: BIZ_A,
    businessName: 'Tenant A Wholesale',
    currencyCode: 'NGN',
    taxEnabled: false,
    taxMode: 'exclusive',
    taxRate: '0.0000',
    allowNegativeStock: false,
    receiptFooter: 'Thank you for your business.',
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

  const headersFor = (
    token: string,
    businessId = BIZ_A,
    idempotencyKey?: string | boolean,
  ) => {
    const h: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'X-Business-ID': businessId,
    };
    if (typeof idempotencyKey === 'string') {
      h['Idempotency-Key'] = idempotencyKey;
    } else if (idempotencyKey === true) {
      h['Idempotency-Key'] = randomUUID();
    }
    return h;
  };

  return { app, commerceRepo, headersFor };
}

async function seedCustomerAndProduct(
  app: ReturnType<typeof createCustomersCreditHarness>['app'],
  headersFor: ReturnType<typeof createCustomersCreditHarness>['headersFor'],
) {
  const custRes = await request(app)
    .post('/api/v1/customers')
    .set(headersFor('jwt-a-owner', BIZ_A, true))
    .send({
      fullName: 'Chidi Okafor Trading',
      phone: '08035550199',
      email: 'chidi@okafor-trading.ng',
      address: '14 Idumota Lane, Lagos',
      creditLimit: '100000.00',
    });
  expect(custRes.status).toBe(201);
  const customer = custRes.body.data.customer;

  const prodRes = await request(app)
    .post('/api/v1/products')
    .set(headersFor('jwt-a-owner', BIZ_A, true))
    .send({
      sku: 'RICE-50KG',
      name: 'Mama Gold Rice 50kg',
      unit: 'bag',
      sellingPrice: '5000.00',
      costPrice: '3000.00',
      openingStock: '100.000',
      reorderLevel: '10.000',
    });
  expect(prodRes.status).toBe(201);
  const product = prodRes.body.data.product;

  return { customer, product };
}

describe('Customers, Credit Ledger, Repayments, Statements & Reminders Verification Gate', () => {
  it('1. Credit sale NGN 50,000 + repayments 20,000 & 10,000 -> remaining 20,000 reconciles across ledger, statement, allocations, P&L and aging', async () => {
    const { app, headersFor } = createCustomersCreditHarness();
    const { customer, product } = await seedCustomerAndProduct(app, headersFor);

    // 1. Post NGN 50,000 credit sale (10 units * NGN 5,000)
    const saleRes = await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '10.000' }],
        payments: [{ method: 'credit', amount: '50000.00' }],
      });
    expect(saleRes.status).toBe(201);
    const sale = saleRes.body.data.sale;
    expect(sale.totalAmount).toBe('50000.00');
    expect(sale.creditRemaining).toBe('50000.00');
    expect(sale.amountPaid).toBe('0.00');
    expect(sale.paymentStatus).toBe('unpaid');

    // 2. Post repayment #1: NGN 20,000 via transfer
    const pay1Res = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({
        amount: '20000.00',
        method: 'transfer',
        referenceNote: 'NIP-TR-001',
      });
    expect(pay1Res.status).toBe(201);
    const payment1 = pay1Res.body.data.debtPayment;
    expect(payment1.amount).toBe('20000.00');
    expect(payment1.allocations).toHaveLength(1);
    expect(payment1.allocations[0].saleId).toBe(sale.id);
    expect(payment1.allocations[0].allocatedAmount).toBe('20000.00');

    // 3. Post repayment #2: NGN 10,000 via cash
    const pay2Key = randomUUID();
    const pay2Res = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, pay2Key))
      .send({
        amount: '10000.00',
        method: 'cash',
        referenceNote: 'CASH-RCPT-002',
      });
    expect(pay2Res.status).toBe(201);
    const payment2 = pay2Res.body.data.debtPayment;
    expect(payment2.amount).toBe('10000.00');
    expect(payment2.allocations).toHaveLength(1);
    expect(payment2.allocations[0].saleId).toBe(sale.id);
    expect(payment2.allocations[0].allocatedAmount).toBe('10000.00');

    // 4. Duplicate repayment replay with same Idempotency-Key returns original without double reduction
    const duplicateRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, pay2Key))
      .send({
        amount: '10000.00',
        method: 'cash',
        referenceNote: 'CASH-RCPT-002',
      });
    expect(duplicateRes.status).toBe(201);
    expect(duplicateRes.body.data.debtPayment.id).toBe(payment2.id);

    // 4b. Reusing the same Idempotency-Key with a conflicting amount must be rejected (409)
    const conflictRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, pay2Key))
      .send({
        amount: '15000.00',
        method: 'cash',
        referenceNote: 'CASH-RCPT-002',
      });
    expect(conflictRes.status).toBe(409);

    // 5. Verify customer detail & reconciliation proof
    const detailRes = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(detailRes.status).toBe(200);
    const detail = detailRes.body.data;
    expect(detail.customer.outstandingBalance).toBe('20000.00');
    expect(detail.reconciliation).toMatchObject({
      totalCreditSales: '50000.00',
      totalReturnDebtReductions: '0.00',
      totalPostedRepayments: '30000.00',
      totalApprovedCredits: '0.00',
      computedLedgerBalance: '20000.00',
      recordedCustomerBalance: '20000.00',
      sumOpenInvoices: '20000.00',
      isReconciled: true,
    });
    expect(detail.openCreditSales).toHaveLength(1);
    expect(detail.openCreditSales[0].creditRemaining).toBe('20000.00');
    expect(detail.openCreditSales[0].amountPaid).toBe('30000.00');
    expect(detail.openCreditSales[0].paymentStatus).toBe('partial');
    expect(detail.purchaseHistory).toHaveLength(1);
    expect(detail.debtPayments).toHaveLength(2);

    // 6. Verify chronological customer statement & running balances
    const stmtRes = await request(app)
      .get(`/api/v1/customers/${customer.id}/statement`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(stmtRes.status).toBe(200);
    const statement = stmtRes.body.data.statement;
    expect(statement.openingBalance).toBe('0.00');
    expect(statement.closingBalance).toBe('20000.00');
    expect(statement.totalDebitsInPeriod).toBe('50000.00');
    expect(statement.totalCreditsInPeriod).toBe('30000.00');
    expect(statement.reconciliation.isReconciled).toBe(true);
    expect(statement.entries).toHaveLength(3);
    expect(statement.entries[0]).toMatchObject({
      entryType: 'credit_sale',
      debit: '50000.00',
      credit: '0.00',
      runningBalance: '50000.00',
    });
    expect(statement.entries[1]).toMatchObject({
      entryType: 'debt_payment',
      debit: '0.00',
      credit: '20000.00',
      runningBalance: '30000.00',
    });
    expect(statement.entries[1].allocations[0].saleNumber).toBe(sale.saleNumber);
    expect(statement.entries[1].allocations[0].allocatedAmount).toBe('20000.00');
    expect(statement.entries[2]).toMatchObject({
      entryType: 'debt_payment',
      debit: '0.00',
      credit: '10000.00',
      runningBalance: '20000.00',
    });

    // 7. Verify Financial Summary P&L does NOT treat repayments as new sales revenue
    const finRes = await request(app)
      .get('/api/v1/reports/summary')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(finRes.status).toBe(200);
    const summary = finRes.body.data.summary;
    expect(summary.grossSales).toBe('50000.00');
    expect(summary.netSales).toBe('50000.00');
    expect(summary.cogs).toBe('30000.00');
    expect(summary.grossProfit).toBe('20000.00');
    expect(summary.cashCollectedOnSales).toBe('0.00');
    expect(summary.debtRepaymentsCollected).toBe('30000.00');
    expect(summary.approvedCreditAdjustments).toBe('0.00');
    expect(summary.outstandingReceivables).toBe('20000.00');

    // 8. Verify Debtors Aging Report reconciles to NGN 20,000
    const agingRes = await request(app)
      .get('/api/v1/reports/debtors-aging')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(agingRes.status).toBe(200);
    const aging = agingRes.body.data.aging;
    expect(aging.totalOutstanding).toBe('20000.00');
    expect(aging.buckets.days0to30).toBe('20000.00');
    expect(aging.debtors).toHaveLength(1);
    expect(aging.debtors[0].outstandingBalance).toBe('20000.00');
    expect(aging.debtors[0].isReconciled).toBe(true);
  });

  it('2. Blocks overpayment repayments & credit adjustments, and reconciles approved credit note + reversal + repayment reversal', async () => {
    const { app, headersFor } = createCustomersCreditHarness();
    const { customer, product } = await seedCustomerAndProduct(app, headersFor);

    // Credit sale NGN 50,000 -> Repayment NGN 30,000 -> Remaining NGN 20,000
    const saleRes = await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '10.000' }],
        payments: [{ method: 'credit', amount: '50000.00' }],
      });
    const sale = saleRes.body.data.sale;

    const payRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ amount: '30000.00', method: 'transfer', referenceNote: 'TR-30K' });
    expect(payRes.status).toBe(201);
    const payment = payRes.body.data.debtPayment;

    // Overpayment attempt (25,000 > 20,000 open balance) must be rejected
    const overPayRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ amount: '25000.00', method: 'cash' });
    expect(overPayRes.status).toBe(400);
    expect(overPayRes.body.error.code).toBe('VALIDATION_ERROR');

    // Over-adjustment attempt (25,000 > 20,000 open balance) must be rejected
    const overAdjRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/adjustments`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        adjustmentType: 'credit_note',
        amount: '25000.00',
        reason: 'Excess credit note test',
      });
    expect(overAdjRes.status).toBe(400);

    // Approved credit note of NGN 5,000 reduces debt to 15,000 without inflating cash collected or netSales
    const adjRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/adjustments`)
      .set(headersFor('jwt-a-manager', BIZ_A, true))
      .send({
        adjustmentType: 'credit_note',
        amount: '5000.00',
        reason: 'Approved damaged-bag concession',
        referenceNote: 'CN-001',
      });
    expect(adjRes.status).toBe(201);
    const adjustment = adjRes.body.data.adjustment;
    expect(adjustment.amount).toBe('5000.00');
    expect(adjustment.allocations[0].saleId).toBe(sale.id);
    expect(adjustment.allocations[0].allocatedAmount).toBe('5000.00');

    const detailAfterAdj = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(detailAfterAdj.body.data.customer.outstandingBalance).toBe('15000.00');
    expect(detailAfterAdj.body.data.openCreditSales[0].creditRemaining).toBe('15000.00');
    expect(detailAfterAdj.body.data.openCreditSales[0].amountPaid).toBe('30000.00');
    expect(detailAfterAdj.body.data.reconciliation.isReconciled).toBe(true);

    const finAfterAdj = await request(app)
      .get('/api/v1/reports/summary')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(finAfterAdj.status).toBe(200);
    expect(finAfterAdj.body.data.summary.netSales).toBe('50000.00');
    expect(finAfterAdj.body.data.summary.debtRepaymentsCollected).toBe('30000.00');
    expect(finAfterAdj.body.data.summary.approvedCreditAdjustments).toBe('5000.00');
    expect(finAfterAdj.body.data.summary.outstandingReceivables).toBe('15000.00');

    // Reverse the approved credit note -> restores debt to 20,000
    const revAdjRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/adjustments/${adjustment.id}/reverse`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ reason: 'Posted against wrong invoice period' });
    expect(revAdjRes.status).toBe(200);
    expect(revAdjRes.body.data.adjustment.status).toBe('reversed');

    const stmtAfterAdjRev = await request(app)
      .get(`/api/v1/customers/${customer.id}/statement`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(stmtAfterAdjRev.body.data.statement.closingBalance).toBe('20000.00');
    expect(stmtAfterAdjRev.body.data.statement.reconciliation.isReconciled).toBe(true);
    expect(
      stmtAfterAdjRev.body.data.statement.entries.some(
        (e: { entryType: string }) => e.entryType === 'debt_adjustment_reversal',
      ),
    ).toBe(true);

    // Reverse the NGN 30,000 repayment -> restores debt to 50,000
    const revPayRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments/${payment.id}/reverse`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ reason: 'Bank transfer bounced back' });
    expect(revPayRes.status).toBe(200);
    expect(revPayRes.body.data.debtPayment.status).toBe('reversed');

    const finalDetail = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(finalDetail.body.data.customer.outstandingBalance).toBe('50000.00');
    expect(finalDetail.body.data.reconciliation.isReconciled).toBe(true);
  });

  it('3. Allocates repayments FIFO by default and honors optional targeted saleIds selection', async () => {
    const { app, headersFor } = createCustomersCreditHarness();
    const { customer, product } = await seedCustomerAndProduct(app, headersFor);

    // Invoice 1: NGN 30,000
    const sale1Res = await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '6.000' }],
        payments: [{ method: 'credit', amount: '30000.00' }],
      });
    const sale1 = sale1Res.body.data.sale;

    // Invoice 2: NGN 20,000
    const sale2Res = await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '4.000' }],
        payments: [{ method: 'credit', amount: '20000.00' }],
      });
    const sale2 = sale2Res.body.data.sale;

    // FIFO default repayment of 15,000 hits oldest Invoice 1 only
    const fifoPayRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ amount: '15000.00', method: 'cash' });
    expect(fifoPayRes.status).toBe(201);
    expect(fifoPayRes.body.data.debtPayment.allocations).toEqual([
      expect.objectContaining({ saleId: sale1.id, allocatedAmount: '15000.00' }),
    ]);

    // Targeted repayment of 10,000 allocated strictly to Invoice 2
    const targetPayRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ amount: '10000.00', method: 'transfer', saleIds: [sale2.id] });
    expect(targetPayRes.status).toBe(201);
    expect(targetPayRes.body.data.debtPayment.allocations).toEqual([
      expect.objectContaining({ saleId: sale2.id, allocatedAmount: '10000.00' }),
    ]);

    const detail = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    const openById = new Map<string, { creditRemaining: string }>(
      detail.body.data.openCreditSales.map((s: { id: string; creditRemaining: string }) => [s.id, s]),
    );
    expect(openById.get(sale1.id)?.creditRemaining).toBe('15000.00');
    expect(openById.get(sale2.id)?.creditRemaining).toBe('10000.00');
    expect(detail.body.data.customer.outstandingBalance).toBe('25000.00');
    expect(detail.body.data.reconciliation.isReconciled).toBe(true);
  });

  it('4. Enforces RBAC on adjustments, reversals, creditLimit/isActive edits, blocks direct outstandingBalance edits, and supports email search', async () => {
    const { app, headersFor } = createCustomersCreditHarness();
    const { customer, product } = await seedCustomerAndProduct(app, headersFor);

    // Seed a credit sale & repayment
    await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '2.000' }],
        payments: [{ method: 'credit', amount: '10000.00' }],
      });
    const payRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ amount: '4000.00', method: 'cash' });
    const paymentId = payRes.body.data.debtPayment.id as string;

    // Cashier cannot post credit adjustments (403)
    const cashierAdjRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/adjustments`)
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ adjustmentType: 'write_off', amount: '1000.00', reason: 'Unauthorized write-off' });
    expect(cashierAdjRes.status).toBe(403);

    // Cashier cannot reverse repayments (403)
    const cashierRevRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments/${paymentId}/reverse`)
      .set(headersFor('jwt-a-cashier', BIZ_A, true))
      .send({ reason: 'Unauthorized reversal' });
    expect(cashierRevRes.status).toBe(403);

    // Cashier cannot modify creditLimit or isActive (403)
    const cashierLimitRes = await request(app)
      .patch(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-cashier', BIZ_A))
      .send({ creditLimit: '250000.00' });
    expect(cashierLimitRes.status).toBe(403);

    const cashierDeactivateRes = await request(app)
      .patch(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-cashier', BIZ_A))
      .send({ isActive: false });
    expect(cashierDeactivateRes.status).toBe(403);

    // Cashier CAN edit basic contact details
    const cashierContactRes = await request(app)
      .patch(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-cashier', BIZ_A))
      .send({ phone: '08099998888', email: 'accounts@okafor-trading.ng' });
    expect(cashierContactRes.status).toBe(200);
    expect(cashierContactRes.body.data.customer.phone).toBe('08099998888');
    expect(cashierContactRes.body.data.customer.email).toBe('accounts@okafor-trading.ng');

    // Direct balance edit is strictly rejected even for Owner (400 strict schema)
    const directBalanceEdit = await request(app)
      .patch(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A))
      .send({ outstandingBalance: '0.00' });
    expect(directBalanceEdit.status).toBe(400);

    // Search by email works
    const searchRes = await request(app)
      .get('/api/v1/customers?search=accounts@okafor-trading.ng')
      .set(headersFor('jwt-a-cashier', BIZ_A));
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.customers).toHaveLength(1);
    expect(searchRes.body.data.customers[0].id).toBe(customer.id);
  });

  it('5. Logs approved payment reminders with live ledger balance & open invoices, and blocks cross-business access', async () => {
    const { app, commerceRepo, headersFor } = createCustomersCreditHarness();
    const { customer, product } = await seedCustomerAndProduct(app, headersFor);

    // Reminder blocked when customer owes NGN 0
    const zeroRemRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/reminders`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ channel: 'whatsapp' });
    expect(zeroRemRes.status).toBe(400);

    // Post NGN 20,000 credit sale
    const saleRes = await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '4.000' }],
        payments: [{ method: 'credit', amount: '20000.00' }],
      });
    const saleNumber = saleRes.body.data.sale.saleNumber as string;

    // Create approved WhatsApp reminder
    const remRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/reminders`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ channel: 'whatsapp', dueNote: 'Friendly month-end follow up' });
    expect(remRes.status).toBe(201);
    const reminder = remRes.body.data.reminder;
    expect(reminder.outstandingSnapshot).toBe('20000.00');
    expect(reminder.openInvoiceCount).toBe(1);
    expect(reminder.messageText).toContain(saleNumber);
    expect(reminder.messageText).toContain('20000.00');

    // Verify reminder list and audit/notification trail
    const listRemRes = await request(app)
      .get(`/api/v1/customers/${customer.id}/reminders`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(listRemRes.status).toBe(200);
    expect(listRemRes.body.data.reminders).toHaveLength(1);

    const snapshot = commerceRepo.exportSerializedState();
    expect(
      snapshot.auditLogs.some(
        (a) => a.action === 'customer_reminder.created' && a.entityId === reminder.id,
      ),
    ).toBe(true);

    const notifRes = await request(app)
      .get('/api/v1/notifications')
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(notifRes.status).toBe(200);
    expect(
      notifRes.body.data.notifications.some(
        (n: { category: string; title: string }) =>
          n.category === 'system' && n.title.includes(customer.fullName),
      ),
    ).toBe(true);

    // Cross-business isolation: Tenant B owner cannot read, edit, collect, adjust, or remind Tenant A's customer
    const crossGet = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-b-owner', BIZ_B));
    expect(crossGet.status).toBe(404);

    const crossStmt = await request(app)
      .get(`/api/v1/customers/${customer.id}/statement`)
      .set(headersFor('jwt-b-owner', BIZ_B));
    expect(crossStmt.status).toBe(404);

    const crossPay = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({ amount: '5000.00', method: 'cash' });
    expect(crossPay.status).toBe(404);

    const crossAdj = await request(app)
      .post(`/api/v1/customers/${customer.id}/adjustments`)
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({ adjustmentType: 'credit_note', amount: '5000.00', reason: 'Cross tenant attack' });
    expect(crossAdj.status).toBe(404);

    const crossRem = await request(app)
      .post(`/api/v1/customers/${customer.id}/reminders`)
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({ channel: 'sms' });
    expect(crossRem.status).toBe(404);

    // Tenant B owner spoofing X-Business-ID: BIZ_A is rejected at tenant guard (403)
    const spoofTenant = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-b-owner', BIZ_A));
    expect(spoofTenant.status).toBe(403);

    // Cross-business PATCH and reminders GET are also blocked (404)
    const crossPatch = await request(app)
      .patch(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-b-owner', BIZ_B))
      .send({ phone: '08000000000' });
    expect(crossPatch.status).toBe(404);

    const crossListRem = await request(app)
      .get(`/api/v1/customers/${customer.id}/reminders`)
      .set(headersFor('jwt-b-owner', BIZ_B));
    expect(crossListRem.status).toBe(404);
  });

  it('6. Supports YYYY-MM-DD statement date filters, rejects invalid ranges, and guards reversals when allocated sales are voided', async () => {
    const { app, headersFor } = createCustomersCreditHarness();
    const { customer, product } = await seedCustomerAndProduct(app, headersFor);

    // Post NGN 20,000 credit sale & NGN 5,000 repayment
    const saleRes = await request(app)
      .post('/api/v1/sales')
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({
        customerId: customer.id,
        items: [{ productId: product.id, quantity: '4.000' }],
        payments: [{ method: 'credit', amount: '20000.00' }],
      });
    expect(saleRes.status).toBe(201);
    const sale = saleRes.body.data.sale;

    const payRes = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ amount: '5000.00', method: 'cash', referenceNote: 'PART-5K' });
    expect(payRes.status).toBe(201);
    const payment = payRes.body.data.debtPayment;

    // Statement accepts YYYY-MM-DD date filters
    const todayDate = new Date().toISOString().slice(0, 10);
    const stmtDateRes = await request(app)
      .get(`/api/v1/customers/${customer.id}/statement?from=${todayDate}&to=${todayDate}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(stmtDateRes.status).toBe(200);
    expect(stmtDateRes.body.data.statement.closingBalance).toBe('15000.00');
    expect(stmtDateRes.body.data.statement.reconciliation.isReconciled).toBe(true);

    // Invalid date range (from > to) is rejected (400)
    const badRangeRes = await request(app)
      .get(`/api/v1/customers/${customer.id}/statement?from=2027-02-10&to=2027-02-01`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(badRangeRes.status).toBe(400);

    // Cross-business reversal attempts are blocked (404)
    const crossRevPay = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments/${payment.id}/reverse`)
      .set(headersFor('jwt-b-owner', BIZ_B, true))
      .send({ reason: 'Cross tenant reversal attempt' });
    expect(crossRevPay.status).toBe(404);

    // Void the credit sale -> remaining debt drops to 0.00 cleanly
    const voidRes = await request(app)
      .post(`/api/v1/sales/${sale.id}/void`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ reason: 'Customer cancelled entire order', disposition: 'restock', refundMethod: 'cash' });
    expect(voidRes.status).toBe(200);

    // Reversing a repayment allocated to a voided sale must be blocked (409) so ledger never drifts
    const revAfterVoid = await request(app)
      .post(`/api/v1/customers/${customer.id}/debt-payments/${payment.id}/reverse`)
      .set(headersFor('jwt-a-owner', BIZ_A, true))
      .send({ reason: 'Should fail on voided sale' });
    expect(revAfterVoid.status).toBe(409);

    const detailAfterVoid = await request(app)
      .get(`/api/v1/customers/${customer.id}`)
      .set(headersFor('jwt-a-owner', BIZ_A));
    expect(detailAfterVoid.body.data.customer.outstandingBalance).toBe('0.00');
    expect(detailAfterVoid.body.data.reconciliation.isReconciled).toBe(true);
  });
});
