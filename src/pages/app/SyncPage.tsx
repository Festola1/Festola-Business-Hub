import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  CloudUpload,
  Database,
  FileText,
  HardDrive,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { CloudOnlyNotice } from '../../components/pwa/CloudOnlyNotice';
import { ReceiptModal } from '../../components/receipts/ReceiptModal';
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
import {
  fetchSyncBootstrap,
  fetchSyncConflicts,
  pushSyncOperations,
  resolveSyncConflict,
  type SaleRecord,
  type SyncConflictItem,
} from '../../lib/commerce-api';
import { formatDateTime, formatMoney } from '../../lib/format';
import { fetchDevices, type RegisteredDevice } from '../../lib/identity-api';
import {
  getStorageHealthSnapshot,
  listPartitionLocalReceipts,
  listPartitionQueueItems,
  listUserBusinessQueueItems,
  loadPartitionCatalogCache,
  retryRejectedQueueItem,
  type OfflineCatalogCacheRecord,
  type OfflineLocalReceiptRecord,
  type OfflineOperationStatus,
  type OfflineOperationType,
  type OfflineQueueItemRecord,
  type StorageHealthSnapshot,
} from '../../lib/offline-db';
import {
  getRegisteredLocalDevice,
  listQueuedOfflineSales,
  loadOfflineBootstrapCache,
  removeQueuedOfflineSales,
  saveOfflineBootstrapCache,
  setRegisteredLocalDevice,
  type QueuedOfflineSale,
} from '../../lib/offline-store';
import { canMembershipAccess } from '../../lib/permissions';

