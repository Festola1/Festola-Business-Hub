import Dexie, { type Table } from 'dexie';
import type {
  ClientSyncOperationPayload,
  CustomerItem,
  ExpenseCategoryItem,
  ProductItem,
} from './commerce-api';
import type { SubscriptionStatus } from './identity-api';
import type { ClientBusinessRole, ClientPermission } from './permissions';
import { emitWorkspaceEvent } from './workspace-events';

export type OfflineOperationType = ClientSyncOperationPayload['operationType'];

export type OfflineOperationStatus = 'pending' | 'syncing' | 'synced' | 'conflict' | 'rejected';

export interface OfflineDeviceGrantRecord {
  partitionKey: string; // `${businessId}:${userId}:${deviceId}`
  businessId: string;
  userId: string;
  deviceId: string;
  deviceCode: string;
  deviceName: string;
  businessName: string;
  currencyCode: string;
  userFullName: string;
  userEmail: string;
  role: ClientBusinessRole;
  effectivePermissions: ClientPermission[];
  subscriptionStatus: SubscriptionStatus;
  verifiedAt: string;
  offlineExpiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  updatedAt: string;
}

export interface OfflineCatalogCacheRecord {
  partitionKey: string; // `${businessId}:${userId}:${deviceId}`
  businessId: string;
  userId: string;
  deviceId: string;
  syncCursor: string;
  businessConfig: Record<string, unknown> | null;
  products: ProductItem[];
  customers: CustomerItem[];
  expenseCategories: ExpenseCategoryItem[];
  updatedAt: string;
}

export interface OfflineQueueItemRecord {
  clientOperationUuid: string;
  idempotencyKey: string;
  partitionKey: string; // `${businessId}:${userId}:${deviceId}`
  businessId: string;
  userId: string;
  deviceId: string;
  operationType: OfflineOperationType;
  occurredAt: string;
  status: OfflineOperationStatus;
  summaryTitle: string;
  summaryDetail: string;
  amount: string | null;
  offlineReceiptNumber: string | null;
  attempts: number;
  lastAttemptAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  serverEntityId: string | null;
  serverReceiptNumber: string | null;
  conflictId: string | null;
  payload: ClientSyncOperationPayload;
  createdAt: string;
  updatedAt: string;
}

export interface OfflineLocalReceiptItem {
  productId: string;
  productName: string;
  quantity: string;
  unitPrice: string;
  discountAmount: string;
  lineTotal: string;
}

export interface OfflineLocalReceiptRecord {
  clientOperationUuid: string;
  offlineReceiptNumber: string;
  partitionKey: string;
  businessId: string;
  userId: string;
  deviceId: string;
  businessName: string;
  currencyCode: string;
  cashierName: string;
  customerName: string | null;
  occurredAt: string;
  items: OfflineLocalReceiptItem[];
  subtotalAmount: string;
  taxAmount: string;
  totalAmount: string;
  cashTendered: string;
  changeDue: string;
  receiptFooter: string | null;
  syncStatus: OfflineOperationStatus;
  serverSaleId: string | null;
  serverSaleNumber: string | null;
  updatedAt: string;
}

export interface OfflineMetaRecord {
  key: string;
  value: unknown;
  updatedAt: string;
}

export interface PartitionCounts {
  pending: number;
  syncing: number;
  synced: number;
  conflict: number;
  rejected: number;
  unresolvedFinancial: number;
}

export interface StorageHealthSnapshot {
  supported: boolean;
  persisted: boolean | null;
  usageBytes: number | null;
  quotaBytes: number | null;
  usagePercent: number | null;
  browserFamily: 'chromium' | 'ios_safari' | 'safari' | 'firefox' | 'other';
  likelyPrivateMode: boolean;
  evictionRisk: 'low' | 'moderate' | 'high';
  advisory: string;
}

export const OFFLINE_GRANT_EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000; // 24h warning before 7-day expiry

export function buildPartitionKey(businessId: string, userId: string, deviceId: string): string {
  return `${businessId}:${userId}:${deviceId}`;
}

export function generateOperationUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

class FestolaOfflineDexieDatabase extends Dexie {
  deviceGrants!: Table<OfflineDeviceGrantRecord, string>;
  catalogCache!: Table<OfflineCatalogCacheRecord, string>;
  offlineQueue!: Table<OfflineQueueItemRecord, string>;
  localReceipts!: Table<OfflineLocalReceiptRecord, string>;
  syncMeta!: Table<OfflineMetaRecord, string>;

