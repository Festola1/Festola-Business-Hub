import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/ToastProvider';
import { AuthContext, type AuthContextValue } from '../../src/contexts/AuthContext';
import ExpensesPage from '../../src/pages/app/ExpensesPage';
import ReportsPage from '../../src/pages/app/ReportsPage';

const BIZ_ID = '11111111-1111-4111-8111-111111111111';
const CAT_ID = '22222222-2222-4222-8222-222222222222';
const EXP_ID = '33333333-3333-4333-8333-333333333333';
const CORR_ID = '44444444-4444-4444-8444-444444444444';

function buildAuth(role: 'owner' | 'manager' = 'owner'): AuthContextValue {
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

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify({ success: true, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ExpensesPage and ReportsPage UI verification', () => {
  it('renders multi-criteria filters, submits atomic reverse-and-repost correction, and displays audit trail', async () => {
    const sampleExpense = {
      id: EXP_ID,
      categoryId: CAT_ID,
      amount: '50000.00',
      paymentMethod: 'cash' as const,
      description: 'Monthly generator diesel',
      incurredOn: '2026-11-15',
      attachmentId: null,
      attachment: null,
      status: 'posted' as const,
      reversalReason: null,
      correctedFromExpenseId: null,
      correctedByExpenseId: null,
      createdAt: '2026-11-15T10:00:00Z',
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/expense-categories')) {
        return jsonResponse({
          categories: [{ id: CAT_ID, name: 'Fuel & Power', isActive: true, createdAt: '2026-11-01T00:00:00Z' }],
        });
      }
      if (url.includes(`/expenses/${EXP_ID}/correct`) && init?.method === 'POST') {
        return jsonResponse({
          originalExpense: {
            ...sampleExpense,
            status: 'reversed',
            reversalReason: 'Corrected: Updated per station receipt',
            correctedByExpenseId: CORR_ID,
          },
          correctedExpense: {
            ...sampleExpense,
            id: CORR_ID,
            amount: '45000.00',
            correctedFromExpenseId: EXP_ID,
          },
        });
      }
      if (url.includes(`/expenses/${EXP_ID}/audit`)) {
        return jsonResponse({
          expense: sampleExpense,
          correctedFromExpense: null,
          correctedByExpense: null,
          auditLogs: [
            {
              id: 'log-1',
              businessId: BIZ_ID,
              actorUserId: 'user-1',
              actorRole: 'owner',
              action: 'expense.posted',
              entityType: 'expense',
              entityId: EXP_ID,
              metadata: { amount: '50000.00' },
              createdAt: '2026-11-15T10:00:00Z',
            },
          ],
        });
      }
      if (url.includes('/expenses')) {
        return jsonResponse({ expenses: [sampleExpense] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/app/expenses']}>
        <AuthContext.Provider value={buildAuth('owner')}>
          <ToastProvider>
            <ExpensesPage />
          </ToastProvider>
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('Monthly generator diesel')).toBeTruthy();
    });

    // Multi-criteria filters exist
    expect(screen.getByLabelText(/Search operating expenses/i)).toBeTruthy();
    expect(screen.getByLabelText(/Filter by payment method/i)).toBeTruthy();
    expect(screen.getByLabelText(/Filter expenses from date/i)).toBeTruthy();
    expect(screen.getByLabelText(/Filter expenses to date/i)).toBeTruthy();

    // Open Audit Trail modal
    fireEvent.click(screen.getByRole('button', { name: /Audit/i }));
    await waitFor(() => {
      expect(screen.getByText('Expense Audit Trail')).toBeTruthy();
      expect(screen.getByText(/Role: owner/i)).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));

    // Open Atomic Correction modal & submit
    fireEvent.click(screen.getByRole('button', { name: /Correct/i }));
    await waitFor(() => {
      expect(screen.getByText('Correct Operating Expense')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText(/Corrected amount \(NGN\)/i), {
      target: { value: '45000.00' },
    });
    fireEvent.change(screen.getByLabelText(/Audit correction reason/i), {
      target: { value: 'Updated per station receipt' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Post correction/i }));

    await waitFor(() => {
      expect(screen.getByText(/Expense corrected via atomic reverse-and-repost/i)).toBeTruthy();
    });
  });

  it('renders the Profit & Loss Statement waterfall matching the exact financial verification gate', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/reports/summary')) {
        return jsonResponse({
          summary: {
            salesCount: 2,
            grossSales: '500000.00',
            discounts: '10000.00',
            returnsAndVoids: '20000.00',
            netSales: '470000.00',
            cashCollectedOnSales: '470000.00',
            debtRepaymentsCollected: '30000.00',
            approvedCreditAdjustments: '0.00',
            creditExtended: '0.00',
            taxCollected: '0.00',
            cogs: '300000.00',
            grossProfit: '170000.00',
            operatingExpenses: '50000.00',
            otherRecognizedCosts: '0.00',
            netOperatingProfit: '120000.00',
            outstandingReceivables: '20000.00',
          },
        });
      }
      if (url.includes('/reports/sales-by-day')) {
        return jsonResponse({
          series: [{ date: '2026-11-27', salesCount: 2, grossSales: '500000.00', netSales: '470000.00' }],
        });
      }
      if (url.includes('/reports/top-products')) {
        return jsonResponse({ products: [] });
      }
      if (url.includes('/reports/inventory-valuation')) {
        return jsonResponse({
          valuation: {
            activeProductCount: 1,
            totalCostValuation: '312500.00',
            totalRetailValue: '500000.00',
            lowStockCount: 0,
            lowStockItems: [],
          },
        });
      }
      if (url.includes('/reports/debtors-aging')) {
        return jsonResponse({
          aging: {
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
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/app/reports']}>
        <AuthContext.Provider value={buildAuth('owner')}>
          <ToastProvider>
            <ReportsPage />
          </ToastProvider>
        </AuthContext.Provider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('Profit & Loss Statement')).toBeTruthy();
    });

    expect(screen.getAllByText(/₦500,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦10,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦20,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦470,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦300,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦170,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦50,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/₦120,000\.00/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Sales Tax Collected \(Tracked Separately\)/i)).toBeTruthy();
    expect(screen.getByText(/Debt Repayments Collected \(Non-Revenue\)/i)).toBeTruthy();
  });
});
