import { Download, RotateCcw, Search } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { CloudOnlyNotice } from '../../components/pwa/CloudOnlyNotice';
import { Button } from '../../components/ui/Button';
import {
  AlertBanner,
  Card,
  EmptyState,
  LoadingSkeleton,
  PageHeader,
} from '../../components/ui/Feedback';
import { FormField, Input, Select } from '../../components/ui/FormControls';
import { useAuth } from '../../contexts/AuthContext';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import {
  downloadAuditLogsCsv,
  fetchAuditLogs,
  type AuditLogItem,
  type AuditLogQueryParams,
} from '../../lib/identity-api';
import {
  canMembershipAccess,
  formatRoleLabel,
  type ClientBusinessRole,
} from '../../lib/permissions';

const PAGE_SIZE = 25;

const ENTITY_TYPE_OPTIONS = [
  { value: '', label: 'All entity types' },
  { value: 'business_membership', label: 'Staff Membership' },
  { value: 'staff_invitation', label: 'Staff Invitation' },
  { value: 'staff_permission_override', label: 'Permission Overrides' },
  { value: 'registered_device', label: 'Registered Device' },
  { value: 'sale', label: 'Sale / POS' },
  { value: 'expense', label: 'Operating Expense' },
  { value: 'customer_debt_payment', label: 'Debt Repayment' },
  { value: 'product', label: 'Product / Catalog' },
  { value: 'business', label: 'Business Settings' },
];

const ACTOR_ROLE_OPTIONS: Array<{ value: '' | ClientBusinessRole | 'system'; label: string }> = [
  { value: '', label: 'All roles' },
  { value: 'owner', label: 'Owner' },
  { value: 'manager', label: 'Manager' },
  { value: 'cashier', label: 'Cashier' },
  { value: 'inventory_officer', label: 'Inventory Officer' },
  { value: 'finance_officer', label: 'Finance Officer' },
  { value: 'system', label: 'System' },
];

function summarizeMetadata(metadata: Record<string, unknown>): string {
  const entries = Object.entries(metadata).filter(([, value]) => value !== null && value !== undefined);
  if (entries.length === 0) {
    return '—';
  }
  return entries
    .slice(0, 4)
    .map(([key, value]) => {
      const rendered =
        typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : Array.isArray(value)
            ? `${value.length} item(s)`
            : 'details';
      return `${key}: ${rendered}`;
    })
    .join(' · ');
}

