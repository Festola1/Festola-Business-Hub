import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/ToastProvider';
import { AuthContext, type AuthContextValue } from '../../src/contexts/AuthContext';
import InventoryPage from '../../src/pages/app/InventoryPage';
import ProductsPage from '../../src/pages/app/ProductsPage';

const BIZ_ID = '11111111-1111-4111-8111-111111111111';

function buildAuth(role: 'owner' | 'manager' | 'cashier' = 'owner'): AuthContextValue {
  return {
    supabaseConfigured: true,
    isLoading: false,
    session: null,
    accessToken: 'jwt-token',
    profile: {
      id: 'user-owner-1',
      email: `${role}@festola.ng`,
      fullName: `Adaeze (${role})`,
      phone: null,
      acceptedTermsAt: '2026-01-01T00:00:00Z',
    },
    memberships: [],
    activeMembership: {
      businessId: BIZ_ID,
      businessName: 'Adaeze Supermarket',
      userId: 'user-owner-1',
      role,
      membershipStatus: 'active',
      subscriptionStatus: 'active',
      limits: {
        planId: 'plan-1',
        planCode: 'trial_14d',
        displayName: '14-Day Free Trial',
        maxStaff: 5,
        maxProducts: 500,
        maxOfflineDevices: 2,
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

function renderWithProviders(ui: ReactNode, role: 'owner' | 'manager' | 'cashier' = 'owner') {
  return render(
    <MemoryRouter>
      <AuthContext.Provider value={buildAuth(role)}>
        <ToastProvider>{ui}</ToastProvider>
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

describe('Approved Catalog & Inventory UI Verification', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('ProductsPage renders approved product images, active/inactive toggle, and blocks unsafe image URLs client-side', async () => {
    let patchedBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.includes('/product-categories')) {
        return jsonResponse({
          categories: [
            {
              id: 'cat-1',
              businessId: BIZ_ID,
              name: 'Dairy',
              description: null,
              isActive: true,
              createdAt: '2026-11-01T00:00:00Z',
              updatedAt: '2026-11-01T00:00:00Z',
            },
          ],
        });
      }
      if (url.includes('/products?') && method === 'GET') {
        return jsonResponse({
          products: [
            {
              id: 'prod-1',
              businessId: BIZ_ID,
              categoryId: 'cat-1',
              sku: 'MILK-50',
              barcode: '61500050',
              name: 'Peak Milk 160g',
              unit: 'tin',
              imageUrl: 'https://cdn.festola.example/milk.jpg',
              sellingPrice: '1500.00',
              costPrice: '1000.00',
              weightedAvgCost: '1100.00',
              lastPositiveWac: '1100.00',
              onHand: '60.000',
              reorderLevel: '15.000',
              isTaxExempt: false,
              isActive: true,
              createdAt: '2026-11-01T00:00:00Z',
              updatedAt: '2026-11-01T00:00:00Z',
            },
          ],
        });
      }
      if (url.includes('/products/prod-1') && method === 'PATCH') {
        patchedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse({
          product: {
            id: 'prod-1',
            isActive: false,
          },
        });
      }
      return jsonResponse({});
    }) as typeof fetch;

    renderWithProviders(<ProductsPage />, 'owner');

    expect(await screen.findByText('Peak Milk 160g')).toBeInTheDocument();
    const img = screen.getByAltText('Peak Milk 160g') as HTMLImageElement;
    expect(img.src).toBe('https://cdn.festola.example/milk.jpg');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');

    // Toggle product inactive via action button
    fireEvent.click(screen.getByRole('button', { name: /^Deactivate$/i }));
    await waitFor(() => {
      expect(patchedBody).toEqual({ isActive: false });
    });

    // Open Add Product modal and verify unsafe javascript: URL is rejected before submit
    fireEvent.click(screen.getByRole('button', { name: /Add Product/i }));
    fireEvent.change(screen.getByLabelText(/Product name/i), {
      target: { value: 'Unsafe Image Item' },
    });
    fireEvent.change(screen.getByLabelText(/Selling price/i), { target: { value: '1200' } });
    fireEvent.change(screen.getByLabelText(/Approved image URL/i), {
      target: { value: 'javascript:alert(1)' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Create product/i }));

    expect(
      await screen.findByText(/Product image must be a valid public HTTPS URL/i),
    ).toBeInTheDocument();
  });

  it('InventoryPage displays WAC valuation, ledger reconciliation status, low-stock alerts, and submits physical stock counts', async () => {
    let submittedCountBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url.includes('/products?')) {
        return jsonResponse({
          products: [
            {
              id: 'prod-1',
              businessId: BIZ_ID,
              categoryId: null,
              sku: 'MILK-50',
              barcode: null,
              name: 'Peak Milk 160g',
              unit: 'tin',
              imageUrl: null,
              sellingPrice: '1500.00',
              costPrice: '1000.00',
              weightedAvgCost: '1100.00',
              lastPositiveWac: '1100.00',
              onHand: '60.000',
              reorderLevel: '15.000',
              isTaxExempt: false,
              isActive: true,
              createdAt: '2026-11-01T00:00:00Z',
              updatedAt: '2026-11-01T00:00:00Z',
            },
            {
              id: 'prod-2',
              businessId: BIZ_ID,
              categoryId: null,
              sku: 'RICE-10',
              barcode: null,
              name: 'Stallion Rice 10kg',
              unit: 'bag',
              imageUrl: null,
              sellingPrice: '18000.00',
              costPrice: '15000.00',
              weightedAvgCost: '15000.00',
              lastPositiveWac: '15000.00',
              onHand: '3.000',
              reorderLevel: '10.000',
              isTaxExempt: false,
              isActive: true,
              createdAt: '2026-11-01T00:00:00Z',
              updatedAt: '2026-11-01T00:00:00Z',
            },
          ],
        });
      }
      if (url.includes('/inventory/reconciliation')) {
        return jsonResponse({
          reconciliation: {
            reconciled: true,
            checkedAt: '2026-11-27T10:00:00Z',
            totalProducts: 2,
            activeProducts: 2,
            reconciledProducts: 2,
            discrepancyCount: 0,
            lowStockCount: 1,
            totalValuation: '111000.00',
            items: [
              {
                productId: 'prod-1',
                name: 'Peak Milk 160g',
                sku: 'MILK-50',
                unit: 'tin',
                isActive: true,
                onHand: '60.000',
                ledgerSum: '60.000',
                discrepancy: '0.000',
                isReconciled: true,
                reorderLevel: '15.000',
                isLowStock: false,
                weightedAvgCost: '1100.00',
                valuationValue: '66000.00',
              },
              {
                productId: 'prod-2',
                name: 'Stallion Rice 10kg',
                sku: 'RICE-10',
                unit: 'bag',
                isActive: true,
                onHand: '3.000',
                ledgerSum: '3.000',
                discrepancy: '0.000',
                isReconciled: true,
                reorderLevel: '10.000',
                isLowStock: true,
                weightedAvgCost: '15000.00',
                valuationValue: '45000.00',
              },
            ],
          },
        });
      }
      if (url.includes('/inventory/movements')) {
        return jsonResponse({
          movements: [
            {
              id: 'mov-1',
              businessId: BIZ_ID,
              locationId: 'loc-1',
              productId: 'prod-1',
              movementType: 'opening_stock',
              quantityDelta: '50.000',
              balanceAfter: '50.000',
              unitCostSnapshot: '1000.00',
              referenceType: 'product',
              referenceId: 'prod-1',
              reason: 'Opening stock balance',
              createdBy: 'user-owner-1',
              createdAt: '2026-11-27T09:00:00Z',
            },
          ],
        });
      }
      if (url.includes('/restocks')) {
        return jsonResponse({ restocks: [] });
      }
      if (url.endsWith('/inventory/stock-counts') && method === 'POST') {
        submittedCountBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse(
          {
            stockCount: {
              countId: 'cnt-1',
              reason: 'End of week count',
              countedBy: 'user-owner-1',
              countedAt: '2026-11-27T11:00:00Z',
              totalItemsCounted: 1,
              adjustedItemCount: 1,
              netVarianceValue: '-2200.00',
              items: [],
            },
          },
          201,
        );
      }
      return jsonResponse({});
    }) as typeof fetch;

    renderWithProviders(<InventoryPage />, 'owner');

    // KPI summary cards show valuation and reconciled status
    expect(await screen.findByText(/2\/2 balances match ledger/i)).toBeInTheDocument();
    expect(screen.getByText(/Opening stock balance/i)).toBeInTheDocument();

    // Switch to Balances & Valuation tab
    fireEvent.click(screen.getByRole('tab', { name: /Balances & Valuation/i }));
    expect(await screen.findByText(/SKU MILK-50/i)).toBeInTheDocument();
    expect(screen.getAllByText('Reconciled').length).toBeGreaterThan(0);

    // Switch to Low-Stock Alerts tab -> shows only Stallion Rice 10kg
    fireEvent.click(screen.getByRole('tab', { name: /Low-Stock Alerts/i }));
    expect(await screen.findByText('Stallion Rice 10kg')).toBeInTheDocument();
    expect(screen.queryByText('Peak Milk 160g')).not.toBeInTheDocument();

    // Open Stock Count modal, enter 58 for Peak Milk (system 60 -> variance -2), and submit
    fireEvent.click(screen.getByRole('button', { name: /^Stock Count$/i }));
    fireEvent.change(screen.getByLabelText(/Audit reason/i), {
      target: { value: 'End of week count' },
    });
    fireEvent.change(screen.getByLabelText(/Counted quantity line 1/i), {
      target: { value: '58' },
    });
    expect(screen.getByText('-2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Reconcile count/i }));

    await waitFor(() => {
      expect(submittedCountBody).toEqual({
        reason: 'End of week count',
        items: [{ productId: 'prod-1', countedQuantity: '58.000' }],
      });
    });
    expect(
      await screen.findByText(/Stock count reconciled \(1 counted, 1 adjusted\)/i),
    ).toBeInTheDocument();
  });
});
