import {
  BellRing,
  CheckCircle2,
  Copy,
  FileText,
  History,
  Printer,
  Receipt,
  RotateCcw,
  Scale,
  Search,
  Wallet,
} from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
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
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import {
  collectCustomerDebtPayment,
  createCustomerDebtAdjustment,
  createCustomerReminder,
  fetchCustomerDetail,
  fetchCustomers,
  fetchCustomerStatement,
  fetchDebtorsAging,
  reverseCustomerDebtAdjustment,
  reverseCustomerDebtPayment,
  type CustomerDebtAdjustmentItem,
  type CustomerDebtAdjustmentType,
  type CustomerItem,
  type CustomerLedgerReconciliation,
  type CustomerReminderChannel,
  type CustomerReminderItem,
  type CustomerStatementReport,
  type DebtPaymentRecord,
  type DebtorsAgingReport,
  type SaleRecord,
} from '../../lib/commerce-api';
import { getFriendlyApiError } from '../../lib/error-messages';
import { formatDateOnly, formatDateTime, formatMoney } from '../../lib/format';
import {
  enqueueDexieOperation,
  generateOperationUuid,
  listPartitionQueueItems,
  loadPartitionCatalogCache,
  type OfflineQueueItemRecord,
} from '../../lib/offline-db';
import { getRegisteredLocalDevice, loadOfflineBootstrapCache } from '../../lib/offline-store';
import { canMembershipAccess } from '../../lib/permissions';

type DebtFilter = 'open' | 'overdue' | 'all';
type LedgerTab = 'overview' | 'history' | 'statement' | 'reminders';

const ADJUSTMENT_LABELS: Record<CustomerDebtAdjustmentType, string> = {
  credit_note: 'Credit Note',
  write_off: 'Bad Debt Write-Off',
  goodwill_credit: 'Goodwill Credit',
  dispute_adjustment: 'Dispute Adjustment',
};

const CHANNEL_LABELS: Record<CustomerReminderChannel, string> = {
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  email: 'Email',
  in_app: 'In-App',
};

function generateClientKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `key-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function buildShareableStatementText(statement: CustomerStatementReport): string {
  const lines: string[] = [
    `${statement.businessName} — Customer Account Statement`,
    `Customer: ${statement.customer.fullName}${statement.customer.phone ? ` (${statement.customer.phone})` : ''}`,
    `Generated: ${formatDateTime(statement.generatedAt)}`,
    `Period: ${statement.from ? formatDateOnly(statement.from) : 'Beginning'} to ${statement.to ? formatDateOnly(statement.to) : 'Present'}`,
    `Opening Balance: ${statement.currencyCode} ${statement.openingBalance}`,
    `Closing Balance: ${statement.currencyCode} ${statement.closingBalance}`,
    `Ledger Status: ${statement.reconciliation.isReconciled ? 'Reconciled to posted ledger' : 'Needs review'}`,
    '',
    'Transactions:',
  ];

  if (statement.entries.length === 0) {
    lines.push('  No transactions in selected period.');
  } else {
    for (const entry of statement.entries) {
      const dr = Number(entry.debit) > 0 ? ` DR ${entry.debit}` : '';
      const cr = Number(entry.credit) > 0 ? ` CR ${entry.credit}` : '';
      lines.push(
        `  ${formatDateOnly(entry.occurredAt)} | ${entry.referenceNumber} | ${entry.description}${dr}${cr} | Bal ${entry.runningBalance}`,
      );
    }
  }

  return lines.join('\n');
}

export default function DebtsPage() {
  const { accessToken, profile, activeMembership, tenantEpoch } = useAuth();
  const isOnline = useOnlineStatus();
  const { activeDevice, grantStatus, refreshLocalState } = useOfflineSync();
  const { pushToast } = useToast();
  const businessId = activeMembership?.businessId ?? '';
  const canViewAging = canMembershipAccess(activeMembership, 'reports.view_basic');
  const canReverseDebt = canMembershipAccess(activeMembership, 'debts.reverse');
  const canManageCreditControls = canMembershipAccess(activeMembership, 'debts.approve_adjustment');
  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [offlineQueuedPayments, setOfflineQueuedPayments] = useState<OfflineQueueItemRecord[]>([]);
  const [aging, setAging] = useState<DebtorsAgingReport | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<DebtFilter>('open');

  // Collect Repayment Modal (with pinned idempotency key & optional invoice allocation)
  const [collectTarget, setCollectTarget] = useState<CustomerItem | null>(null);
  const [collectOpenSales, setCollectOpenSales] = useState<SaleRecord[]>([]);
  const [selectedSaleIds, setSelectedSaleIds] = useState<string[]>([]);
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState<'cash' | 'transfer' | 'pos_card'>('cash');
  const [referenceNote, setReferenceNote] = useState('');
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [collectError, setCollectError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Unified Customer Ledger / History / Statement / Reminders Modal
  const [ledgerTarget, setLedgerTarget] = useState<CustomerItem | null>(null);
  const [activeTab, setActiveTab] = useState<LedgerTab>('history');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [openCreditSales, setOpenCreditSales] = useState<SaleRecord[]>([]);
  const [debtPayments, setDebtPayments] = useState<DebtPaymentRecord[]>([]);
  const [debtAdjustments, setDebtAdjustments] = useState<CustomerDebtAdjustmentItem[]>([]);
  const [reminders, setReminders] = useState<CustomerReminderItem[]>([]);
  const [reconciliation, setReconciliation] = useState<CustomerLedgerReconciliation | null>(null);

  // Statement tab state
  const [statement, setStatement] = useState<CustomerStatementReport | null>(null);
  const [statementLoading, setStatementLoading] = useState(false);
  const [statementError, setStatementError] = useState<string | null>(null);
  const [statementFrom, setStatementFrom] = useState('');
  const [statementTo, setStatementTo] = useState('');

  // Approved Credit / Adjustment Modal (Owner/Manager)
  const [adjustTarget, setAdjustTarget] = useState<CustomerItem | null>(null);
  const [adjustType, setAdjustType] = useState<CustomerDebtAdjustmentType>('credit_note');
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [adjustRef, setAdjustRef] = useState('');
  const [adjustSaleIds, setAdjustSaleIds] = useState<string[]>([]);
  const [adjustIdempotencyKey, setAdjustIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);

  // Audited Reversal Modal (Owner/Manager)
  const [reverseTarget, setReverseTarget] = useState<{
    customer: CustomerItem;
    kind: 'payment' | 'adjustment';
    id: string;
    amount: string;
  } | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseIdempotencyKey, setReverseIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [reverseError, setReverseError] = useState<string | null>(null);
  const [reversing, setReversing] = useState(false);

  // Audited Payment Reminder Modal (persists to server audit & notification ledger)
  const [reminderTarget, setReminderTarget] = useState<CustomerItem | null>(null);
  const [reminderChannel, setReminderChannel] = useState<CustomerReminderChannel>('whatsapp');
  const [reminderDueNote, setReminderDueNote] = useState('');
  const [reminderIdempotencyKey, setReminderIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [sendingReminder, setSendingReminder] = useState(false);
  const [reminderError, setReminderError] = useState<string | null>(null);
  const [latestReminder, setLatestReminder] = useState<CustomerReminderItem | null>(null);

  // Immutable Receipt Modal after repayment
  const [issuedDebtPayment, setIssuedDebtPayment] = useState<DebtPaymentRecord | null>(null);
  const [receiptCustomerName, setReceiptCustomerName] = useState<string | null>(null);

  useEffect(() => {
    if (!businessId || !activeMembership) return;
    let cancelled = false;
    const userId = profile?.id ?? activeMembership.userId;
    const deviceId = activeDevice?.deviceId ?? getRegisteredLocalDevice(businessId)?.deviceId;

    const loadOfflineDebtors = async () => {
      if (deviceId) {
        const [dexieCache, queueItems] = await Promise.all([
          loadPartitionCatalogCache(businessId, userId, deviceId),
          listPartitionQueueItems(businessId, userId, deviceId, 'all'),
        ]);
        if (!cancelled) {
          setCustomers(
            dexieCache?.customers ?? loadOfflineBootstrapCache(businessId)?.customers ?? [],
          );
          setOfflineQueuedPayments(
            queueItems.filter(
              (q) => q.operationType === 'offline_debt_payment' && q.status !== 'synced',
            ),
          );
          setAging(null);
          setErrorMessage(null);
          setLoading(false);
        }
        return;
      }
      const fallback = loadOfflineBootstrapCache(businessId);
      if (!cancelled) {
        setCustomers(fallback?.customers ?? []);
        setOfflineQueuedPayments([]);
        setAging(null);
        setErrorMessage(null);
        setLoading(false);
      }
    };

    if (!isOnline || !accessToken) {
      void loadOfflineDebtors();
      return () => {
        cancelled = true;
      };
    }

    if (deviceId) {
      void listPartitionQueueItems(businessId, userId, deviceId, 'all').then((items) => {
        if (!cancelled) {
          setOfflineQueuedPayments(
            items.filter(
              (q) => q.operationType === 'offline_debt_payment' && q.status !== 'synced',
            ),
          );
        }
      });
    }

    const agingPromise = canViewAging
      ? fetchDebtorsAging(accessToken, businessId)
      : Promise.resolve(null);

    void Promise.all([fetchCustomers(accessToken, businessId, { limit: 100 }), agingPromise]).then(
      ([custRes, agingRes]) => {
        if (cancelled) return;
        if (!custRes.success) {
          setErrorMessage(
            getFriendlyApiError(custRes.error, 'Unable to load customer credit ledger.'),
          );
          setLoading(false);
          return;
        }
        setCustomers(custRes.data?.customers ?? []);
        setAging(agingRes?.success && agingRes.data ? agingRes.data.aging : null);
        setErrorMessage(null);
        setLoading(false);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [
    accessToken,
    profile,
    activeMembership,
    activeDevice,
    businessId,
    isOnline,
    canViewAging,
    reloadTick,
    tenantEpoch,
  ]);

  const totalOutstanding = useMemo(
    () => customers.reduce((sum, c) => sum + (Number(c.outstandingBalance) || 0), 0),
    [customers],
  );

  const filteredCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return customers.filter((customer) => {
      const bal = Number(customer.outstandingBalance) || 0;
      const limit = Number(customer.creditLimit ?? 0);
      const isOverLimit = limit > 0 && bal >= limit * 0.8;
      if (filter === 'open' && bal <= 0) return false;
      if (filter === 'overdue' && !(bal > 0 && (isOverLimit || bal >= 10000))) return false;
      if (!q) return true;
      return (
        customer.fullName.toLowerCase().includes(q) ||
        (customer.phone ?? '').toLowerCase().includes(q) ||
        (customer.email ?? '').toLowerCase().includes(q)
      );
    });
  }, [customers, filter, search]);

  const toggleSelectedSale = (saleId: string, list: string[], setter: (next: string[]) => void) => {
    if (list.includes(saleId)) {
      setter(list.filter((id) => id !== saleId));
    } else {
      setter([...list, saleId]);
    }
  };

  const loadStatement = async (
    customerId: string,
    fromDate = statementFrom,
    toDate = statementTo,
  ) => {
    if (!accessToken || !businessId) return;
    if (fromDate && toDate && fromDate > toDate) {
      setStatementError('Statement start date cannot be after end date.');
      return;
    }
    setStatementLoading(true);
    setStatementError(null);
    const res = await fetchCustomerStatement(accessToken, businessId, customerId, {
      from: fromDate || undefined,
      to: toDate || undefined,
    });
    setStatementLoading(false);
    if (!res.success || !res.data?.statement) {
      setStatementError(
        getFriendlyApiError(res.error, 'Unable to load customer statement.'),
      );
      return;
    }
    setStatement(res.data.statement);
  };

  const openLedgerModal = async (customer: CustomerItem, initialTab: LedgerTab = 'history') => {
    if (!accessToken || !businessId) return;
    setLedgerTarget(customer);
    setActiveTab(initialTab);
    setDetailLoading(true);
    setDetailError(null);
    setStatement(null);
    setStatementFrom('');
    setStatementTo('');

    const res = await fetchCustomerDetail(accessToken, businessId, customer.id);
    setDetailLoading(false);
    if (!res.success || !res.data) {
      setDetailError(getFriendlyApiError(res.error, 'Unable to load customer ledger.'));
      setOpenCreditSales([]);
      setDebtPayments([]);
      setDebtAdjustments([]);
      setReminders([]);
      setReconciliation(null);
      return;
    }
    setLedgerTarget(res.data.customer);
    setOpenCreditSales(res.data.openCreditSales ?? []);
    setDebtPayments(res.data.debtPayments ?? []);
    setDebtAdjustments(res.data.debtAdjustments ?? []);
    setReminders(res.data.reminders ?? []);
    setReconciliation(res.data.reconciliation ?? null);

    if (initialTab === 'statement') {
      void loadStatement(customer.id, '', '');
    }
  };

  const openCollectModal = (customer: CustomerItem, knownOpenSales?: SaleRecord[]) => {
    setCollectTarget(customer);
    setCollectOpenSales(knownOpenSales ?? (ledgerTarget?.id === customer.id ? openCreditSales : []));
    setSelectedSaleIds([]);
    setAmount('');
    setMethod('cash');
    setReferenceNote('');
    setPaymentIdempotencyKey(generateClientKey());
    setCollectError(null);

    if (!knownOpenSales && ledgerTarget?.id !== customer.id && accessToken && businessId) {
      void fetchCustomerDetail(accessToken, businessId, customer.id).then((res) => {
        if (res.success && res.data?.openCreditSales) {
          setCollectOpenSales(res.data.openCreditSales);
        }
      });
    }
  };

  const handleCollectPayment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!businessId || !activeMembership || !collectTarget) return;
    setCollectError(null);

    const parsed = Number(amount);
    const balance = Number(collectTarget.outstandingBalance) || 0;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setCollectError('Enter a repayment amount greater than zero.');
      return;
    }
    if (parsed > balance + 0.0001) {
      setCollectError(
        `Amount cannot exceed the customer's verified balance of ${formatMoney(balance)}. Overpayments are blocked by business policy.`,
      );
      return;
    }

    // Durable Dexie offline debt payment collection
    if (!isOnline) {
      if (grantStatus === 'revoked') {
        setCollectError('This device has been revoked. Offline debt collection is blocked.');
        return;
      }
      if (grantStatus === 'expired') {
        setCollectError('Offline device authorization expired. Re-verify online first.');
        return;
      }
      const localDevice = activeDevice ?? getRegisteredLocalDevice(businessId);
      if (!localDevice) {
        setCollectError(
          'Link this browser to a registered offline device while online before collecting debt payments offline.',
        );
        return;
      }

      setSubmitting(true);
      const nowIso = new Date().toISOString();
      const opUuid = generateOperationUuid();
      const idempotencyKey = paymentIdempotencyKey || generateOperationUuid();
      const userId = profile?.id ?? activeMembership.userId;

      await enqueueDexieOperation({
        businessId,
        userId,
        deviceId: localDevice.deviceId,
        operationType: 'offline_debt_payment',
        clientOperationUuid: opUuid,
        idempotencyKey,
        occurredAt: nowIso,
        summaryTitle: `Offline Debt Payment · ${collectTarget.fullName}`,
        summaryDetail: `${method.replace('_', ' ')}${referenceNote.trim() ? ` · ${referenceNote.trim()}` : ''}`,
        amount: parsed.toFixed(2),
        payload: {
          clientOperationUuid: opUuid,
          idempotencyKey,
          operationType: 'offline_debt_payment',
          occurredAt: nowIso,
          customerId: collectTarget.id,
          payload: {
            amount: parsed.toFixed(2),
            method,
            referenceNote: referenceNote.trim() || null,
          },
        },
      });
      setSubmitting(false);
      void refreshLocalState();
      pushToast(
        `Offline debt payment (${formatMoney(parsed)}) saved locally for ${collectTarget.fullName}. Pending sync.`,
        'info',
      );
      setCollectTarget(null);
      setAmount('');
      setReferenceNote('');
      setSelectedSaleIds([]);
      setPaymentIdempotencyKey(generateClientKey());
      setReloadTick((n) => n + 1);
      return;
    }

    if (!accessToken) return;

    if (selectedSaleIds.length > 0) {
      const selectedCapacity = collectOpenSales
        .filter((s) => selectedSaleIds.includes(s.id))
        .reduce((sum, s) => sum + Number(s.creditRemaining || 0), 0);
      if (parsed > selectedCapacity + 0.0001) {
        setCollectError(
          `Selected invoices cover ${formatMoney(selectedCapacity)}. Reduce the amount or select additional invoices.`,
        );
        return;
      }
    }

    setSubmitting(true);
    const res = await collectCustomerDebtPayment(
      accessToken,
      businessId,
      collectTarget.id,
      {
        amount: parsed.toFixed(2),
        method,
        referenceNote: referenceNote.trim() || null,
        saleIds: selectedSaleIds.length > 0 ? selectedSaleIds : undefined,
      },
      paymentIdempotencyKey,
    );
    setSubmitting(false);

    if (!res.success || !res.data) {
      setCollectError(getFriendlyApiError(res.error, 'Could not record debt repayment.'));
      return;
    }

    const paidCustomer = collectTarget;
    pushToast('Customer repayment recorded and ledger balance updated.', 'success');
    setIssuedDebtPayment(res.data.debtPayment);
    setReceiptCustomerName(paidCustomer.fullName);
    setCollectTarget(null);
    setAmount('');
    setReferenceNote('');
    setSelectedSaleIds([]);
    setPaymentIdempotencyKey(generateClientKey());
    setReloadTick((n) => n + 1);
    if (ledgerTarget?.id === paidCustomer.id) {
      void openLedgerModal(paidCustomer, activeTab);
    }
  };

  const openAdjustModal = (customer: CustomerItem) => {
    setAdjustTarget(customer);
    setAdjustType('credit_note');
    setAdjustAmount('');
    setAdjustReason('');
    setAdjustRef('');
    setAdjustSaleIds([]);
    setAdjustIdempotencyKey(generateClientKey());
    setAdjustError(null);
  };

  const handleCreateAdjustment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !businessId || !adjustTarget) return;
    setAdjustError(null);

    const parsed = Number(adjustAmount);
    const balance = Number(adjustTarget.outstandingBalance) || 0;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setAdjustError('Enter a valid credit adjustment amount greater than zero.');
      return;
    }
    if (parsed > balance + 0.0001) {
      setAdjustError(
        `Adjustment cannot exceed customer open debt (${formatMoney(adjustTarget.outstandingBalance)}).`,
      );
      return;
    }
    if (adjustReason.trim().length < 5) {
      setAdjustError('Provide a clear approval reason (at least 5 characters).');
      return;
    }

    setAdjusting(true);
    const res = await createCustomerDebtAdjustment(
      accessToken,
      businessId,
      adjustTarget.id,
      {
        adjustmentType: adjustType,
        amount: parsed.toFixed(2),
        reason: adjustReason.trim(),
        referenceNote: adjustRef.trim() || null,
        saleIds: adjustSaleIds.length > 0 ? adjustSaleIds : undefined,
      },
      adjustIdempotencyKey,
    );
    setAdjusting(false);

    if (!res.success || !res.data) {
      setAdjustError(getFriendlyApiError(res.error, 'Could not post credit adjustment.'));
      return;
    }

    const adjustedCustomer = adjustTarget;
    pushToast('Approved credit adjustment posted to customer ledger.', 'success');
    setAdjustTarget(null);
    setAdjustIdempotencyKey(generateClientKey());
    setReloadTick((n) => n + 1);
    if (ledgerTarget?.id === adjustedCustomer.id) {
      void openLedgerModal(adjustedCustomer, activeTab);
    }
  };

  const handleConfirmReversal = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !businessId || !reverseTarget) return;
    if (reverseReason.trim().length < 5) {
      setReverseError('Provide a clear audit reason (at least 5 characters).');
      return;
    }

    setReversing(true);
    setReverseError(null);
    const res =
      reverseTarget.kind === 'payment'
        ? await reverseCustomerDebtPayment(
            accessToken,
            businessId,
            reverseTarget.customer.id,
            reverseTarget.id,
            reverseReason.trim(),
            reverseIdempotencyKey,
          )
        : await reverseCustomerDebtAdjustment(
            accessToken,
            businessId,
            reverseTarget.customer.id,
            reverseTarget.id,
            reverseReason.trim(),
            reverseIdempotencyKey,
          );
    setReversing(false);

    if (!res.success) {
      setReverseError(getFriendlyApiError(res.error, 'Could not process reversal.'));
      return;
    }

    const targetCustomer = reverseTarget.customer;
    pushToast(
      reverseTarget.kind === 'payment'
        ? 'Debt repayment reversed and customer balance restored.'
        : 'Credit adjustment reversed and invoice balance restored.',
      'success',
    );
    setReverseTarget(null);
    setReverseReason('');
    setReverseIdempotencyKey(generateClientKey());
    setReloadTick((n) => n + 1);
    if (ledgerTarget?.id === targetCustomer.id) {
      void openLedgerModal(targetCustomer, activeTab);
    }
  };

  const openReminderModal = (customer: CustomerItem) => {
    setReminderTarget(customer);
    setReminderChannel('whatsapp');
    setReminderDueNote('');
    setReminderIdempotencyKey(generateClientKey());
    setReminderError(null);
    setLatestReminder(null);
  };

  const handleCreateReminder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !businessId || !reminderTarget) return;

    setSendingReminder(true);
    setReminderError(null);
    const res = await createCustomerReminder(
      accessToken,
      businessId,
      reminderTarget.id,
      {
        channel: reminderChannel,
        dueNote: reminderDueNote.trim() || null,
      },
      reminderIdempotencyKey,
    );
    setSendingReminder(false);

    if (!res.success || !res.data?.reminder) {
      setReminderError(getFriendlyApiError(res.error, 'Unable to log payment reminder.'));
      return;
    }

    setLatestReminder(res.data.reminder);
    setReminderIdempotencyKey(generateClientKey());
    if (ledgerTarget?.id === reminderTarget.id) {
      setReminders((prev) => [res.data!.reminder, ...prev]);
    }
    pushToast('Payment reminder logged to audit trail and ready to share.', 'success');
  };

  const copyToClipboard = async (text: string, successLabel: string) => {
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (copied) {
      pushToast(successLabel, 'success');
      return;
    }
    pushToast('Select and copy the text manually.', 'info');
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <PageHeader
          breadcrumb={activeMembership?.businessName}
          title="Debts & Credit Management"
          description="Monitor ledger-derived customer balances, overdue exposure, allocations, and audited repayments."
        />
        <LoadingSkeleton rows={5} label="Loading debt accounts..." />
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="space-y-6">
        <PageHeader breadcrumb={activeMembership?.businessName} title="Debts & Credit Management" />
        <ErrorState
          message={errorMessage}
          onRetry={() => {
            setLoading(true);
            setReloadTick((n) => n + 1);
          }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={activeMembership?.businessName}
        title="Debts & Credit Management"
        description="Track ledger-verified customer receivables, allocate repayments across open invoices, review statements, and log audited payment reminders."
      />

      {!isOnline && (
        <CloudOnlyNotice
          featureName="Live statements, credit adjustments, reversals & reminders"
          description="You can record customer debt repayments offline using cached balances. Statements, credit adjustments, reversals, and payment reminders require an active internet connection."
        />
      )}

      {offlineQueuedPayments.length > 0 && (
        <Card className="p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[#18181B]">
              Local Offline Debt Payments ({offlineQueuedPayments.length})
            </h2>
            <span className="text-xs text-[#6B7280]">Saved in IndexedDB · Validates on reconnect</span>
          </div>
          <ul className="mt-3 divide-y divide-[#E4E4E7] text-xs">
            {offlineQueuedPayments.map((item) => (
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

      {/* Aging & Summary Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-5">
          <p className="text-xs font-medium text-[#52525B]">Total Outstanding Debt</p>
          <p className="mt-2 font-mono-tabular text-2xl font-bold text-[#991B1B]">
            {formatMoney(totalOutstanding)}
          </p>
          <p className="mt-1 text-xs text-[#52525B]">Derived from posted ledger</p>
        </Card>
        <Card className="p-5">
          <p className="text-xs font-medium text-[#52525B]">0 – 30 Days</p>
          <p className="mt-2 font-mono-tabular text-2xl font-bold text-[#18181B]">
            {aging ? formatMoney(aging.buckets.days0to30) : '—'}
          </p>
          <p className="mt-1 text-xs text-[#52525B]">Current credit window</p>
        </Card>
        <Card className="p-5">
          <p className="text-xs font-medium text-[#52525B]">31 – 60 Days</p>
          <p className="mt-2 font-mono-tabular text-2xl font-bold text-[#D97706]">
            {aging ? formatMoney(aging.buckets.days31to60) : '—'}
          </p>
          <p className="mt-1 text-xs text-[#52525B]">Follow-up recommended</p>
        </Card>
        <Card className="p-5">
          <p className="text-xs font-medium text-[#52525B]">61 – 90+ Days</p>
          <p className="mt-2 font-mono-tabular text-2xl font-bold text-[#DC2626]">
            {aging
              ? formatMoney(
                  (Number(aging.buckets.days61to90) || 0) + (Number(aging.buckets.days90Plus) || 0),
                )
              : '—'}
          </p>
          <p className="mt-1 text-xs text-[#52525B]">Overdue priority accounts</p>
        </Card>
      </div>

      {/* Filters & Debt Table */}
      <Card>
        <div className="flex flex-col gap-3 border-b border-[#E4E4E7] p-4 sm:flex-row sm:items-center sm:justify-between">
          <div
            role="group"
            aria-label="Filter debt accounts"
            className="inline-flex shrink-0 flex-wrap items-center gap-1 rounded-lg bg-[#F4F5F7] p-1"
          >
            {(
              [
                ['open', 'Open Debts'],
                ['overdue', 'Overdue / High Exposure'],
                ['all', 'All Credit Accounts'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  filter === key
                    ? 'bg-white text-[#18181B] shadow-xs'
                    : 'text-[#52525B] hover:text-[#18181B]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:max-w-xs">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#52525B]"
              aria-hidden="true"
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search customer, phone, or email..."
              aria-label="Search customer debts"
              className="pl-9"
            />
          </div>
        </div>

        {filteredCustomers.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="No matching debt accounts"
              description="Credit sales recorded at POS appear here automatically until settled via repayments or approved credits."
            />
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-left text-sm">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-xs font-semibold text-[#52525B]">
                <tr>
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3">Account Ref</th>
                  <th className="px-4 py-3 text-right">Credit Limit</th>
                  <th className="px-4 py-3 text-right">Outstanding Balance</th>
                  <th className="px-4 py-3">Payment Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {filteredCustomers.map((customer) => {
                  const balance = Number(customer.outstandingBalance) || 0;
                  const limit = Number(customer.creditLimit ?? 0);
                  const isOverLimit = limit > 0 && balance >= limit;
                  const statusLabel =
                    balance <= 0 ? 'Settled' : isOverLimit ? 'Over Limit' : 'Open Balance';

                  return (
                    <tr key={customer.id} className="hover:bg-[#FAFAFA]">
                      <td className="px-4 py-3">
                        <p className="font-medium text-[#18181B]">
                          {customer.fullName}
                          {!customer.isActive && (
                            <span className="ml-2 text-xs font-normal text-[#71717A]">
                              · Inactive
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-[#52525B]">
                          {customer.phone || 'No phone'}
                          {customer.email ? ` · ${customer.email}` : ''}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono-tabular text-xs text-[#52525B]">
                        ACC-{customer.id.slice(0, 8).toUpperCase()}
                      </td>
                      <td className="px-4 py-3 text-right font-mono-tabular text-xs text-[#52525B]">
                        {customer.creditLimit ? formatMoney(customer.creditLimit) : 'No limit'}
                      </td>
                      <td
                        className={`px-4 py-3 text-right font-mono-tabular font-semibold ${
                          balance > 0 ? 'text-[#991B1B]' : 'text-[#16A34A]'
                        }`}
                      >
                        {formatMoney(customer.outstandingBalance)}
                      </td>
                      <td className="px-4 py-3 text-xs font-medium">
                        <span
                          className={
                            balance <= 0
                              ? 'text-[#16A34A]'
                              : isOverLimit
                                ? 'text-[#DC2626]'
                                : 'text-[#D97706]'
                          }
                        >
                          {statusLabel}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap justify-end gap-1.5">
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!isOnline}
                            onClick={() => void openLedgerModal(customer, 'history')}
                          >
                            <History className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>History</span>
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!isOnline}
                            onClick={() => void openLedgerModal(customer, 'statement')}
                          >
                            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Statement</span>
                          </Button>
                          {balance > 0 && (
                            <>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={isReadOnly || !isOnline}
                                onClick={() => openReminderModal(customer)}
                              >
                                <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Remind</span>
                              </Button>
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={
                                  isReadOnly ||
                                  (!isOnline &&
                                    (grantStatus === 'revoked' || grantStatus === 'expired'))
                                }
                                onClick={() => openCollectModal(customer)}
                              >
                                <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{isOnline ? 'Record Payment' : 'Record Offline Payment'}</span>
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Record Repayment Modal (Pinned Idempotency + Optional Invoice Allocation) */}
      <Modal
        open={Boolean(collectTarget)}
        onClose={() => setCollectTarget(null)}
        title={`Record Payment — ${collectTarget?.fullName ?? ''}`}
        description="Post a verified repayment to reduce this customer's debt and issue an immutable receipt. Repayments settle receivables and are never counted as new sales revenue."
      >
        <form onSubmit={(e) => void handleCollectPayment(e)} className="space-y-4">
          {collectError && <AlertBanner tone="error">{collectError}</AlertBanner>}
          {collectTarget && (
            <div className="rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] px-3.5 py-2.5 text-xs text-[#52525B]">
              Verified ledger balance:{' '}
              <strong className="font-mono-tabular text-[#991B1B]">
                {formatMoney(collectTarget.outstandingBalance)}
              </strong>
            </div>
          )}

          <FormField id="debt-amount" label="Amount Received (NGN)" required>
            <Input
              id="debt-amount"
              type="number"
              min="0.01"
              step="0.01"
              mono
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
          </FormField>

          <FormField id="debt-method" label="Payment Method" required>
            <Select
              id="debt-method"
              value={method}
              onChange={(e) => setMethod(e.target.value as 'cash' | 'transfer' | 'pos_card')}
            >
              <option value="cash">Cash</option>
              <option value="transfer">Bank Transfer</option>
              <option value="pos_card">POS Card</option>
            </Select>
          </FormField>

          <FormField id="debt-ref" label="Reference Note (Optional)">
            <Input
              id="debt-ref"
              value={referenceNote}
              onChange={(e) => setReferenceNote(e.target.value)}
              placeholder="Transfer reference or receipt note"
            />
          </FormField>

          {collectOpenSales.length > 0 && (
            <div className="space-y-2 rounded-lg border border-[#E4E4E7] p-3">
              <p className="text-xs font-semibold text-[#18181B]">
                Invoice Allocation{' '}
                <span className="font-normal text-[#52525B]">
                  (leave unchecked for automatic FIFO oldest-first)
                </span>
              </p>
              <div className="max-h-36 space-y-1.5 overflow-y-auto">
                {collectOpenSales.map((sale) => (
                  <label
                    key={sale.id}
                    className="flex cursor-pointer items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selectedSaleIds.includes(sale.id)}
                        onChange={() =>
                          toggleSelectedSale(sale.id, selectedSaleIds, setSelectedSaleIds)
                        }
                      />
                      <span className="font-mono-tabular font-medium text-[#18181B]">
                        {sale.saleNumber}
                      </span>
                      <span className="text-[#52525B]">{formatDateOnly(sale.soldAt)}</span>
                    </span>
                    <span className="font-mono-tabular font-semibold text-[#991B1B]">
                      {formatMoney(sale.creditRemaining)}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={() => setCollectTarget(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              loadingLabel="Posting repayment..."
            >
              Post Payment &amp; Issue Receipt
            </Button>
          </div>
        </form>
      </Modal>

      {/* Unified Credit Ledger, History, Statement & Reminders Modal */}
      <Modal
        open={Boolean(ledgerTarget)}
        onClose={() => {
          setLedgerTarget(null);
          setStatement(null);
        }}
        size="lg"
        title={`Credit Ledger — ${ledgerTarget?.fullName ?? ''}`}
        description={
          ledgerTarget
            ? `${ledgerTarget.phone || 'No phone'} · Ledger balance ${formatMoney(ledgerTarget.outstandingBalance)}`
            : undefined
        }
      >
        {detailLoading ? (
          <LoadingSkeleton rows={4} label="Loading customer debt ledger..." />
        ) : detailError ? (
          <AlertBanner tone="error">{detailError}</AlertBanner>
        ) : ledgerTarget ? (
          <div className="max-h-[76vh] space-y-4 overflow-y-auto pr-1">
            {/* Summary Strip + Actions */}
            <div className="flex flex-col gap-3 rounded-lg border border-[#E4E4E7] bg-[#F4F5F7]/60 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-xs font-medium text-[#52525B]">Ledger-Derived Open Debt</p>
                <p
                  className={`font-mono-tabular text-xl font-bold ${
                    Number(ledgerTarget.outstandingBalance) > 0
                      ? 'text-[#991B1B]'
                      : 'text-[#16A34A]'
                  }`}
                >
                  {formatMoney(ledgerTarget.outstandingBalance)}
                </p>
                {reconciliation && (
                  <p className="mt-0.5 text-xs text-[#52525B]">
                    Credit sales {formatMoney(reconciliation.totalCreditSales)} · Repayments{' '}
                    {formatMoney(reconciliation.totalPostedRepayments)} · Credits{' '}
                    {formatMoney(reconciliation.totalApprovedCredits)} ·{' '}
                    <span
                      className={
                        reconciliation.isReconciled
                          ? 'font-medium text-[#16A34A]'
                          : 'font-medium text-[#D97706]'
                      }
                    >
                      {reconciliation.isReconciled
                        ? 'Reconciled to posted ledger'
                        : 'Ledger variance detected'}
                    </span>
                  </p>
                )}
              </div>
              {Number(ledgerTarget.outstandingBalance) > 0 && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={isReadOnly}
                    onClick={() => openCollectModal(ledgerTarget, openCreditSales)}
                  >
                    <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Collect Payment</span>
                  </Button>
                  {canManageCreditControls && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isReadOnly}
                      onClick={() => openAdjustModal(ledgerTarget)}
                    >
                      <Scale className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Credit / Adjustment</span>
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={isReadOnly}
                    onClick={() => openReminderModal(ledgerTarget)}
                  >
                    <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Log Reminder</span>
                  </Button>
                </div>
              )}
            </div>

            {/* Segmented Tabs */}
            <div
              role="tablist"
              aria-label="Debt ledger views"
              className="inline-flex flex-wrap gap-1 rounded-lg bg-[#F4F5F7] p-1"
            >
              {(
                [
                  { id: 'overview', label: `Open Invoices (${openCreditSales.length})` },
                  {
                    id: 'history',
                    label: `Repayments & Credits (${debtPayments.length + debtAdjustments.length})`,
                  },
                  { id: 'statement', label: 'Statement' },
                  { id: 'reminders', label: `Reminders (${reminders.length})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  onClick={() => {
                    setActiveTab(tab.id);
                    if (tab.id === 'statement' && !statement) {
                      void loadStatement(ledgerTarget.id);
                    }
                  }}
                  className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    activeTab === tab.id
                      ? 'bg-white text-[#18181B] shadow-xs'
                      : 'text-[#52525B] hover:text-[#18181B]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {activeTab === 'overview' && (
              <div>
                {openCreditSales.length === 0 ? (
                  <p className="text-xs text-[#52525B]">No open credit invoices.</p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-[#E4E4E7]">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-[#52525B]">
                        <tr>
                          <th className="px-3 py-2">Invoice</th>
                          <th className="px-3 py-2">Date</th>
                          <th className="px-3 py-2 text-right">Credit Original</th>
                          <th className="px-3 py-2 text-right">Paid</th>
                          <th className="px-3 py-2 text-right">Remaining</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4E4E7]">
                        {openCreditSales.map((sale) => (
                          <tr key={sale.id}>
                            <td className="px-3 py-2 font-mono-tabular font-medium text-[#18181B]">
                              {sale.saleNumber}
                            </td>
                            <td className="px-3 py-2 text-[#52525B]">
                              {formatDateTime(sale.soldAt)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono-tabular text-[#52525B]">
                              {formatMoney(sale.creditAmount)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono-tabular text-[#16A34A]">
                              {formatMoney(sale.amountPaid)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono-tabular font-semibold text-[#991B1B]">
                              {formatMoney(sale.creditRemaining)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'history' && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-xs font-semibold text-[#18181B]">
                    Recorded Repayments ({debtPayments.length})
                  </h3>
                  {debtPayments.length === 0 ? (
                    <p className="mt-2 text-xs text-[#52525B]">No repayments recorded yet.</p>
                  ) : (
                    <ul className="mt-2 divide-y divide-[#E4E4E7] rounded-lg border border-[#E4E4E7]">
                      {debtPayments.map((pay) => (
                        <li
                          key={pay.id}
                          className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-xs"
                        >
                          <div className="space-y-0.5">
                            <p className="font-mono-tabular font-semibold text-[#18181B]">
                              {formatMoney(pay.amount)} ·{' '}
                              <span className="font-sans font-normal capitalize text-[#52525B]">
                                {pay.method.replace('_', ' ')}
                              </span>
                              {pay.referenceNote && (
                                <span className="font-sans font-normal text-[#52525B]">
                                  {' '}
                                  · {pay.referenceNote}
                                </span>
                              )}
                            </p>
                            <p className="text-[#52525B]">
                              {formatDateTime(pay.paidAt)} ·{' '}
                              <span
                                className={
                                  pay.status === 'reversed'
                                    ? 'font-medium text-[#DC2626]'
                                    : 'font-medium text-[#16A34A]'
                                }
                              >
                                {pay.status === 'reversed' ? 'Reversed' : 'Posted'}
                              </span>
                            </p>
                            {pay.allocations && pay.allocations.length > 0 && (
                              <p className="font-mono-tabular text-[11px] text-[#52525B]">
                                Allocated:{' '}
                                {pay.allocations
                                  .map(
                                    (a) =>
                                      `${a.saleNumber ?? a.saleId.slice(0, 8)} (${formatMoney(a.allocatedAmount)})`,
                                  )
                                  .join(' · ')}
                              </p>
                            )}
                            {pay.reversalReason && (
                              <p className="text-[#DC2626]">
                                Reversal reason: {pay.reversalReason}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                setIssuedDebtPayment(pay);
                                setReceiptCustomerName(ledgerTarget.fullName);
                              }}
                            >
                              <Receipt className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Receipt</span>
                            </Button>
                            {canReverseDebt && pay.status === 'posted' && !isReadOnly && (
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() => {
                                  setReverseError(null);
                                  setReverseReason('');
                                  setReverseIdempotencyKey(generateClientKey());
                                  setReverseTarget({
                                    customer: ledgerTarget,
                                    kind: 'payment',
                                    id: pay.id,
                                    amount: pay.amount,
                                  });
                                }}
                              >
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Reverse</span>
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div>
                  <h3 className="text-xs font-semibold text-[#18181B]">
                    Approved Credits &amp; Adjustments ({debtAdjustments.length})
                  </h3>
                  {debtAdjustments.length === 0 ? (
                    <p className="mt-2 text-xs text-[#52525B]">
                      No credit notes or adjustments posted.
                    </p>
                  ) : (
                    <ul className="mt-2 divide-y divide-[#E4E4E7] rounded-lg border border-[#E4E4E7]">
                      {debtAdjustments.map((adj) => (
                        <li
                          key={adj.id}
                          className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-xs"
                        >
                          <div className="space-y-0.5">
                            <p className="font-mono-tabular font-semibold text-[#18181B]">
                              {formatMoney(adj.amount)} ·{' '}
                              <span className="font-sans font-normal text-[#52525B]">
                                {ADJUSTMENT_LABELS[adj.adjustmentType]}
                              </span>
                            </p>
                            <p className="text-[#52525B]">
                              {formatDateTime(adj.appliedAt)} · {adj.reason} ·{' '}
                              <span
                                className={
                                  adj.status === 'reversed'
                                    ? 'font-medium text-[#DC2626]'
                                    : 'font-medium text-[#16A34A]'
                                }
                              >
                                {adj.status === 'reversed' ? 'Reversed' : 'Posted'}
                              </span>
                            </p>
                            {adj.allocations.length > 0 && (
                              <p className="font-mono-tabular text-[11px] text-[#52525B]">
                                Applied to:{' '}
                                {adj.allocations
                                  .map(
                                    (a) =>
                                      `${a.saleNumber ?? a.saleId.slice(0, 8)} (${formatMoney(a.allocatedAmount)})`,
                                  )
                                  .join(' · ')}
                              </p>
                            )}
                          </div>
                          {canManageCreditControls && adj.status === 'posted' && !isReadOnly && (
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => {
                                setReverseError(null);
                                setReverseReason('');
                                setReverseIdempotencyKey(generateClientKey());
                                setReverseTarget({
                                  customer: ledgerTarget,
                                  kind: 'adjustment',
                                  id: adj.id,
                                  amount: adj.amount,
                                });
                              }}
                            >
                              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Reverse</span>
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}

            {activeTab === 'statement' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#E4E4E7] pb-3 print:hidden">
                  <div className="flex flex-wrap items-end gap-2">
                    <FormField id="debt-stmt-from" label="From">
                      <Input
                        id="debt-stmt-from"
                        type="date"
                        value={statementFrom}
                        onChange={(e) => setStatementFrom(e.target.value)}
                      />
                    </FormField>
                    <FormField id="debt-stmt-to" label="To">
                      <Input
                        id="debt-stmt-to"
                        type="date"
                        value={statementTo}
                        onChange={(e) => setStatementTo(e.target.value)}
                      />
                    </FormField>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        void loadStatement(ledgerTarget.id, statementFrom, statementTo)
                      }
                    >
                      Apply
                    </Button>
                  </div>
                  {statement && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void copyToClipboard(
                            buildShareableStatementText(statement),
                            'Customer statement copied for sharing.',
                          )
                        }
                      >
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Copy Statement</span>
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          if (typeof window.print === 'function') {
                            window.print();
                          }
                        }}
                      >
                        <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Print Statement</span>
                      </Button>
                    </div>
                  )}
                </div>

                {statementLoading ? (
                  <LoadingSkeleton rows={4} label="Building chronological statement..." />
                ) : statementError ? (
                  <AlertBanner tone="error">{statementError}</AlertBanner>
                ) : statement ? (
                  <div className="space-y-3">
                    <div className="grid gap-3 rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] p-3.5 text-xs sm:grid-cols-4">
                      <div>
                        <p className="text-[#52525B]">Opening Balance</p>
                        <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#18181B]">
                          {formatMoney(statement.openingBalance)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[#52525B]">Period Debits</p>
                        <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#991B1B]">
                          {formatMoney(statement.totalDebitsInPeriod)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[#52525B]">Period Credits</p>
                        <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#16A34A]">
                          {formatMoney(statement.totalCreditsInPeriod)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[#52525B]">Closing Balance</p>
                        <p className="mt-0.5 font-mono-tabular text-sm font-bold text-[#18181B]">
                          {formatMoney(statement.closingBalance)}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 text-xs text-[#52525B]">
                      <CheckCircle2
                        className={`h-4 w-4 ${
                          statement.reconciliation.isReconciled
                            ? 'text-[#16A34A]'
                            : 'text-[#D97706]'
                        }`}
                        aria-hidden="true"
                      />
                      <span>
                        {statement.reconciliation.isReconciled
                          ? `Reconciled: Ledger balance (${formatMoney(statement.reconciliation.computedLedgerBalance)}) matches open invoices (${formatMoney(statement.reconciliation.sumOpenInvoices)}).`
                          : 'Discrepancy detected between ledger and open invoices.'}
                      </span>
                    </div>

                    {statement.entries.length === 0 ? (
                      <p className="text-xs text-[#52525B]">
                        No ledger transactions occurred in the selected period.
                      </p>
                    ) : (
                      <div className="overflow-x-auto rounded-lg border border-[#E4E4E7]">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-[#52525B]">
                            <tr>
                              <th className="px-3 py-2">Date</th>
                              <th className="px-3 py-2">Ref</th>
                              <th className="px-3 py-2">Description</th>
                              <th className="px-3 py-2 text-right">Debit</th>
                              <th className="px-3 py-2 text-right">Credit</th>
                              <th className="px-3 py-2 text-right">Balance</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E4E4E7]">
                            {statement.entries.map((entry) => (
                              <tr key={entry.id}>
                                <td className="whitespace-nowrap px-3 py-2 text-[#52525B]">
                                  {formatDateOnly(entry.occurredAt)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 font-mono-tabular font-medium text-[#18181B]">
                                  {entry.referenceNumber}
                                </td>
                                <td className="px-3 py-2 text-[#18181B]">{entry.description}</td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono-tabular text-[#991B1B]">
                                  {Number(entry.debit) > 0 ? formatMoney(entry.debit) : '—'}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono-tabular text-[#16A34A]">
                                  {Number(entry.credit) > 0 ? formatMoney(entry.credit) : '—'}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono-tabular font-semibold text-[#18181B]">
                                  {formatMoney(entry.runningBalance)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            )}

            {activeTab === 'reminders' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-[#52525B]">
                    Audited reminder history with verified ledger balance snapshots.
                  </p>
                  {Number(ledgerTarget.outstandingBalance) > 0 && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={isReadOnly}
                      onClick={() => openReminderModal(ledgerTarget)}
                    >
                      <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>New Reminder</span>
                    </Button>
                  )}
                </div>
                {reminders.length === 0 ? (
                  <p className="text-xs text-[#52525B]">
                    No payment reminders logged for this customer yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#E4E4E7] rounded-lg border border-[#E4E4E7]">
                    {reminders.map((rem) => (
                      <li key={rem.id} className="space-y-1.5 px-3 py-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="font-medium text-[#18181B]">
                            {CHANNEL_LABELS[rem.channel]} · Balance{' '}
                            <span className="font-mono-tabular font-semibold">
                              {formatMoney(rem.outstandingSnapshot)}
                            </span>{' '}
                            · {rem.openInvoiceCount} invoice(s) · {formatDateTime(rem.sentAt)}
                          </p>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() =>
                              void copyToClipboard(rem.messageText, 'Reminder message copied.')
                            }
                          >
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Copy</span>
                          </Button>
                        </div>
                        <p className="rounded-md bg-[#F4F5F7] p-2.5 text-[#18181B]">
                          {rem.messageText}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        ) : null}
      </Modal>

      {/* Approved Credit / Adjustment Modal (Owner/Manager Only) */}
      <Modal
        open={Boolean(adjustTarget)}
        onClose={() => setAdjustTarget(null)}
        title={`Post Approved Credit — ${adjustTarget?.fullName ?? ''}`}
        description="Audited non-revenue credit reduction allocated to open credit invoices."
      >
        <form onSubmit={(e) => void handleCreateAdjustment(e)} className="space-y-4">
          {adjustError && <AlertBanner tone="error">{adjustError}</AlertBanner>}
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="debt-adj-type" label="Adjustment type" required>
              <Select
                id="debt-adj-type"
                value={adjustType}
                onChange={(e) => setAdjustType(e.target.value as CustomerDebtAdjustmentType)}
              >
                <option value="credit_note">Credit Note</option>
                <option value="write_off">Bad Debt Write-Off</option>
                <option value="goodwill_credit">Goodwill Credit</option>
                <option value="dispute_adjustment">Dispute Adjustment</option>
              </Select>
            </FormField>
            <FormField id="debt-adj-amount" label="Credit amount (NGN)" required>
              <Input
                id="debt-adj-amount"
                type="number"
                min="0.01"
                step="0.01"
                mono
                required
                value={adjustAmount}
                onChange={(e) => setAdjustAmount(e.target.value)}
              />
            </FormField>
          </div>
          <FormField id="debt-adj-reason" label="Approval reason" required>
            <Input
              id="debt-adj-reason"
              required
              minLength={5}
              value={adjustReason}
              onChange={(e) => setAdjustReason(e.target.value)}
              placeholder="e.g. Approved settlement concession"
            />
          </FormField>
          <FormField id="debt-adj-ref" label="Reference code (optional)">
            <Input
              id="debt-adj-ref"
              value={adjustRef}
              onChange={(e) => setAdjustRef(e.target.value)}
              placeholder="e.g. CN-2026-014"
            />
          </FormField>
          {openCreditSales.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-[#E4E4E7] p-3">
              <p className="text-xs font-semibold text-[#18181B]">
                Target Invoices{' '}
                <span className="font-normal text-[#52525B]">(optional — defaults to FIFO)</span>
              </p>
              <div className="max-h-32 space-y-1.5 overflow-y-auto">
                {openCreditSales.map((sale) => (
                  <label
                    key={sale.id}
                    className="flex cursor-pointer items-center justify-between gap-2 text-xs"
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={adjustSaleIds.includes(sale.id)}
                        onChange={() =>
                          toggleSelectedSale(sale.id, adjustSaleIds, setAdjustSaleIds)
                        }
                      />
                      <span className="font-mono-tabular font-medium text-[#18181B]">
                        {sale.saleNumber}
                      </span>
                    </span>
                    <span className="font-mono-tabular font-semibold text-[#991B1B]">
                      {formatMoney(sale.creditRemaining)}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={() => setAdjustTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={adjusting}>
              Post approved credit
            </Button>
          </div>
        </form>
      </Modal>

      {/* Reverse Payment / Adjustment Modal (Owner/Manager Only) */}
      <Modal
        open={Boolean(reverseTarget)}
        onClose={() => setReverseTarget(null)}
        title={
          reverseTarget?.kind === 'adjustment'
            ? 'Reverse Credit Adjustment'
            : 'Reverse Debt Repayment'
        }
        description="Audited reversal restores allocated invoice balances and customer open debt."
      >
        <form onSubmit={(e) => void handleConfirmReversal(e)} className="space-y-4">
          {reverseError && <AlertBanner tone="error">{reverseError}</AlertBanner>}
          <FormField id="debt-rev-reason" label="Audit reason" required>
            <Input
              id="debt-rev-reason"
              required
              minLength={5}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="e.g. Transfer reversed by bank"
            />
          </FormField>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={() => setReverseTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={reversing}>
              Confirm reversal
            </Button>
          </div>
        </form>
      </Modal>

      {/* Audited Payment Reminder Modal */}
      <Modal
        open={Boolean(reminderTarget)}
        onClose={() => setReminderTarget(null)}
        title={`Log Payment Reminder — ${reminderTarget?.fullName ?? ''}`}
        description={
          reminderTarget
            ? `Persists an audited reminder with verified ledger balance (${formatMoney(reminderTarget.outstandingBalance)}) and generates copyable copy.`
            : undefined
        }
      >
        {reminderTarget && (
          <div className="space-y-4">
            {reminderError && <AlertBanner tone="error">{reminderError}</AlertBanner>}
            {latestReminder ? (
              <div className="space-y-3">
                <AlertBanner tone="success">
                  Reminder logged to business audit trail and notification feed.
                </AlertBanner>
                <div className="rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] p-3 text-xs leading-relaxed text-[#18181B]">
                  {latestReminder.messageText}
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setReminderTarget(null)}
                  >
                    Close
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    onClick={() =>
                      void copyToClipboard(
                        latestReminder.messageText,
                        'Reminder message copied to clipboard.',
                      )
                    }
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copy Reminder Message</span>
                  </Button>
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleCreateReminder(e)} className="space-y-4">
                <FormField id="debt-rem-channel" label="Delivery channel" required>
                  <Select
                    id="debt-rem-channel"
                    value={reminderChannel}
                    onChange={(e) =>
                      setReminderChannel(e.target.value as CustomerReminderChannel)
                    }
                  >
                    <option value="whatsapp">WhatsApp (copyable text)</option>
                    <option value="sms">SMS (copyable text)</option>
                    <option value="email">Email (copyable text)</option>
                    <option value="in_app">In-App Staff Follow-Up</option>
                  </Select>
                </FormField>
                <FormField id="debt-rem-note" label="Due date / polite note (optional)">
                  <Input
                    id="debt-rem-note"
                    value={reminderDueNote}
                    onChange={(e) => setReminderDueNote(e.target.value)}
                    placeholder="e.g. Kindly settle before Friday"
                  />
                </FormField>
                <div className="flex justify-end gap-2 pt-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setReminderTarget(null)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" variant="primary" loading={sendingReminder}>
                    Log &amp; Generate Reminder
                  </Button>
                </div>
              </form>
            )}
          </div>
        )}
      </Modal>

      {/* Immutable Debt Repayment Receipt */}
      <ReceiptModal
        open={Boolean(issuedDebtPayment)}
        onClose={() => setIssuedDebtPayment(null)}
        businessName={activeMembership?.businessName ?? 'Festola Business Hub'}
        debtPayment={issuedDebtPayment}
        customerName={receiptCustomerName}
      />
    </div>
  );
}
