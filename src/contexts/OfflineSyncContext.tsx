import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useToast } from '../components/ui/ToastProvider';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import {
  evaluateGrantAuthorization,
  getDeviceGrant,
  getLatestDeviceGrantForUserBusiness,
  getPartitionQueueCounts,
  getStorageHealthSnapshot,
  getUserUnresolvedFinancialCounts,
  markDeviceGrantRevokedAndWipeCache,
  requestPersistentBrowserStorage,
  upsertDeviceGrant,
  type OfflineDeviceGrantRecord,
  type PartitionCounts,
  type StorageHealthSnapshot,
} from '../lib/offline-db';
import {
  getRegisteredLocalDevice,
  getTotalQueuedOfflineCount,
  setRegisteredLocalDevice,
} from '../lib/offline-store';
import {
  refreshPartitionOfflineCatalog,
  revalidateOnlineSessionAndDevice,
  runPartitionSyncCycle,
  type SyncCycleSummary,
} from '../lib/sync-engine';
import { useWorkspaceEventTick } from '../lib/workspace-events';
import { useAuth } from './AuthContext';

export type GrantAuthorizationStatus =
  | 'unlinked'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'revoked';

export interface ActiveLocalDevice {
  deviceId: string;
  deviceCode: string;
  deviceName?: string;
}

export interface OfflineSyncContextValue {
  isOnline: boolean;
  activeDevice: ActiveLocalDevice | null;
  deviceGrant: OfflineDeviceGrantRecord | null;
  grantStatus: GrantAuthorizationStatus;
  msRemaining: number;
  canWriteOffline: boolean;
  counts: PartitionCounts;
  legacyQueuedCount: number;
  totalUnresolvedCount: number;
  isSyncing: boolean;
  lastSyncSummary: SyncCycleSummary | null;
  lastSyncError: string | null;
  storageHealth: StorageHealthSnapshot | null;
  syncNow: () => Promise<SyncCycleSummary | null>;
  refreshCatalogNow: () => Promise<boolean>;
  reverifyDeviceNow: () => Promise<boolean>;
  linkDevice: (device: {
    deviceId: string;
    deviceCode: string;
    deviceName?: string;
    offlineExpiresAt?: string;
  }) => Promise<void>;
  getLogoutPendingSummary: () => Promise<PartitionCounts>;
  requestPersistentStorage: () => Promise<boolean>;
  refreshLocalState: () => Promise<void>;
}

const EMPTY_COUNTS: PartitionCounts = {
  pending: 0,
  syncing: 0,
  synced: 0,
  conflict: 0,
  rejected: 0,
  unresolvedFinancial: 0,
};

const DEFAULT_FALLBACK_CONTEXT: OfflineSyncContextValue = {
  isOnline: true,
  activeDevice: null,
  deviceGrant: null,
  grantStatus: 'unlinked',
  msRemaining: 0,
  canWriteOffline: false,
  counts: EMPTY_COUNTS,
  legacyQueuedCount: 0,
  totalUnresolvedCount: 0,
  isSyncing: false,
  lastSyncSummary: null,
  lastSyncError: null,
  storageHealth: null,
  syncNow: async () => null,
  refreshCatalogNow: async () => false,
  reverifyDeviceNow: async () => false,
  linkDevice: async () => undefined,
  getLogoutPendingSummary: async () => EMPTY_COUNTS,
  requestPersistentStorage: async () => false,
  refreshLocalState: async () => undefined,
};

export const OfflineSyncContext = createContext<OfflineSyncContextValue>(DEFAULT_FALLBACK_CONTEXT);