function formatOperationTypeLabel(type: OfflineOperationType): string {
  switch (type) {
    case 'offline_sale':
      return 'Offline Cash Sale';
    case 'offline_expense':
      return 'Offline Expense';
    case 'offline_debt_payment':
      return 'Offline Debt Payment';
    case 'offline_stock_movement':
      return 'Offline Stock Movement';
    case 'offline_customer_create':
      return 'Offline Customer';
    default:
      return type;
  }
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return 'Unavailable';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRemainingWindow(msRemaining: number): string {
  if (msRemaining <= 0) return 'Expired';
  const hours = Math.floor(msRemaining / (60 * 60 * 1000));
  if (hours < 24) {
    return `${Math.max(1, hours)}h remaining`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h remaining` : `${days}d remaining`;
}

function buildSalePreviewFromLocalReceipt(receipt: OfflineLocalReceiptRecord): SaleRecord {
  return {
    id: receipt.serverSaleId ?? receipt.clientOperationUuid,
    businessId: receipt.businessId,
    locationId: 'offline-local',
    customerId: null,
    deviceId: receipt.deviceId,
    clientSaleUuid: receipt.clientOperationUuid,
    saleNumber: receipt.serverSaleNumber ?? receipt.offlineReceiptNumber,
    status: 'completed',
    paymentStatus: 'paid',
    subtotalAmount: receipt.subtotalAmount,
    discountAmount: '0.00',
    taxEnabledSnapshot: Number(receipt.taxAmount) > 0,
    taxModeSnapshot: 'exclusive',
    taxRateSnapshot: '0',
    taxAmount: receipt.taxAmount,
    totalAmount: receipt.totalAmount,
    amountPaid: receipt.cashTendered,
    creditAmount: '0.00',
    creditRemaining: '0.00',
    notes:
      Number(receipt.changeDue) > 0
        ? `Local offline cash sale · Change due: ${formatMoney(receipt.changeDue, receipt.currencyCode)}`
        : 'Local offline cash sale',
    soldBy: receipt.userId,
    soldAt: receipt.occurredAt,
    createdAt: receipt.occurredAt,
    items: receipt.items.map((item, idx) => ({
      id: `${receipt.clientOperationUuid}-${idx}`,
      productId: item.productId,
      productNameSnapshot: item.productName,
      unitSnapshot: 'unit',
      quantity: item.quantity,
      quantityReturned: '0.000',
      unitPrice: item.unitPrice,
      discountAmount: item.discountAmount,
      taxRateSnapshot: '0.0000',
      isTaxExemptSnapshot: false,
      taxAmount: '0.00',
      lineTotal: item.lineTotal,
    })),
    payments: [
      {
        id: `${receipt.clientOperationUuid}-cash`,
        method: 'cash',
        amount: receipt.cashTendered,
        referenceNote: receipt.offlineReceiptNumber,
        createdAt: receipt.occurredAt,
      },
    ],
    receipt: null,
    returns: [],
  };
}

const BROWSER_COMPATIBILITY_ROWS = [
  {
    platform: 'Chrome / Edge (Desktop & Android)',
    offlineSupport: 'Full PWA install, Service Worker, Dexie IndexedDB',
    evictionPolicy:
      'Auto-grants persistent storage when installed or frequently used; LRU eviction only under severe disk pressure.',
    recommendation: 'Install as PWA for daily counter use.',
  },
  {
    platform: 'Safari (iOS / iPadOS)',
    offlineSupport: 'Service Worker & IndexedDB supported',
    evictionPolicy:
      '7-day ITP script-writable storage eviction applies to unvisited Safari browser tabs unless installed to Home Screen.',
    recommendation: 'Use Share -> Add to Home Screen and sync daily.',
  },
  {
    platform: 'Safari (macOS)',
    offlineSupport: 'Service Worker & IndexedDB supported',
    evictionPolicy:
      '7-day eviction cap on unvisited script storage without persistent storage grant.',
    recommendation: 'Add to Dock / keep active and sync regularly.',
  },
  {
    platform: 'Firefox (Desktop & Android)',
    offlineSupport: 'Full Service Worker & IndexedDB support',
    evictionPolicy:
      'Best-effort storage until user approves the Persistent Storage permission prompt.',
    recommendation: 'Approve Persistent Storage below.',
  },
  {
    platform: 'Private / Incognito Windows',
    offlineSupport: 'Restricted ephemeral quota only',
    evictionPolicy:
      'All IndexedDB queues, cached catalogs, and local receipts are permanently wiped when the window closes.',
    recommendation: 'Never record offline sales in Private/Incognito mode.',
  },
];

export default function SyncPage() {
  const { accessToken, activeMembership, profile, tenantEpoch } = useAuth();
  const {
    isOnline,
    activeDevice,
    deviceGrant,
    grantStatus,
    msRemaining,
    isSyncing,
    storageHealth: contextStorageHealth,
    syncNow,
    refreshCatalogNow,
    reverifyDeviceNow,
    linkDevice,
    requestPersistentStorage,
    refreshLocalState,
  } = useOfflineSync();
  const { pushToast } = useToast();

  const businessId = activeMembership?.businessId ?? '';
  const userId = profile?.id ?? activeMembership?.userId ?? '';
  const canViewDevices = canMembershipAccess(activeMembership, 'devices.view');
  const canResolveConflicts = canMembershipAccess(activeMembership, 'sync_conflicts.resolve');
  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  const [localDevice, setLocalDevice] = useState<{ deviceId: string; deviceCode: string } | null>(
    () => (businessId ? getRegisteredLocalDevice(businessId) : null),
  );
  const [devices, setDevices] = useState<RegisteredDevice[]>([]);
  const [queuedSales, setQueuedSales] = useState<QueuedOfflineSale[]>(() =>
    businessId ? listQueuedOfflineSales(businessId) : [],
  );
  const [cacheInfo, setCacheInfo] = useState(() =>
    businessId ? loadOfflineBootstrapCache(businessId) : null,
  );
  const [dexieCache, setDexieCache] = useState<OfflineCatalogCacheRecord | null>(null);
  const [dexieQueue, setDexieQueue] = useState<OfflineQueueItemRecord[]>([]);
  const [localReceipts, setLocalReceipts] = useState<Record<string, OfflineLocalReceiptRecord>>({});
  const [queueFilter, setQueueFilter] = useState<OfflineOperationStatus | 'all'>('all');
  const [localStorageHealth, setLocalStorageHealth] = useState<StorageHealthSnapshot | null>(null);
  const [requestingPersistence, setRequestingPersistence] = useState(false);

  const [conflicts, setConflicts] = useState<SyncConflictItem[]>([]);
  const [conflictFilter, setConflictFilter] = useState<'open' | 'resolved'>('open');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const [syncingBootstrap, setSyncingBootstrap] = useState(false);
  const [reverifying, setReverifying] = useState(false);
  const [pushingQueue, setPushingQueue] = useState(false);

  // Local receipt modal
  const [previewReceipt, setPreviewReceipt] = useState<OfflineLocalReceiptRecord | null>(null);

  // Resolve conflict modal
  const [resolveTarget, setResolveTarget] = useState<SyncConflictItem | null>(null);
  const [resolveAction, setResolveAction] = useState<
    'accept_with_adjustment' | 'reject_and_reverse' | 'acknowledge'
  >('acknowledge');
  const [resolveNote, setResolveNote] = useState('');
  const [resolving, setResolving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const effectiveDevice = useMemo(
    () => activeDevice ?? localDevice,
    [activeDevice, localDevice],
  );
  const effectiveStorageHealth = contextStorageHealth ?? localStorageHealth;

  const loadDexieSnapshot = useCallback(async () => {
    if (!businessId || !userId) {
      setDexieQueue([]);
      setDexieCache(null);
      setLocalReceipts({});
      return;
    }

    const storedDev = activeDevice ?? getRegisteredLocalDevice(businessId);
    const items = storedDev
      ? await listPartitionQueueItems(businessId, userId, storedDev.deviceId, 'all')
      : await listUserBusinessQueueItems(businessId, userId);
    setDexieQueue(items);

    if (storedDev) {
      const [cache, receipts] = await Promise.all([
        loadPartitionCatalogCache(businessId, userId, storedDev.deviceId),
        listPartitionLocalReceipts(businessId, userId, storedDev.deviceId),
      ]);
      setDexieCache(cache);
      const map: Record<string, OfflineLocalReceiptRecord> = {};
      for (const r of receipts) {
        map[r.clientOperationUuid] = r;
      }
      setLocalReceipts(map);
    } else {
      setDexieCache(null);
      setLocalReceipts({});
    }
  }, [businessId, userId, activeDevice]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        return loadDexieSnapshot();
      }
      return undefined;
    });
    if (!contextStorageHealth) {
      void getStorageHealthSnapshot().then((snapshot) => {
        if (active) {
          setLocalStorageHealth(snapshot);
        }
      });
    }
    return () => {
      active = false;
    };
  }, [loadDexieSnapshot, contextStorageHealth, reloadTick, tenantEpoch]);

  useEffect(() => {
    if (!activeMembership) {
      return;
    }
    let cancelled = false;
    const currentBizId = activeMembership.businessId;

    const refreshLocal = () => {
      setLocalDevice(getRegisteredLocalDevice(currentBizId));
      setQueuedSales(listQueuedOfflineSales(currentBizId));
      setCacheInfo(loadOfflineBootstrapCache(currentBizId));
    };

    if (!isOnline || !accessToken) {
      void Promise.resolve().then(() => {
        if (cancelled) return;
        refreshLocal();
        setError(null);
        setLoading(false);
      });
      return () => {
        cancelled = true;
      };
    }

    void Promise.all([
      canViewDevices ? fetchDevices(accessToken, currentBizId) : Promise.resolve(null),
      canResolveConflicts
        ? fetchSyncConflicts(accessToken, currentBizId, conflictFilter)
        : Promise.resolve(null),
    ]).then(([devRes, confRes]) => {
      if (cancelled) {
        return;
      }
      refreshLocal();

      if (devRes && devRes.success && devRes.data) {
        setDevices(devRes.data.devices.filter((d) => d.status === 'active'));
      }
      if (confRes) {
        if (confRes.success && confRes.data) {
          setConflicts(confRes.data.conflicts);
          setError(null);
        } else {
          setError(confRes.error?.message ?? 'Unable to load sync conflicts.');
        }
      } else {
        setError(null);
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    isOnline,
    accessToken,
    activeMembership,
    canViewDevices,
    canResolveConflicts,
    conflictFilter,
    reloadTick,
    tenantEpoch,
  ]);

  const queueCounts = useMemo(() => {
    const counts = {
      pending: queuedSales.length,
      syncing: 0,
      synced: 0,
      conflict: 0,
      rejected: 0,
    };
    for (const item of dexieQueue) {
      counts[item.status] += 1;
    }
    return counts;
  }, [dexieQueue, queuedSales.length]);

  const filteredDexieQueue = useMemo(() => {
    const sorted = [...dexieQueue].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    if (queueFilter === 'all') return sorted;
    return sorted.filter((item) => item.status === queueFilter);
  }, [dexieQueue, queueFilter]);

  const showLegacyRows = queueFilter === 'all' || queueFilter === 'pending';
  const totalPendingPushable =
    dexieQueue.filter((item) => item.status === 'pending').length + queuedSales.length;

  const handleLinkDevice = async (deviceId: string) => {
    if (!businessId) return;
    const found = devices.find((d) => d.id === deviceId);
    if (!found) return;
    const next = { deviceId: found.id, deviceCode: found.deviceCode };
    setRegisteredLocalDevice(businessId, next);
    setLocalDevice(next);
    await linkDevice({
      deviceId: found.id,
      deviceCode: found.deviceCode,
      deviceName: found.deviceName,
      offlineExpiresAt: found.offlineExpiresAt ?? undefined,
    });
    await loadDexieSnapshot();
    pushToast(`This browser is now linked to device OFF-${found.deviceCode}.`, 'success');
  };

  const handleReverifyDevice = async () => {
    if (!isOnline || !accessToken || !effectiveDevice) {
      pushToast('Reconnect online to re-verify device authorization.', 'error');
      return;
    }
    setReverifying(true);
    const ok = await reverifyDeviceNow();
    setReverifying(false);
    await loadDexieSnapshot();
    if (ok) {
      pushToast('Device membership, permissions, and 7-day offline authorization renewed.', 'success');
    } else {
      pushToast('Unable to re-verify device authorization. Check device or account status.', 'error');
    }
  };

  const handleRefreshBootstrap = async () => {
    if (!isOnline || !accessToken || !businessId || !effectiveDevice) {
      pushToast('Reconnect online with a linked active device to refresh catalog.', 'error');
      return;
    }
    setSyncingBootstrap(true);
    const providerOk = await refreshCatalogNow();
    if (providerOk) {
      setSyncingBootstrap(false);
      await loadDexieSnapshot();
      setCacheInfo(loadOfflineBootstrapCache(businessId));
      pushToast('Offline catalog snapshot refreshed and saved to IndexedDB.', 'success');
      return;
    }

    // Fallback path when mounted standalone without OfflineSyncProvider
    const res = await fetchSyncBootstrap(accessToken, businessId, effectiveDevice.deviceId);
    setSyncingBootstrap(false);

    if (!res.success || !res.data) {
      pushToast(res.error?.message ?? 'Unable to download offline catalog snapshot.', 'error');
      return;
    }

    const cache = {
      syncCursor: res.data.syncCursor,
      products: res.data.products,
      customers: res.data.customers,
      expenseCategories: res.data.expenseCategories,
    };
    saveOfflineBootstrapCache(businessId, cache);
    setCacheInfo(cache);
    await loadDexieSnapshot();
    pushToast(
      `Offline cache refreshed (${cache.products.length} products, ${cache.customers.length} customers).`,
      'success',
    );
  };

  const handlePushQueue = async () => {
    if (!isOnline || !accessToken || !businessId || !effectiveDevice) {
      pushToast('Reconnect online with a linked active device before pushing sync batch.', 'error');
      return;
    }
    if (totalPendingPushable === 0) {
      return;
    }

    setPushingQueue(true);
    let acceptedTotal = 0;
    let conflictTotal = 0;
    let rejectedTotal = 0;
    let hadError: string | null = null;

    // 1) Push durable Dexie queue (revalidates session, membership, permissions, and device)
    const dexiePendingCount = dexieQueue.filter((i) => i.status === 'pending').length;
    if (dexiePendingCount > 0) {
      const summary = await syncNow();
      if (summary) {
        if (!summary.ok && summary.message) {
          hadError = summary.message;
        }
        acceptedTotal += summary.acceptedCount;
        conflictTotal += summary.conflictCount;
        rejectedTotal += summary.rejectedCount;
      }
    }

    // 2) Push any legacy localStorage queued sales for seamless backward compatibility
    if (queuedSales.length > 0) {
      const res = await pushSyncOperations(
        accessToken,
        businessId,
        effectiveDevice.deviceId,
        queuedSales.map((q) => ({
          operationType: 'offline_sale',
          clientOperationUuid: q.clientOperationUuid,
          idempotencyKey: q.clientOperationUuid,
          occurredAt: q.occurredAt,
          payload: q.payload,
        })),
      );

      if (!res.success || !res.data) {
        hadError = res.error?.message ?? 'Unable to push queued offline sales to server.';
      } else {
        const processedUuids = res.data.results.map((r) => r.clientOperationUuid);
        const appliedCount = res.data.results.filter(
          (r) => r.status === 'applied' || r.verdict === 'accepted',
        ).length;
        const confCount = res.data.results.filter(
          (r) => r.status === 'conflict' || r.verdict === 'conflict',
        ).length;
        const rejCount = res.data.results.filter(
          (r) => r.status === 'rejected' || r.verdict === 'rejected',
        ).length;
        const remaining = removeQueuedOfflineSales(businessId, processedUuids);
        setQueuedSales(remaining);
        acceptedTotal += appliedCount;
        conflictTotal += confCount;
        rejectedTotal += rejCount;
      }
    }

    setPushingQueue(false);
    await Promise.all([loadDexieSnapshot(), refreshLocalState()]);

    if (hadError && acceptedTotal === 0 && conflictTotal === 0 && rejectedTotal === 0) {
      pushToast(hadError, 'error');
      return;
    }

    if (conflictTotal > 0 || rejectedTotal > 0) {
      pushToast(
        `Sync completed: ${acceptedTotal} accepted, ${conflictTotal} conflict(s), ${rejectedTotal} rejected — unresolved items preserved for review.`,
        'info',
      );
      setLoading(true);
      setReloadTick((n) => n + 1);
    } else if (acceptedTotal > 0) {
      pushToast(`Successfully synced ${acceptedTotal} offline operation(s).`, 'success');
      setReloadTick((n) => n + 1);
    }
  };

  const handleRetryRejected = async (clientOperationUuid: string) => {
    const ok = await retryRejectedQueueItem(clientOperationUuid);
    if (ok) {
      await Promise.all([loadDexieSnapshot(), refreshLocalState()]);
      pushToast('Operation returned to pending queue for retry.', 'info');
    }
  };

  const handleRequestPersistence = async () => {
    setRequestingPersistence(true);
    const granted = await requestPersistentStorage();
    const updated = await getStorageHealthSnapshot();
    setLocalStorageHealth(updated);
    setRequestingPersistence(false);
    pushToast(
      granted
        ? 'Persistent browser storage granted for this device.'
        : 'Browser kept best-effort storage. Install the PWA and sync daily.',
      granted ? 'success' : 'info',
    );
  };

  const handleResolveConflict = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !businessId || !resolveTarget) {
      return;
    }
    if (resolveNote.trim().length < 4) {
      setFormError('Enter a resolution audit note (at least 4 characters).');
      return;
    }
    setResolving(true);
    setFormError(null);
    const res = await resolveSyncConflict(accessToken, businessId, resolveTarget.id, {
      action: resolveAction,
      note: resolveNote.trim(),
    });
    setResolving(false);

    if (!res.success) {
      setFormError(res.error?.message ?? 'Unable to resolve sync conflict.');
      return;
    }

    pushToast('Sync conflict resolved and recorded in the audit log.', 'success');
    setResolveTarget(null);
    setResolveNote('');
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const activeCacheSummary = dexieCache
    ? `Cached ${dexieCache.products.length} products, ${dexieCache.customers.length} customers & ${dexieCache.expenseCategories.length} expense categories (${formatDateTime(dexieCache.syncCursor)})`
    : cacheInfo
      ? `Cached ${cacheInfo.products.length} products & ${cacheInfo.customers.length} customers (${formatDateTime(cacheInfo.syncCursor)})`
      : 'Offline catalog not cached yet';

  const authBadge = useMemo(() => {
    switch (grantStatus) {
      case 'active':
        return {
          icon: ShieldCheck,
          color: 'text-[#16A34A]',
          label: `Authorized · ${formatRemainingWindow(msRemaining)}`,
        };
      case 'expiring_soon':
        return {
          icon: Clock,
          color: 'text-[#D97706]',
          label: `Authorization Expiring · ${formatRemainingWindow(msRemaining)}`,
        };
      case 'expired':
        return {
          icon: ShieldAlert,
          color: 'text-[#DC2626]',
          label: 'Offline Authorization Expired (Re-verify Online)',
        };
      case 'revoked':
        return {
          icon: XCircle,
          color: 'text-[#DC2626]',
          label: 'Device Revoked (Local Cache Wiped)',
        };
      default:
        return {
          icon: Smartphone,
          color: 'text-[#6B7280]',
          label: effectiveDevice ? 'Linked Device (Online Verification Pending)' : 'Not Linked',
        };
    }
  }, [grantStatus, msRemaining, effectiveDevice]);

  const AuthIcon = authBadge.icon;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Offline Sync, Queue & Storage Health"
        description="Inspect durable IndexedDB operations, replay pending financial records idempotently, review oversell conflicts, and monitor device storage durability."
      />

      {!isOnline && (
        <CloudOnlyNotice
          featureName="Cloud sync, device re-verification, and server conflict resolution"
          description="You can still inspect all locally queued financial operations, open local offline receipts, and check browser storage health offline. Reconnect to push pending items and resolve server conflicts."
        />
      )}

      {/* Device Authorization & Offline Snapshot Card */}
      <Card className="p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm font-semibold text-[#18181B]">
              <Smartphone className="h-4 w-4 text-[#991B1B]" aria-hidden="true" />
              <span>This Browser&apos;s Registered Offline Device</span>
              <span className="text-[#D4D4D8]" aria-hidden="true">
                ·
              </span>
              <span className={`inline-flex items-center gap-1 text-xs font-medium ${authBadge.color}`}>
                <AuthIcon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{authBadge.label}</span>
              </span>
            </div>

            {effectiveDevice ? (
              <p className="text-xs text-[#52525B]">
                Linked to{' '}
                <span className="font-mono-tabular font-semibold text-[#18181B]">
                  OFF-{effectiveDevice.deviceCode}
                </span>{' '}
                · {activeCacheSummary}
                {deviceGrant?.offlineExpiresAt && (
                  <>
                    {' '}
                    · Expires{' '}
                    <span className="font-mono-tabular font-medium text-[#18181B]">
                      {formatDateTime(deviceGrant.offlineExpiresAt)}
                    </span>
                  </>
                )}
              </p>
            ) : (
              <p className="text-xs text-[#52525B]">
                No device linked to this browser yet. Register this counter in{' '}
                <Link to="/app/devices" className="font-medium text-[#991B1B] underline">
                  Offline Devices
                </Link>{' '}
                or select an active device below.
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canViewDevices && isOnline && devices.length > 0 && (
              <Select
                aria-label="Select registered device for this browser"
                value={effectiveDevice?.deviceId ?? ''}
                onChange={(e) => void handleLinkDevice(e.target.value)}
                className="w-auto min-w-[200px]"
              >
                <option value="">Link active device...</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.deviceName} (OFF-{d.deviceCode})
                  </option>
                ))}
              </Select>
            )}
            <Button
              variant="secondary"
              disabled={!effectiveDevice || !isOnline}
              loading={reverifying}
              onClick={() => void handleReverifyDevice()}
            >
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              <span>Re-verify device</span>
            </Button>
            <Button
              variant="secondary"
              disabled={!effectiveDevice || !isOnline}
              loading={syncingBootstrap}
              onClick={() => void handleRefreshBootstrap()}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Refresh offline catalog</span>
            </Button>
          </div>
        </div>
      </Card>

      {/* Queue Status Counters Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Card className="p-3.5">
          <p className="text-xs font-medium text-[#6B7280]">Pending</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#D97706]">
            {queueCounts.pending}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-xs font-medium text-[#6B7280]">Syncing</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#2563EB]">
            {queueCounts.syncing}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-xs font-medium text-[#6B7280]">Synced</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#16A34A]">
            {queueCounts.synced}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-xs font-medium text-[#6B7280]">Conflicts</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#D97706]">
            {queueCounts.conflict}
          </p>
        </Card>
        <Card className="p-3.5">
          <p className="text-xs font-medium text-[#6B7280]">Rejected</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#DC2626]">
            {queueCounts.rejected}
          </p>
        </Card>
      </div>

      {/* Durable Local Operation Queue (Zero Silent Discard) */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E4E4E7] px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-[#18181B]">
              Durable Offline Operation Queue ({dexieQueue.length + queuedSales.length})
            </h2>
            <p className="text-xs text-[#52525B]">
              Isolated to {activeMembership?.businessName} · User &amp; device partitioned in
              IndexedDB · Unresolved financial entries are never silently discarded.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex gap-1" role="group" aria-label="Filter local queue">
              {(['all', 'pending', 'conflict', 'rejected', 'synced'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setQueueFilter(tab)}
                  className={`min-h-[34px] rounded-md border px-2.5 py-1 text-xs font-medium capitalize transition-colors ${
                    queueFilter === tab
                      ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
                      : 'border-[#E4E4E7] bg-white text-[#52525B] hover:bg-[#F9FAFB]'
                  }`}
                >
                  {tab}
                </button>
              ))}
            </div>
            <Button
              variant="primary"
              disabled={totalPendingPushable === 0 || !effectiveDevice || isReadOnly || !isOnline}
              loading={pushingQueue || isSyncing}
              onClick={() => void handlePushQueue()}
            >
              <CloudUpload className="h-4 w-4" aria-hidden="true" />
              <span>Push sync batch</span>
            </Button>
          </div>
        </div>

        {dexieQueue.length === 0 && queuedSales.length === 0 ? (
          <div className="flex items-center gap-2.5 p-5 text-sm text-[#52525B]">
            <CheckCircle2 className="h-4 w-4 text-[#16A34A]" aria-hidden="true" />
            <span>
              All local offline sales on this browser have been synced. No pending, conflicted, or
              rejected operations remain.
            </span>
          </div>
        ) : filteredDexieQueue.length === 0 && (!showLegacyRows || queuedSales.length === 0) ? (
          <div className="p-5 text-sm text-[#52525B]">
            No local operations match the <span className="font-semibold">{queueFilter}</span>{' '}
            filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-xs font-semibold text-[#52525B]">
                <tr>
                  <th className="px-4 py-2.5">Operation &amp; Reference</th>
                  <th className="px-4 py-2.5">Recorded At</th>
                  <th className="px-4 py-2.5">Details</th>
                  <th className="px-4 py-2.5 text-right">Amount</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {filteredDexieQueue.map((op) => {
                  const localReceipt = localReceipts[op.clientOperationUuid];
                  return (
                    <tr key={op.clientOperationUuid} className="align-top">
                      <td className="px-4 py-3">
                        <p className="text-xs font-semibold text-[#18181B]">
                          {formatOperationTypeLabel(op.operationType)}
                        </p>
                        <p className="font-mono-tabular text-[11px] text-[#52525B]">
                          {op.offlineReceiptNumber ?? op.summaryTitle}
                        </p>
                        <p className="font-mono-tabular text-[10px] text-[#71717A]">
                          UUID: {op.clientOperationUuid.slice(0, 8)} · Key:{' '}
                          {op.idempotencyKey.slice(0, 8)}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono-tabular text-xs text-[#52525B]">
                        {formatDateTime(op.occurredAt)}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#18181B]">
                        <p>{op.summaryDetail}</p>
                        {op.serverReceiptNumber && (
                          <p className="mt-0.5 font-mono-tabular text-[11px] text-[#16A34A]">
                            Server ref: {op.serverReceiptNumber}
                          </p>
                        )}
                        {op.lastErrorMessage && (
                          <p
                            className={`mt-1 text-[11px] font-medium ${
                              op.status === 'conflict' ? 'text-[#B45309]' : 'text-[#DC2626]'
                            }`}
                          >
                            {op.lastErrorMessage}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs font-semibold text-[#18181B]">
                        {op.amount ? formatMoney(op.amount) : '—'}
                      </td>
                      <td className="px-4 py-3">
                        {op.status === 'pending' && (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#D97706]">
                            <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Pending</span>
                          </span>
                        )}
                        {op.status === 'syncing' && (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#2563EB]">
                            <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            <span>Syncing</span>
                          </span>
                        )}
                        {op.status === 'synced' && (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#16A34A]">
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Synced</span>
                          </span>
                        )}
                        {op.status === 'conflict' && (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#D97706]">
                            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Conflict</span>
                          </span>
                        )}
                        {op.status === 'rejected' && (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#DC2626]">
                            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Rejected</span>
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {localReceipt && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setPreviewReceipt(localReceipt)}
                            >
                              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Receipt</span>
                            </Button>
                          )}
                          {op.status === 'rejected' && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => void handleRetryRejected(op.clientOperationUuid)}
                            >
                              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Retry</span>
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}

                {showLegacyRows &&
                  queuedSales.map((op) => (
                    <tr key={`legacy-${op.clientOperationUuid}`}>
                      <td className="px-4 py-3">
                        <p className="text-xs font-semibold text-[#18181B]">Offline Cash Sale</p>
                        <p className="font-mono-tabular text-xs font-semibold text-[#18181B]">
                          {op.offlineReceiptNumber}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono-tabular text-xs text-[#52525B]">
                        {formatDateTime(op.occurredAt)}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#18181B]">{op.itemSummary}</td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs font-semibold text-[#18181B]">
                        {formatMoney(op.estimatedTotal)}
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#D97706]">
                          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Pending</span>
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right text-xs text-[#71717A]">—</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Owner/Manager Sync Conflicts Review Queue */}
      {canResolveConflicts && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-[#18181B]">
              Server Sync Conflict Review Queue
            </h2>
            <div className="inline-flex gap-1.5" role="group" aria-label="Conflict status filter">
              <Button
                variant={conflictFilter === 'open' ? 'primary' : 'secondary'}
                size="sm"
                disabled={!isOnline}
                onClick={() => {
                  setLoading(true);
                  setConflictFilter('open');
                }}
              >
                Open
              </Button>
              <Button
                variant={conflictFilter === 'resolved' ? 'primary' : 'secondary'}
                size="sm"
                disabled={!isOnline}
                onClick={() => {
                  setLoading(true);
                  setConflictFilter('resolved');
                }}
              >
                Resolved
              </Button>
            </div>
          </div>

          {!isOnline ? (
            <Card className="p-4 text-xs text-[#52525B]">
              Server conflict resolution requires an active internet connection. All local conflicts
              detected on this device remain preserved in the Durable Offline Operation Queue above.
            </Card>
          ) : loading ? (
            <LoadingSkeleton rows={3} label="Loading sync conflicts..." />
          ) : error ? (
            <ErrorState
              message={error}
              onRetry={() => {
                setLoading(true);
                setReloadTick((n) => n + 1);
              }}
            />
          ) : conflicts.length === 0 ? (
            <EmptyState
              title={`No ${conflictFilter} sync conflicts`}
              description={
                conflictFilter === 'open'
                  ? 'Offline operations synced cleanly without stock or validation conflicts.'
                  : 'No previously resolved conflicts to display.'
              }
            />
          ) : (
            <Card className="divide-y divide-[#E4E4E7]">
              {conflicts.map((conflict) => {
                const payload = conflict.payload ?? {};
                const oversells = Array.isArray(payload.oversells)
                  ? (payload.oversells as Array<{
                      productName?: string;
                      availableBefore?: string;
                      soldQuantity?: string;
                      resultingOnHand?: string;
                    }>)
                  : [];

                return (
                  <div
                    key={conflict.id}
                    className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <AlertTriangle
                          className={`h-4 w-4 shrink-0 ${
                            conflict.status === 'open' ? 'text-[#D97706]' : 'text-[#16A34A]'
                          }`}
                          aria-hidden="true"
                        />
                        <p className="text-sm font-semibold text-[#18181B]">{conflict.reason}</p>
                      </div>
                      <p className="font-mono-tabular text-xs text-[#52525B]">
                        Op UUID: {conflict.clientOperationUuid} · {formatDateTime(conflict.createdAt)}
                      </p>
                      {oversells.length > 0 && (
                        <div className="mt-1 space-y-0.5 text-xs text-[#92400E]">
                          {oversells.map((ov, idx) => (
                            <p key={idx} className="font-mono-tabular">
                              {ov.productName ?? 'Product'}: {ov.availableBefore ?? '?'} on hand ·
                              sold {ov.soldQuantity ?? '?'} · resulting stock{' '}
                              {ov.resultingOnHand ?? '?'}
                            </p>
                          ))}
                        </div>
                      )}
                      {conflict.resolutionAction && (
                        <p className="text-xs text-[#16A34A]">
                          Resolved ({conflict.resolutionAction.replace(/_/g, ' ')})
                          {conflict.resolutionNote ? ` · ${conflict.resolutionNote}` : ''}
                        </p>
                      )}
                    </div>
                    {conflict.status === 'open' && !isReadOnly && (
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          setFormError(null);
                          setResolveAction('acknowledge');
                          setResolveNote('');
                          setResolveTarget(conflict);
                        }}
                      >
                        Resolve
                      </Button>
                    )}
                  </div>
                );
              })}
            </Card>
          )}
        </section>
      )}

      {/* Storage Eviction Limitations & Browser Compatibility */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E4E4E7] px-5 py-4">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2 text-base font-semibold text-[#18181B]">
              <HardDrive className="h-4 w-4 text-[#991B1B]" aria-hidden="true" />
              <h2>Offline Storage Health &amp; Browser Compatibility</h2>
            </div>
            <p className="text-xs text-[#52525B]">
              IndexedDB quota, persistence status, and platform eviction limits for offline counter
              devices.
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            loading={requestingPersistence}
            onClick={() => void handleRequestPersistence()}
          >
            <Database className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Request Persistent Storage</span>
          </Button>
        </div>

        <div className="space-y-4 p-5">
          {effectiveStorageHealth && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-[#52525B]">
                <span>
                  IndexedDB:{' '}
                  <strong className="text-[#18181B]">
                    {effectiveStorageHealth.supported ? 'Available' : 'Unavailable'}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  Persistent Storage:{' '}
                  <strong
                    className={
                      effectiveStorageHealth.persisted === true
                        ? 'text-[#16A34A]'
                        : 'text-[#D97706]'
                    }
                  >
                    {effectiveStorageHealth.persisted === true
                      ? 'Granted'
                      : effectiveStorageHealth.persisted === false
                        ? 'Best-effort (Not granted)'
                        : 'Unavailable'}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  Quota Used:{' '}
                  <strong className="font-mono-tabular text-[#18181B]">
                    {formatBytes(effectiveStorageHealth.usageBytes)} /{' '}
                    {formatBytes(effectiveStorageHealth.quotaBytes)}
                    {effectiveStorageHealth.usagePercent !== null
                      ? ` (${effectiveStorageHealth.usagePercent}%)`
                      : ''}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  Eviction Risk:{' '}
                  <strong
                    className={
                      effectiveStorageHealth.evictionRisk === 'low'
                        ? 'text-[#16A34A]'
                        : effectiveStorageHealth.evictionRisk === 'high'
                          ? 'text-[#DC2626]'
                          : 'text-[#D97706]'
                    }
                  >
                    {effectiveStorageHealth.evictionRisk.toUpperCase()}
                  </strong>
                </span>
              </div>

              <AlertBanner
                tone={
                  effectiveStorageHealth.evictionRisk === 'high'
                    ? 'error'
                    : effectiveStorageHealth.evictionRisk === 'low'
                      ? 'success'
                      : 'warning'
                }
              >
                {effectiveStorageHealth.advisory}
              </AlertBanner>
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-[#E4E4E7]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] font-semibold text-[#52525B]">
                <tr>
                  <th className="px-3.5 py-2.5">Browser / Platform</th>
                  <th className="px-3.5 py-2.5">Offline Capability</th>
                  <th className="px-3.5 py-2.5">Storage Eviction Policy</th>
                  <th className="px-3.5 py-2.5">Counter Guidance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7] text-[#3F3F46]">
                {BROWSER_COMPATIBILITY_ROWS.map((row) => (
                  <tr key={row.platform} className="align-top">
                    <td className="px-3.5 py-2.5 font-semibold text-[#18181B]">{row.platform}</td>
                    <td className="px-3.5 py-2.5">{row.offlineSupport}</td>
                    <td className="px-3.5 py-2.5">{row.evictionPolicy}</td>
                    <td className="px-3.5 py-2.5 text-[#52525B]">{row.recommendation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </Card>

      {/* Local Offline Receipt Viewer Modal */}
      {previewReceipt && (
        <ReceiptModal
          open={Boolean(previewReceipt)}
          onClose={() => setPreviewReceipt(null)}
          businessName={previewReceipt.businessName}
          currencyCode={previewReceipt.currencyCode}
          sale={buildSalePreviewFromLocalReceipt(previewReceipt)}
          customerName={previewReceipt.customerName}
          offlineReceiptNumber={
            previewReceipt.syncStatus === 'synced' ? null : previewReceipt.offlineReceiptNumber
          }
          receiptFooter={previewReceipt.receiptFooter}
        />
      )}

      {/* Resolve Conflict Modal */}
      <Modal
        open={Boolean(resolveTarget)}
        onClose={() => setResolveTarget(null)}
        title="Resolve Sync Conflict"
        description={resolveTarget?.reason}
      >
        <form onSubmit={(e) => void handleResolveConflict(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="conf-action" label="Resolution decision" required>
            <Select
              id="conf-action"
              value={resolveAction}
              onChange={(e) =>
                setResolveAction(
                  e.target.value as 'accept_with_adjustment' | 'reject_and_reverse' | 'acknowledge',
                )
              }
            >
              <option value="acknowledge">Acknowledge (keep server state)</option>
              <option value="accept_with_adjustment">Accept with manual stock adjustment</option>
              <option value="reject_and_reverse">Reject offline entry</option>
            </Select>
          </FormField>
          <FormField id="conf-note" label="Audit note" required>
            <Input
              id="conf-note"
              required
              minLength={4}
              value={resolveNote}
              onChange={(e) => setResolveNote(e.target.value)}
              placeholder="Explain how this discrepancy was verified"
            />
          </FormField>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setResolveTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={resolving}>
              Record resolution
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
