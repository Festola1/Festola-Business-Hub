import {
  FileText,
  FolderPlus,
  History,
  Paperclip,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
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
  correctExpense,
  createExpense,
  createExpenseCategory,
  fetchExpenseAttachmentBlob,
  fetchExpenseAuditTrail,
  fetchExpenseCategories,
  fetchExpenses,
  reverseExpense,
  uploadExpenseAttachment,
  type ExpenseAttachmentSummary,
  type ExpenseAuditResponse,
  type ExpenseCategory,
  type ExpenseItem,
} from '../../lib/commerce-api';
import { formatDateOnly, formatDateTime, formatMoney, todayIsoDate } from '../../lib/format';
import {
  enqueueDexieOperation,
  generateOperationUuid,
  listPartitionQueueItems,
  loadPartitionCatalogCache,
  type OfflineQueueItemRecord,
} from '../../lib/offline-db';
import { getRegisteredLocalDevice, loadOfflineBootstrapCache } from '../../lib/offline-store';
import { canMembershipAccess } from '../../lib/permissions';

const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
]);
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Unable to read selected file.'));
    reader.readAsDataURL(file);
  });
}

function paymentMethodLabel(method: 'cash' | 'transfer' | 'pos_card'): string {
  if (method === 'pos_card') return 'POS Card';
  if (method === 'transfer') return 'Bank Transfer';
  return 'Cash';
}

function formatAuditAction(action: string): string {
  switch (action) {
    case 'expense.posted':
      return 'Posted';
    case 'expense.corrected':
      return 'Corrected (Reversed & Reposted)';
    case 'expense.reversed':
      return 'Reversed';
    default:
      return action;
  }
}