export function OfflineSyncProvider({ children }: { children: ReactNode }) {
  const isOnline = useOnlineStatus();
  const {
    accessToken,
    profile,
    activeMembership,
    tenantEpoch,
    offlineGrant,
    refreshAccount,
  } = useAuth();
  const { pushToast } = useToast();

  const businessId = activeMembership?.businessId ?? null;
  const userId = profile?.id ?? activeMembership?.userId ?? null;

  const [activeDevice, setActiveDevice] = useState<ActiveLocalDevice | null>(null);
  const [deviceGrant, setDeviceGrant] = useState<OfflineDeviceGrantRecord | null>(null);
  const [counts, setCounts] = useState<PartitionCounts>(EMPTY_COUNTS);
  const [legacyQueuedCount, setLegacyQueuedCount] = useState<number>(0);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [lastSyncSummary, setLastSyncSummary] = useState<SyncCycleSummary | null>(null);
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);
  const [storageHealth, setStorageHealth] = useState<StorageHealthSnapshot | null>(null);

  const wasOfflineRef = useRef<boolean>(!isOnline);

  const syncEventTick = useWorkspaceEventTick(businessId, [
    'sync',
    'sales',
    'expenses',
    'debts',
    'inventory',
    'customers',
  ]);

  const refreshLocalState = useCallback(async () => {
    if (!businessId || !userId) {
      setActiveDevice(null);
      setDeviceGrant(null);
      setCounts(EMPTY_COUNTS);
      setLegacyQueuedCount(0);
      return;
    }

    const storedLegacyDevice = getRegisteredLocalDevice(businessId);
    const latestGrant = storedLegacyDevice
      ? await getDeviceGrant(businessId, userId, storedLegacyDevice.deviceId)
      : await getLatestDeviceGrantForUserBusiness(businessId, userId);

    const matchedOfflineGrant =
      offlineGrant && offlineGrant.businessId === businessId && offlineGrant.userId === userId
        ? offlineGrant
        : null;

    const effectiveGrant = latestGrant ?? matchedOfflineGrant;

    const resolvedDevice: ActiveLocalDevice | null = storedLegacyDevice
      ? {
          deviceId: storedLegacyDevice.deviceId,
          deviceCode: storedLegacyDevice.deviceCode,
          deviceName: effectiveGrant?.deviceName,
        }
      : effectiveGrant
        ? {
            deviceId: effectiveGrant.deviceId,
            deviceCode: effectiveGrant.deviceCode,
            deviceName: effectiveGrant.deviceName,
          }
        : null;

    setActiveDevice(resolvedDevice);
    setDeviceGrant(effectiveGrant);
    setLegacyQueuedCount(getTotalQueuedOfflineCount(businessId));

    if (resolvedDevice) {
      const partitionCounts = await getPartitionQueueCounts(
        businessId,
        userId,
        resolvedDevice.deviceId,
      );
      setCounts(partitionCounts);
    } else {
      const userBizCounts = await getUserUnresolvedFinancialCounts(userId, businessId);
      setCounts(userBizCounts);
    }
  }, [businessId, userId, offlineGrant]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        return refreshLocalState();
      }
      return undefined;
    });
    return () => {
      active = false;
    };
  }, [refreshLocalState, tenantEpoch, syncEventTick]);

  useEffect(() => {
    if (!userId) {
      return;
    }
    let active = true;
    void getStorageHealthSnapshot().then((snapshot) => {
      if (active) {
        setStorageHealth(snapshot);
      }
    });
    return () => {
      active = false;
    };
  }, [userId]);

  // Listen for immediate revocation signals from api-client
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleRevoked = (event: Event) => {
      const custom = event as CustomEvent<{
        businessId?: string;
        deviceId?: string | null;
        message?: string;
      }>;
      const targetBiz = custom.detail?.businessId ?? businessId;
      const targetDevice = custom.detail?.deviceId ?? activeDevice?.deviceId ?? null;
      if (targetBiz && userId && targetDevice) {
        void markDeviceGrantRevokedAndWipeCache(
          targetBiz,
          userId,
          targetDevice,
          custom.detail?.message,
        ).then(() => {
          void refreshLocalState();
          pushToast(
            custom.detail?.message ??
              'This device has been revoked. Local offline cache was wiped.',
            'error',
          );
        });
      }
    };
    window.addEventListener('festola:device-revoked', handleRevoked);
    return () => window.removeEventListener('festola:device-revoked', handleRevoked);
  }, [businessId, userId, activeDevice, refreshLocalState, pushToast]);

  const linkDevice = useCallback(
    async (device: {
      deviceId: string;
      deviceCode: string;
      deviceName?: string;
      offlineExpiresAt?: string;
    }) => {
      if (!businessId || !userId || !activeMembership || !profile) {
        return;
      }
      setRegisteredLocalDevice(businessId, {
        deviceId: device.deviceId,
        deviceCode: device.deviceCode,
      });
      const fallbackExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      await upsertDeviceGrant({
        businessId,
        userId,
        deviceId: device.deviceId,
        deviceCode: device.deviceCode,
        deviceName: device.deviceName ?? `Device ${device.deviceCode}`,
        businessName: activeMembership.businessName,
        currencyCode: 'NGN',
        userFullName: profile.fullName,
        userEmail: profile.email,
        role: activeMembership.role,
        effectivePermissions: activeMembership.effectivePermissions ?? [],
        subscriptionStatus: activeMembership.subscriptionStatus,
        verifiedAt: new Date().toISOString(),
        offlineExpiresAt: device.offlineExpiresAt ?? fallbackExpiry,
        revokedAt: null,
        revokedReason: null,
      });
      await refreshLocalState();
    },
    [businessId, userId, activeMembership, profile, refreshLocalState],
  );

  const reverifyDeviceNow = useCallback(async (): Promise<boolean> => {
    if (!isOnline || !accessToken || !activeMembership || !profile || !activeDevice) {
      return false;
    }
    const res = await revalidateOnlineSessionAndDevice({
      accessToken,
      membership: activeMembership,
      userId: profile.id,
      userFullName: profile.fullName,
      userEmail: profile.email,
      deviceId: activeDevice.deviceId,
      deviceCode: activeDevice.deviceCode,
      deviceName: activeDevice.deviceName,
    });
    await refreshLocalState();
    if (!res.ok) {
      setLastSyncError(res.message ?? 'Device re-verification failed.');
      return false;
    }
    setLastSyncError(null);
    return true;
  }, [isOnline, accessToken, activeMembership, profile, activeDevice, refreshLocalState]);

  const refreshCatalogNow = useCallback(async (): Promise<boolean> => {
    if (!isOnline || !accessToken || !businessId || !userId || !activeDevice) {
      return false;
    }
    const res = await refreshPartitionOfflineCatalog({
      accessToken,
      businessId,
      userId,
      deviceId: activeDevice.deviceId,
    });
    await refreshLocalState();
    if (!res.ok) {
      setLastSyncError(res.errorMessage ?? 'Unable to refresh offline snapshot.');
      return false;
    }
    setLastSyncError(null);
    return true;
  }, [isOnline, accessToken, businessId, userId, activeDevice, refreshLocalState]);

  const syncNow = useCallback(async (): Promise<SyncCycleSummary | null> => {
    if (!isOnline || !accessToken || !activeMembership || !profile || !activeDevice) {
      return null;
    }
    setIsSyncing(true);
    setLastSyncError(null);
    try {
      const summary = await runPartitionSyncCycle({
        accessToken,
        membership: activeMembership,
        userId: profile.id,
        userFullName: profile.fullName,
        userEmail: profile.email,
        deviceId: activeDevice.deviceId,
        deviceCode: activeDevice.deviceCode,
        deviceName: activeDevice.deviceName,
      });
      setLastSyncSummary(summary);
      if (!summary.ok && summary.message) {
        setLastSyncError(summary.message);
      }
      await refreshLocalState();
      return summary;
    } finally {
      setIsSyncing(false);
    }
  }, [isOnline, accessToken, activeMembership, profile, activeDevice, refreshLocalState]);

  // Automatic reconnect workflow: revalidate live account/membership/permissions/device and replay pending queue
  useEffect(() => {
    const previouslyOffline = wasOfflineRef.current;
    wasOfflineRef.current = !isOnline;

    if (!isOnline || !previouslyOffline) {
      return;
    }

    let cancelled = false;
    const handleReconnect = async () => {
      if (accessToken) {
        await refreshAccount();
      }
      if (cancelled || !accessToken || !activeMembership || !profile || !activeDevice) {
        return;
      }
      const summary = await syncNow();
      if (cancelled || !summary || summary.skippedConcurrent) {
        return;
      }
      if (!summary.ok && summary.message) {
        pushToast(summary.message, 'error');
      } else if (summary.processedCount > 0) {
        const parts: string[] = [];
        if (summary.acceptedCount > 0) parts.push(`${summary.acceptedCount} accepted`);
        if (summary.conflictCount > 0) parts.push(`${summary.conflictCount} conflict(s)`);
        if (summary.rejectedCount > 0) parts.push(`${summary.rejectedCount} rejected`);
        pushToast(
          `Reconnect sync completed: ${parts.join(', ')}.`,
          summary.conflictCount > 0 || summary.rejectedCount > 0 ? 'info' : 'success',
        );
      }
    };

    void handleReconnect();
    return () => {
      cancelled = true;
    };
  }, [
    isOnline,
    accessToken,
    activeMembership,
    profile,
    activeDevice,
    refreshAccount,
    syncNow,
    pushToast,
  ]);

  const getLogoutPendingSummary = useCallback(async (): Promise<PartitionCounts> => {
    if (!userId) {
      return EMPTY_COUNTS;
    }
    const dexieCounts = await getUserUnresolvedFinancialCounts(userId);
    const legacyPending = businessId ? getTotalQueuedOfflineCount(businessId) : 0;
    return {
      ...dexieCounts,
      pending: dexieCounts.pending + legacyPending,
      unresolvedFinancial: dexieCounts.unresolvedFinancial + legacyPending,
    };
  }, [userId, businessId]);

  const requestPersistentStorage = useCallback(async (): Promise<boolean> => {
    const granted = await requestPersistentBrowserStorage();
    const updated = await getStorageHealthSnapshot();
    setStorageHealth(updated);
    return granted;
  }, []);

  const authEval = useMemo(() => evaluateGrantAuthorization(deviceGrant), [deviceGrant]);

  const totalUnresolvedCount = counts.unresolvedFinancial + legacyQueuedCount;

  const value = useMemo<OfflineSyncContextValue>(
    () => ({
      isOnline,
      activeDevice,
      deviceGrant,
      grantStatus: authEval.status,
      msRemaining: authEval.msRemaining,
      canWriteOffline: authEval.canWriteOffline,
      counts,
      legacyQueuedCount,
      totalUnresolvedCount,
      isSyncing,
      lastSyncSummary,
      lastSyncError,
      storageHealth,
      syncNow,
      refreshCatalogNow,
      reverifyDeviceNow,
      linkDevice,
      getLogoutPendingSummary,
      requestPersistentStorage,
      refreshLocalState,
    }),
    [
      isOnline,
      activeDevice,
      deviceGrant,
      authEval.status,
      authEval.msRemaining,
      authEval.canWriteOffline,
      counts,
      legacyQueuedCount,
      totalUnresolvedCount,
      isSyncing,
      lastSyncSummary,
      lastSyncError,
      storageHealth,
      syncNow,
      refreshCatalogNow,
      reverifyDeviceNow,
      linkDevice,
      getLogoutPendingSummary,
      requestPersistentStorage,
      refreshLocalState,
    ],
  );

  return <OfflineSyncContext.Provider value={value}>{children}</OfflineSyncContext.Provider>;
}

export function useOfflineSync(): OfflineSyncContextValue {
  return useContext(OfflineSyncContext);
}
