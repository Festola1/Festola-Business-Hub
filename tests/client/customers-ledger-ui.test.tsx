import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/ToastProvider';
import { AuthContext, type AuthContextValue } from '../../src/contexts/AuthContext';
import CustomersPage from '../../src/pages/app/CustomersPage';
import DebtsPage from '../../src/pages/app/DebtsPage';

const BIZ_ID = '11111111-1111-4111-8111-111111111111';
const CUST_ID = '22222222-2222-4222-8222-222222222222';
const SALE_ID = '33333333-3333-4333-8333-333333333333';

function buildAuth(role: 'owner' | 'manager' | 'cashier' = 'owner'): AuthContextValue {
  return {
    supabaseConfigured: true,
    isLoading: false,
    session: null,
    accessToken: 'jwt-token',
    profile: {
      id: 'user-1',
      email: `${role}@festola.ng`,
      fullName: `Adaeze (${role})`,
      phone: null,
      acceptedTermsAt: '2026-01-01T00:00:00Z',
    },
    memberships: [],
    activeMembership: {
      businessId: BIZ_ID,
      businessName: 'Adaeze Supermarket',
      userId: 'user-1',
      role,
      membershipStatus: 'active',
      subscriptionStatus: 'active',
      limits: {
        planId: 'plan-growth',
        planCode: 'growth',
        displayName: 'Growth',
        maxStaff: 10,
        maxProducts: 1000,
        maxOfflineDevices: 5,
      },
      defaultLocationId: 'loc-1',
    },
    tenantEpoch: 0,
    emailNotVerified: false,
    authError: null,
    selectBusiness: vi.fn(() => true),
    refreshAccount: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
  };
}

