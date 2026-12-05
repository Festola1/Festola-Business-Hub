import { AlertTriangle, CheckCircle2, ClipboardCheck, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { CloudOnlyNotice } from '../../components/pwa/CloudOnlyNotice';
import { Button } from '../../components/ui/Button';
import {
  AlertBanner,
  Card,
  EmptyState,
  ErrorState,
  LoadingSkeleton,
  PageHeader,
} from '../../components/ui/Feedback';
import { FormField, Input, Select } from '../../components/ui/FormControls';
import { Modal } from '../../components/ui/Modal';
import { useToast } from '../../components/ui/ToastProvider';
import { useAuth } from '../../contexts/AuthContext';
import { useOfflineSync } from '../../contexts/OfflineSyncContext';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import {
  createRestockBatch,
  createStockAdjustment,
  createStockCount,
  fetchInventoryReconciliation,
  fetchProducts,
  fetchRestocks,
  fetchStockMovements,
  type InventoryReconciliationReport,
  type ProductItem,
  type RestockBatch,
  type StockMovementItem,
  type StockMovementType,
} from '../../lib/commerce-api';
import { getFriendlyApiError } from '../../lib/error-messages';
import { formatDateTime, formatMoney, formatQty } from '../../lib/format';
import {
  applyLocalCatalogStockDelta,
  enqueueDexieOperation,
  generateOperationUuid,
  listPartitionQueueItems,
  loadPartitionCatalogCache,
  type OfflineQueueItemRecord,
} from '../../lib/offline-db';
import { getRegisteredLocalDevice, loadOfflineBootstrapCache } from '../../lib/offline-store';
import { canMembershipAccess } from '../../lib/permissions';
import { useWorkspaceEventTick } from '../../lib/workspace-events';

interface RestockDraftLine {
  productId: string;
  quantityReceived: string;
  unitCost: string;
}

interface StockCountDraftLine {
  productId: string;
  countedQuantity: string;
}

type InventoryTab = 'movements' | 'balances' | 'restocks' | 'low_stock';

/**
 * Approved Inventory Management: Balances, WAC Valuation, Movement Ledger,
 * Multi-Item Stock Receipts, Controlled Adjustments, Physical Stock Counts &
 * Ledger Reconciliation, and Low-Stock Alerts.
 */
export default function InventoryPage() {
  const { accessToken, profile, activeMembership } = useAuth();
  const isOnline = useOnlineStatus();
  const { activeDevice, grantStatus, refreshLocalState } = useOfflineSync();
  const { pushToast } = useToast();

  const canMutateInventory = canMembershipAccess(activeMembership, 'inventory.receive_and_adjust');
  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  const workspaceTick = useWorkspaceEventTick(activeMembership?.businessId, ['inventory', 'sales']);

  const [tab, setTab] = useState<InventoryTab>('movements');
  const [movementFilter, setMovementFilter] = useState<StockMovementType | ''>('');
  const [movementProductFilter, setMovementProductFilter] = useState('');
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [movements, setMovements] = useState<StockMovementItem[]>([]);
  const [offlineQueuedMovements, setOfflineQueuedMovements] = useState<OfflineQueueItemRecord[]>([]);
  const [restocks, setRestocks] = useState<RestockBatch[]>([]);
  const [reconciliation, setReconciliation] = useState<InventoryReconciliationReport | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Restock modal state
  const [restockOpen, setRestockOpen] = useState(false);
  const [supplierNote, setSupplierNote] = useState('');
  const [restockNotes, setRestockNotes] = useState('');
  const [lines, setLines] = useState<RestockDraftLine[]>([
    { productId: '', quantityReceived: '1', unitCost: '' },
  ]);
  const [restockError, setRestockError] = useState<string | null>(null);
  const [savingRestock, setSavingRestock] = useState(false);

  // Adjustment modal state
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjProductId, setAdjProductId] = useState('');
  const [adjDirection, setAdjDirection] = useState<'in' | 'out'>('out');
  const [adjQty, setAdjQty] = useState('1');
  const [adjReason, setAdjReason] = useState('');
  const [adjError, setAdjError] = useState<string | null>(null);
  const [savingAdj, setSavingAdj] = useState(false);

  // Physical Stock Count & Reconciliation modal state
  const [countOpen, setCountOpen] = useState(false);
  const [countReason, setCountReason] = useState('');
  const [countLines, setCountLines] = useState<StockCountDraftLine[]>([
    { productId: '', countedQuantity: '' },
  ]);
  const [countError, setCountError] = useState<string | null>(null);
  const [savingCount, setSavingCount] = useState(false);

  const productById = useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    [products],
  );

  const productNameById = useMemo(
    () => new Map(products.map((p) => [p.id, `${p.name} (${p.unit})`])),
    [products],
  );

  const lowStockProducts = useMemo(
    () => products.filter((p) => p.isActive && Number(p.onHand) <= Number(p.reorderLevel)),
    [products],
  );

  useEffect(() => {
    if (!activeMembership) {
      return;
    }
    let cancelled = false;
    const userId = profile?.id ?? activeMembership.userId;
    const deviceId =
      activeDevice?.deviceId ?? getRegisteredLocalDevice(activeMembership.businessId)?.deviceId;

    const loadOfflineInventory = async () => {
      if (deviceId) {
        const [dexieCache, queueItems] = await Promise.all([
          loadPartitionCatalogCache(activeMembership.businessId, userId, deviceId),
          listPartitionQueueItems(activeMembership.businessId, userId, deviceId, 'all'),
        ]);
        if (!cancelled) {
          setProducts(
            dexieCache?.products ??
              loadOfflineBootstrapCache(activeMembership.businessId)?.products ??
              [],
          );
          setOfflineQueuedMovements(
            queueItems.filter(
              (q) => q.operationType === 'offline_stock_movement' && q.status !== 'synced',
            ),
          );
          setErrorMessage(null);
          setLoading(false);
          setVerifying(false);
        }
        return;
      }
      const fallback = loadOfflineBootstrapCache(activeMembership.businessId);
      if (!cancelled) {
        setProducts(fallback?.products ?? []);
        setOfflineQueuedMovements([]);
        setErrorMessage(null);
        setLoading(false);
        setVerifying(false);
      }
    };

    if (!isOnline || !accessToken) {
      void loadOfflineInventory();
      return () => {
        cancelled = true;
      };
    }

    if (deviceId) {
      void listPartitionQueueItems(activeMembership.businessId, userId, deviceId, 'all').then(
        (items) => {
          if (!cancelled) {
            setOfflineQueuedMovements(
              items.filter(
                (q) => q.operationType === 'offline_stock_movement' && q.status !== 'synced',
              ),
            );
          }
        },
      );
    }

    void Promise.all([
      fetchProducts(accessToken, activeMembership.businessId, { limit: 200 }),
      fetchStockMovements(accessToken, activeMembership.businessId, {
        movementType: movementFilter || undefined,
        productId: movementProductFilter || undefined,
        limit: 80,
      }),
      fetchRestocks(accessToken, activeMembership.businessId, 30),
      fetchInventoryReconciliation(accessToken, activeMembership.businessId),
    ]).then(([prodRes, movRes, restockRes, reconRes]) => {
      if (cancelled) return;
      if (!movRes.success || !movRes.data) {
        setErrorMessage(getFriendlyApiError(movRes.error, 'Unable to load inventory ledger.'));
        setLoading(false);
        setVerifying(false);
        return;
      }
      if (prodRes.success && prodRes.data) setProducts(prodRes.data.products);
      setMovements(movRes.data.movements);
      if (restockRes.success && restockRes.data) setRestocks(restockRes.data.restocks);
      if (reconRes.success && reconRes.data?.reconciliation) {
        setReconciliation(reconRes.data.reconciliation);
      }
      setErrorMessage(null);
      setLoading(false);
      setVerifying(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    accessToken,
    profile,
    activeMembership,
    activeDevice,
    isOnline,
    movementFilter,
    movementProductFilter,
    reloadTick,
    workspaceTick,
  ]);

  const restockEstimatedTotal = lines.reduce((sum, l) => {
    const qty = Number(l.quantityReceived);
    const cost = Number(l.unitCost);
    return sum + (Number.isFinite(qty) && Number.isFinite(cost) ? qty * cost : 0);
  }, 0);

  const countSummary = useMemo(() => {
    let validCount = 0;
    let adjustedCount = 0;
    let netVarianceValue = 0;
    for (const line of countLines) {
      if (!line.productId || line.countedQuantity.trim() === '') continue;
      const product = productById.get(line.productId);
      const counted = Number(line.countedQuantity);
      if (!product || !Number.isFinite(counted) || counted < 0) continue;
      validCount += 1;
      const variance = counted - Number(product.onHand);
      if (Math.abs(variance) >= 0.0005) {
        adjustedCount += 1;
        const wac = Number(product.weightedAvgCost ?? product.costPrice ?? 0);
        netVarianceValue += variance * wac;
      }
    }
    return { validCount, adjustedCount, netVarianceValue };
  }, [countLines, productById]);

  const openRestockForProduct = (productId?: string) => {
    const target = productId ? productById.get(productId) : products[0];
    setRestockError(null);
    setLines([
      {
        productId: target?.id ?? '',
        quantityReceived: '1',
        unitCost: target?.weightedAvgCost ?? target?.costPrice ?? '',
      },
    ]);
    setRestockOpen(true);
  };

  const openAdjustmentForProduct = (productId?: string) => {
    setAdjError(null);
    setAdjProductId(productId ?? products[0]?.id ?? '');
    setAdjDirection('out');
    setAdjQty('1');
    setAdjReason('');
    setAdjustOpen(true);
  };

  const openStockCountModal = (productId?: string) => {
    const target = productId ? productById.get(productId) : products[0];
    setCountError(null);
    setCountReason('');
    setCountLines([
      {
        productId: target?.id ?? '',
        countedQuantity: target ? String(Number(target.onHand)) : '',
      },
    ]);
    setCountOpen(true);
  };

  const handleCreateRestock = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership) return;
    setRestockError(null);

    const validLines = lines.filter(
      (l) => l.productId && Number(l.quantityReceived) > 0 && Number(l.unitCost) > 0,
    );
    if (validLines.length === 0) {
      setRestockError('Add at least one product line with positive quantity and unit cost.');
      return;
    }

    setSavingRestock(true);
    const res = await createRestockBatch(accessToken, activeMembership.businessId, {
      supplierNote: supplierNote.trim() || null,
      notes: restockNotes.trim() || null,
      items: validLines.map((l) => ({
        productId: l.productId,
        quantityReceived: Number(l.quantityReceived).toFixed(3),
        unitCost: Number(l.unitCost).toFixed(2),
      })),
    });
    setSavingRestock(false);

    if (!res.success) {
      setRestockError(getFriendlyApiError(res.error, 'Unable to record restock batch.'));
      return;
    }

    setRestockOpen(false);
    setSupplierNote('');
    setRestockNotes('');
    setLines([{ productId: '', quantityReceived: '1', unitCost: '' }]);
    pushToast('Stock receipt recorded and moving WAC updated.', 'success');
    setReloadTick((n) => n + 1);
  };

  const handleCreateAdjustment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeMembership) return;
    setAdjError(null);

    if (!adjProductId) {
      setAdjError('Select a product to adjust.');
      return;
    }
    const parsedQty = Number(adjQty);
    if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
      setAdjError('Enter a valid quantity greater than 0.');
      return;
    }
    if (adjReason.trim().length < 3) {
      setAdjError('Provide a clear audit reason (at least 3 characters).');
      return;
    }

    // Durable Dexie offline stock movement queue
    if (!isOnline) {
      if (grantStatus === 'revoked') {
        setAdjError('This device has been revoked. Offline stock adjustments are blocked.');
        return;
      }
      if (grantStatus === 'expired') {
        setAdjError('Offline device authorization expired. Re-verify this device online first.');
        return;
      }
      const localDevice =
        activeDevice ?? getRegisteredLocalDevice(activeMembership.businessId);
      if (!localDevice) {
        setAdjError(
          'Link this browser to a registered offline device while online before recording offline stock movements.',
        );
        return;
      }

      setSavingAdj(true);
      const nowIso = new Date().toISOString();
      const opUuid = generateOperationUuid();
      const idempotencyKey = generateOperationUuid();
      const userId = profile?.id ?? activeMembership.userId;
      const targetProd = productById.get(adjProductId);

      await enqueueDexieOperation({
        businessId: activeMembership.businessId,
        userId,
        deviceId: localDevice.deviceId,
        operationType: 'offline_stock_movement',
        clientOperationUuid: opUuid,
        idempotencyKey,
        occurredAt: nowIso,
        summaryTitle: `Offline Stock ${adjDirection === 'in' ? '+' : '-'}${formatQty(parsedQty)} · ${targetProd?.name ?? 'Product'}`,
        summaryDetail: adjReason.trim(),
        amount: null,
        payload: {
          clientOperationUuid: opUuid,
          idempotencyKey,
          operationType: 'offline_stock_movement',
          occurredAt: nowIso,
          payload: {
            productId: adjProductId,
            direction: adjDirection,
            quantity: parsedQty.toFixed(3),
            reason: adjReason.trim(),
          },
        },
      });
      await applyLocalCatalogStockDelta(activeMembership.businessId, userId, localDevice.deviceId, [
        { productId: adjProductId, quantityDelta: adjDirection === 'in' ? parsedQty : -parsedQty },
      ]);
      setSavingAdj(false);
      void refreshLocalState();
      setAdjustOpen(false);
      setAdjReason('');
      setAdjQty('1');
      pushToast('Offline stock movement saved to IndexedDB. Pending sync.', 'info');
      setReloadTick((n) => n + 1);
      return;
    }

    if (!accessToken) return;

    setSavingAdj(true);
    const res = await createStockAdjustment(accessToken, activeMembership.businessId, {
      productId: adjProductId,
      direction: adjDirection,
      quantity: parsedQty.toFixed(3),
      reason: adjReason.trim(),
    });
    setSavingAdj(false);

    if (!res.success) {
      setAdjError(getFriendlyApiError(res.error, 'Unable to post stock adjustment.'));
      return;
    }

    setAdjustOpen(false);
    setAdjReason('');
    setAdjQty('1');
    pushToast('Audited stock adjustment recorded.', 'success');
    setReloadTick((n) => n + 1);
  };

  const handleCreateStockCount = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership) return;
    setCountError(null);

    if (countReason.trim().length < 3) {
      setCountError('Provide a clear stock count reason (at least 3 characters).');
      return;
    }

    const validLines = countLines.filter(
      (l) =>
        l.productId &&
        l.countedQuantity.trim() !== '' &&
        Number.isFinite(Number(l.countedQuantity)) &&
        Number(l.countedQuantity) >= 0,
    );
    if (validLines.length === 0) {
      setCountError('Enter at least one product with a valid non-negative physical count.');
      return;
    }

    const uniqueIds = new Set(validLines.map((l) => l.productId));
    if (uniqueIds.size !== validLines.length) {
      setCountError('Each product can only appear once per stock count session.');
      return;
    }

    setSavingCount(true);
    const res = await createStockCount(accessToken, activeMembership.businessId, {
      reason: countReason.trim(),
      items: validLines.map((l) => ({
        productId: l.productId,
        countedQuantity: Number(l.countedQuantity).toFixed(3),
      })),
    });
    setSavingCount(false);

    if (!res.success || !res.data) {
      setCountError(getFriendlyApiError(res.error, 'Unable to post stock count reconciliation.'));
      return;
    }

    const result = res.data.stockCount;
    setCountOpen(false);
    setCountReason('');
    setCountLines([{ productId: '', countedQuantity: '' }]);
    pushToast(
      `Stock count reconciled (${result.totalItemsCounted} counted, ${result.adjustedItemCount} adjusted).`,
      'success',
    );
    setReloadTick((n) => n + 1);
  };

  const totalValuationDisplay = useMemo(() => {
    if (reconciliation) return reconciliation.totalValuation;
    const sum = products.reduce((acc, p) => {
      const qty = Math.max(Number(p.onHand), 0);
      const wac = Number(p.weightedAvgCost ?? p.costPrice ?? 0);
      return acc + qty * wac;
    }, 0);
    return sum.toFixed(2);
  }, [reconciliation, products]);

  const activeCount = reconciliation?.activeProducts ?? products.filter((p) => p.isActive).length;
  const lowStockCount = reconciliation?.lowStockCount ?? lowStockProducts.length;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={activeMembership?.businessName}
        title="Inventory & Valuation"
        description="Track live balances, moving WAC valuation, movement ledger, approved stock receipts, controlled adjustments, and stock count reconciliation."
        actions={
          canMutateInventory ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={isReadOnly || !isOnline || products.length === 0}
                onClick={() => openStockCountModal()}
              >
                <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
                <span>Stock Count</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={
                  isReadOnly ||
                  products.length === 0 ||
                  (!isOnline && (grantStatus === 'revoked' || grantStatus === 'expired'))
                }
                onClick={() => openAdjustmentForProduct()}
              >
                {isOnline ? 'Stock Adjustment' : 'Offline Stock Movement'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={isReadOnly || !isOnline || products.length === 0}
                onClick={() => openRestockForProduct()}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Receive Restock</span>
              </Button>
            </>
          ) : undefined
        }
      />

      {!isOnline && (
        <CloudOnlyNotice
          featureName="Supplier WAC restocks & physical stock count reconciliation"
          description="You can record audited offline stock movements (adjustments in/out) against cached products. Multi-item WAC restocks and server ledger reconciliation require an internet connection."
        />
      )}

      {offlineQueuedMovements.length > 0 && (
        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#18181B]">
              Local Offline Stock Movements ({offlineQueuedMovements.length})
            </h2>
            <span className="text-xs text-[#6B7280]">Saved in IndexedDB · Replays on reconnect</span>
          </div>
          <ul className="mt-3 divide-y divide-[#E4E4E7] text-xs">
            {offlineQueuedMovements.map((item) => (
              <li key={item.clientOperationUuid} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="truncate font-medium text-[#18181B]">{item.summaryTitle}</p>
                  <p className="mt-0.5 font-mono-tabular text-[11px] text-[#6B7280]">
                    {item.summaryDetail} · {formatDateTime(item.occurredAt)} ·{' '}
                    <span className="font-semibold capitalize text-[#D97706]">{item.status}</span>
                    {item.lastErrorMessage ? ` · ${item.lastErrorMessage}` : ''}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Valuation, Low-Stock & Ledger Reconciliation Summary Strip */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Stock Valuation (WAC)</p>
          <p className="mt-1.5 font-mono-tabular text-xl font-semibold text-[#18181B]">
            {formatMoney(totalValuationDisplay)}
          </p>
          <p className="mt-1 text-xs text-[#71717A]">Moving weighted average cost</p>
        </Card>

        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Active Catalog Items</p>
          <p className="mt-1.5 font-mono-tabular text-xl font-semibold text-[#18181B]">
            {activeCount}
          </p>
          <p className="mt-1 font-mono-tabular text-xs text-[#71717A]">
            {reconciliation?.totalProducts ?? products.length} total tracked items
          </p>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[#52525B]">Low-Stock Alerts</p>
            {lowStockCount > 0 && (
              <AlertTriangle className="h-4 w-4 text-[#D97706]" aria-hidden="true" />
            )}
          </div>
          <p
            className={`mt-1.5 font-mono-tabular text-xl font-semibold ${
              lowStockCount > 0 ? 'text-[#D97706]' : 'text-[#16A34A]'
            }`}
          >
            {lowStockCount}
          </p>
          <button
            type="button"
            onClick={() => setTab('low_stock')}
            className="mt-1 text-xs font-medium text-[#991B1B] hover:underline"
          >
            {lowStockCount > 0 ? 'Review items at reorder level' : 'All items above reorder level'}
          </button>
        </Card>

        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-[#52525B]">Ledger Reconciliation</p>
            <button
              type="button"
              aria-label="Re-verify ledger reconciliation"
              onClick={() => {
                setVerifying(true);
                setReloadTick((n) => n + 1);
              }}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[#52525B] hover:bg-[#F4F5F7] hover:text-[#18181B]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${verifying ? 'animate-spin' : ''}`} />
            </button>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5">
            {reconciliation?.reconciled !== false ? (
              <>
                <CheckCircle2 className="h-4 w-4 text-[#16A34A]" aria-hidden="true" />
                <span className="text-base font-semibold text-[#16A34A]">Reconciled</span>
              </>
            ) : (
              <>
                <AlertTriangle className="h-4 w-4 text-[#DC2626]" aria-hidden="true" />
                <span className="text-base font-semibold text-[#DC2626]">
                  {reconciliation.discrepancyCount} drift
                </span>
              </>
            )}
          </div>
          <p className="mt-1 font-mono-tabular text-xs text-[#71717A]">
            {reconciliation
              ? `${reconciliation.reconciledProducts}/${reconciliation.totalProducts} balances match ledger`
              : 'Balances verified against movements'}
          </p>
        </Card>
      </div>

      {/* View Switcher & Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="Inventory views" className="inline-flex flex-wrap gap-2">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'movements'}
            onClick={() => setTab('movements')}
            className={`min-h-[40px] rounded-lg border px-4 py-2 text-xs font-medium ${
              tab === 'movements'
                ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
                : 'border-[#E4E4E7] bg-white text-[#52525B]'
            }`}
          >
            Stock Ledger
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'balances'}
            onClick={() => setTab('balances')}
            className={`min-h-[40px] rounded-lg border px-4 py-2 text-xs font-medium ${
              tab === 'balances'
                ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
                : 'border-[#E4E4E7] bg-white text-[#52525B]'
            }`}
          >
            Balances & Valuation (<span className="font-mono-tabular">{products.length}</span>)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'restocks'}
            onClick={() => setTab('restocks')}
            className={`min-h-[40px] rounded-lg border px-4 py-2 text-xs font-medium ${
              tab === 'restocks'
                ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
                : 'border-[#E4E4E7] bg-white text-[#52525B]'
            }`}
          >
            Restock Batches (<span className="font-mono-tabular">{restocks.length}</span>)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'low_stock'}
            onClick={() => setTab('low_stock')}
            className={`min-h-[40px] rounded-lg border px-4 py-2 text-xs font-medium ${
              tab === 'low_stock'
                ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
                : 'border-[#E4E4E7] bg-white text-[#52525B]'
            }`}
          >
            Low-Stock Alerts (<span className="font-mono-tabular">{lowStockCount}</span>)
          </button>
        </div>

        {tab === 'movements' && (
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <div className="w-full sm:w-48">
              <label htmlFor="mov-product-filter" className="sr-only">
                Filter by product
              </label>
              <Select
                id="mov-product-filter"
                value={movementProductFilter}
                onChange={(e) => setMovementProductFilter(e.target.value)}
              >
                <option value="">All products</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-full sm:w-48">
              <label htmlFor="mov-filter" className="sr-only">
                Filter by movement type
              </label>
              <Select
                id="mov-filter"
                value={movementFilter}
                onChange={(e) => setMovementFilter(e.target.value as StockMovementType | '')}
              >
                <option value="">All movement types</option>
                <option value="opening_stock">Opening stock</option>
                <option value="restock_in">Restock received</option>
                <option value="sale_out">Sale deduction</option>
                <option value="return_restock">Return (restocked)</option>
                <option value="return_damaged">Return (damaged)</option>
                <option value="adjustment_in">Adjustment (+)</option>
                <option value="adjustment_out">Adjustment (-)</option>
              </Select>
            </div>
          </div>
        )}
      </div>

      {loading ? (
        <LoadingSkeleton rows={5} label="Loading inventory..." />
      ) : errorMessage ? (
        <ErrorState
          message={errorMessage}
          onRetry={() => {
            setLoading(true);
            setReloadTick((n) => n + 1);
          }}
        />
      ) : tab === 'movements' ? (
        movements.length === 0 ? (
          <EmptyState
            title="No stock movements yet"
            description="Stock movements are recorded automatically when you add opening stock, receive restocks, complete sales, post adjustments, or reconcile stock counts."
          />
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7]/60 text-xs text-[#52525B]">
                  <tr>
                    <th className="px-5 py-3 font-medium">Product & Audit Trail</th>
                    <th className="px-4 py-3 font-medium">Type & Ref</th>
                    <th className="px-4 py-3 text-right font-medium">Delta</th>
                    <th className="px-4 py-3 text-right font-medium">Balance</th>
                    <th className="px-5 py-3 text-right font-medium">Unit Cost Snapshot</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {movements.map((m) => {
                    const deltaNum = Number(m.quantityDelta);
                    return (
                      <tr key={m.id} className="hover:bg-[#F4F5F7]/40">
                        <td className="px-5 py-3">
                          <p className="font-medium text-[#18181B]">
                            {productNameById.get(m.productId) ?? m.productId.slice(0, 8)}
                          </p>
                          <p className="text-xs text-[#52525B]">
                            {m.reason ? `${m.reason} · ` : ''}
                            <span className="font-mono-tabular">{formatDateTime(m.createdAt)}</span>
                            {' · '}
                            <span className="font-mono-tabular">
                              User {m.createdBy.slice(0, 8)}
                            </span>
                          </p>
                        </td>
                        <td className="px-4 py-3 text-xs text-[#52525B]">
                          <span className="capitalize text-[#18181B]">
                            {m.movementType.replaceAll('_', ' ')}
                          </span>
                          <span className="block text-[11px] text-[#71717A]">
                            {m.referenceType.replaceAll('_', ' ')}
                          </span>
                        </td>
                        <td
                          className={`px-4 py-3 text-right font-mono-tabular font-semibold ${
                            deltaNum >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
                          }`}
                        >
                          {deltaNum >= 0 ? '+' : ''}
                          {formatQty(m.quantityDelta)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono-tabular text-[#18181B]">
                          {formatQty(m.balanceAfter)}
                        </td>
                        <td className="px-5 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                          {formatMoney(m.unitCostSnapshot)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>
        )
      ) : tab === 'balances' ? (
        (reconciliation?.items.length ?? products.length) === 0 ? (
          <EmptyState
            title="No inventory items yet"
            description="Add products in the catalog to start tracking balances, valuation, and ledger reconciliation."
          />
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7]/60 text-xs text-[#52525B]">
                  <tr>
                    <th className="px-5 py-3 font-medium">Product</th>
                    <th className="px-4 py-3 text-right font-medium">On Hand</th>
                    <th className="px-4 py-3 text-right font-medium">Ledger Sum</th>
                    <th className="px-4 py-3 font-medium">Ledger Check</th>
                    <th className="px-4 py-3 text-right font-medium">Moving WAC</th>
                    <th className="px-4 py-3 text-right font-medium">Valuation</th>
                    <th className="px-5 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {(reconciliation?.items ?? []).map((item) => (
                    <tr key={item.productId} className="hover:bg-[#F4F5F7]/40">
                      <td className="px-5 py-3">
                        <p className="font-medium text-[#18181B]">{item.name}</p>
                        <p className="font-mono-tabular text-xs text-[#52525B]">
                          {item.sku ? `SKU ${item.sku}` : 'No SKU'}
                          {' · '}Reorder ≤ {formatQty(item.reorderLevel)}
                          {!item.isActive ? ' · Inactive' : ''}
                        </p>
                      </td>
                      <td
                        className={`px-4 py-3 text-right font-mono-tabular font-semibold ${
                          item.isLowStock ? 'text-[#D97706]' : 'text-[#18181B]'
                        }`}
                      >
                        {formatQty(item.onHand)} {item.unit}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                        {formatQty(item.ledgerSum)} {item.unit}
                      </td>
                      <td className="px-4 py-3 text-xs font-medium">
                        {item.isReconciled ? (
                          <span className="text-[#16A34A]">Reconciled</span>
                        ) : (
                          <span className="font-mono-tabular text-[#DC2626]">
                            Drift ({formatQty(item.discrepancy)})
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                        {formatMoney(item.weightedAvgCost)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular font-semibold text-[#18181B]">
                        {formatMoney(item.valuationValue)}
                      </td>
                      <td className="px-5 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isReadOnly}
                            onClick={() => openStockCountModal(item.productId)}
                          >
                            Count
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isReadOnly}
                            onClick={() => openAdjustmentForProduct(item.productId)}
                          >
                            Adjust
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )
      ) : tab === 'low_stock' ? (
        lowStockProducts.length === 0 ? (
          <EmptyState
            title="No low-stock alerts"
            description="Every active product is currently above its configured reorder threshold."
          />
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7]/60 text-xs text-[#52525B]">
                  <tr>
                    <th className="px-5 py-3 font-medium">Product</th>
                    <th className="px-4 py-3 text-right font-medium">On Hand</th>
                    <th className="px-4 py-3 text-right font-medium">Reorder Level</th>
                    <th className="px-4 py-3 text-right font-medium">Moving WAC</th>
                    <th className="px-5 py-3 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {lowStockProducts.map((p) => (
                    <tr key={p.id} className="hover:bg-[#F4F5F7]/40">
                      <td className="px-5 py-3">
                        <p className="font-medium text-[#18181B]">{p.name}</p>
                        <p className="font-mono-tabular text-xs text-[#52525B]">
                          {p.sku ? `SKU ${p.sku}` : 'No SKU'}
                          {p.barcode ? ` · ${p.barcode}` : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular font-semibold text-[#D97706]">
                        {formatQty(p.onHand)} {p.unit}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                        {formatQty(p.reorderLevel)} {p.unit}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                        {formatMoney(p.weightedAvgCost ?? p.costPrice ?? '0')}
                      </td>
                      <td className="px-5 py-3 text-right">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={isReadOnly}
                          onClick={() => openRestockForProduct(p.id)}
                        >
                          Receive Restock
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )
      ) : restocks.length === 0 ? (
        <EmptyState
          title="No restock batches recorded"
          description="Use Receive Restock to log incoming stock receipts and update moving weighted average cost."
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7]/60 text-xs text-[#52525B]">
                <tr>
                  <th className="px-5 py-3 font-medium">Batch</th>
                  <th className="px-4 py-3 font-medium">Supplier / Notes</th>
                  <th className="px-4 py-3 text-right font-medium">Items</th>
                  <th className="px-5 py-3 text-right font-medium">Total Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {restocks.map((batch) => (
                  <tr key={batch.id} className="hover:bg-[#F4F5F7]/40">
                    <td className="px-5 py-3">
                      <p className="font-mono-tabular text-xs font-semibold text-[#18181B]">
                        {batch.batchNumber}
                      </p>
                      <p className="font-mono-tabular text-[11px] text-[#52525B]">
                        {formatDateTime(batch.receivedAt)}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-xs text-[#52525B]">
                      {batch.supplierNote || 'Direct restock'}
                      {batch.notes ? ` · ${batch.notes}` : ''}
                    </td>
                    <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#18181B]">
                      {batch.items.length}
                    </td>
                    <td className="px-5 py-3 text-right font-mono-tabular font-semibold text-[#18181B]">
                      {formatMoney(batch.totalCost)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Physical Stock Count & Reconciliation Modal */}
      <Modal
        open={countOpen}
        onClose={() => setCountOpen(false)}
        title="Physical Stock Count & Reconciliation"
        description="Enter actual counted shelf quantities. Variance movements post atomically to the stock ledger while preserving historical WAC."
      >
        <form onSubmit={(e) => void handleCreateStockCount(e)} className="space-y-4" noValidate>
          {countError && <AlertBanner tone="error">{countError}</AlertBanner>}

          <FormField id="count-reason" label="Audit reason" required>
            <Input
              id="count-reason"
              required
              value={countReason}
              onChange={(e) => setCountReason(e.target.value)}
              placeholder="Weekly physical shelf count"
            />
          </FormField>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-[#18181B]">Counted products</p>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setCountLines((prev) => [...prev, { productId: '', countedQuantity: '' }])
                }
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add item</span>
              </Button>
            </div>

            {countLines.map((line, idx) => {
              const selectedProd = line.productId ? productById.get(line.productId) : undefined;
              const systemQty = selectedProd ? Number(selectedProd.onHand) : 0;
              const countedNum =
                line.countedQuantity.trim() !== '' ? Number(line.countedQuantity) : Number.NaN;
              const hasVariance =
                selectedProd && Number.isFinite(countedNum) && countedNum >= 0;
              const variance = hasVariance ? countedNum - systemQty : 0;

              return (
                <div key={idx} className="space-y-2 rounded-lg border border-[#E4E4E7] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <Select
                      aria-label={`Count product ${idx + 1}`}
                      value={line.productId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        const prod = productById.get(nextId);
                        setCountLines((prev) =>
                          prev.map((l, i) =>
                            i === idx
                              ? {
                                  productId: nextId,
                                  countedQuantity: prod ? String(Number(prod.onHand)) : '',
                                }
                              : l,
                          ),
                        );
                      }}
                    >
                      <option value="">Select product</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} (System: {formatQty(p.onHand)} {p.unit})
                        </option>
                      ))}
                    </Select>
                    {countLines.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove count line ${idx + 1}`}
                        onClick={() => setCountLines((prev) => prev.filter((_, i) => i !== idx))}
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[#52525B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-3 items-center gap-2 text-xs">
                    <div>
                      <span className="block text-[#71717A]">System qty</span>
                      <span className="font-mono-tabular font-medium text-[#18181B]">
                        {selectedProd ? `${formatQty(selectedProd.onHand)} ${selectedProd.unit}` : '—'}
                      </span>
                    </div>
                    <div>
                      <label htmlFor={`counted-qty-${idx}`} className="sr-only">
                        Counted quantity line {idx + 1}
                      </label>
                      <Input
                        id={`counted-qty-${idx}`}
                        type="number"
                        mono
                        step="0.001"
                        min="0"
                        placeholder="Counted"
                        value={line.countedQuantity}
                        onChange={(e) =>
                          setCountLines((prev) =>
                            prev.map((l, i) =>
                              i === idx ? { ...l, countedQuantity: e.target.value } : l,
                            ),
                          )
                        }
                      />
                    </div>
                    <div className="text-right">
                      <span className="block text-[#71717A]">Variance</span>
                      <span
                        className={`font-mono-tabular font-semibold ${
                          !hasVariance
                            ? 'text-[#71717A]'
                            : variance > 0
                              ? 'text-[#16A34A]'
                              : variance < 0
                                ? 'text-[#DC2626]'
                                : 'text-[#52525B]'
                        }`}
                      >
                        {hasVariance
                          ? `${variance > 0 ? '+' : ''}${formatQty(variance)}`
                          : '—'}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-[#E4E4E7] pt-3 text-xs">
            <span className="text-[#52525B]">
              {countSummary.validCount} items · {countSummary.adjustedCount} variance adjustments
            </span>
            <span
              className={`font-mono-tabular font-semibold ${
                countSummary.netVarianceValue >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'
              }`}
            >
              Net variance: {countSummary.netVarianceValue >= 0 ? '+' : '-'}
              {formatMoney(Math.abs(countSummary.netVarianceValue))}
            </span>
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCountOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={savingCount}
              loadingLabel="Reconciling..."
            >
              Reconcile count
            </Button>
          </div>
        </form>
      </Modal>

      {/* Multi-Item Restock Modal (D-11) */}
      <Modal
        open={restockOpen}
        onClose={() => setRestockOpen(false)}
        title="Receive Supplier Restock"
        description="Add one or more received items. Moving weighted average cost recalculates automatically."
      >
        <form onSubmit={(e) => void handleCreateRestock(e)} className="space-y-4" noValidate>
          {restockError && <AlertBanner tone="error">{restockError}</AlertBanner>}

          <FormField id="restock-supplier" label="Supplier note (optional)">
            <Input
              id="restock-supplier"
              value={supplierNote}
              onChange={(e) => setSupplierNote(e.target.value)}
              placeholder="Balogun Wholesale Distributors"
            />
          </FormField>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-[#18181B]">Received items</p>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setLines((prev) => [
                    ...prev,
                    { productId: products[0]?.id ?? '', quantityReceived: '1', unitCost: '' },
                  ])
                }
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add line</span>
              </Button>
            </div>

            {lines.map((line, idx) => (
              <div key={idx} className="space-y-2 rounded-lg border border-[#E4E4E7] p-3">
                <div className="flex items-center justify-between gap-2">
                  <Select
                    aria-label={`Product line ${idx + 1}`}
                    value={line.productId}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l, i) => (i === idx ? { ...l, productId: e.target.value } : l)),
                      )
                    }
                  >
                    <option value="">Select product</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({formatQty(p.onHand)} {p.unit})
                      </option>
                    ))}
                  </Select>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      aria-label={`Remove line ${idx + 1}`}
                      onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[#52525B] hover:bg-[#FEF2F2] hover:text-[#DC2626]"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    type="number"
                    mono
                    step="0.001"
                    min="0.001"
                    aria-label={`Quantity line ${idx + 1}`}
                    placeholder="Qty"
                    value={line.quantityReceived}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l, i) =>
                          i === idx ? { ...l, quantityReceived: e.target.value } : l,
                        ),
                      )
                    }
                  />
                  <Input
                    type="number"
                    mono
                    step="0.01"
                    min="0.01"
                    aria-label={`Unit cost line ${idx + 1}`}
                    placeholder="Unit cost (₦)"
                    value={line.unitCost}
                    onChange={(e) =>
                      setLines((prev) =>
                        prev.map((l, i) => (i === idx ? { ...l, unitCost: e.target.value } : l)),
                      )
                    }
                  />
                </div>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between border-t border-[#E4E4E7] pt-3 text-sm">
            <span className="text-[#52525B]">Estimated batch cost</span>
            <span className="font-mono-tabular font-bold text-[#18181B]">
              {formatMoney(restockEstimatedTotal)}
            </span>
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setRestockOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={savingRestock}
              loadingLabel="Receiving..."
            >
              Confirm restock
            </Button>
          </div>
        </form>
      </Modal>

      {/* Stock Adjustment Modal */}
      <Modal
        open={adjustOpen}
        onClose={() => setAdjustOpen(false)}
        title="Audited Stock Adjustment"
        description="Log shrinkage, breakage, or manual count corrections with a mandatory audit reason."
      >
        <form onSubmit={(e) => void handleCreateAdjustment(e)} className="space-y-4" noValidate>
          {adjError && <AlertBanner tone="error">{adjError}</AlertBanner>}

          <FormField id="adj-product" label="Product" required>
            <Select
              id="adj-product"
              value={adjProductId}
              onChange={(e) => setAdjProductId(e.target.value)}
            >
              <option value="">Select product</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} (On hand: {formatQty(p.onHand)} {p.unit})
                </option>
              ))}
            </Select>
          </FormField>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="adj-dir" label="Direction" required>
              <Select
                id="adj-dir"
                value={adjDirection}
                onChange={(e) => setAdjDirection(e.target.value as 'in' | 'out')}
              >
                <option value="out">Decrease stock (-)</option>
                <option value="in">Increase stock (+)</option>
              </Select>
            </FormField>
            <FormField id="adj-qty" label="Quantity" required>
              <Input
                id="adj-qty"
                type="number"
                mono
                step="0.001"
                min="0.001"
                value={adjQty}
                onChange={(e) => setAdjQty(e.target.value)}
              />
            </FormField>
          </div>

          <FormField id="adj-reason" label="Audit reason" required>
            <Input
              id="adj-reason"
              required
              value={adjReason}
              onChange={(e) => setAdjReason(e.target.value)}
              placeholder="Damaged during shelf unloading"
            />
          </FormField>

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setAdjustOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={savingAdj} loadingLabel="Posting...">
              Post adjustment
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