export default function AuditLogsPage() {
  const { accessToken, activeMembership, tenantEpoch } = useAuth();
  const isOnline = useOnlineStatus();
  const [logs, setLogs] = useState<AuditLogItem[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [actorRole, setActorRole] = useState<'' | ClientBusinessRole | 'system'>('');
  const [entityType, setEntityType] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [appliedFilters, setAppliedFilters] = useState<AuditLogQueryParams>({});

  const canExport = canMembershipAccess(activeMembership, 'audit_logs.export');

  useEffect(() => {
    if (!isOnline || !accessToken || !activeMembership) {
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (!cancelled) setLoading(false);
      });
      return () => {
        cancelled = true;
      };
    }
    let cancelled = false;

    void fetchAuditLogs(accessToken, activeMembership.businessId, {
      ...appliedFilters,
      limit: PAGE_SIZE,
      offset,
    }).then((res) => {
      if (cancelled) {
        return;
      }
      if (res.success && res.data) {
        setLogs(res.data.logs);
        setErrorMessage(null);
      } else {
        setErrorMessage(res.error?.message ?? 'Unable to load activity logs.');
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [accessToken, activeMembership, isOnline, appliedFilters, offset, tenantEpoch]);

  const handleApplyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setOffset(0);
    setAppliedFilters({
      actorRole: actorRole || undefined,
      entityType: entityType || undefined,
      search: searchInput.trim() || undefined,
      from: fromDate ? `${fromDate}T00:00:00.000Z` : undefined,
      to: toDate ? `${toDate}T23:59:59.999Z` : undefined,
    });
  };

  const handleResetFilters = () => {
    setActorRole('');
    setEntityType('');
    setSearchInput('');
    setFromDate('');
    setToDate('');
    setLoading(true);
    setOffset(0);
    setAppliedFilters({});
  };

  const handleExportCsv = async () => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setExporting(true);
    setErrorMessage(null);
    setStatusMessage(null);

    const res = await downloadAuditLogsCsv(accessToken, activeMembership.businessId, appliedFilters);
    setExporting(false);

    if (!res.success || res.csv === undefined) {
      setErrorMessage(res.error ?? 'Could not export activity logs.');
      return;
    }

    const blob = new Blob([res.csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `festola-audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setStatusMessage('Activity log CSV exported successfully.');
  };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={activeMembership?.businessName}
        title="Activity & Audit Logs"
        description="Immutable, append-only record of staff role changes, permission overrides, suspensions, device revocations, security blocks, and financial mutations."
        actions={
          canExport ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!isOnline}
              loading={exporting}
              loadingLabel="Exporting..."
              onClick={() => void handleExportCsv()}
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>Export CSV</span>
            </Button>
          ) : undefined
        }
      />

      {!isOnline && (
        <CloudOnlyNotice
          featureName="Cloud audit log ledger & CSV exports"
          description="Immutable server audit trails and CSV downloads require an active internet connection. Local offline operations are queued and audited on the server once synced."
        />
      )}

      {errorMessage && <AlertBanner tone="error">{errorMessage}</AlertBanner>}
      {statusMessage && <AlertBanner tone="success">{statusMessage}</AlertBanner>}

      {/* Filter Bar */}
      <Card className="p-4">
        <form onSubmit={handleApplyFilters} className="grid gap-3 md:grid-cols-2 lg:grid-cols-6">
          <div className="lg:col-span-2">
            <FormField id="audit-search" label="Search action or metadata">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]"
                  aria-hidden="true"
                />
                <Input
                  id="audit-search"
                  type="text"
                  className="pl-9"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="e.g., staff.permissions_updated, revoked..."
                />
              </div>
            </FormField>
          </div>

          <FormField id="audit-role" label="Actor role">
            <Select
              id="audit-role"
              value={actorRole}
              onChange={(e) =>
                setActorRole(e.target.value as '' | ClientBusinessRole | 'system')
              }
            >
              {ACTOR_ROLE_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </FormField>

          <FormField id="audit-entity" label="Entity type">
            <Select
              id="audit-entity"
              value={entityType}
              onChange={(e) => setEntityType(e.target.value)}
            >
              {ENTITY_TYPE_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </FormField>

          <FormField id="audit-from" label="From date">
            <Input
              id="audit-from"
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
          </FormField>

          <FormField id="audit-to" label="To date">
            <Input
              id="audit-to"
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
          </FormField>

          <div className="flex items-end gap-2 md:col-span-2 lg:col-span-6">
            <Button type="submit" variant="primary" size="sm">
              Apply filters
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={handleResetFilters}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Reset</span>
            </Button>
          </div>
        </form>
      </Card>

      {loading ? (
        <LoadingSkeleton rows={5} label="Loading activity logs..." />
      ) : logs.length === 0 && offset === 0 ? (
        <EmptyState
          title="No matching activity logs"
          description="Try widening your filter criteria, or perform a staff, device, or financial action."
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-xs font-semibold text-[#52525B]">
                <tr>
                  <th className="px-6 py-3">Timestamp</th>
                  <th className="px-6 py-3">Action</th>
                  <th className="px-6 py-3">Actor Role</th>
                  <th className="px-6 py-3">Entity</th>
                  <th className="px-6 py-3">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E4E7]">
                {logs.map((log) => (
                  <tr key={log.id}>
                    <td className="whitespace-nowrap px-6 py-3 font-mono-tabular text-xs text-[#52525B]">
                      {new Date(log.createdAt).toLocaleString()}
                    </td>
                    <td className="px-6 py-3 font-mono text-xs font-medium text-[#18181B]">
                      {log.action}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-xs text-[#52525B]">
                      {formatRoleLabel(log.actorRole ?? 'system')}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 font-mono text-xs text-[#52525B]">
                      {log.entityType}
                    </td>
                    <td className="max-w-md truncate px-6 py-3 text-xs text-[#52525B]">
                      {summarizeMetadata(log.metadata)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between border-t border-[#E4E4E7] px-6 py-3 text-xs">
            <Button
              variant="secondary"
              size="sm"
              disabled={offset === 0 || loading}
              onClick={() => {
                setLoading(true);
                setOffset((prev) => Math.max(0, prev - PAGE_SIZE));
              }}
            >
              Previous
            </Button>
            <span className="font-mono-tabular text-[#52525B]">
              Showing {logs.length} event(s) from offset {offset}
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={logs.length < PAGE_SIZE || loading}
              onClick={() => {
                setLoading(true);
                setOffset((prev) => prev + PAGE_SIZE);
              }}
            >
              Next
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