function renderCustomersPage(role: 'owner' | 'manager' | 'cashier' = 'owner') {
  return render(
    <MemoryRouter initialEntries={['/app/customers']}>
      <AuthContext.Provider value={buildAuth(role)}>
        <ToastProvider>
          <CustomersPage />
        </ToastProvider>
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

function renderDebtsPage(role: 'owner' | 'manager' | 'cashier' = 'owner') {
  return render(
    <MemoryRouter initialEntries={['/app/debts']}>
      <AuthContext.Provider value={buildAuth(role)}>
        <ToastProvider>
          <DebtsPage />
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

const sampleCustomer = {
  id: CUST_ID,
  businessId: BIZ_ID,
  fullName: 'Chidi Okafor Trading',
  phone: '08035550199',
  email: 'chidi@okafor-trading.ng',
  address: '14 Idumota Lane, Lagos',
  creditLimit: '100000.00',
  outstandingBalance: '20000.00',
  isActive: true,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-20T00:00:00Z',
};

const sampleReconciliation = {
  totalCreditSales: '50000.00',
  totalReturnDebtReductions: '0.00',
  totalPostedRepayments: '30000.00',
  totalApprovedCredits: '0.00',
  computedLedgerBalance: '20000.00',
  recordedCustomerBalance: '20000.00',
  sumOpenInvoices: '20000.00',
  isReconciled: true,
};

const sampleDetail = {
  customer: sampleCustomer,
  openCreditSales: [
    {
      id: SALE_ID,
      saleNumber: 'SL-2026-0001',
      totalAmount: '50000.00',
      creditAmount: '50000.00',
      amountPaid: '30000.00',
      creditRemaining: '20000.00',
      paymentStatus: 'partial',
      status: 'completed',
      soldAt: '2026-11-10T09:00:00Z',
    },
  ],
  purchaseHistory: [
    {
      id: SALE_ID,
      saleNumber: 'SL-2026-0001',
      totalAmount: '50000.00',
      creditAmount: '50000.00',
      amountPaid: '30000.00',
      creditRemaining: '20000.00',
      paymentStatus: 'partial',
      status: 'completed',
      soldAt: '2026-11-10T09:00:00Z',
    },
  ],
  debtPayments: [
    {
      id: 'dp-2',
      customerId: CUST_ID,
      amount: '10000.00',
      method: 'cash',
      referenceNote: 'CASH-002',
      status: 'posted',
      reversalReason: null,
      paidAt: '2026-11-15T10:00:00Z',
      allocations: [
        { saleId: SALE_ID, saleNumber: 'SL-2026-0001', allocatedAmount: '10000.00' },
      ],
    },
    {
      id: 'dp-1',
      customerId: CUST_ID,
      amount: '20000.00',
      method: 'transfer',
      referenceNote: 'NIP-001',
      status: 'posted',
      reversalReason: null,
      paidAt: '2026-11-12T10:00:00Z',
      allocations: [
        { saleId: SALE_ID, saleNumber: 'SL-2026-0001', allocatedAmount: '20000.00' },
      ],
    },
  ],
  debtAdjustments: [],
  reminders: [],
  reconciliation: sampleReconciliation,
};

const sampleStatement = {
  businessName: 'Adaeze Supermarket',
  currencyCode: 'NGN',
  customer: sampleCustomer,
  from: null,
  to: null,
  generatedAt: '2026-11-20T12:00:00Z',
  openingBalance: '0.00',
  totalDebitsInPeriod: '50000.00',
  totalCreditsInPeriod: '30000.00',
  closingBalance: '20000.00',
  reconciliation: sampleReconciliation,
  openCreditSales: [
    {
      saleId: SALE_ID,
      saleNumber: 'SL-2026-0001',
      soldAt: '2026-11-10T09:00:00Z',
      totalAmount: '50000.00',
      creditAmount: '50000.00',
      creditRemaining: '20000.00',
      paymentStatus: 'partial',
    },
  ],
  entries: [
    {
      id: 'sale-1',
      occurredAt: '2026-11-10T09:00:00Z',
      entryType: 'credit_sale',
      referenceNumber: 'SL-2026-0001',
      description: 'Credit sale (SL-2026-0001)',
      debit: '50000.00',
      credit: '0.00',
      runningBalance: '50000.00',
      affectsDebt: true,
      allocations: [],
    },
    {
      id: 'pay-1',
      occurredAt: '2026-11-12T10:00:00Z',
      entryType: 'debt_payment',
      referenceNumber: 'NIP-001',
      description: 'Debt repayment (transfer)',
      debit: '0.00',
      credit: '20000.00',
      runningBalance: '30000.00',
      affectsDebt: true,
      allocations: [{ saleId: SALE_ID, saleNumber: 'SL-2026-0001', allocatedAmount: '20000.00' }],
    },
    {
      id: 'pay-2',
      occurredAt: '2026-11-15T10:00:00Z',
      entryType: 'debt_payment',
      referenceNumber: 'CASH-002',
      description: 'Debt repayment (cash)',
      debit: '0.00',
      credit: '10000.00',
      runningBalance: '20000.00',
      affectsDebt: true,
      allocations: [{ saleId: SALE_ID, saleNumber: 'SL-2026-0001', allocatedAmount: '10000.00' }],
    },
  ],
};

describe('CustomersPage Ledger, Statement, Adjustments & Reminders UI', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('allows Owner to inspect reconciled statement, post an approved credit adjustment, and log a payment reminder', async () => {
    let adjustmentPosted = false;
    let reminderPosted = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/customers?') && method === 'GET') {
        return jsonResponse({ customers: [sampleCustomer] });
      }
      if (url.endsWith(`/customers/${CUST_ID}`) && method === 'GET') {
        return jsonResponse(sampleDetail);
      }
      if (url.includes(`/customers/${CUST_ID}/statement`) && method === 'GET') {
        return jsonResponse({ statement: sampleStatement });
      }
      if (url.endsWith(`/customers/${CUST_ID}/adjustments`) && method === 'POST') {
        adjustmentPosted = true;
        return jsonResponse(
          {
            adjustment: {
              id: 'adj-1',
              customerId: CUST_ID,
              adjustmentType: 'credit_note',
              amount: '5000.00',
              reason: 'Approved discount credit',
              referenceNote: 'CN-01',
              status: 'posted',
              reversalReason: null,
              appliedAt: '2026-11-20T12:10:00Z',
              allocations: [
                { saleId: SALE_ID, saleNumber: 'SL-2026-0001', allocatedAmount: '5000.00' },
              ],
            },
          },
          201,
        );
      }
      if (url.endsWith(`/customers/${CUST_ID}/reminders`) && method === 'POST') {
        reminderPosted = true;
        return jsonResponse(
          {
            reminder: {
              id: 'rem-1',
              customerId: CUST_ID,
              channel: 'whatsapp',
              recipientContact: '08035550199',
              outstandingSnapshot: '20000.00',
              openInvoiceCount: 1,
              messageText:
                'Hello Chidi Okafor Trading, friendly reminder from Adaeze Supermarket: your open balance is NGN 20000.00 [SL-2026-0001].',
              dueNote: null,
              sentBy: 'user-1',
              sentAt: '2026-11-20T12:15:00Z',
            },
          },
          201,
        );
      }
      return jsonResponse({});
    }) as typeof fetch;

    renderCustomersPage('owner');
    expect(await screen.findByText('Chidi Okafor Trading')).toBeInTheDocument();

    // Open Ledger modal -> Statement tab
    fireEvent.click(screen.getByRole('button', { name: /Ledger/i }));
    expect(await screen.findByText(/Reconciled to posted ledger/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /^Statement$/i }));
    expect(await screen.findByText(/Credit sale \(SL-2026-0001\)/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Print Statement/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Statement/i })).toBeInTheDocument();

    // Post approved credit note from Ledger action bar
    fireEvent.click(screen.getByRole('button', { name: /Credit \/ Adjustment/i }));
    fireEvent.change(screen.getByLabelText(/Credit amount/i), { target: { value: '5000' } });
    fireEvent.change(screen.getByLabelText(/Approval reason/i), {
      target: { value: 'Approved discount credit' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Post approved credit$/i }));

    await waitFor(() => {
      expect(adjustmentPosted).toBe(true);
    });

    // Log a payment reminder
    fireEvent.click(screen.getByRole('button', { name: /^Remind$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Log & generate reminder/i }));

    await waitFor(() => {
      expect(reminderPosted).toBe(true);
    });
    expect(await screen.findByRole('button', { name: /Copy Message/i })).toBeInTheDocument();
  });

  it('hides credit limit editing and credit adjustment actions from Cashier role', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/customers?') && method === 'GET') {
        return jsonResponse({ customers: [sampleCustomer] });
      }
      if (url.endsWith(`/customers/${CUST_ID}`) && method === 'GET') {
        return jsonResponse(sampleDetail);
      }
      if (url.includes(`/customers/${CUST_ID}/statement`) && method === 'GET') {
        return jsonResponse({ statement: sampleStatement });
      }
      return jsonResponse({});
    }) as typeof fetch;

    renderCustomersPage('cashier');
    expect(await screen.findByText('Chidi Okafor Trading')).toBeInTheDocument();

    // Edit modal must hide Credit limit & status controls for Cashier
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
    expect(screen.getByLabelText(/Full name/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Credit limit/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    // Ledger modal must hide Credit / Adjustment button for Cashier
    fireEvent.click(screen.getByRole('button', { name: /Ledger/i }));
    expect(await screen.findByText(/Reconciled to posted ledger/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Credit \/ Adjustment/i })).not.toBeInTheDocument();
  });
});

