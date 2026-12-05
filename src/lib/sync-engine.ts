import {
  fetchSyncBootstrap,
  pushSyncOperations,
  type ClientSyncOperationResult,
} from './commerce-api';
import {
  checkTenantSession,
  heartbeatRegisteredDevice,
  type TenantMembershipSummary,
} from './identity-api';
import {
  buildPartitionKey,
  generateOperationUuid,
  getDeviceGrant,
  listPartitionQueueItems,
  markDeviceGrantExpired,
  markDeviceGrantRevokedAndWipeCache,
  savePartitionCatalogCache,
  updateQueueItemStatus,
  upsertDeviceGrant,
  type OfflineDeviceGrantRecord,
  type OfflineQueueItemRecord,
} from './offline-db';
import { clearRegisteredLocalDevice, saveOfflineBootstrapCache } from './offline-store';
import { emitWorkspaceEvent } from './workspace-events';

const SYNC_CHUNK_SIZE = 25;
const inFlightPartitions = new Set<string>();

export type RevalidationFailureReason =
  | 'offline'
  | 'session_expired'
  | 'membership_revoked'
  | 'device_revoked'
  | 'device_expired'
  | 'subscription_readonly'
  | 'network_error';

export interface RevalidationResult {
  ok: boolean;
  reason?: RevalidationFailureReason;
  message?: string;
  grant?: OfflineDeviceGrantRecord;
  expiryWarning?: boolean;
}

export interface SyncCycleSummary {
  ok: boolean;
  skippedConcurrent?: boolean;
  failureReason?: RevalidationFailureReason;
  message?: string;
  processedCount: number;
  acceptedCount: number;
  conflictCount: number;
  rejectedCount: number;
  remainingPendingCount: number;
  interrupted?: boolean;
  results: ClientSyncOperationResult[];
}

function isRevokedDeviceApiError(
  error: { code?: string; details?: Record<string, unknown> } | undefined,
): { revoked: boolean; expired: boolean } {
  if (!error) {
    return { revoked: false, expired: false };
  }
  if (error.code === 'DEVICE_REVOKED') {
    const expired = error.details?.expired === true;
    return { revoked: !expired, expired };
  }
  if (error.code === 'PERMISSION_DENIED' && error.details?.reason === 'DEVICE_REVOKED') {
    return { revoked: true, expired: false };
  }
  return { revoked: false, expired: false };
}

/**
 * Revalidates live authentication, active membership, current effective permissions,
 * subscription status, and registered device status on reconnect.
 */