  constructor(name = 'festola_offline_hub_dexie_v1') {
    super(name);
    this.version(1).stores({
      deviceGrants:
        'partitionKey, [businessId+userId+deviceId], [businessId+userId], businessId, userId, deviceId, updatedAt',
      catalogCache:
        'partitionKey, [businessId+userId+deviceId], businessId, userId, syncCursor, updatedAt',
      offlineQueue:
        'clientOperationUuid, &idempotencyKey, partitionKey, [businessId+userId+deviceId], [partitionKey+status], [businessId+userId], [businessId+status], occurredAt, status, operationType',
      localReceipts:
        'clientOperationUuid, offlineReceiptNumber, partitionKey, [businessId+userId+deviceId], businessId, occurredAt, syncStatus',
      syncMeta: 'key, updatedAt',
    });
  }
}

let dbInstance: FestolaOfflineDexieDatabase | null = null;

export function getOfflineDb(): FestolaOfflineDexieDatabase {
  if (!dbInstance) {
    dbInstance = new FestolaOfflineDexieDatabase();
  }
  return dbInstance;
}

export function isIndexedDbAvailable(): boolean {
  try {
    return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
  } catch {
    return false;
  }
}

export async function resetOfflineDbForTests(): Promise<void> {
  if (dbInstance) {
    dbInstance.close();
    await Dexie.delete(dbInstance.name);
    dbInstance = null;
  } else if (isIndexedDbAvailable()) {
    await Dexie.delete('festola_offline_hub_dexie_v1');
  }
}

// ============================================================================
// Device Grants & Offline Reopen State (No raw secrets or payment credentials)
// ============================================================================

export async function upsertDeviceGrant(
  grant: Omit<OfflineDeviceGrantRecord, 'partitionKey' | 'updatedAt'>,
): Promise<OfflineDeviceGrantRecord> {
  const now = new Date().toISOString();
  const partitionKey = buildPartitionKey(grant.businessId, grant.userId, grant.deviceId);
  const record: OfflineDeviceGrantRecord = {
    ...grant,
    partitionKey,
    updatedAt: now,
  };
  if (!isIndexedDbAvailable()) {
    return record;
  }
  const db = getOfflineDb();
  await db.deviceGrants.put(record);
  await db.syncMeta.put({
    key: 'lastActiveGrantPartition',
    value: partitionKey,
    updatedAt: now,
  });
  return record;
}

export async function getDeviceGrant(
  businessId: string,
  userId: string,
  deviceId: string,
): Promise<OfflineDeviceGrantRecord | null> {
  if (!isIndexedDbAvailable()) {
    return null;
  }
  const db = getOfflineDb();
  const found = await db.deviceGrants.get(buildPartitionKey(businessId, userId, deviceId));
  return found ?? null;
}

export async function getLatestDeviceGrantForUserBusiness(
  businessId: string,
  userId: string,
): Promise<OfflineDeviceGrantRecord | null> {
  if (!isIndexedDbAvailable()) {
    return null;
  }
  const db = getOfflineDb();
  const matches = await db.deviceGrants
    .where('[businessId+userId]')
    .equals([businessId, userId])
    .toArray();
  if (matches.length === 0) {
    return null;
  }
  matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return matches[0] ?? null;
}

export async function listDeviceGrantsForUser(userId: string): Promise<OfflineDeviceGrantRecord[]> {
  if (!isIndexedDbAvailable()) {
    return [];
  }
  const db = getOfflineDb();
  return db.deviceGrants.where('userId').equals(userId).toArray();
}

export async function getLastActiveOfflineGrant(): Promise<OfflineDeviceGrantRecord | null> {
  if (!isIndexedDbAvailable()) {
    return null;
  }
  const db = getOfflineDb();
  const meta = await db.syncMeta.get('lastActiveGrantPartition');
  if (!meta || typeof meta.value !== 'string') {
    return null;
  }
  const grant = await db.deviceGrants.get(meta.value);
  return grant ?? null;
}

export async function clearLastActiveOfflineGrantPointer(): Promise<void> {
  if (!isIndexedDbAvailable()) {
    return;
  }
  const db = getOfflineDb();
  await db.syncMeta.delete('lastActiveGrantPartition');
}