export default function ExpensesPage() {
  const { accessToken, profile, activeMembership, tenantEpoch } = useAuth();
  const isOnline = useOnlineStatus();
  const { activeDevice, grantStatus, refreshLocalState } = useOfflineSync();
  const { pushToast } = useToast();

  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [expenses, setExpenses] = useState<ExpenseItem[]>([]);
  const [offlineQueuedExpenses, setOfflineQueuedExpenses] = useState<OfflineQueueItemRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Multi-criteria filters
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [methodFilter, setMethodFilter] = useState<'' | 'cash' | 'transfer' | 'pos_card'>('');
  const [statusFilter, setStatusFilter] = useState<'' | 'posted' | 'reversed'>('');
  const [fromFilter, setFromFilter] = useState('');
  const [toFilter, setToFilter] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  // Add category modal
  const [catOpen, setCatOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [savingCat, setSavingCat] = useState(false);

  // Record expense modal
  const [expOpen, setExpOpen] = useState(false);
  const [expCategoryId, setExpCategoryId] = useState('');
  const [expAmount, setExpAmount] = useState('');
  const [expMethod, setExpMethod] = useState<'cash' | 'transfer' | 'pos_card'>('cash');
  const [expDate, setExpDate] = useState(() => todayIsoDate());
  const [expDescription, setExpDescription] = useState('');
  const [expAttachment, setExpAttachment] = useState<ExpenseAttachmentSummary | null>(null);
  const [uploadingExpAttachment, setUploadingExpAttachment] = useState(false);
  const [savingExp, setSavingExp] = useState(false);

  // Authorized atomic correction modal (reverse + repost)
  const [correctTarget, setCorrectTarget] = useState<ExpenseItem | null>(null);
  const [corrCategoryId, setCorrCategoryId] = useState('');
  const [corrAmount, setCorrAmount] = useState('');
  const [corrMethod, setCorrMethod] = useState<'cash' | 'transfer' | 'pos_card'>('cash');
  const [corrDate, setCorrDate] = useState('');
  const [corrDescription, setCorrDescription] = useState('');
  const [corrReason, setCorrReason] = useState('');
  const [corrAttachment, setCorrAttachment] = useState<ExpenseAttachmentSummary | null>(null);
  const [corrAttachmentTouched, setCorrAttachmentTouched] = useState(false);
  const [uploadingCorrAttachment, setUploadingCorrAttachment] = useState(false);
  const [correcting, setCorrecting] = useState(false);

  // Reverse expense modal
  const [reverseTarget, setReverseTarget] = useState<ExpenseItem | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reversing, setReversing] = useState(false);

  // Audit trail modal
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditData, setAuditData] = useState<ExpenseAuditResponse | null>(null);

  // Controlled receipt preview modal
  const [previewAttachment, setPreviewAttachment] = useState<{
    fileName: string;
    mimeType: string;
    objectUrl: string;
  } | null>(null);
  const [loadingAttachmentId, setLoadingAttachmentId] = useState<string | null>(null);

  const [formError, setFormError] = useState<string | null>(null);

  const canCreateExpense = canMembershipAccess(activeMembership, 'expenses.create');
  const canEditExpense = canMembershipAccess(activeMembership, 'expenses.edit');
  const canReverseExpense = canMembershipAccess(activeMembership, 'expenses.reverse');
  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    return () => {
      if (previewAttachment?.objectUrl) {
        URL.revokeObjectURL(previewAttachment.objectUrl);
      }
    };
  }, [previewAttachment]);

  useEffect(() => {
    if (!activeMembership) {
      return;
    }
    let cancelled = false;
    const userId = profile?.id ?? activeMembership.userId;
    const deviceId =
      activeDevice?.deviceId ?? getRegisteredLocalDevice(activeMembership.businessId)?.deviceId;

    const loadOfflineState = async () => {
      if (deviceId) {
        const [dexieCache, queueItems] = await Promise.all([
          loadPartitionCatalogCache(activeMembership.businessId, userId, deviceId),
          listPartitionQueueItems(activeMembership.businessId, userId, deviceId, 'all'),
        ]);
        if (!cancelled) {
          const cachedCats =
            dexieCache?.expenseCategories ??
            loadOfflineBootstrapCache(activeMembership.businessId)?.expenseCategories ??
            [];
          setCategories(cachedCats);
          setOfflineQueuedExpenses(
            queueItems.filter((q) => q.operationType === 'offline_expense' && q.status !== 'synced'),
          );
          setError(null);
          setLoading(false);
        }
        return;
      }
      const fallback = loadOfflineBootstrapCache(activeMembership.businessId);
      if (!cancelled) {
        setCategories(fallback?.expenseCategories ?? []);
        setOfflineQueuedExpenses([]);
        setError(null);
        setLoading(false);
      }
    };

    if (!isOnline || !accessToken) {
      void loadOfflineState();
      return () => {
        cancelled = true;
      };
    }

    if (deviceId) {
      void listPartitionQueueItems(activeMembership.businessId, userId, deviceId, 'all').then(
        (items) => {
          if (!cancelled) {
            setOfflineQueuedExpenses(
              items.filter((q) => q.operationType === 'offline_expense' && q.status !== 'synced'),
            );
          }
        },
      );
    }

    void Promise.all([
      fetchExpenseCategories(accessToken, activeMembership.businessId),
      fetchExpenses(accessToken, activeMembership.businessId, {
        search: debouncedSearch || undefined,
        categoryId: categoryFilter || undefined,
        paymentMethod: methodFilter || undefined,
        status: statusFilter || undefined,
        from: fromFilter || undefined,
        to: toFilter || undefined,
        limit: 100,
      }),
    ]).then(([catRes, expRes]) => {
      if (cancelled) {
        return;
      }
      if (catRes.success && catRes.data) {
        setCategories(catRes.data.categories);
      }
      if (expRes.success && expRes.data) {
        setExpenses(expRes.data.expenses);
        setError(null);
      } else {
        setError(expRes.error?.message ?? 'Unable to load operating expenses.');
      }
      setLoading(false);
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
    debouncedSearch,
    categoryFilter,
    methodFilter,
    statusFilter,
    fromFilter,
    toFilter,
    reloadTick,
    tenantEpoch,
  ]);

  const categoryNameById = new Map(categories.map((c) => [c.id, c.name]));

  const hasActiveFilters = Boolean(
    searchInput.trim() || categoryFilter || methodFilter || statusFilter || fromFilter || toFilter,
  );

  const clearFilters = () => {
    setLoading(true);
    setSearchInput('');
    setDebouncedSearch('');
    setCategoryFilter('');
    setMethodFilter('');
    setStatusFilter('');
    setFromFilter('');
    setToFilter('');
  };

  const handleUploadReceiptFile = async (
    event: ChangeEvent<HTMLInputElement>,
    target: 'create' | 'correct',
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !accessToken || !activeMembership) {
      return;
    }
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(file.type)) {
      setFormError('Only PDF, JPEG, and PNG receipt files are allowed.');
      return;
    }
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
      setFormError('Receipt attachment must be between 1 byte and 5 MB.');
      return;
    }

    setFormError(null);
    if (target === 'create') {
      setUploadingExpAttachment(true);
    } else {
      setUploadingCorrAttachment(true);
    }

    try {
      const contentBase64 = await readFileAsBase64(file);
      const res = await uploadExpenseAttachment(accessToken, activeMembership.businessId, {
        fileName: file.name,
        mimeType: file.type as 'application/pdf' | 'image/jpeg' | 'image/png',
        contentBase64,
      });

      if (!res.success || !res.data) {
        setFormError(res.error?.message ?? 'Unable to upload receipt attachment.');
        return;
      }

      if (target === 'create') {
        setExpAttachment(res.data.attachment);
      } else {
        setCorrAttachment(res.data.attachment);
        setCorrAttachmentTouched(true);
      }
      pushToast(`Attached "${res.data.attachment.fileName}".`, 'success');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to upload receipt attachment.');
    } finally {
      if (target === 'create') {
        setUploadingExpAttachment(false);
      } else {
        setUploadingCorrAttachment(false);
      }
    }
  };

  const handleOpenAttachment = async (item: ExpenseItem) => {
    if (!accessToken || !activeMembership || !item.attachmentId) {
      return;
    }
    setLoadingAttachmentId(item.attachmentId);
    const result = await fetchExpenseAttachmentBlob(
      accessToken,
      activeMembership.businessId,
      item.attachmentId,
    );
    setLoadingAttachmentId(null);

    if (!result.ok || !result.blob) {
      pushToast(result.errorMessage ?? 'Unable to retrieve receipt attachment.', 'error');
      return;
    }

    const fileName = item.attachment?.fileName ?? 'expense-receipt';
    const mimeType = result.mimeType ?? item.attachment?.mimeType ?? 'application/octet-stream';
    const objectUrl = URL.createObjectURL(result.blob);

    if (mimeType === 'application/pdf') {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      pushToast(`Downloaded "${fileName}".`, 'success');
      return;
    }

    if (previewAttachment?.objectUrl) {
      URL.revokeObjectURL(previewAttachment.objectUrl);
    }
    setPreviewAttachment({ fileName, mimeType, objectUrl });
  };

  const closePreviewAttachment = () => {
    if (previewAttachment?.objectUrl) {
      URL.revokeObjectURL(previewAttachment.objectUrl);
    }
    setPreviewAttachment(null);
  };

  const handleCreateCategory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership) {
      return;
    }
    if (newCatName.trim().length < 2) {
      setFormError('Enter a category name (at least 2 characters).');
      return;
    }
    setSavingCat(true);
    setFormError(null);
    const res = await createExpenseCategory(
      accessToken,
      activeMembership.businessId,
      newCatName.trim(),
    );
    setSavingCat(false);
    if (!res.success || !res.data) {
      setFormError(res.error?.message ?? 'Unable to create expense category.');
      return;
    }
    pushToast(`Category "${res.data.category.name}" created.`, 'success');
    setNewCatName('');
    setCatOpen(false);
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const handleCreateExpense = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeMembership) {
      return;
    }
    const amt = Number(expAmount);
    if (!expCategoryId) {
      setFormError('Select an expense category first.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setFormError('Enter a valid amount greater than zero.');
      return;
    }
    if (expDescription.trim().length < 2) {
      setFormError('Enter a brief description for this expense.');
      return;
    }

    // Durable Dexie offline expense recording
    if (!isOnline) {
      if (grantStatus === 'revoked') {
        setFormError('This device has been revoked. Offline expense recording is blocked.');
        return;
      }
      if (grantStatus === 'expired') {
        setFormError('Offline device authorization expired. Re-verify this device online first.');
        return;
      }
      const localDevice =
        activeDevice ?? getRegisteredLocalDevice(activeMembership.businessId);
      if (!localDevice) {
        setFormError(
          'Link this browser to a registered offline device while online before recording offline expenses.',
        );
        return;
      }

      setSavingExp(true);
      setFormError(null);
      const nowIso = new Date().toISOString();
      const opUuid = generateOperationUuid();
      const idempotencyKey = generateOperationUuid();
      const userId = profile?.id ?? activeMembership.userId;
      const catLabel = categoryNameById.get(expCategoryId) ?? 'Operating Expense';

      await enqueueDexieOperation({
        businessId: activeMembership.businessId,
        userId,
        deviceId: localDevice.deviceId,
        operationType: 'offline_expense',
        clientOperationUuid: opUuid,
        idempotencyKey,
        occurredAt: nowIso,
        summaryTitle: `Offline Expense · ${catLabel}`,
        summaryDetail: expDescription.trim(),
        amount: amt.toFixed(2),
        payload: {
          clientOperationUuid: opUuid,
          idempotencyKey,
          operationType: 'offline_expense',
          occurredAt: nowIso,
          payload: {
            categoryId: expCategoryId,
            amount: amt.toFixed(2),
            paymentMethod: expMethod,
            description: expDescription.trim(),
            incurredOn: expDate,
          },
        },
      });
      setSavingExp(false);
      void refreshLocalState();
      pushToast('Operating expense saved offline to IndexedDB. Pending sync.', 'info');
      setExpOpen(false);
      setExpAmount('');
      setExpDescription('');
      setExpAttachment(null);
      setReloadTick((n) => n + 1);
      return;
    }

    if (!accessToken) {
      return;
    }

    setSavingExp(true);
    setFormError(null);
    const res = await createExpense(accessToken, activeMembership.businessId, {
      categoryId: expCategoryId,
      amount: amt.toFixed(2),
      paymentMethod: expMethod,
      description: expDescription.trim(),
      incurredOn: expDate,
      ...(expAttachment ? { attachmentId: expAttachment.id } : {}),
    });
    setSavingExp(false);

    if (!res.success) {
      setFormError(res.error?.message ?? 'Unable to record operating expense.');
      return;
    }

    pushToast('Operating expense recorded.', 'success');
    setExpOpen(false);
    setExpAmount('');
    setExpDescription('');
    setExpAttachment(null);
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const openCorrectionModal = (item: ExpenseItem) => {
    setFormError(null);
    setCorrectTarget(item);
    setCorrCategoryId(item.categoryId);
    setCorrAmount(item.amount);
    setCorrMethod(item.paymentMethod);
    setCorrDate(item.incurredOn.slice(0, 10));
    setCorrDescription(item.description);
    setCorrReason('');
    setCorrAttachment(item.attachment ?? null);
    setCorrAttachmentTouched(false);
  };

  const handleCorrectExpense = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !correctTarget) {
      return;
    }
    const amt = Number(corrAmount);
    if (!corrCategoryId) {
      setFormError('Select an expense category.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setFormError('Enter a valid amount greater than zero.');
      return;
    }
    if (corrDescription.trim().length < 2) {
      setFormError('Enter a clear expense description.');
      return;
    }
    if (corrReason.trim().length < 5) {
      setFormError('Provide an audit correction reason (at least 5 characters).');
      return;
    }

    setCorrecting(true);
    setFormError(null);
    const res = await correctExpense(accessToken, activeMembership.businessId, correctTarget.id, {
      categoryId: corrCategoryId,
      amount: amt.toFixed(2),
      paymentMethod: corrMethod,
      description: corrDescription.trim(),
      incurredOn: corrDate,
      reason: corrReason.trim(),
      ...(corrAttachmentTouched ? { attachmentId: corrAttachment?.id ?? null } : {}),
    });
    setCorrecting(false);

    if (!res.success) {
      setFormError(res.error?.message ?? 'Unable to post expense correction.');
      return;
    }

    pushToast('Expense corrected via atomic reverse-and-repost.', 'success');
    setCorrectTarget(null);
    setCorrReason('');
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const handleReverseExpense = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !reverseTarget) {
      return;
    }
    if (reverseReason.trim().length < 4) {
      setFormError('Provide a reason (at least 4 characters).');
      return;
    }

    setReversing(true);
    setFormError(null);
    const res = await reverseExpense(
      accessToken,
      activeMembership.businessId,
      reverseTarget.id,
      reverseReason.trim(),
    );
    setReversing(false);
    if (!res.success) {
      setFormError(res.error?.message ?? 'Unable to reverse expense.');
      return;
    }
    pushToast('Expense reversed in the audit ledger.', 'success');
    setReverseTarget(null);
    setReverseReason('');
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const handleOpenAuditTrail = async (item: ExpenseItem) => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setAuditOpen(true);
    setAuditLoading(true);
    setAuditError(null);
    setAuditData(null);

    const res = await fetchExpenseAuditTrail(accessToken, activeMembership.businessId, item.id);
    setAuditLoading(false);
    if (!res.success || !res.data) {
      setAuditError(res.error?.message ?? 'Unable to load expense audit trail.');
      return;
    }
    setAuditData(res.data);
  };

  const postedExpenses = expenses.filter((e) => e.status === 'posted');
  const reversedExpenses = expenses.filter((e) => e.status === 'reversed');
  const postedTotal = postedExpenses.reduce((sum, e) => sum + Number(e.amount || 0), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Operating Expenses"
        description="Track shop rent, utilities, transport, and salaries separately from inventory COGS with controlled receipts and full audit history."
        actions={
          canCreateExpense ? (
            <>
              <Button
                variant="secondary"
                disabled={isReadOnly || !isOnline}
                title={!isOnline ? 'Creating new expense categories requires internet' : undefined}
                onClick={() => {
                  setFormError(null);
                  setCatOpen(true);
                }}
              >
                <FolderPlus className="h-4 w-4" aria-hidden="true" />
                <span>New category</span>
              </Button>
              <Button
                variant="primary"
                disabled={
                  isReadOnly ||
                  (!isOnline && (grantStatus === 'revoked' || grantStatus === 'expired'))
                }
                onClick={() => {
                  setFormError(null);
                  setExpCategoryId(categories[0]?.id ?? '');
                  setExpDate(todayIsoDate());
                  setExpAttachment(null);
                  setExpOpen(true);
                }}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{isOnline ? 'Record expense' : 'Record offline expense'}</span>
              </Button>
            </>
          ) : undefined
        }
      />

      {!isOnline && (
        <CloudOnlyNotice
          featureName="Receipt attachments, category creation, corrections & reversals"
          description="You can record new operating expenses offline using cached categories. Uploading receipt files, creating categories, and posting corrections or reversals require an internet connection."
        />
      )}

      {offlineQueuedExpenses.length > 0 && (
        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#18181B]">
              Local Offline Expenses ({offlineQueuedExpenses.length})
            </h2>
            <span className="text-xs text-[#6B7280]">Saved in IndexedDB · Replays on reconnect</span>
          </div>
          <ul className="mt-3 divide-y divide-[#E4E4E7] text-xs">
            {offlineQueuedExpenses.map((item) => (
              <li key={item.clientOperationUuid} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="truncate font-medium text-[#18181B]">
                    {item.summaryTitle} · {item.summaryDetail}
                  </p>
                  <p className="mt-0.5 font-mono-tabular text-[11px] text-[#6B7280]">
                    {formatDateTime(item.occurredAt)} · Status:{' '}
                    <span className="font-semibold capitalize text-[#D97706]">{item.status}</span>
                    {item.lastErrorMessage ? ` · ${item.lastErrorMessage}` : ''}
                  </p>
                </div>
                <span className="shrink-0 font-mono-tabular font-semibold text-[#18181B]">
                  {item.amount ? formatMoney(item.amount) : '—'}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Posted Operating Expenses</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#18181B]">
            {formatMoney(postedTotal)}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Posted / Reversed Entries</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#18181B]">
            {postedExpenses.length}
            <span className="ml-2 text-xs font-normal text-[#52525B]">
              ({reversedExpenses.length} reversed)
            </span>
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Active Categories</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#18181B]">
            {categories.length}
          </p>
        </Card>
      </div>

      {/* Multi-criteria Filter Bar */}
      <Card className="p-4">
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-6">
          <div className="relative lg:col-span-2">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]"
              aria-hidden="true"
            />
            <Input
              aria-label="Search operating expenses"
              placeholder="Search note, vendor, or correction..."
              className="pl-9"
              value={searchInput}
              onChange={(e) => {
                setLoading(true);
                setSearchInput(e.target.value);
              }}
            />
          </div>

          <Select
            aria-label="Filter by expense category"
            value={categoryFilter}
            onChange={(e) => {
              setLoading(true);
              setCategoryFilter(e.target.value);
            }}
          >
            <option value="">All expense categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter by payment method"
            value={methodFilter}
            onChange={(e) => {
              setLoading(true);
              setMethodFilter(e.target.value as '' | 'cash' | 'transfer' | 'pos_card');
            }}
          >
            <option value="">All payment methods</option>
            <option value="cash">Cash</option>
            <option value="transfer">Bank Transfer</option>
            <option value="pos_card">POS Card</option>
          </Select>

          <Input
            aria-label="Filter expenses from date"
            type="date"
            value={fromFilter}
            onChange={(e) => {
              setLoading(true);
              setFromFilter(e.target.value);
            }}
          />

          <Input
            aria-label="Filter expenses to date"
            type="date"
            value={toFilter}
            onChange={(e) => {
              setLoading(true);
              setToFilter(e.target.value);
            }}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#E4E4E7] pt-3">
          <div
            className="inline-flex rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] p-0.5"
            role="group"
            aria-label="Filter by expense status"
          >
            {(
              [
                { value: '', label: 'All' },
                { value: 'posted', label: 'Posted' },
                { value: 'reversed', label: 'Reversed' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.label}
                type="button"
                aria-pressed={statusFilter === opt.value}
                onClick={() => {
                  setLoading(true);
                  setStatusFilter(opt.value);
                }}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                  statusFilter === opt.value
                    ? 'bg-white text-[#18181B] shadow-xs'
                    : 'text-[#52525B] hover:text-[#18181B]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {hasActiveFilters && (
            <Button variant="secondary" size="sm" onClick={clearFilters}>
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Clear filters</span>
            </Button>
          )}
        </div>
      </Card>

      {loading ? (
        <LoadingSkeleton rows={5} label="Loading operating expenses..." />
      ) : error ? (
        <ErrorState
          message={error}
          onRetry={() => {
            setLoading(true);
            setReloadTick((n) => n + 1);
          }}
        />
      ) : expenses.length === 0 ? (
        <EmptyState
          title="No operating expenses recorded"
          description={
            hasActiveFilters
              ? 'No operating expenses match your current filters. Adjust or clear filters to see full history.'
              : 'Record shop utilities, rent, transport, or generator fuel here so your Net Operating Profit stays accurate.'
          }
          action={
            hasActiveFilters ? (
              <Button variant="secondary" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : !isReadOnly ? (
              <Button
                variant="primary"
                onClick={() => {
                  setFormError(null);
                  setExpCategoryId(categories[0]?.id ?? '');
                  setExpAttachment(null);
                  setExpOpen(true);
                }}
              >
                Record first expense
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-xs font-semibold text-[#52525B]">
                <tr>
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Description</th>
                  <th className="px-4 py-3">Method</th>
                  <th className="px-4 py-3">Receipt</th>
                  <th className="px-4 py-3 text-right">Amount</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {expenses.map((item) => (
                  <tr key={item.id}>
                    <td className="whitespace-nowrap px-4 py-3 font-mono-tabular text-xs text-[#52525B]">
                      {formatDateOnly(item.incurredOn)}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-[#18181B]">
                      {categoryNameById.get(item.categoryId) ?? 'General'}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#18181B]">
                      <p>{item.description}</p>
                      {item.correctedFromExpenseId && (
                        <p className="mt-0.5 text-[#52525B]">
                          Replacement entry for corrected expense
                        </p>
                      )}
                      {item.reversalReason && (
                        <p className="mt-0.5 text-[#DC2626]">
                          {item.correctedByExpenseId ? item.reversalReason : `Reversed: ${item.reversalReason}`}
                        </p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-[#52525B]">
                      {paymentMethodLabel(item.paymentMethod)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs">
                      {item.attachmentId ? (
                        <button
                          type="button"
                          disabled={loadingAttachmentId === item.attachmentId}
                          onClick={() => void handleOpenAttachment(item)}
                          className="inline-flex items-center gap-1 font-medium text-[#151B2B] underline decoration-[#D4D4D8] underline-offset-2 hover:text-[#D90000]"
                        >
                          <Paperclip className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>
                            {loadingAttachmentId === item.attachmentId
                              ? 'Loading...'
                              : item.attachment?.fileName ?? 'View receipt'}
                          </span>
                        </button>
                      ) : (
                        <span className="text-[#71717A]">—</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-mono-tabular font-semibold text-[#18181B]">
                      {formatMoney(item.amount)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs font-medium capitalize">
                      <span
                        className={item.status === 'reversed' ? 'text-[#DC2626]' : 'text-[#16A34A]'}
                      >
                        {item.correctedByExpenseId ? 'Corrected' : item.status}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {item.status === 'posted' && !isReadOnly && (
                          <>
                            {canEditExpense && (
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => openCorrectionModal(item)}
                              >
                                <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Correct</span>
                              </Button>
                            )}
                            {canReverseExpense && (
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() => {
                                  setFormError(null);
                                  setReverseReason('');
                                  setReverseTarget(item);
                                }}
                              >
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Reverse</span>
                              </Button>
                            )}
                          </>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void handleOpenAuditTrail(item)}
                        >
                          <History className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Audit</span>
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* New Category Modal */}
      <Modal
        open={catOpen}
        onClose={() => setCatOpen(false)}
        title="New Expense Category"
        description="Group operating costs such as Fuel & Power, Rent, Salaries, or Delivery."
      >
        <form onSubmit={(e) => void handleCreateCategory(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="exp-cat-name" label="Category name" required>
            <Input
              id="exp-cat-name"
              required
              value={newCatName}
              onChange={(e) => setNewCatName(e.target.value)}
              placeholder="e.g. Rent, Electricity, Salaries"
            />
          </FormField>
          <div>
            <p className="mb-2 text-xs font-medium text-[#6B7280]">
              Quick-fill standard categories:
            </p>
            <div className="flex flex-wrap gap-1.5">
              {[
                'Rent',
                'Electricity',
                'Transportation',
                'Salaries',
                'Utilities',
                'Maintenance',
                'Marketing',
                'Internet',
                'Other expenses',
              ].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setNewCatName(preset)}
                  className="rounded-lg border border-[#E5E7EB] bg-[#F8F8FA] px-2.5 py-1 text-xs font-medium text-[#151B2B] transition-colors hover:border-[#D90000] hover:bg-[#FFF1F1] hover:text-[#D90000]"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setCatOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={savingCat}>
              Create category
            </Button>
          </div>
        </form>
      </Modal>

      {/* Record Expense Modal */}
      <Modal
        open={expOpen}
        onClose={() => setExpOpen(false)}
        title="Record Operating Expense"
        description="Do not enter inventory restocks here — record stock purchases in Inventory so COGS stays accurate."
      >
        <form onSubmit={(e) => void handleCreateExpense(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          {categories.length === 0 && (
            <AlertBanner tone="warning">
              Create an expense category first before recording an expense.
            </AlertBanner>
          )}
          <FormField id="exp-cat" label="Expense category" required>
            <Select
              id="exp-cat"
              required
              value={expCategoryId}
              onChange={(e) => setExpCategoryId(e.target.value)}
            >
              <option value="">Select category...</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </FormField>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="exp-amount" label="Amount (NGN)" required>
              <Input
                id="exp-amount"
                type="number"
                min="0.01"
                step="0.01"
                mono
                required
                value={expAmount}
                onChange={(e) => setExpAmount(e.target.value)}
              />
            </FormField>
            <FormField id="exp-date" label="Date incurred" required>
              <Input
                id="exp-date"
                type="date"
                required
                value={expDate}
                onChange={(e) => setExpDate(e.target.value)}
              />
            </FormField>
          </div>
          <FormField id="exp-method" label="Payment method" required>
            <Select
              id="exp-method"
              value={expMethod}
              onChange={(e) => setExpMethod(e.target.value as 'cash' | 'transfer' | 'pos_card')}
            >
              <option value="cash">Cash</option>
              <option value="transfer">Bank Transfer</option>
              <option value="pos_card">POS Card</option>
            </Select>
          </FormField>
          <FormField id="exp-desc" label="Description" required>
            <Input
              id="exp-desc"
              required
              value={expDescription}
              onChange={(e) => setExpDescription(e.target.value)}
              placeholder="e.g. 25L petrol for shop generator"
            />
          </FormField>
          <FormField
            id="exp-receipt"
            label={
              isOnline
                ? 'Receipt attachment (optional — PDF, JPEG, PNG up to 5 MB)'
                : 'Receipt attachment (Requires internet — save expense offline and attach later)'
            }
          >
            <div className="space-y-2">
              <input
                id="exp-receipt"
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                disabled={uploadingExpAttachment || !isOnline}
                onChange={(e) => void handleUploadReceiptFile(e, 'create')}
                className="block w-full text-xs text-[#52525B] file:mr-3 file:rounded-lg file:border file:border-[#E4E4E7] file:bg-[#F4F5F7] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-[#18181B] hover:file:bg-[#E4E4E7] disabled:opacity-50"
              />
              {uploadingExpAttachment && (
                <p className="text-xs text-[#52525B]">Validating and uploading receipt...</p>
              )}
              {expAttachment && (
                <div className="flex items-center justify-between rounded-lg border border-[#E4E4E7] bg-[#F8F8FA] px-3 py-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#18181B]">
                    <FileText className="h-3.5 w-3.5 text-[#52525B]" aria-hidden="true" />
                    {expAttachment.fileName} ({formatBytes(expAttachment.byteSize)})
                  </span>
                  <button
                    type="button"
                    onClick={() => setExpAttachment(null)}
                    className="text-xs font-medium text-[#DC2626] hover:underline"
                  >
                    Remove
                  </button>
                </div>
              )}
            </div>
          </FormField>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setExpOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={savingExp}
              disabled={categories.length === 0 || uploadingExpAttachment}
            >
              {isOnline ? 'Save expense' : 'Save offline expense'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Authorized Atomic Correction Modal (Reverse & Repost) */}
      <Modal
        open={Boolean(correctTarget)}
        onClose={() => setCorrectTarget(null)}
        title="Correct Operating Expense"
        description="Atomically reverses the original entry and posts a linked replacement entry with a permanent audit trail."
      >
        <form onSubmit={(e) => void handleCorrectExpense(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="corr-cat" label="Expense category" required>
            <Select
              id="corr-cat"
              required
              value={corrCategoryId}
              onChange={(e) => setCorrCategoryId(e.target.value)}
            >
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </FormField>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="corr-amount" label="Corrected amount (NGN)" required>
              <Input
                id="corr-amount"
                type="number"
                min="0.01"
                step="0.01"
                mono
                required
                value={corrAmount}
                onChange={(e) => setCorrAmount(e.target.value)}
              />
            </FormField>
            <FormField id="corr-date" label="Date incurred" required>
              <Input
                id="corr-date"
                type="date"
                required
                value={corrDate}
                onChange={(e) => setCorrDate(e.target.value)}
              />
            </FormField>
          </div>
          <FormField id="corr-method" label="Payment method" required>
            <Select
              id="corr-method"
              value={corrMethod}
              onChange={(e) => setCorrMethod(e.target.value as 'cash' | 'transfer' | 'pos_card')}
            >
              <option value="cash">Cash</option>
              <option value="transfer">Bank Transfer</option>
              <option value="pos_card">POS Card</option>
            </Select>
          </FormField>
          <FormField id="corr-desc" label="Corrected description" required>
            <Input
              id="corr-desc"
              required
              value={corrDescription}
              onChange={(e) => setCorrDescription(e.target.value)}
            />
          </FormField>
          <FormField id="corr-receipt" label="Receipt attachment (optional)">
            <div className="space-y-2">
              <input
                id="corr-receipt"
                type="file"
                accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                disabled={uploadingCorrAttachment}
                onChange={(e) => void handleUploadReceiptFile(e, 'correct')}
                className="block w-full text-xs text-[#52525B] file:mr-3 file:rounded-lg file:border file:border-[#E4E4E7] file:bg-[#F4F5F7] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-[#18181B] hover:file:bg-[#E4E4E7]"
              />
              {corrAttachment && (
                <div className="flex items-center justify-between rounded-lg border border-[#E4E4E7] bg-[#F8F8FA] px-3 py-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[#18181B]">
                    <FileText className="h-3.5 w-3.5 text-[#52525B]" aria-hidden="true" />
                    {corrAttachment.fileName} ({formatBytes(corrAttachment.byteSize)})
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setCorrAttachment(null);
                      setCorrAttachmentTouched(true);
                    }}
                    className="text-xs font-medium text-[#DC2626] hover:underline"
                  >
                    Remove
                  </button>
                </div>
              )}
            </div>
          </FormField>
          <FormField id="corr-reason" label="Audit correction reason" required>
            <Input
              id="corr-reason"
              required
              minLength={5}
              value={corrReason}
              onChange={(e) => setCorrReason(e.target.value)}
              placeholder="e.g. Receipt showed NGN 45,000 instead of NGN 50,000"
            />
          </FormField>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setCorrectTarget(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={correcting}
              disabled={uploadingCorrAttachment}
            >
              Post correction
            </Button>
          </div>
        </form>
      </Modal>

      {/* Reverse Expense Modal */}
      <Modal
        open={Boolean(reverseTarget)}
        onClose={() => setReverseTarget(null)}
        title="Reverse Operating Expense"
        description="Reversing keeps a full audit record while excluding the entry from Net Operating Profit."
      >
        <form onSubmit={(e) => void handleReverseExpense(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="exp-rev-reason" label="Audit reason" required>
            <Input
              id="exp-rev-reason"
              required
              minLength={4}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="e.g. Duplicate entry"
            />
          </FormField>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setReverseTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={reversing}>
              Confirm reversal
            </Button>
          </div>
        </form>
      </Modal>

      {/* Expense Audit Trail Modal */}
      <Modal
        open={auditOpen}
        onClose={() => setAuditOpen(false)}
        title="Expense Audit Trail"
        description="Immutable ledger history including posting, corrections, and reversals."
      >
        {auditLoading ? (
          <LoadingSkeleton rows={3} label="Loading audit trail..." />
        ) : auditError ? (
          <AlertBanner tone="error">{auditError}</AlertBanner>
        ) : auditData ? (
          <div className="space-y-4">
            <div className="border-b border-[#E4E4E7] pb-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[#18181B]">
                  {auditData.expense.description}
                </span>
                <span className="font-mono-tabular font-bold text-[#18181B]">
                  {formatMoney(auditData.expense.amount)}
                </span>
              </div>
              <p className="mt-1 text-[#52525B]">
                Incurred {formatDateOnly(auditData.expense.incurredOn)} ·{' '}
                {paymentMethodLabel(auditData.expense.paymentMethod)} · Status:{' '}
                <span className="font-medium capitalize text-[#18181B]">
                  {auditData.expense.status}
                </span>
              </p>
              {auditData.correctedFromExpense && (
                <p className="mt-1 text-[#52525B]">
                  Replaced prior entry:{' '}
                  <span className="font-mono-tabular font-medium text-[#18181B]">
                    {formatMoney(auditData.correctedFromExpense.amount)}
                  </span>{' '}
                  ({auditData.correctedFromExpense.description})
                </p>
              )}
              {auditData.correctedByExpense && (
                <p className="mt-1 text-[#52525B]">
                  Superseded by replacement entry:{' '}
                  <span className="font-mono-tabular font-medium text-[#18181B]">
                    {formatMoney(auditData.correctedByExpense.amount)}
                  </span>{' '}
                  ({auditData.correctedByExpense.description})
                </p>
              )}
            </div>

            {auditData.auditLogs.length === 0 ? (
              <p className="text-xs text-[#52525B]">No audit entries recorded for this item.</p>
            ) : (
              <ul className="divide-y divide-[#E4E4E7] text-xs">
                {auditData.auditLogs.map((entry) => (
                  <li key={entry.id} className="py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[#18181B]">
                        {formatAuditAction(entry.action)}
                      </span>
                      <span className="font-mono-tabular text-[#52525B]">
                        {formatDateTime(entry.createdAt)}
                      </span>
                    </div>
                    <p className="mt-0.5 capitalize text-[#52525B]">
                      Role: {entry.actorRole ?? 'system'}
                      {typeof entry.metadata.reason === 'string' && (
                        <> · Reason: {entry.metadata.reason}</>
                      )}
                    </p>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex justify-end pt-2">
              <Button variant="secondary" onClick={() => setAuditOpen(false)}>
                Close
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      {/* Controlled Receipt Image Preview Modal */}
      <Modal
        open={Boolean(previewAttachment)}
        onClose={closePreviewAttachment}
        title={previewAttachment?.fileName ?? 'Receipt Attachment'}
        description="Authenticated business-scoped receipt preview."
      >
        {previewAttachment && (
          <div className="space-y-4">
            <div className="overflow-hidden rounded-lg border border-[#E4E4E7] bg-[#F4F5F7]">
              <img
                src={previewAttachment.objectUrl}
                alt={previewAttachment.fileName}
                className="max-h-[420px] w-full object-contain"
              />
            </div>
            <div className="flex justify-end gap-2">
              <a
                href={previewAttachment.objectUrl}
                download={previewAttachment.fileName}
                className="inline-flex items-center rounded-lg border border-[#E4E4E7] bg-white px-3 py-1.5 text-xs font-medium text-[#18181B] hover:bg-[#F4F5F7]"
              >
                Download receipt
              </a>
              <Button variant="secondary" onClick={closePreviewAttachment}>
                Close
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