export async function revalidateOnlineSessionAndDevice(params: {
  accessToken: string;
  membership: TenantMembershipSummary;
  userId: string;
  userFullName: string;
  userEmail: string;
  deviceId: string;
  deviceCode: string;
  deviceName?: string;
  currencyCode?: string;
}): Promise<RevalidationResult> {
  const { accessToken, membership, userId, userFullName, userEmail, deviceId, deviceCode } = params;

  const tenantRes = await checkTenantSession(accessToken, membership.businessId, deviceId);
  if (!tenantRes.success || !tenantRes.data) {
    const err = tenantRes.error;
    if (err?.code === 'NETWORK_ERROR') {
      return {
        ok: false,
        reason: 'offline',
        message: 'Unable to reach Festola servers. Operations remain safely queued offline.',
      };
    }
    if (err?.code === 'UNAUTHENTICATED') {
      return {
        ok: false,
        reason: 'session_expired',
        message: 'Your session expired. Sign in online to sync pending offline operations.',
      };
    }
    const devCheck = isRevokedDeviceApiError(err);
    if (devCheck.revoked) {
      await markDeviceGrantRevokedAndWipeCache(
        membership.businessId,
        userId,
        deviceId,
        err?.message ?? 'This device was revoked.',
      );
      clearRegisteredLocalDevice(membership.businessId);
      return {
        ok: false,
        reason: 'device_revoked',
        message:
          err?.message ??
          'This device has been revoked. Local cached data was wiped and sync is blocked.',
      };
    }
    if (devCheck.expired) {
      await markDeviceGrantExpired(membership.businessId, userId, deviceId);
      return {
        ok: false,
        reason: 'device_expired',
        message:
          err?.message ??
          'Offline authorization window expired. Re-verify this device online before syncing.',
      };
    }
    return {
      ok: false,
      reason: 'membership_revoked',
      message: err?.message ?? 'Your business membership or role could not be verified.',
    };
  }

  const heartbeatRes = await heartbeatRegisteredDevice(accessToken, membership.businessId, deviceId);
  if (!heartbeatRes.success || !heartbeatRes.data) {
    const err = heartbeatRes.error;
    const devCheck = isRevokedDeviceApiError(err);
    if (devCheck.revoked) {
      await markDeviceGrantRevokedAndWipeCache(
        membership.businessId,
        userId,
        deviceId,
        err?.message ?? 'This device was revoked.',
      );
      clearRegisteredLocalDevice(membership.businessId);
      return {
        ok: false,
        reason: 'device_revoked',
        message:
          err?.message ??
          'This device has been revoked. Local cached data was wiped and sync is blocked.',
      };
    }
    if (err?.code === 'NETWORK_ERROR') {
      return {
        ok: false,
        reason: 'offline',
        message: 'Connection dropped while verifying device status.',
      };
    }
    return {
      ok: false,
      reason: 'device_expired',
      message: err?.message ?? 'Unable to verify registered offline device.',
    };
  }

  const liveTenant = tenantRes.data;
  const liveDevice = heartbeatRes.data.device;
  const grant = await upsertDeviceGrant({
    businessId: membership.businessId,
    userId,
    deviceId: liveDevice.id,
    deviceCode: liveDevice.deviceCode || deviceCode,
    deviceName: params.deviceName ?? liveDevice.deviceName ?? `Device ${deviceCode}`,
    businessName: membership.businessName,
    currencyCode: params.currencyCode ?? 'NGN',
    userFullName,
    userEmail,
    role: liveTenant.role,
    effectivePermissions: liveTenant.effectivePermissions,
    subscriptionStatus: liveTenant.subscriptionStatus,
    verifiedAt: new Date().toISOString(),
    offlineExpiresAt: liveDevice.offlineExpiresAt,
    revokedAt: null,
    revokedReason: null,
  });

  if (
    liveTenant.subscriptionStatus === 'read_only' ||
    liveTenant.subscriptionStatus === 'cancelled'
  ) {
    return {
      ok: false,
      reason: 'subscription_readonly',
      message:
        'Subscription is in read-only mode. Renew online to sync pending offline operations.',
      grant,
      expiryWarning: heartbeatRes.data.expiryWarning,
    };
  }

  return {
    ok: true,
    grant,
    expiryWarning: heartbeatRes.data.expiryWarning,
  };
}

/**
 * Downloads and stores a role-minimized offline snapshot (products, minimized customers,
 * active expense categories) into the caller's partitioned Dexie cache.
 */
export async function refreshPartitionOfflineCatalog(params: {
  accessToken: string;
  businessId: string;
  userId: string;
  deviceId: string;
}): Promise<{
  ok: boolean;
  productsCount?: number;
  customersCount?: number;
  categoriesCount?: number;
  revoked?: boolean;
  expired?: boolean;
  errorMessage?: string;
}> {
  const res = await fetchSyncBootstrap(params.accessToken, params.businessId, params.deviceId);
  if (!res.success || !res.data) {
    const devCheck = isRevokedDeviceApiError(res.error);
    if (devCheck.revoked) {
      await markDeviceGrantRevokedAndWipeCache(
        params.businessId,
        params.userId,
        params.deviceId,
        res.error?.message,
      );
      clearRegisteredLocalDevice(params.businessId);
      return { ok: false, revoked: true, errorMessage: res.error?.message };
    }
    if (devCheck.expired) {
      await markDeviceGrantExpired(params.businessId, params.userId, params.deviceId);
      return { ok: false, expired: true, errorMessage: res.error?.message };
    }
    return {
      ok: false,
      errorMessage: res.error?.message ?? 'Unable to refresh offline snapshot.',
    };
  }

  const data = res.data;
  await savePartitionCatalogCache({
    businessId: params.businessId,
    userId: params.userId,
    deviceId: params.deviceId,
    syncCursor: data.syncCursor,
    businessConfig: data.business,
    products: data.products,
    customers: data.customers,
    expenseCategories: data.expenseCategories ?? [],
  });

  // Also keep legacy offline-store mirror updated for backward compatibility
  saveOfflineBootstrapCache(params.businessId, {
    syncCursor: data.syncCursor,
    products: data.products,
    customers: data.customers,
    expenseCategories: data.expenseCategories ?? [],
  });

  // Update grant expiry if returned in bootstrap
  if (data.device?.offlineExpiresAt) {
    const existingGrant = await getDeviceGrant(params.businessId, params.userId, params.deviceId);
    if (existingGrant && !existingGrant.revokedAt) {
      await upsertDeviceGrant({
        ...existingGrant,
        offlineExpiresAt: data.device.offlineExpiresAt,
        verifiedAt: new Date().toISOString(),
      });
    }
  }

  return {
    ok: true,
    productsCount: data.products.length,
    customersCount: data.customers.length,
    categoriesCount: (data.expenseCategories ?? []).length,
  };
}