export function evaluateGrantAuthorization(
  grant: OfflineDeviceGrantRecord | null,
  nowMs = Date.now(),
): {
  status: 'unlinked' | 'active' | 'expiring_soon' | 'expired' | 'revoked';
  msRemaining: number;
  canWriteOffline: boolean;
} {
  if (!grant) {
    return { status: 'unlinked', msRemaining: 0, canWriteOffline: false };
  }
  if (grant.revokedAt) {
    return { status: 'revoked', msRemaining: 0, canWriteOffline: false };
  }
  const expiresMs = Date.parse(grant.offlineExpiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return { status: 'expired', msRemaining: 0, canWriteOffline: false };
  }
  const msRemaining = expiresMs - nowMs;
  if (msRemaining <= OFFLINE_GRANT_EXPIRY_WARNING_MS) {
    return { status: 'expiring_soon', msRemaining, canWriteOffline: true };
  }
  return { status: 'active', msRemaining, canWriteOffline: true };
}

export async function markDeviceGrantRevokedAndWipeCache(
  businessId: string,
  userId: string,
  deviceId: string,
  reason = 'This device was revoked by an administrator.',
): Promise<void> {
  if (!isIndexedDbAvailable()) {
    return;
  }
  const db = getOfflineDb();
  const partitionKey = buildPartitionKey(businessId, userId, deviceId);
  const now = new Date().toISOString();

  await db.transaction('rw', db.deviceGrants, db.catalogCache, db.syncMeta, async () => {
    const existing = await db.deviceGrants.get(partitionKey);
    if (existing) {
      await db.deviceGrants.put({
        ...existing,
        revokedAt: now,
        revokedReason: reason,
        updatedAt: now,
      });
    }
    // Immediately wipe cached operational catalog & customer PII on revocation.
    // Note: unresolved financial entries in offlineQueue remain inspectable until cleared or audited.
    await db.catalogCache.delete(partitionKey);
    const meta = await db.syncMeta.get('lastActiveGrantPartition');
    if (meta?.value === partitionKey) {
      await db.syncMeta.delete('lastActiveGrantPartition');
    }
  });

  emitWorkspaceEvent(businessId, ['sync', 'products', 'customers']);
}

export async function markDeviceGrantExpired(
  businessId: string,
  userId: string,
  deviceId: string,
): Promise<void> {
  if (!isIndexedDbAvailable()) {
    return;
  }
  const db = getOfflineDb();
  const partitionKey = buildPartitionKey(businessId, userId, deviceId);
  const existing = await db.deviceGrants.get(partitionKey);
  if (!existing) {
    return;
  }
  const pastIso = new Date(Date.now() - 1000).toISOString();
  await db.deviceGrants.put({
    ...existing,
    offlineExpiresAt: pastIso,
    updatedAt: new Date().toISOString(),
  });
  emitWorkspaceEvent(businessId, ['sync']);
}

// ============================================================================
// Role-Minimized Catalog Cache (Strictly Partitioned)
// ============================================================================

export async function savePartitionCatalogCache(
  input: Omit<OfflineCatalogCacheRecord, 'partitionKey' | 'updatedAt'>,
): Promise<OfflineCatalogCacheRecord> {
  const partitionKey = buildPartitionKey(input.businessId, input.userId, input.deviceId);
  const now = new Date().toISOString();

  // Enforce customer PII minimization before persisting to IndexedDB
  const minimizedCustomers: CustomerItem[] = input.customers.map((c) => ({
    ...c,
    email: null,
    address: null,
  }));

  const record: OfflineCatalogCacheRecord = {
    ...input,
    customers: minimizedCustomers,
    partitionKey,
    updatedAt: now,
  };
  if (isIndexedDbAvailable()) {
    const db = getOfflineDb();
    await db.catalogCache.put(record);
  }
  return record;
}

export async function loadPartitionCatalogCache(
  businessId: string,
  userId: string,
  deviceId: string,
): Promise<OfflineCatalogCacheRecord | null> {
  if (!isIndexedDbAvailable()) {
    return null;
  }
  const db = getOfflineDb();
  const found = await db.catalogCache.get(buildPartitionKey(businessId, userId, deviceId));
  return found ?? null;
}