describe('DebtsPage Unified Repayment, Allocation, Statement & Audited Reminder UI', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('supports manual invoice allocation with pinned Idempotency-Key, server-persisted reminders, and statement view', async () => {
    let postedPaymentBody: Record<string, unknown> | null = null;
    let postedIdempotencyKey: string | null = null;
    let reminderPosted = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/customers?') && method === 'GET') {
        return jsonResponse({ customers: [sampleCustomer] });
      }
      if (url.includes('/reports/debtors-aging') && method === 'GET') {
        return jsonResponse({
          aging: {
            totalOutstanding: '20000.00',
            buckets: {
              days0to30: '20000.00',
              days31to60: '0.00',
              days61to90: '0.00',
              days90Plus: '0.00',
            },
            debtors: [],
          },
        });
      }
      if (url.endsWith(`/customers/${CUST_ID}`) && method === 'GET') {
        return jsonResponse(sampleDetail);
      }
      if (url.includes(`/customers/${CUST_ID}/statement`) && method === 'GET') {
        return jsonResponse({ statement: sampleStatement });
      }
      if (url.endsWith(`/customers/${CUST_ID}/debt-payments`) && method === 'POST') {
        postedPaymentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const headers = new Headers(init?.headers);
        postedIdempotencyKey = headers.get('Idempotency-Key');
        return jsonResponse(
          {
            debtPayment: {
              id: 'dp-99',
              customerId: CUST_ID,
              amount: '10000.00',
              method: 'cash',
              referenceNote: 'MANUAL-ALLOC',
              status: 'posted',
              reversalReason: null,
              paidAt: '2026-11-21T10:00:00Z',
              allocations: [
                { saleId: SALE_ID, saleNumber: 'SL-2026-0001', allocatedAmount: '10000.00' },
              ],
              receipt: {
                id: 'rec-99',
                businessId: BIZ_ID,
                receiptNumber: 'DBT-20261121-0001',
                receiptType: 'debt_payment',
                saleId: null,
                debtPaymentId: 'dp-99',
                snapshotPayload: {},
                issuedBy: 'user-1',
                issuedAt: '2026-11-21T10:00:00Z',
              },
            },
          },
          201,
        );
      }
      if (url.endsWith(`/customers/${CUST_ID}/reminders`) && method === 'POST') {
        reminderPosted = true;
        return jsonResponse(
          {
            reminder: {
              id: 'rem-99',
              customerId: CUST_ID,
              channel: 'whatsapp',
              recipientContact: '08035550199',
              outstandingSnapshot: '20000.00',
              openInvoiceCount: 1,
              messageText:
                'Hello Chidi Okafor Trading, friendly payment reminder: NGN 20000.00 [SL-2026-0001].',
              dueNote: 'Settle by Friday',
              sentBy: 'user-1',
              sentAt: '2026-11-21T10:05:00Z',
            },
          },
          201,
        );
      }
      return jsonResponse({});
    }) as typeof fetch;

    renderDebtsPage('owner');
    expect(await screen.findByText('Chidi Okafor Trading')).toBeInTheDocument();

    // Open Record Payment modal, select specific invoice checkbox, and submit
    fireEvent.click(screen.getByRole('button', { name: /Record Payment/i }));
    const invoiceCheckbox = await screen.findByRole('checkbox');
    fireEvent.click(invoiceCheckbox);
    fireEvent.change(screen.getByLabelText(/Amount Received/i), { target: { value: '10000' } });
    fireEvent.click(screen.getByRole('button', { name: /Post Payment & Issue Receipt/i }));

    expect(await screen.findByText(/Receipt: DBT-20261121-0001/i)).toBeInTheDocument();
    expect(postedPaymentBody).toMatchObject({ amount: '10000.00', saleIds: [SALE_ID] });
    expect(postedIdempotencyKey).toBeTruthy();

    // Close receipt modal and test audited Reminder modal
    fireEvent.click(screen.getByRole('button', { name: /Close Debt Repayment Receipt/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Remind$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Log & Generate Reminder/i }));

    await waitFor(() => {
      expect(reminderPosted).toBe(true);
    });
    expect(await screen.findByRole('button', { name: /Copy Reminder Message/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));

    // Open Statement directly from Debts table
    fireEvent.click(screen.getByRole('button', { name: /^Statement$/i }));
    expect(await screen.findByText(/Credit sale \(SL-2026-0001\)/i)).toBeInTheDocument();
  });

  it('hides Credit / Adjustment and Reverse controls from Cashier in DebtsPage ledger modal', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/customers?') && method === 'GET') {
        return jsonResponse({ customers: [sampleCustomer] });
      }
      if (url.endsWith(`/customers/${CUST_ID}`) && method === 'GET') {
        return jsonResponse(sampleDetail);
      }
      return jsonResponse({});
    }) as typeof fetch;

    renderDebtsPage('cashier');
    expect(await screen.findByText('Chidi Okafor Trading')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^History$/i }));
    expect(await screen.findByText(/Reconciled to posted ledger/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Credit \/ Adjustment/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Reverse$/i })).not.toBeInTheDocument();
  });
});