/**
 * Executes a full reconnect sync cycle for a single `(businessId, userId, deviceId)` partition:
 * 1. Revalidates session, membership, live permissions, subscription, and device status.
 * 2. Recovers any previously interrupted `syncing` operations safely.
 * 3. Pushes pending operations in FIFO chunks using stable UUIDs & per-operation idempotency keys.
 * 4. Updates Dexie statuses (`synced`, `conflict`, `rejected`) without ever discarding unresolved items.
 * 5. Refreshes the role-minimized local catalog snapshot.
 */
export async function runPartitionSyncCycle(params: {
  accessToken: string;
  membership: TenantMembershipSummary;
  userId: string;
  userFullName: string;
  userEmail: string;
  deviceId: string;
  deviceCode: string;
  deviceName?: string;
  currencyCode?: string;
  skipRevalidation?: boolean;
}): Promise<SyncCycleSummary> {
  const partitionKey = buildPartitionKey(
    params.membership.businessId,
    params.userId,
    params.deviceId,
  );
  if (inFlightPartitions.has(partitionKey)) {
    return {
      ok: true,
      skippedConcurrent: true,
      processedCount: 0,
      acceptedCount: 0,
      conflictCount: 0,
      rejectedCount: 0,
      remainingPendingCount: 0,
      results: [],
    };
  }

  inFlightPartitions.add(partitionKey);
  try {
    if (!params.skipRevalidation) {
      const reval = await revalidateOnlineSessionAndDevice(params);
      if (!reval.ok) {
        const currentPending = await listPartitionQueueItems(
          params.membership.businessId,
          params.userId,
          params.deviceId,
          'pending',
        );
        return {
          ok: false,
          failureReason: reval.reason,
          message: reval.message,
          processedCount: 0,
          acceptedCount: 0,
          conflictCount: 0,
          rejectedCount: 0,
          remainingPendingCount: currentPending.length,
          results: [],
        };
      }
    }

    // Recover any items left in `syncing` by an earlier browser crash or interrupted network drop
    const allItems = await listPartitionQueueItems(
      params.membership.businessId,
      params.userId,
      params.deviceId,
      'all',
    );
    const toPush: OfflineQueueItemRecord[] = allItems.filter(
      (item) => item.status === 'pending' || item.status === 'syncing',
    );

    if (toPush.length === 0) {
      await refreshPartitionOfflineCatalog({
        accessToken: params.accessToken,
        businessId: params.membership.businessId,
        userId: params.userId,
        deviceId: params.deviceId,
      });
      return {
        ok: true,
        processedCount: 0,
        acceptedCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        remainingPendingCount: 0,
        results: [],
      };
    }

    const collectedResults: ClientSyncOperationResult[] = [];
    let acceptedCount = 0;
    let conflictCount = 0;
    let rejectedCount = 0;
    let interrupted = false;
    let failureReason: RevalidationFailureReason | undefined;
    let failureMessage: string | undefined;

    for (let offset = 0; offset < toPush.length; offset += SYNC_CHUNK_SIZE) {
      const chunk = toPush.slice(offset, offset + SYNC_CHUNK_SIZE);
      const attemptTime = new Date().toISOString();

      for (const op of chunk) {
        await updateQueueItemStatus(op.clientOperationUuid, {
          status: 'syncing',
          attempts: op.attempts + 1,
          lastAttemptAt: attemptTime,
        });
      }

      const pushRes = await pushSyncOperations(
        params.accessToken,
        params.membership.businessId,
        params.deviceId,
        chunk.map((op) => ({
          ...op.payload,
          clientOperationUuid: op.clientOperationUuid,
          idempotencyKey: op.idempotencyKey,
          occurredAt: op.occurredAt,
        })),
        generateOperationUuid(),
      );

      if (!pushRes.success || !pushRes.data) {
        // Safely roll chunk back to `pending` so interrupted sync resumes idempotently later
        for (const op of chunk) {
          await updateQueueItemStatus(op.clientOperationUuid, {
            status: 'pending',
            lastErrorCode: pushRes.error?.code ?? 'NETWORK_ERROR',
            lastErrorMessage: pushRes.error?.message ?? 'Sync interrupted before server response.',
          });
        }

        const devCheck = isRevokedDeviceApiError(pushRes.error);
        if (devCheck.revoked) {
          await markDeviceGrantRevokedAndWipeCache(
            params.membership.businessId,
            params.userId,
            params.deviceId,
            pushRes.error?.message,
          );
          clearRegisteredLocalDevice(params.membership.businessId);
          failureReason = 'device_revoked';
          failureMessage = pushRes.error?.message;
        } else if (devCheck.expired) {
          await markDeviceGrantExpired(
            params.membership.businessId,
            params.userId,
            params.deviceId,
          );
          failureReason = 'device_expired';
          failureMessage = pushRes.error?.message;
        } else if (pushRes.error?.code === 'UNAUTHENTICATED') {
          failureReason = 'session_expired';
          failureMessage = pushRes.error.message;
        } else {
          failureReason = 'network_error';
          failureMessage = pushRes.error?.message ?? 'Sync interrupted. Remaining operations stay pending.';
        }
        interrupted = true;
        break;
      }

      const resultByUuid = new Map<string, ClientSyncOperationResult>();
      for (const r of pushRes.data.results) {
        resultByUuid.set(r.clientOperationUuid, r);
        collectedResults.push(r);
      }

      for (const op of chunk) {
        const verdict = resultByUuid.get(op.clientOperationUuid);
        if (!verdict) {
          // Unexpected missing result for an item in chunk — preserve as pending, never discard!
          await updateQueueItemStatus(op.clientOperationUuid, {
            status: 'pending',
            lastErrorCode: 'INCOMPLETE_RESPONSE',
            lastErrorMessage: 'Server did not return a verdict for this operation; kept pending.',
          });
          continue;
        }

        const resolvedVerdict =
          verdict.verdict ??
          (verdict.status === 'applied'
            ? 'accepted'
            : verdict.status === 'rejected'
              ? 'rejected'
              : 'conflict');

        if (resolvedVerdict === 'accepted') {
          acceptedCount += 1;
          await updateQueueItemStatus(op.clientOperationUuid, {
            status: 'synced',
            serverEntityId: verdict.entityId ?? null,
            serverReceiptNumber: verdict.receiptNumber ?? null,
            lastErrorCode: null,
            lastErrorMessage: null,
          });
        } else if (resolvedVerdict === 'conflict') {
          conflictCount += 1;
          await updateQueueItemStatus(op.clientOperationUuid, {
            status: 'conflict',
            serverEntityId: verdict.entityId ?? null,
            serverReceiptNumber: verdict.receiptNumber ?? null,
            conflictId: verdict.conflictId ?? null,
            lastErrorCode: verdict.errorCode ?? 'SYNC_CONFLICT',
            lastErrorMessage:
              verdict.reason ?? 'Conflict detected during sync. Review required before closing.',
          });
        } else {
          rejectedCount += 1;
          await updateQueueItemStatus(op.clientOperationUuid, {
            status: 'rejected',
            lastErrorCode: verdict.errorCode ?? 'REJECTED',
            lastErrorMessage:
              verdict.reason ?? 'Operation was rejected by server validation. Preserved for review.',
          });
        }
      }
    }

    if (!interrupted) {
      await refreshPartitionOfflineCatalog({
        accessToken: params.accessToken,
        businessId: params.membership.businessId,
        userId: params.userId,
        deviceId: params.deviceId,
      });
    }

    emitWorkspaceEvent(params.membership.businessId, [
      'sync',
      'sales',
      'inventory',
      'expenses',
      'debts',
      'customers',
    ]);

    const remainingPending = await listPartitionQueueItems(
      params.membership.businessId,
      params.userId,
      params.deviceId,
      'pending',
    );

    return {
      ok: !interrupted,
      failureReason,
      message: failureMessage,
      processedCount: collectedResults.length,
      acceptedCount,
      conflictCount,
      rejectedCount,
      remainingPendingCount: remainingPending.length,
      interrupted,
      results: collectedResults,
    };
  } finally {
    inFlightPartitions.delete(partitionKey);
  }
}