export async function applyLocalCatalogStockDelta(
  businessId: string,
  userId: string,
  deviceId: string,
  deltas: Array<{ productId: string; quantityDelta: number }>,
): Promise<void> {
  if (!isIndexedDbAvailable() || deltas.length === 0) {
    return;
  }
  const db = getOfflineDb();
  const partitionKey = buildPartitionKey(businessId, userId, deviceId);
  await db.transaction('rw', db.catalogCache, async () => {
    const cache = await db.catalogCache.get(partitionKey);
    if (!cache) {
      return;
    }
    const deltaMap = new Map<string, number>();
    for (const d of deltas) {
      deltaMap.set(d.productId, (deltaMap.get(d.productId) ?? 0) + d.quantityDelta);
    }
    const updatedProducts = cache.products.map((p) => {
      const change = deltaMap.get(p.id);
      if (change === undefined) {
        return p;
      }
      const current = Number(p.onHand);
      const next = Number.isFinite(current) ? current + change : change;
      return {
        ...p,
        onHand: next.toFixed(3),
      };
    });
    await db.catalogCache.put({
      ...cache,
      products: updatedProducts,
      updatedAt: new Date().toISOString(),
    });
  });
}

// ============================================================================
// Durable Offline Queue (UUID Operation ID + Unique Idempotency Key)
// ============================================================================

export async function nextDexieOfflineReceiptNumber(
  businessId: string,
  deviceId: string,
  deviceCode: string,
): Promise<string> {
  const prefix = deviceCode
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase()
    .slice(0, 4)
    .padEnd(4, 'X');

  let nextSeq = 1;
  if (isIndexedDbAvailable()) {
    const db = getOfflineDb();
    const metaKey = `receiptSeq:${businessId}:${deviceId}`;
    await db.transaction('rw', db.syncMeta, async () => {
      const existing = await db.syncMeta.get(metaKey);
      const prev = typeof existing?.value === 'number' ? existing.value : 0;
      nextSeq = prev + 1;
      await db.syncMeta.put({
        key: metaKey,
        value: nextSeq,
        updatedAt: new Date().toISOString(),
      });
    });
  } else {
    nextSeq = Math.floor(Date.now() % 10000);
  }
  return `OFF-${prefix}-${String(nextSeq).padStart(4, '0')}`;
}

export async function enqueueDexieOperation(input: {
  businessId: string;
  userId: string;
  deviceId: string;
  operationType: OfflineOperationType;
  clientOperationUuid?: string;
  idempotencyKey?: string;
  occurredAt?: string;
  summaryTitle: string;
  summaryDetail: string;
  amount?: string | null;
  offlineReceiptNumber?: string | null;
  payload: ClientSyncOperationPayload;
  localReceipt?: Omit<
    OfflineLocalReceiptRecord,
    'clientOperationUuid' | 'partitionKey' | 'syncStatus' | 'serverSaleId' | 'serverSaleNumber' | 'updatedAt'
  >;
}): Promise<OfflineQueueItemRecord> {
  const now = new Date().toISOString();
  const clientOperationUuid = input.clientOperationUuid ?? input.payload.clientOperationUuid ?? generateOperationUuid();
  const idempotencyKey = input.idempotencyKey ?? input.payload.idempotencyKey ?? generateOperationUuid();
  const partitionKey = buildPartitionKey(input.businessId, input.userId, input.deviceId);

  const normalizedPayload: ClientSyncOperationPayload = {
    ...input.payload,
    clientOperationUuid,
    idempotencyKey,
    occurredAt: input.occurredAt ?? input.payload.occurredAt ?? now,
  } as ClientSyncOperationPayload;

  const record: OfflineQueueItemRecord = {
    clientOperationUuid,
    idempotencyKey,
    partitionKey,
    businessId: input.businessId,
    userId: input.userId,
    deviceId: input.deviceId,
    operationType: input.operationType,
    occurredAt: normalizedPayload.occurredAt,
    status: 'pending',
    summaryTitle: input.summaryTitle,
    summaryDetail: input.summaryDetail,
    amount: input.amount ?? null,
    offlineReceiptNumber: input.offlineReceiptNumber ?? null,
    attempts: 0,
    lastAttemptAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    serverEntityId: null,
    serverReceiptNumber: null,
    conflictId: null,
    payload: normalizedPayload,
    createdAt: now,
    updatedAt: now,
  };

  if (isIndexedDbAvailable()) {
    const db = getOfflineDb();
    await db.transaction('rw', db.offlineQueue, db.localReceipts, async () => {
      await db.offlineQueue.put(record);
      if (input.localReceipt) {
        await db.localReceipts.put({
          ...input.localReceipt,
          clientOperationUuid,
          partitionKey,
          syncStatus: 'pending',
          serverSaleId: null,
          serverSaleNumber: null,
          updatedAt: now,
        });
      }
    });
  }

  emitWorkspaceEvent(input.businessId, ['sync', 'sales', 'expenses', 'debts', 'inventory']);
  return record;
}

