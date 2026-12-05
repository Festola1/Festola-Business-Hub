import {
  BellRing,
  CheckCircle2,
  Copy,
  FileText,
  Pencil,
  Plus,
  Printer,
  Receipt,
  RotateCcw,
  Scale,
  Search,
  Wallet,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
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
import { CheckboxField, FormField, Input, Select } from '../../components/ui/FormControls';
import { Modal } from '../../components/ui/Modal';
import { useToast } from '../../components/ui/ToastProvider';
import { useAuth } from '../../contexts/AuthContext';
import {
  collectCustomerDebtPayment,
  createCustomer,
  createCustomerDebtAdjustment,
  createCustomerReminder,
  fetchCustomerDetail,
  fetchCustomers,
  fetchCustomerStatement,
  reverseCustomerDebtAdjustment,
  reverseCustomerDebtPayment,
  updateCustomer,
  type CustomerDebtAdjustmentItem,
  type CustomerDebtAdjustmentType,
  type CustomerItem,
  type CustomerLedgerReconciliation,
  type CustomerReminderChannel,
  type CustomerReminderItem,
  type CustomerStatementReport,
  type DebtPaymentRecord,
  type SaleRecord,
} from '../../lib/commerce-api';
import { formatDateOnly, formatDateTime, formatMoney } from '../../lib/format';
import { canMembershipAccess } from '../../lib/permissions';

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

export default function CustomersPage() {
  const { accessToken, activeMembership, tenantEpoch } = useAuth();
  const { pushToast } = useToast();

  const [customers, setCustomers] = useState<CustomerItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [hasDebtOnly, setHasDebtOnly] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // Create / Edit customer modal
  const [profileModalMode, setProfileModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingCustomer, setEditingCustomer] = useState<CustomerItem | null>(null);
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [creditLimit, setCreditLimit] = useState('');
  const [customerActive, setCustomerActive] = useState(true);
  const [savingCustomer, setSavingCustomer] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Customer Ledger / Statement Modal
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<LedgerTab>('overview');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailCustomer, setDetailCustomer] = useState<CustomerItem | null>(null);
  const [openCreditSales, setOpenCreditSales] = useState<SaleRecord[]>([]);
  const [purchaseHistory, setPurchaseHistory] = useState<SaleRecord[]>([]);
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

  // Collect debt payment modal
  const [collectOpen, setCollectOpen] = useState(false);
  const [collectOpenSales, setCollectOpenSales] = useState<SaleRecord[]>([]);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<'cash' | 'transfer' | 'pos_card'>('cash');
  const [payReference, setPayReference] = useState('');
  const [selectedSaleIds, setSelectedSaleIds] = useState<string[]>([]);
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [collecting, setCollecting] = useState(false);

  // Approved Credit / Adjustment modal (Owner/Manager)
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustType, setAdjustType] = useState<CustomerDebtAdjustmentType>('credit_note');
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [adjustRef, setAdjustRef] = useState('');
  const [adjustSaleIds, setAdjustSaleIds] = useState<string[]>([]);
  const [adjustIdempotencyKey, setAdjustIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [adjusting, setAdjusting] = useState(false);

  // Reverse debt payment or adjustment modal (Owner/Manager)
  const [reverseTarget, setReverseTarget] = useState<{
    kind: 'payment' | 'adjustment';
    id: string;
    amount: string;
  } | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseIdempotencyKey, setReverseIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [reversing, setReversing] = useState(false);

  // Payment Reminder modal
  const [reminderOpen, setReminderOpen] = useState(false);
  const [reminderChannel, setReminderChannel] = useState<CustomerReminderChannel>('whatsapp');
  const [reminderDueNote, setReminderDueNote] = useState('');
  const [reminderIdempotencyKey, setReminderIdempotencyKey] = useState<string>(() =>
    generateClientKey(),
  );
  const [sendingReminder, setSendingReminder] = useState(false);
  const [latestReminder, setLatestReminder] = useState<CustomerReminderItem | null>(null);

  // Debt receipt modal
  const [receiptPayment, setReceiptPayment] = useState<DebtPaymentRecord | null>(null);
  const [receiptCustomerName, setReceiptCustomerName] = useState<string | null>(null);

  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  const canReverseDebt = canMembershipAccess(activeMembership, 'debts.reverse');

  const canManageCreditControls = canMembershipAccess(
    activeMembership,
    'sales.authorize_credit_override',
  );

  useEffect(() => {
    if (!accessToken || !activeMembership) {
      return;
    }
    let cancelled = false;

    void fetchCustomers(accessToken, activeMembership.businessId, {
      search: search.trim() || undefined,
      hasDebtOnly: hasDebtOnly || undefined,
      limit: 100,
    }).then((res) => {
      if (cancelled) {
        return;
      }
      if (res.success && res.data) {
        setCustomers(res.data.customers);
        setError(null);
      } else {
        setError(res.error?.message ?? 'Unable to load customers.');
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [accessToken, activeMembership, search, hasDebtOnly, reloadTick, tenantEpoch]);

  const loadStatement = async (customerId: string, fromDate = statementFrom, toDate = statementTo) => {
    if (!accessToken || !activeMembership) return;
    if (fromDate && toDate && fromDate > toDate) {
      setStatementError('Statement start date cannot be after end date.');
      return;
    }
    setStatementLoading(true);
    setStatementError(null);
    const res = await fetchCustomerStatement(accessToken, activeMembership.businessId, customerId, {
      from: fromDate || undefined,
      to: toDate || undefined,
    });
    setStatementLoading(false);
    if (!res.success || !res.data?.statement) {
      setStatementError(res.error?.message ?? 'Unable to load customer statement.');
      return;
    }
    setStatement(res.data.statement);
  };

  const openCustomerDetail = async (customerId: string, initialTab: LedgerTab = 'overview') => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setSelectedCustomerId(customerId);
    setActiveTab(initialTab);
    setDetailLoading(true);
    setDetailError(null);
    setStatement(null);
    setStatementFrom('');
    setStatementTo('');

    const res = await fetchCustomerDetail(accessToken, activeMembership.businessId, customerId);
    setDetailLoading(false);
    if (!res.success || !res.data) {
      setDetailError(res.error?.message ?? 'Unable to load customer ledger.');
      return;
    }
    setDetailCustomer(res.data.customer);
    setOpenCreditSales(res.data.openCreditSales ?? []);
    setPurchaseHistory(res.data.purchaseHistory ?? res.data.openCreditSales ?? []);
    setDebtPayments(res.data.debtPayments ?? []);
    setDebtAdjustments(res.data.debtAdjustments ?? []);
    setReminders(res.data.reminders ?? []);
    setReconciliation(res.data.reconciliation ?? null);

    if (initialTab === 'statement') {
      void loadStatement(customerId, '', '');
    }
  };

  const openCreateCustomerModal = () => {
    setEditingCustomer(null);
    setFullName('');
    setPhone('');
    setEmail('');
    setAddress('');
    setCreditLimit('');
    setCustomerActive(true);
    setFormError(null);
    setProfileModalMode('create');
  };

  const openEditCustomerModal = (customer: CustomerItem) => {
    setEditingCustomer(customer);
    setFullName(customer.fullName);
    setPhone(customer.phone ?? '');
    setEmail(customer.email ?? '');
    setAddress(customer.address ?? '');
    setCreditLimit(customer.creditLimit ?? '');
    setCustomerActive(customer.isActive);
    setFormError(null);
    setProfileModalMode('edit');
  };

  const handleSaveCustomerProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !profileModalMode) {
      return;
    }
    if (fullName.trim().length < 2) {
      setFormError('Enter the customer full name.');
      return;
    }

    setSavingCustomer(true);
    setFormError(null);

    if (profileModalMode === 'create') {
      const payload: {
        fullName: string;
        phone?: string | null;
        email?: string | null;
        address?: string | null;
        creditLimit?: string | null;
      } = {
        fullName: fullName.trim(),
        phone: phone.trim() || null,
        email: email.trim() || null,
        address: address.trim() || null,
      };
      if (canManageCreditControls) {
        payload.creditLimit = creditLimit.trim() ? Number(creditLimit).toFixed(2) : null;
      }

      const res = await createCustomer(accessToken, activeMembership.businessId, payload);
      setSavingCustomer(false);
      if (!res.success || !res.data) {
        setFormError(res.error?.message ?? 'Unable to save customer.');
        return;
      }
      pushToast(`${res.data.customer.fullName} added to customer directory.`, 'success');
    } else if (editingCustomer) {
      const payload: {
        fullName?: string;
        phone?: string | null;
        email?: string | null;
        address?: string | null;
        creditLimit?: string | null;
        isActive?: boolean;
      } = {
        fullName: fullName.trim(),
        phone: phone.trim() || null,
        email: email.trim() || null,
        address: address.trim() || null,
      };
      if (canManageCreditControls) {
        payload.creditLimit = creditLimit.trim() ? Number(creditLimit).toFixed(2) : null;
        payload.isActive = customerActive;
      }

      const res = await updateCustomer(
        accessToken,
        activeMembership.businessId,
        editingCustomer.id,
        payload,
      );
      setSavingCustomer(false);
      if (!res.success || !res.data) {
        setFormError(res.error?.message ?? 'Unable to update customer.');
        return;
      }
      pushToast(`Updated profile for ${res.data.customer.fullName}.`, 'success');
      if (selectedCustomerId === editingCustomer.id) {
        void openCustomerDetail(editingCustomer.id, activeTab);
      }
    }

    setProfileModalMode(null);
    setEditingCustomer(null);
    setLoading(true);
    setReloadTick((n) => n + 1);
  };

  const openCollectModal = (customer: CustomerItem, knownOpenSales?: SaleRecord[]) => {
    setDetailCustomer(customer);
    setCollectOpenSales(knownOpenSales ?? (selectedCustomerId === customer.id ? openCreditSales : []));
    setPayAmount(Number(customer.outstandingBalance) > 0 ? customer.outstandingBalance : '');
    setPayMethod('cash');
    setPayReference('');
    setSelectedSaleIds([]);
    setPaymentIdempotencyKey(generateClientKey());
    setFormError(null);
    setCollectOpen(true);

    if (!knownOpenSales && selectedCustomerId !== customer.id && accessToken && activeMembership) {
      void fetchCustomerDetail(accessToken, activeMembership.businessId, customer.id).then((res) => {
        if (res.success && res.data?.openCreditSales) {
          setCollectOpenSales(res.data.openCreditSales);
        }
      });
    }
  };

  const toggleSelectedSale = (saleId: string, list: string[], setter: (next: string[]) => void) => {
    if (list.includes(saleId)) {
      setter(list.filter((id) => id !== saleId));
    } else {
      setter([...list, saleId]);
    }
  };

  const handleCollectPayment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !detailCustomer) {
      return;
    }
    const amt = Number(payAmount);
    const maxBalance = Number(detailCustomer.outstandingBalance || 0);
    if (!Number.isFinite(amt) || amt <= 0) {
      setFormError('Enter a valid repayment amount greater than zero.');
      return;
    }
    if (amt > maxBalance + 0.0001) {
      setFormError(
        `Repayment exceeds customer open debt (${formatMoney(detailCustomer.outstandingBalance)}). Overpayments are blocked by business policy.`,
      );
      return;
    }
    if (selectedSaleIds.length > 0) {
      const selectedCapacity = collectOpenSales
        .filter((s) => selectedSaleIds.includes(s.id))
        .reduce((sum, s) => sum + Number(s.creditRemaining || 0), 0);
      if (amt > selectedCapacity + 0.0001) {
        setFormError(
          `Selected invoices cover ${formatMoney(selectedCapacity)}. Reduce amount or select additional invoices.`,
        );
        return;
      }
    }

    setCollecting(true);
    setFormError(null);
    const res = await collectCustomerDebtPayment(
      accessToken,
      activeMembership.businessId,
      detailCustomer.id,
      {
        amount: amt.toFixed(2),
        method: payMethod,
        referenceNote: payReference.trim() || null,
        saleIds: selectedSaleIds.length > 0 ? selectedSaleIds : undefined,
      },
      paymentIdempotencyKey,
    );
    setCollecting(false);

    if (!res.success || !res.data) {
      setFormError(res.error?.message ?? 'Unable to record debt repayment.');
      return;
    }

    pushToast('Debt repayment posted and receipt issued.', 'success');
    setCollectOpen(false);
    setReceiptPayment(res.data.debtPayment);
    setReceiptCustomerName(detailCustomer.fullName);
    setLoading(true);
    setReloadTick((n) => n + 1);
    if (selectedCustomerId === detailCustomer.id) {
      void openCustomerDetail(detailCustomer.id, activeTab);
    }
  };

  const openAdjustModal = (customer: CustomerItem) => {
    setDetailCustomer(customer);
    setAdjustType('credit_note');
    setAdjustAmount('');
    setAdjustReason('');
    setAdjustRef('');
    setAdjustSaleIds([]);
    setAdjustIdempotencyKey(generateClientKey());
    setFormError(null);
    setAdjustOpen(true);
  };

  const handleCreateAdjustment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !detailCustomer) {
      return;
    }
    const amt = Number(adjustAmount);
    const maxBalance = Number(detailCustomer.outstandingBalance || 0);
    if (!Number.isFinite(amt) || amt <= 0) {
      setFormError('Enter a valid credit adjustment amount greater than zero.');
      return;
    }
    if (amt > maxBalance + 0.0001) {
      setFormError(
        `Adjustment exceeds customer open debt (${formatMoney(detailCustomer.outstandingBalance)}).`,
      );
      return;
    }
    if (adjustReason.trim().length < 5) {
      setFormError('Provide a clear approval reason (at least 5 characters).');
      return;
    }

    setAdjusting(true);
    setFormError(null);
    const res = await createCustomerDebtAdjustment(
      accessToken,
      activeMembership.businessId,
      detailCustomer.id,
      {
        adjustmentType: adjustType,
        amount: amt.toFixed(2),
        reason: adjustReason.trim(),
        referenceNote: adjustRef.trim() || null,
        saleIds: adjustSaleIds.length > 0 ? adjustSaleIds : undefined,
      },
      adjustIdempotencyKey,
    );
    setAdjusting(false);

    if (!res.success || !res.data) {
      setFormError(res.error?.message ?? 'Unable to post credit adjustment.');
      return;
    }

    pushToast('Approved credit adjustment posted to customer ledger.', 'success');
    setAdjustOpen(false);
    setLoading(true);
    setReloadTick((n) => n + 1);
    if (selectedCustomerId === detailCustomer.id) {
      void openCustomerDetail(detailCustomer.id, activeTab);
    }
  };

  const handleConfirmReversal = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !detailCustomer || !reverseTarget) {
      return;
    }
    if (reverseReason.trim().length < 5) {
      setFormError('Provide a clear audit reason (at least 5 characters).');
      return;
    }

    setReversing(true);
    setFormError(null);
    const res =
      reverseTarget.kind === 'payment'
        ? await reverseCustomerDebtPayment(
            accessToken,
            activeMembership.businessId,
            detailCustomer.id,
            reverseTarget.id,
            reverseReason.trim(),
            reverseIdempotencyKey,
          )
        : await reverseCustomerDebtAdjustment(
            accessToken,
            activeMembership.businessId,
            detailCustomer.id,
            reverseTarget.id,
            reverseReason.trim(),
            reverseIdempotencyKey,
          );
    setReversing(false);

    if (!res.success) {
      setFormError(res.error?.message ?? 'Unable to process reversal.');
      return;
    }

    pushToast(
      reverseTarget.kind === 'payment'
        ? 'Debt repayment reversed and customer balance restored.'
        : 'Credit adjustment reversed and invoice balance restored.',
      'success',
    );
    setReverseTarget(null);
    setReverseReason('');
    setReverseIdempotencyKey(generateClientKey());
    setLoading(true);
    setReloadTick((n) => n + 1);
    void openCustomerDetail(detailCustomer.id, activeTab);
  };

  const openReminderModal = (customer: CustomerItem) => {
    setDetailCustomer(customer);
    setReminderChannel('whatsapp');
    setReminderDueNote('');
    setReminderIdempotencyKey(generateClientKey());
    setLatestReminder(null);
    setFormError(null);
    setReminderOpen(true);
  };

  const handleCreateReminder = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !detailCustomer) {
      return;
    }
    setSendingReminder(true);
    setFormError(null);
    const res = await createCustomerReminder(
      accessToken,
      activeMembership.businessId,
      detailCustomer.id,
      {
        channel: reminderChannel,
        dueNote: reminderDueNote.trim() || null,
      },
      reminderIdempotencyKey,
    );
    setSendingReminder(false);

    if (!res.success || !res.data?.reminder) {
      setFormError(res.error?.message ?? 'Unable to generate payment reminder.');
      return;
    }

    setLatestReminder(res.data.reminder);
    setReminderIdempotencyKey(generateClientKey());
    setReminders((prev) => [res.data!.reminder, ...prev]);
    pushToast('Payment reminder logged and ready to share.', 'success');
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
    pushToast('Copy is not supported in this browser context; select the text manually.', 'info');
  };

  const totalOutstanding = customers.reduce((sum, c) => sum + Number(c.outstandingBalance || 0), 0);
  const debtorCount = customers.filter((c) => Number(c.outstandingBalance || 0) > 0).length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Customers & Debt"
        description="Manage customer profiles, ledger-derived credit balances, FIFO or targeted repayments, approved credits, statements, and reminders."
        actions={
          <Button variant="primary" disabled={isReadOnly} onClick={openCreateCustomerModal}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>Add customer</span>
          </Button>
        }
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Customers Listed</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#18181B]">
            {customers.length}
          </p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Customers with Open Debt</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#18181B]">{debtorCount}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium text-[#52525B]">Total Outstanding Receivables</p>
          <p className="mt-1 font-mono-tabular text-xl font-bold text-[#991B1B]">
            {formatMoney(totalOutstanding)}
          </p>
        </Card>
      </div>

      <Card className="p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#52525B]"
              aria-hidden="true"
            />
            <Input
              aria-label="Search customers"
              value={search}
              onChange={(e) => {
                setLoading(true);
                setSearch(e.target.value);
              }}
              placeholder="Search by customer name, phone, or email..."
              className="pl-9"
            />
          </div>
          <div
            role="group"
            aria-label="Filter customers by balance"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#F4F5F7] p-1"
          >
            <button
              type="button"
              onClick={() => {
                if (hasDebtOnly) {
                  setLoading(true);
                  setHasDebtOnly(false);
                }
              }}
              className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                !hasDebtOnly
                  ? 'bg-white text-[#18181B] shadow-xs'
                  : 'text-[#52525B] hover:text-[#18181B]'
              }`}
            >
              All Customers
            </button>
            <button
              type="button"
              onClick={() => {
                if (!hasDebtOnly) {
                  setLoading(true);
                  setHasDebtOnly(true);
                }
              }}
              className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                hasDebtOnly
                  ? 'bg-white text-[#18181B] shadow-xs'
                  : 'text-[#52525B] hover:text-[#18181B]'
              }`}
            >
              Open Debt Only
            </button>
          </div>
        </div>
      </Card>

      {loading ? (
        <LoadingSkeleton rows={5} label="Loading customers..." />
      ) : error ? (
        <ErrorState
          message={error}
          onRetry={() => {
            setLoading(true);
            setReloadTick((n) => n + 1);
          }}
        />
      ) : customers.length === 0 ? (
        <EmptyState
          title={hasDebtOnly ? 'No open customer debts' : 'No customers found'}
          description={
            hasDebtOnly
              ? 'All listed customers are currently settled.'
              : 'Add walk-in or credit customers so you can assign credit sales, collect repayments, and generate statements.'
          }
          action={
            !hasDebtOnly && !isReadOnly ? (
              <Button variant="primary" onClick={openCreateCustomerModal}>
                Add first customer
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
                  <th className="px-4 py-3">Customer</th>
                  <th className="px-4 py-3">Phone / Email</th>
                  <th className="px-4 py-3 text-right">Credit Limit</th>
                  <th className="px-4 py-3 text-right">Outstanding Debt</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {customers.map((customer) => {
                  const balance = Number(customer.outstandingBalance || 0);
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
                        {customer.address && (
                          <p className="text-xs text-[#52525B]">{customer.address}</p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-[#52525B]">
                        <p className="font-mono-tabular text-[#18181B]">{customer.phone || '—'}</p>
                        {customer.email && <p>{customer.email}</p>}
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
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap justify-end gap-1.5">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void openCustomerDetail(customer.id, 'overview')}
                          >
                            Ledger
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void openCustomerDetail(customer.id, 'statement')}
                          >
                            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Statement</span>
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={isReadOnly}
                            onClick={() => openEditCustomerModal(customer)}
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Edit</span>
                          </Button>
                          {balance > 0 && (
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={isReadOnly}
                              onClick={() => openCollectModal(customer)}
                            >
                              <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Collect</span>
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Create / Edit Customer Profile Modal */}
      <Modal
        open={profileModalMode !== null}
        onClose={() => setProfileModalMode(null)}
        title={profileModalMode === 'edit' ? 'Edit Customer Profile' : 'Add Customer'}
        description={
          profileModalMode === 'edit'
            ? 'Update authorized customer profile details. Outstanding debt is strictly ledger-derived and cannot be edited manually.'
            : 'Save a customer profile for credit tracking, statements, and receipt history.'
        }
      >
        <form onSubmit={(e) => void handleSaveCustomerProfile(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="cust-name" label="Full name" required>
            <Input
              id="cust-name"
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="e.g. Chinedu Okafor"
            />
          </FormField>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="cust-phone" label="Phone number">
              <Input
                id="cust-phone"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+234 803 000 0000"
              />
            </FormField>
            {canManageCreditControls ? (
              <FormField id="cust-limit" label="Credit limit (NGN)">
                <Input
                  id="cust-limit"
                  type="number"
                  min="0"
                  step="0.01"
                  mono
                  value={creditLimit}
                  onChange={(e) => setCreditLimit(e.target.value)}
                  placeholder="Optional"
                />
              </FormField>
            ) : (
              <div className="flex flex-col justify-end pb-1">
                <p className="text-xs text-[#52525B]">
                  Credit limits are managed by Owners and Managers.
                </p>
              </div>
            )}
          </div>
          <FormField id="cust-email" label="Email address">
            <Input
              id="cust-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="optional@example.com"
            />
          </FormField>
          <FormField id="cust-address" label="Address">
            <Input
              id="cust-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="Shop or street address"
            />
          </FormField>
          {profileModalMode === 'edit' && canManageCreditControls && (
            <CheckboxField
              id="cust-active"
              label="Account active (uncheck to deactivate credit eligibility)"
              checked={customerActive}
              onChange={(e) => setCustomerActive(e.target.checked)}
            />
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setProfileModalMode(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={savingCustomer}>
              {profileModalMode === 'edit' ? 'Save changes' : 'Save customer'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Customer Detail, Ledger, Statement & Reminders Modal */}
      <Modal
        open={Boolean(selectedCustomerId)}
        onClose={() => {
          setSelectedCustomerId(null);
          setDetailCustomer(null);
          setStatement(null);
        }}
        size="lg"
        title={detailCustomer?.fullName ?? 'Customer Ledger'}
        description={
          detailCustomer
            ? `${detailCustomer.phone || 'No phone'}${detailCustomer.email ? ` · ${detailCustomer.email}` : ''} · Ledger balance ${formatMoney(detailCustomer.outstandingBalance)}`
            : undefined
        }
      >
        {detailLoading ? (
          <LoadingSkeleton rows={4} label="Loading customer ledger..." />
        ) : detailError ? (
          <AlertBanner tone="error">{detailError}</AlertBanner>
        ) : detailCustomer ? (
          <div className="max-h-[76vh] space-y-4 overflow-y-auto pr-1">
            {/* Summary Strip + Action Toolbar */}
            <div className="flex flex-col gap-3 rounded-lg border border-[#E4E4E7] bg-[#F4F5F7]/60 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-xs font-medium text-[#52525B]">Ledger-Derived Open Debt</p>
                <p
                  className={`font-mono-tabular text-xl font-bold ${
                    Number(detailCustomer.outstandingBalance) > 0
                      ? 'text-[#991B1B]'
                      : 'text-[#16A34A]'
                  }`}
                >
                  {formatMoney(detailCustomer.outstandingBalance)}
                </p>
                <p className="mt-0.5 text-xs text-[#52525B]">
                  Credit limit:{' '}
                  <span className="font-mono-tabular text-[#18181B]">
                    {detailCustomer.creditLimit
                      ? formatMoney(detailCustomer.creditLimit)
                      : 'No limit'}
                  </span>
                  {reconciliation && (
                    <>
                      {' · '}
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
                    </>
                  )}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {Number(detailCustomer.outstandingBalance) > 0 && (
                  <>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={isReadOnly}
                      onClick={() => openCollectModal(detailCustomer, openCreditSales)}
                    >
                      <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Collect Payment</span>
                    </Button>
                    {canManageCreditControls && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isReadOnly}
                        onClick={() => openAdjustModal(detailCustomer)}
                      >
                        <Scale className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Credit / Adjustment</span>
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={isReadOnly}
                      onClick={() => openReminderModal(detailCustomer)}
                    >
                      <BellRing className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Remind</span>
                    </Button>
                  </>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={isReadOnly}
                  onClick={() => openEditCustomerModal(detailCustomer)}
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Edit Profile</span>
                </Button>
              </div>
            </div>

            {/* Segmented Navigation Tabs */}
            <div
              role="tablist"
              aria-label="Customer ledger views"
              className="inline-flex flex-wrap gap-1 rounded-lg bg-[#F4F5F7] p-1"
            >
              {(
                [
                  { id: 'overview', label: `Overview (${openCreditSales.length} open)` },
                  {
                    id: 'history',
                    label: `History (${purchaseHistory.length} sales · ${debtPayments.length} pmts)`,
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
                    if (tab.id === 'statement' && !statement && selectedCustomerId) {
                      void loadStatement(selectedCustomerId);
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

            {/* TAB 1: Overview & Open Invoices */}
            {activeTab === 'overview' && (
              <div className="space-y-4">
                {reconciliation && (
                  <div className="grid gap-3 border-b border-[#E4E4E7] pb-4 sm:grid-cols-4">
                    <div>
                      <p className="text-xs text-[#52525B]">Credit Sales</p>
                      <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#18181B]">
                        {formatMoney(reconciliation.totalCreditSales)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-[#52525B]">Return Credits</p>
                      <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#18181B]">
                        − {formatMoney(reconciliation.totalReturnDebtReductions)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-[#52525B]">Posted Repayments</p>
                      <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#16A34A]">
                        − {formatMoney(reconciliation.totalPostedRepayments)}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-[#52525B]">Approved Credits</p>
                      <p className="mt-0.5 font-mono-tabular text-sm font-semibold text-[#16A34A]">
                        − {formatMoney(reconciliation.totalApprovedCredits)}
                      </p>
                    </div>
                  </div>
                )}

                <div>
                  <h3 className="text-xs font-semibold text-[#18181B]">
                    Open Credit Invoices ({openCreditSales.length})
                  </h3>
                  {openCreditSales.length === 0 ? (
                    <p className="mt-2 text-xs text-[#52525B]">
                      All credit invoices are settled.
                    </p>
                  ) : (
                    <div className="mt-2 overflow-x-auto rounded-lg border border-[#E4E4E7]">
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
              </div>
            )}

            {/* TAB 2: Full Purchase, Repayment & Adjustment History */}
            {activeTab === 'history' && (
              <div className="space-y-5">
                <div>
                  <h3 className="text-xs font-semibold text-[#18181B]">
                    Debt Repayments &amp; Allocations ({debtPayments.length})
                  </h3>
                  {debtPayments.length === 0 ? (
                    <p className="mt-2 text-xs text-[#52525B]">No debt repayments recorded yet.</p>
                  ) : (
                    <ul className="mt-2 divide-y divide-[#E4E4E7] rounded-lg border border-[#E4E4E7]">
                      {debtPayments.map((payment) => (
                        <li
                          key={payment.id}
                          className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-xs"
                        >
                          <div className="space-y-0.5">
                            <p className="font-mono-tabular font-semibold text-[#18181B]">
                              {formatMoney(payment.amount)} ·{' '}
                              <span className="font-sans font-normal capitalize text-[#52525B]">
                                {payment.method.replace('_', ' ')}
                              </span>
                              {payment.referenceNote && (
                                <span className="font-sans font-normal text-[#52525B]">
                                  {' '}
                                  · {payment.referenceNote}
                                </span>
                              )}
                            </p>
                            <p className="text-[#52525B]">
                              {formatDateTime(payment.paidAt)} ·{' '}
                              <span
                                className={
                                  payment.status === 'reversed'
                                    ? 'font-medium text-[#DC2626]'
                                    : 'font-medium text-[#16A34A]'
                                }
                              >
                                {payment.status === 'reversed' ? 'Reversed' : 'Posted'}
                              </span>
                            </p>
                            {payment.allocations && payment.allocations.length > 0 && (
                              <p className="font-mono-tabular text-[11px] text-[#52525B]">
                                Allocated:{' '}
                                {payment.allocations
                                  .map(
                                    (a) =>
                                      `${a.saleNumber ?? a.saleId.slice(0, 8)} (${formatMoney(a.allocatedAmount)})`,
                                  )
                                  .join(' · ')}
                              </p>
                            )}
                            {payment.reversalReason && (
                              <p className="text-[#DC2626]">
                                Reversal reason: {payment.reversalReason}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                setReceiptPayment(payment);
                                setReceiptCustomerName(detailCustomer.fullName);
                              }}
                            >
                              <Receipt className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Receipt</span>
                            </Button>
                            {canReverseDebt && payment.status === 'posted' && !isReadOnly && (
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() => {
                                  setFormError(null);
                                  setReverseReason('');
                                  setReverseIdempotencyKey(generateClientKey());
                                  setReverseTarget({
                                    kind: 'payment',
                                    id: payment.id,
                                    amount: payment.amount,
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
                      No credit notes or debt adjustments posted.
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
                            {adj.reversalReason && (
                              <p className="text-[#DC2626]">
                                Reversal reason: {adj.reversalReason}
                              </p>
                            )}
                          </div>
                          {canManageCreditControls && adj.status === 'posted' && !isReadOnly && (
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => {
                                setFormError(null);
                                setReverseReason('');
                                setReverseIdempotencyKey(generateClientKey());
                                setReverseTarget({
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

                <div>
                  <h3 className="text-xs font-semibold text-[#18181B]">
                    Purchase History ({purchaseHistory.length})
                  </h3>
                  {purchaseHistory.length === 0 ? (
                    <p className="mt-2 text-xs text-[#52525B]">
                      No purchases recorded for this customer yet.
                    </p>
                  ) : (
                    <div className="mt-2 overflow-x-auto rounded-lg border border-[#E4E4E7]">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-[#52525B]">
                          <tr>
                            <th className="px-3 py-2">Receipt</th>
                            <th className="px-3 py-2">Date</th>
                            <th className="px-3 py-2">Status</th>
                            <th className="px-3 py-2 text-right">Sale Total</th>
                            <th className="px-3 py-2 text-right">Credit Rem.</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7]">
                          {purchaseHistory.map((sale) => (
                            <tr key={sale.id}>
                              <td className="px-3 py-2 font-mono-tabular font-medium text-[#18181B]">
                                {sale.saleNumber}
                              </td>
                              <td className="px-3 py-2 text-[#52525B]">
                                {formatDateTime(sale.soldAt)}
                              </td>
                              <td className="px-3 py-2 capitalize text-[#52525B]">
                                {sale.status.replace('_', ' ')} · {sale.paymentStatus}
                              </td>
                              <td className="px-3 py-2 text-right font-mono-tabular text-[#18181B]">
                                {formatMoney(sale.totalAmount)}
                              </td>
                              <td
                                className={`px-3 py-2 text-right font-mono-tabular font-medium ${
                                  Number(sale.creditRemaining) > 0
                                    ? 'text-[#991B1B]'
                                    : 'text-[#16A34A]'
                                }`}
                              >
                                {formatMoney(sale.creditRemaining)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 3: Printable & Shareable Account Statement */}
            {activeTab === 'statement' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#E4E4E7] pb-3 print:hidden">
                  <div className="flex flex-wrap items-end gap-2">
                    <FormField id="stmt-from" label="From">
                      <Input
                        id="stmt-from"
                        type="date"
                        value={statementFrom}
                        onChange={(e) => setStatementFrom(e.target.value)}
                      />
                    </FormField>
                    <FormField id="stmt-to" label="To">
                      <Input
                        id="stmt-to"
                        type="date"
                        value={statementTo}
                        onChange={(e) => setStatementTo(e.target.value)}
                      />
                    </FormField>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        selectedCustomerId &&
                        void loadStatement(selectedCustomerId, statementFrom, statementTo)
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
                  <div className="space-y-4">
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
                                <td className="px-3 py-2 text-[#18181B]">
                                  <p>{entry.description}</p>
                                  {entry.allocations && entry.allocations.length > 0 && (
                                    <p className="mt-0.5 font-mono-tabular text-[11px] text-[#52525B]">
                                      Alloc:{' '}
                                      {entry.allocations
                                        .map(
                                          (a) =>
                                            `${a.saleNumber} (${formatMoney(a.allocatedAmount)})`,
                                        )
                                        .join(' · ')}
                                    </p>
                                  )}
                                </td>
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

            {/* TAB 4: Audited Payment Reminders */}
            {activeTab === 'reminders' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <p className="text-xs text-[#52525B]">
                    Every payment reminder is logged with the live balance snapshot and ready to
                    copy for WhatsApp, SMS, or Email.
                  </p>
                  {Number(detailCustomer.outstandingBalance) > 0 && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={isReadOnly}
                      onClick={() => openReminderModal(detailCustomer)}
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

      {/* Collect Debt Payment Modal (FIFO or Targeted Invoices) */}
      <Modal
        open={collectOpen}
        onClose={() => setCollectOpen(false)}
        title="Collect Debt Repayment"
        description={
          detailCustomer
            ? `${detailCustomer.fullName} · Ledger balance ${formatMoney(detailCustomer.outstandingBalance)}`
            : undefined
        }
      >
        <form onSubmit={(e) => void handleCollectPayment(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="debt-pay-amount" label="Amount received (NGN)" required>
            <Input
              id="debt-pay-amount"
              type="number"
              min="0.01"
              step="0.01"
              mono
              required
              value={payAmount}
              onChange={(e) => setPayAmount(e.target.value)}
            />
          </FormField>
          <FormField id="debt-pay-method" label="Payment method" required>
            <Select
              id="debt-pay-method"
              value={payMethod}
              onChange={(e) => setPayMethod(e.target.value as 'cash' | 'transfer' | 'pos_card')}
            >
              <option value="cash">Cash</option>
              <option value="transfer">Bank Transfer</option>
              <option value="pos_card">POS Card</option>
            </Select>
          </FormField>
          <FormField id="debt-pay-ref" label="Reference / Note">
            <Input
              id="debt-pay-ref"
              value={payReference}
              onChange={(e) => setPayReference(e.target.value)}
              placeholder="e.g. GTBank transfer ref"
            />
          </FormField>

          {collectOpenSales.length > 0 && (
            <div className="space-y-2 rounded-lg border border-[#E4E4E7] p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-[#18181B]">
                  Invoice Allocation{' '}
                  <span className="font-normal text-[#52525B]">
                    (leave unchecked for automatic FIFO oldest-first)
                  </span>
                </p>
              </div>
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
            <Button variant="secondary" onClick={() => setCollectOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={collecting}>
              Post repayment &amp; issue receipt
            </Button>
          </div>
        </form>
      </Modal>

      {/* Approved Credit / Debt Adjustment Modal (Owner/Manager Only) */}
      <Modal
        open={adjustOpen}
        onClose={() => setAdjustOpen(false)}
        title="Post Approved Credit / Adjustment"
        description={
          detailCustomer
            ? `${detailCustomer.fullName} · Open debt ${formatMoney(detailCustomer.outstandingBalance)} · Audited non-revenue credit reduction`
            : undefined
        }
      >
        <form onSubmit={(e) => void handleCreateAdjustment(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField id="adj-type" label="Adjustment type" required>
              <Select
                id="adj-type"
                value={adjustType}
                onChange={(e) => setAdjustType(e.target.value as CustomerDebtAdjustmentType)}
              >
                <option value="credit_note">Credit Note</option>
                <option value="write_off">Bad Debt Write-Off</option>
                <option value="goodwill_credit">Goodwill Credit</option>
                <option value="dispute_adjustment">Dispute Adjustment</option>
              </Select>
            </FormField>
            <FormField id="adj-amount" label="Credit amount (NGN)" required>
              <Input
                id="adj-amount"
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
          <FormField id="adj-reason" label="Approval reason" required>
            <Input
              id="adj-reason"
              required
              minLength={5}
              value={adjustReason}
              onChange={(e) => setAdjustReason(e.target.value)}
              placeholder="e.g. Approved price dispute credit note"
            />
          </FormField>
          <FormField id="adj-ref" label="Reference code (optional)">
            <Input
              id="adj-ref"
              value={adjustRef}
              onChange={(e) => setAdjustRef(e.target.value)}
              placeholder="e.g. CN-2026-041"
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
            <Button variant="secondary" onClick={() => setAdjustOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={adjusting}>
              Post approved credit
            </Button>
          </div>
        </form>
      </Modal>

      {/* Send Approved Payment Reminder Modal */}
      <Modal
        open={reminderOpen}
        onClose={() => setReminderOpen(false)}
        title="Log & Share Payment Reminder"
        description={
          detailCustomer
            ? `${detailCustomer.fullName} · Current ledger balance ${formatMoney(detailCustomer.outstandingBalance)}`
            : undefined
        }
      >
        <div className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          {latestReminder ? (
            <div className="space-y-3">
              <AlertBanner tone="success">
                Reminder logged and management notification recorded.
              </AlertBanner>
              <div className="rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] p-3 text-xs text-[#18181B]">
                {latestReminder.messageText}
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={() => setReminderOpen(false)}>
                  Close
                </Button>
                <Button
                  variant="primary"
                  onClick={() =>
                    void copyToClipboard(
                      latestReminder.messageText,
                      'Reminder message copied to clipboard.',
                    )
                  }
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Copy Message</span>
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleCreateReminder(e)} className="space-y-4">
              <FormField id="rem-channel" label="Delivery channel" required>
                <Select
                  id="rem-channel"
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
              <FormField id="rem-note" label="Due date / polite note (optional)">
                <Input
                  id="rem-note"
                  value={reminderDueNote}
                  onChange={(e) => setReminderDueNote(e.target.value)}
                  placeholder="e.g. Kindly settle by Friday"
                />
              </FormField>
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="secondary" onClick={() => setReminderOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" loading={sendingReminder}>
                  Log &amp; generate reminder
                </Button>
              </div>
            </form>
          )}
        </div>
      </Modal>

      {/* Reverse Debt Payment or Adjustment Modal (Owner/Manager) */}
      <Modal
        open={Boolean(reverseTarget)}
        onClose={() => setReverseTarget(null)}
        title={
          reverseTarget?.kind === 'adjustment'
            ? 'Reverse Credit Adjustment'
            : 'Reverse Debt Repayment'
        }
        description="Non-destructive audited reversal restores the customer's unpaid credit balance and invoice allocations."
      >
        <form onSubmit={(e) => void handleConfirmReversal(e)} className="space-y-4">
          {formError && <AlertBanner tone="error">{formError}</AlertBanner>}
          <FormField id="reverse-debt-reason" label="Audit reason" required>
            <Input
              id="reverse-debt-reason"
              required
              minLength={5}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="e.g. Transfer bounced / posted to wrong customer"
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

      <ReceiptModal
        open={Boolean(receiptPayment)}
        onClose={() => setReceiptPayment(null)}
        businessName={activeMembership?.businessName ?? 'Festola Business'}
        debtPayment={receiptPayment}
        customerName={receiptCustomerName}
      />
    </div>
  );
}