export async function listPartitionQueueItems(
  businessId: string,
  userId: string,
  deviceId: string,
  statusFilter?: OfflineOperationStatus | 'all',
): Promise<OfflineQueueItemRecord[]> {
  if (!isIndexedDbAvailable()) {
    return [];
  }
  const db = getOfflineDb();
  const partitionKey = buildPartitionKey(businessId, userId, deviceId);
  let items: OfflineQueueItemRecord[];
  if (statusFilter && statusFilter !== 'all') {
    items = await db.offlineQueue
      .where('[partitionKey+status]')
      .equals([partitionKey, statusFilter])
      .toArray();
  } else {
    items = await db.offlineQueue.where('partitionKey').equals(partitionKey).toArray();
  }
  return items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

export async function listUserBusinessQueueItems(
  businessId: string,
  userId: string,
): Promise<OfflineQueueItemRecord[]> {
  if (!isIndexedDbAvailable()) {
    return [];
  }
  const db = getOfflineDb();
  const items = await db.offlineQueue
    .where('[businessId+userId]')
    .equals([businessId, userId])
    .toArray();
  return items.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

export async function getUserUnresolvedFinancialCounts(
  userId: string,
  businessId?: string,
): Promise<PartitionCounts> {
  const empty: PartitionCounts = {
    pending: 0,
    syncing: 0,
    synced: 0,
    conflict: 0,
    rejected: 0,
    unresolvedFinancial: 0,
  };
  if (!isIndexedDbAvailable()) {
    return empty;
  }
  const db = getOfflineDb();
  const items = businessId
    ? await db.offlineQueue.where('[businessId+userId]').equals([businessId, userId]).toArray()
    : await db.offlineQueue.filter((item) => item.userId === userId).toArray();

  for (const item of items) {
    empty[item.status] += 1;
  }
  empty.unresolvedFinancial = empty.pending + empty.syncing + empty.conflict + empty.rejected;
  return empty;
}

export async function getPartitionQueueCounts(
  businessId: string,
  userId: string,
  deviceId: string,
): Promise<PartitionCounts> {
  const counts: PartitionCounts = {
    pending: 0,
    syncing: 0,
    synced: 0,
    conflict: 0,
    rejected: 0,
    unresolvedFinancial: 0,
  };
  const items = await listPartitionQueueItems(businessId, userId, deviceId, 'all');
  for (const item of items) {
    counts[item.status] += 1;
  }
  counts.unresolvedFinancial = counts.pending + counts.syncing + counts.conflict + counts.rejected;
  return counts;
}

export async function updateQueueItemStatus(
  clientOperationUuid: string,
  patch: Partial<
    Pick<
      OfflineQueueItemRecord,
      | 'status'
      | 'attempts'
      | 'lastAttemptAt'
      | 'lastErrorCode'
      | 'lastErrorMessage'
      | 'serverEntityId'
      | 'serverReceiptNumber'
      | 'conflictId'
    >
  >,
): Promise<OfflineQueueItemRecord | null> {
  if (!isIndexedDbAvailable()) {
    return null;
  }
  const db = getOfflineDb();
  const now = new Date().toISOString();
  let updated: OfflineQueueItemRecord | null = null;

  await db.transaction('rw', db.offlineQueue, db.localReceipts, async () => {
    const existing = await db.offlineQueue.get(clientOperationUuid);
    if (!existing) {
      return;
    }
    updated = {
      ...existing,
      ...patch,
      updatedAt: now,
    };
    await db.offlineQueue.put(updated);

    const receipt = await db.localReceipts.get(clientOperationUuid);
    if (receipt && patch.status) {
      await db.localReceipts.put({
        ...receipt,
        syncStatus: patch.status,
        serverSaleId: patch.serverEntityId ?? receipt.serverSaleId,
        serverSaleNumber: patch.serverReceiptNumber ?? receipt.serverSaleNumber,
        updatedAt: now,
      });
    }
  });

  if (updated) {
    emitWorkspaceEvent((updated as OfflineQueueItemRecord).businessId, ['sync']);
  }
  return updated;
}

export async function retryRejectedQueueItem(clientOperationUuid: string): Promise<boolean> {
  if (!isIndexedDbAvailable()) {
    return false;
  }
  const db = getOfflineDb();
  const existing = await db.offlineQueue.get(clientOperationUuid);
  if (!existing || existing.status !== 'rejected') {
    return false;
  }
  await updateQueueItemStatus(clientOperationUuid, {
    status: 'pending',
    lastErrorCode: null,
    lastErrorMessage: null,
  });
  return true;
}

export async function listPartitionLocalReceipts(
  businessId: string,
  userId: string,
  deviceId: string,
): Promise<OfflineLocalReceiptRecord[]> {
  if (!isIndexedDbAvailable()) {
    return [];
  }
  const db = getOfflineDb();
  const partitionKey = buildPartitionKey(businessId, userId, deviceId);
  const receipts = await db.localReceipts.where('partitionKey').equals(partitionKey).toArray();
  return receipts.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
}

export async function clearEphemeralCachesOnLogout(userId: string): Promise<void> {
  if (!isIndexedDbAvailable()) {
    return;
  }
  const db = getOfflineDb();
  await db.transaction('rw', db.syncMeta, async () => {
    // Clear active offline reopen pointer so a signed-out session cannot auto-reopen
    // while strictly preserving user-scoped offlineQueue & localReceipts for financial safety!
    await db.syncMeta.delete('lastActiveGrantPartition');
    void userId;
  });
}

// ============================================================================
// Storage Eviction & Browser Compatibility Diagnostics
// ============================================================================

export function detectBrowserFamily(): StorageHealthSnapshot['browserFamily'] {
  if (typeof navigator === 'undefined') {
    return 'other';
  }
  const ua = navigator.userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) {
    return 'ios_safari';
  }
  if (ua.includes('firefox')) {
    return 'firefox';
  }
  if (ua.includes('chrome') || ua.includes('edg/') || ua.includes('chromium')) {
    return 'chromium';
  }
  if (ua.includes('safari')) {
    return 'safari';
  }
  return 'other';
}

export async function getStorageHealthSnapshot(): Promise<StorageHealthSnapshot> {
  const browserFamily = detectBrowserFamily();
  const hasStorageApi =
    typeof navigator !== 'undefined' &&
    typeof navigator.storage !== 'undefined' &&
    typeof navigator.storage.estimate === 'function';

  let persisted: boolean | null = null;
  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;
  let usagePercent: number | null = null;

  if (hasStorageApi) {
    try {
      const estimate = await navigator.storage.estimate();
      usageBytes = typeof estimate.usage === 'number' ? estimate.usage : null;
      quotaBytes = typeof estimate.quota === 'number' ? estimate.quota : null;
      if (usageBytes !== null && quotaBytes !== null && quotaBytes > 0) {
        usagePercent = Math.round((usageBytes / quotaBytes) * 1000) / 10;
      }
      if (typeof navigator.storage.persisted === 'function') {
        persisted = await navigator.storage.persisted();
      }
    } catch {
      persisted = null;
    }
  }

  // Heuristic: browsers in Private/Incognito mode typically report a very small quota (< 150 MB)
  const likelyPrivateMode = quotaBytes !== null && quotaBytes > 0 && quotaBytes < 150 * 1024 * 1024;

  let evictionRisk: StorageHealthSnapshot['evictionRisk'] = 'moderate';
  let advisory =
    'Browser storage is best-effort until Persistent Storage is granted. Sync pending offline operations daily.';

  if (likelyPrivateMode) {
    evictionRisk = 'high';
    advisory =
      'Private/Incognito window detected or very low quota. Offline records will be wiped when the browser closes — switch to a standard profile or installed PWA.';
  } else if (browserFamily === 'ios_safari' && !persisted) {
    evictionRisk = 'moderate';
    advisory =
      'iOS Safari applies a 7-day script storage eviction cap for non-installed browser tabs. Install Festola to Home Screen and sync regularly.';
  } else if (persisted === true) {
    evictionRisk = 'low';
    advisory =
      'Persistent Storage is granted. Browser will protect local IndexedDB queues from automatic eviction under normal conditions.';
  }

  return {
    supported: isIndexedDbAvailable(),
    persisted,
    usageBytes,
    quotaBytes,
    usagePercent,
    browserFamily,
    likelyPrivateMode,
    evictionRisk,
    advisory,
  };
}

export async function requestPersistentBrowserStorage(): Promise<boolean> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.storage === 'undefined' ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
