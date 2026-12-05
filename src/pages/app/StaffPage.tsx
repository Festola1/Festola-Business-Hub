import {
  Check,
  Copy,
  Lock,
  Mail,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  UserX,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { CloudOnlyNotice } from '../../components/pwa/CloudOnlyNotice';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import {
  AlertBanner,
  Card,
  EmptyState,
  LoadingSkeleton,
  PageHeader,
} from '../../components/ui/Feedback';
import { FormField, Input, Select } from '../../components/ui/FormControls';
import { Modal } from '../../components/ui/Modal';
import { useAuth } from '../../contexts/AuthContext';
import { useFirebase } from '../../contexts/FirebaseContext';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { buildInvitationAcceptUrl, sendStaffInvitationEmail } from '../../lib/gmail-invite';
import {
  fetchRoleMatrix,
  fetchStaff,
  inviteStaffMember,
  reactivateStaffMember,
  revokeStaffInvitation,
  revokeStaffMember,
  suspendStaffMember,
  updateStaffMemberPermissions,
  updateStaffMemberRole,
  type RoleMatrixPermission,
  type RoleMatrixSnapshot,
  type StaffInvitation,
  type StaffMember,
} from '../../lib/identity-api';
import {
  CLIENT_INVITABLE_ROLES,
  CLIENT_OPERATIONAL_ROLES,
  canMembershipAccess,
  canRoleAccess,
  formatRoleLabel,
  isOperationalRole,
  type ClientInvitableRole,
  type ClientPermission,
} from '../../lib/permissions';

interface PendingInviteDraft {
  email: string;
  role: ClientInvitableRole;
}

interface FailedDeliveryInvite {
  email: string;
  role: ClientInvitableRole;
  acceptUrl: string;
  expiresAt: string;
}

type StaffPageTab = 'team' | 'matrix';

const MODULE_LABELS: Record<string, string> = {
  sales: 'Sales & POS',
  products: 'Catalog & Products',
  inventory: 'Inventory & Stock',
  customers: 'Customers & Debts',
  expenses: 'Operating Expenses',
  reports: 'Reports & Exports',
  sync: 'Offline Sync',
  staff: 'Staff & Governance',
  devices: 'Devices',
  audit: 'Activity & Audit Logs',
  settings: 'Settings & Billing',
};

export default function StaffPage() {
  const { accessToken, activeMembership, profile, tenantEpoch } = useAuth();
  const isOnline = useOnlineStatus();
  const { gmailAccessToken, gmailSenderEmail, connectGmailSender, clearGmailAccessToken } =
    useFirebase();
  const [activeTab, setActiveTab] = useState<StaffPageTab>('team');
  const [members, setMembers] = useState<StaffMember[]>([]);
  const [pendingInvitations, setPendingInvitations] = useState<StaffInvitation[]>([]);
  const [roleMatrix, setRoleMatrix] = useState<RoleMatrixSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [failedDelivery, setFailedDelivery] = useState<FailedDeliveryInvite | null>(null);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ClientInvitableRole>('cashier');
  const [confirmDraft, setConfirmDraft] = useState<PendingInviteDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [retryingEmail, setRetryingEmail] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  // Owner-only per-staff permission overrides modal state
  const [overrideTarget, setOverrideTarget] = useState<StaffMember | null>(null);
  const [overrideMap, setOverrideMap] = useState<Record<string, 'default' | 'grant' | 'deny'>>({});
  const [overrideReason, setOverrideReason] = useState('');
  const [savingOverrides, setSavingOverrides] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);

  // Permanent revoke confirmation dialog
  const [revokeTarget, setRevokeTarget] = useState<StaffMember | null>(null);

  const isOwner = activeMembership?.role === 'owner';
  const canFullStaffManage = canMembershipAccess(activeMembership, 'staff.manage');
  const canManagePermissions = canMembershipAccess(activeMembership, 'staff.permissions_manage');
  const canInviteStaff =
    canFullStaffManage || canMembershipAccess(activeMembership, 'staff.invite');
  const canSuspendOperational = canMembershipAccess(activeMembership, 'staff.suspend_operational');
  const canActOnAnyStaff = canFullStaffManage || canSuspendOperational || canManagePermissions;

  const allowedInviteRoles: readonly ClientInvitableRole[] = isOwner
    ? CLIENT_INVITABLE_ROLES
    : CLIENT_OPERATIONAL_ROLES;

  const isReadOnly =
    activeMembership?.subscriptionStatus === 'read_only' ||
    activeMembership?.subscriptionStatus === 'cancelled';

  const canManageTargetMember = (target: StaffMember): boolean => {
    if (!activeMembership || target.role === 'owner') {
      return false;
    }
    if (target.userId === activeMembership.userId) {
      return false;
    }
    if (isOwner && canFullStaffManage) {
      return true;
    }
    if (activeMembership.role === 'manager' && canSuspendOperational) {
      return isOperationalRole(target.role);
    }
    return false;
  };

  const canRevokeInvitation = (inv: StaffInvitation): boolean => {
    if (!activeMembership || !canInviteStaff) {
      return false;
    }
    if (isOwner) {
      return true;
    }
    return activeMembership.role === 'manager' && isOperationalRole(inv.role);
  };

  const loadStaff = useCallback(async () => {
    if (!accessToken || !activeMembership) {
      return;
    }
    const staffRes = await fetchStaff(accessToken, activeMembership.businessId);
    if (staffRes.success && staffRes.data) {
      setMembers(staffRes.data.members);
      setPendingInvitations(staffRes.data.pendingInvitations);
      setErrorMessage(null);
    } else {
      setErrorMessage(staffRes.error?.message ?? 'Unable to load staff members.');
    }
    setLoading(false);
  }, [accessToken, activeMembership]);

  const ensureRoleMatrixLoaded = useCallback(async () => {
    if (!accessToken || !activeMembership || roleMatrix) {
      return;
    }
    const matrixRes = await fetchRoleMatrix(accessToken, activeMembership.businessId);
    if (matrixRes.success && matrixRes.data) {
      setRoleMatrix(matrixRes.data);
    }
  }, [accessToken, activeMembership, roleMatrix]);

  useEffect(() => {
    if (!accessToken || !activeMembership) {
      return;
    }
    let cancelled = false;
    void fetchStaff(accessToken, activeMembership.businessId).then((staffRes) => {
      if (cancelled) {
        return;
      }
      if (staffRes.success && staffRes.data) {
        setMembers(staffRes.data.members);
        setPendingInvitations(staffRes.data.pendingInvitations);
        setErrorMessage(null);
      } else {
        setErrorMessage(staffRes.error?.message ?? 'Unable to load staff members.');
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [accessToken, activeMembership, tenantEpoch]);

  const permissionsByModule = useMemo(() => {
    const grouped = new Map<string, RoleMatrixPermission[]>();
    for (const perm of roleMatrix?.permissions ?? []) {
      const list = grouped.get(perm.module) ?? [];
      list.push(perm);
      grouped.set(perm.module, list);
    }
    return Array.from(grouped.entries());
  }, [roleMatrix]);

  const handleOpenInviteConfirm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership) {
      return;
    }
    const normalizedEmail = inviteEmail.trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      setErrorMessage('Enter a valid staff email address.');
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setConfirmDraft({ email: normalizedEmail, role: inviteRole });
  };

  const handleConfirmSendInvite = async () => {
    if (!accessToken || !activeMembership || !confirmDraft) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setFailedDelivery(null);
    setSubmitting(true);

    try {
      let activeGmailToken = gmailAccessToken;
      if (!activeGmailToken) {
        const connected = await connectGmailSender(profile?.email ?? null);
        activeGmailToken = connected?.accessToken ?? null;
      }
      if (!activeGmailToken) {
        setErrorMessage(
          'Connect Gmail to send the invitation email directly to your staff member.',
        );
        return;
      }

      const res = await inviteStaffMember(accessToken, activeMembership.businessId, {
        email: confirmDraft.email,
        role: confirmDraft.role,
      });

      if (!res.success || !res.data) {
        setErrorMessage(res.error?.message ?? 'Unable to create staff invitation.');
        return;
      }

      const acceptUrl = buildInvitationAcceptUrl(res.data.inviteToken);
      const emailResult = await sendStaffInvitationEmail({
        gmailAccessToken: activeGmailToken,
        toEmail: res.data.invitation.email,
        businessName: activeMembership.businessName,
        role: res.data.invitation.role,
        inviterName: profile?.fullName,
        acceptUrl,
        expiresAt: res.data.invitation.expiresAt,
      });

      setConfirmDraft(null);
      setInviteEmail('');
      await loadStaff();

      if (emailResult.ok) {
        setStatusMessage(
          `Invitation email sent directly to ${res.data.invitation.email} (${formatRoleLabel(res.data.invitation.role)}).`,
        );
        return;
      }

      if (emailResult.authExpired) {
        clearGmailAccessToken();
      }
      setFailedDelivery({
        email: res.data.invitation.email,
        role: res.data.invitation.role,
        acceptUrl,
        expiresAt: res.data.invitation.expiresAt,
      });
      setErrorMessage(
        emailResult.error ??
          `Invitation saved for ${res.data.invitation.email}, but Gmail delivery did not complete. Retry sending below.`,
      );
    } catch (err: unknown) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Gmail connection was cancelled before sending the invitation.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFailedEmail = async () => {
    if (!failedDelivery || !activeMembership) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setRetryingEmail(true);

    try {
      let activeGmailToken = gmailAccessToken;
      if (!activeGmailToken) {
        const connected = await connectGmailSender(profile?.email ?? null);
        activeGmailToken = connected?.accessToken ?? null;
      }
      if (!activeGmailToken) {
        setErrorMessage('Gmail permission is required to resend this invitation email.');
        return;
      }

      const emailResult = await sendStaffInvitationEmail({
        gmailAccessToken: activeGmailToken,
        toEmail: failedDelivery.email,
        businessName: activeMembership.businessName,
        role: failedDelivery.role,
        inviterName: profile?.fullName,
        acceptUrl: failedDelivery.acceptUrl,
        expiresAt: failedDelivery.expiresAt,
      });

      if (emailResult.ok) {
        const sentTo = failedDelivery.email;
        setFailedDelivery(null);
        setStatusMessage(`Invitation email sent directly to ${sentTo}.`);
        return;
      }

      if (emailResult.authExpired) {
        clearGmailAccessToken();
      }
      setErrorMessage(emailResult.error ?? 'Unable to send the invitation email via Gmail.');
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to reconnect Gmail right now.');
    } finally {
      setRetryingEmail(false);
    }
  };

  const copyFallbackLink = async () => {
    if (!failedDelivery || !navigator.clipboard) {
      return;
    }
    await navigator.clipboard.writeText(failedDelivery.acceptUrl);
    setStatusMessage(`Backup invitation link copied for ${failedDelivery.email}.`);
  };

  const handleRevokeInvitation = async (invitation: StaffInvitation) => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    const res = await revokeStaffInvitation(
      accessToken,
      activeMembership.businessId,
      invitation.id,
    );
    if (!res.success) {
      setErrorMessage(res.error?.message ?? 'Unable to revoke pending invitation.');
      return;
    }
    setStatusMessage(`Pending invitation for ${invitation.email} has been revoked.`);
    await loadStaff();
  };

  const handleRoleChange = async (userId: string, role: ClientInvitableRole) => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyUserId(userId);
    const res = await updateStaffMemberRole(accessToken, activeMembership.businessId, userId, role);
    setBusyUserId(null);
    if (!res.success) {
      setErrorMessage(res.error?.message ?? 'Unable to update staff role.');
      return;
    }
    setStatusMessage(`Role updated to ${formatRoleLabel(role)} and recorded in activity logs.`);
    await loadStaff();
  };

  const handleSuspend = async (member: StaffMember) => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyUserId(member.userId);
    const res = await suspendStaffMember(accessToken, activeMembership.businessId, member.userId);
    setBusyUserId(null);
    if (!res.success) {
      setErrorMessage(res.error?.message ?? 'Unable to suspend staff member.');
      return;
    }
    setStatusMessage(
      `${member.fullName ?? member.email ?? 'Staff member'} has been suspended immediately. Active sessions will be rejected on their next request.`,
    );
    await loadStaff();
  };

  const handleReactivate = async (member: StaffMember) => {
    if (!accessToken || !activeMembership) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyUserId(member.userId);
    const res = await reactivateStaffMember(
      accessToken,
      activeMembership.businessId,
      member.userId,
    );
    setBusyUserId(null);
    if (!res.success) {
      setErrorMessage(res.error?.message ?? 'Unable to reactivate staff member.');
      return;
    }
    setStatusMessage(`${member.fullName ?? member.email ?? 'Staff member'} has been reactivated.`);
    await loadStaff();
  };

  const handleConfirmRevoke = async () => {
    if (!accessToken || !activeMembership || !revokeTarget) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyUserId(revokeTarget.userId);
    const res = await revokeStaffMember(
      accessToken,
      activeMembership.businessId,
      revokeTarget.userId,
    );
    setBusyUserId(null);
    setRevokeTarget(null);
    if (!res.success || !res.data) {
      setErrorMessage(res.error?.message ?? 'Unable to revoke staff access.');
      return;
    }
    setStatusMessage(
      `Staff access permanently revoked (${res.data.revokedDevicesCount} registered device(s) revoked).`,
    );
    await loadStaff();
  };

  const openPermissionOverridesModal = (member: StaffMember) => {
    const initialMap: Record<string, 'default' | 'grant' | 'deny'> = {};
    for (const ov of member.permissionOverrides ?? []) {
      initialMap[ov.permissionCode] = ov.effect;
    }
    setOverrideTarget(member);
    setOverrideMap(initialMap);
    setOverrideReason('');
    setOverrideError(null);
    void ensureRoleMatrixLoaded();
  };

  const handleSavePermissionOverrides = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!accessToken || !activeMembership || !overrideTarget) {
      return;
    }
    const cleanReason = overrideReason.trim();
    if (cleanReason.length < 3) {
      setOverrideError('Provide a short audit reason (at least 3 characters) for this permission change.');
      return;
    }

    const overrides: Array<{ permissionCode: ClientPermission; effect: 'grant' | 'deny' }> = [];
    for (const [code, mode] of Object.entries(overrideMap)) {
      if (mode === 'grant' || mode === 'deny') {
        overrides.push({
          permissionCode: code as ClientPermission,
          effect: mode,
        });
      }
    }

    setSavingOverrides(true);
    setOverrideError(null);
    const res = await updateStaffMemberPermissions(
      accessToken,
      activeMembership.businessId,
      overrideTarget.userId,
      {
        overrides,
        reason: cleanReason,
      },
    );
    setSavingOverrides(false);

    if (!res.success) {
      setOverrideError(res.error?.message ?? 'Unable to save permission overrides.');
      return;
    }

    setOverrideTarget(null);
    setStatusMessage(
      `Updated permission overrides for ${overrideTarget.fullName ?? overrideTarget.email ?? 'staff member'} and recorded an audit entry.`,
    );
    await loadStaff();
  };

  const activeSeatCount =
    members.filter((m) => m.status === 'active').length + pendingInvitations.length;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={activeMembership?.businessName}
        title="Staff & Role Access Control"
        description="Approved 5-role business RBAC enforced independently on backend APIs and PostgreSQL RLS. Owner governs all roles and overrides; Managers supervise operational staff."
        actions={
          activeMembership ? (
            <p className="font-mono-tabular text-xs text-[#52525B]">
              Capacity: {activeSeatCount} / {activeMembership.limits.maxStaff} seats
            </p>
          ) : undefined
        }
      />

      {!isOnline && (
        <CloudOnlyNotice
          featureName="Staff invitations, role changes & permission overrides"
          description="Managing staff access, revoking memberships, and updating per-staff permission overrides require a live internet connection so security policies are enforced immediately on the server."
        />
      )}

      {/* Section Tabs */}
      <div
        role="tablist"
        aria-label="Staff governance views"
        className="flex flex-wrap items-center gap-2 border-b border-[#E4E4E7] pb-3"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'team'}
          onClick={() => setActiveTab('team')}
          className={`min-h-[40px] rounded-lg border px-4 py-2 text-xs font-medium transition-colors ${
            activeTab === 'team'
              ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
              : 'border-[#E4E4E7] bg-white text-[#52525B] hover:text-[#18181B]'
          }`}
        >
          Team &amp; Invitations ({members.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'matrix'}
          onClick={() => {
            setActiveTab('matrix');
            void ensureRoleMatrixLoaded();
          }}
          className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border px-4 py-2 text-xs font-medium transition-colors ${
            activeTab === 'matrix'
              ? 'border-[#991B1B] bg-[#FEF2F2] text-[#991B1B]'
              : 'border-[#E4E4E7] bg-white text-[#52525B] hover:text-[#18181B]'
          }`}
        >
          <Shield className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Approved Role Matrix</span>
        </button>
      </div>

      {errorMessage && (
        <AlertBanner tone="error">
          <div className="space-y-2.5">
            <p>{errorMessage}</p>
            {failedDelivery && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={retryingEmail}
                  loadingLabel="Sending email..."
                  onClick={() => void handleRetryFailedEmail()}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Retry sending via Gmail</span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void copyFallbackLink()}
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Copy backup link</span>
                </Button>
              </div>
            )}
          </div>
        </AlertBanner>
      )}

      {statusMessage && (
        <AlertBanner tone="success">
          <p>{statusMessage}</p>
        </AlertBanner>
      )}

      {activeTab === 'team' ? (
        <>
          {/* Invite Staff Form (Owner: all 4 non-owner roles; Manager: operational roles only) */}
          {canInviteStaff && (
            <Card className="p-6">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-[#18181B]">Invite staff member</h2>
                  <p className="mt-1 text-xs text-[#52525B]">
                    {isOwner
                      ? 'Invite a Manager, Cashier, Inventory Officer, or Finance Officer. Invitations expire after 7 days and cannot grant Owner privileges.'
                      : 'As Manager, you may invite operational staff (Cashier or Inventory Officer). Owner approval is required for Manager or Finance Officer roles.'}
                  </p>
                </div>
                {gmailSenderEmail && (
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#16A34A]">
                    <Mail className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Gmail connected ({gmailSenderEmail})</span>
                  </span>
                )}
              </div>
              <form
                onSubmit={handleOpenInviteConfirm}
                className="mt-4 grid gap-3 sm:grid-cols-12 sm:items-end"
              >
                <div className="sm:col-span-6">
                  <FormField id="invite-email" label="Staff email address" required>
                    <Input
                      id="invite-email"
                      type="email"
                      required
                      value={inviteEmail}
                      onChange={(e) => setInviteEmail(e.target.value)}
                      placeholder="staff@yourbusiness.ng"
                    />
                  </FormField>
                </div>

                <div className="sm:col-span-3">
                  <FormField id="invite-role" label="Approved role">
                    <Select
                      id="invite-role"
                      value={inviteRole}
                      onChange={(e) => setInviteRole(e.target.value as ClientInvitableRole)}
                    >
                      {allowedInviteRoles.map((roleCode) => (
                        <option key={roleCode} value={roleCode}>
                          {formatRoleLabel(roleCode)}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                </div>

                <div className="sm:col-span-3">
                  <Button
                    type="submit"
                    variant="primary"
                    fullWidth
                    loading={submitting}
                    loadingLabel="Sending..."
                    disabled={isReadOnly}
                  >
                    <Mail className="h-4 w-4" aria-hidden="true" />
                    <span>Send invitation</span>
                  </Button>
                </div>
              </form>
            </Card>
          )}

          {/* Active, Suspended & Revoked Members Table */}
          {loading ? (
            <LoadingSkeleton rows={3} label="Loading team members..." />
          ) : members.length === 0 ? (
            <EmptyState
              title="No staff members found"
              description="Invite team members above to assign approved business roles."
            />
          ) : (
            <Card className="overflow-hidden">
              <div className="border-b border-[#E4E4E7] px-6 py-4">
                <h2 className="text-base font-semibold text-[#18181B]">Team members</h2>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] text-xs font-semibold text-[#52525B]">
                    <tr>
                      <th className="px-6 py-3">Member</th>
                      <th className="px-6 py-3">Role</th>
                      <th className="px-6 py-3">Overrides</th>
                      <th className="px-6 py-3">Status</th>
                      {canActOnAnyStaff && <th className="px-6 py-3 text-right">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {members.map((member) => {
                      const manageable = canManageTargetMember(member);
                      const overrideCount = member.permissionOverrides?.length ?? 0;
                      const isBusy = busyUserId === member.userId;

                      return (
                        <tr key={member.id} className="hover:bg-[#F4F5F7]/50">
                          <td className="px-6 py-3.5">
                            <p className="font-medium text-[#18181B]">
                              {member.fullName ?? member.userId}
                              {member.userId === activeMembership?.userId && (
                                <span className="ml-2 text-xs font-normal text-[#71717A]">(You)</span>
                              )}
                            </p>
                            {member.email && <p className="text-xs text-[#52525B]">{member.email}</p>}
                          </td>
                          <td className="px-6 py-3.5">
                            {manageable && member.status !== 'revoked' ? (
                              <select
                                aria-label={`Change role for ${member.email ?? member.userId}`}
                                value={member.role}
                                disabled={isReadOnly || isBusy}
                                onChange={(e) =>
                                  void handleRoleChange(
                                    member.userId,
                                    e.target.value as ClientInvitableRole,
                                  )
                                }
                                className="min-h-[36px] rounded-md border border-[#E4E4E7] bg-white px-2.5 py-1 text-xs font-medium text-[#18181B]"
                              >
                                {allowedInviteRoles.map((roleCode) => (
                                  <option key={roleCode} value={roleCode}>
                                    {formatRoleLabel(roleCode)}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span className="font-medium text-[#18181B]">
                                {formatRoleLabel(member.role)}
                              </span>
                            )}
                          </td>
                          <td className="px-6 py-3.5 font-mono-tabular text-xs text-[#52525B]">
                            {member.role === 'owner'
                              ? 'Full Owner Ceiling'
                              : overrideCount > 0
                                ? `${overrideCount} custom`
                                : 'Role default'}
                          </td>
                          <td className="px-6 py-3.5">
                            <span
                              className={`text-xs font-semibold capitalize ${
                                member.status === 'active'
                                  ? 'text-[#16A34A]'
                                  : member.status === 'suspended'
                                    ? 'text-[#D97706]'
                                    : 'text-[#DC2626]'
                              }`}
                            >
                              {member.status}
                            </span>
                          </td>
                          {canActOnAnyStaff && (
                            <td className="px-6 py-3.5 text-right">
                              {manageable && member.status !== 'revoked' ? (
                                <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                  {isOwner && canManagePermissions && (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      disabled={isReadOnly || isBusy}
                                      onClick={() => openPermissionOverridesModal(member)}
                                    >
                                      <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>Permissions</span>
                                    </Button>
                                  )}
                                  {member.status === 'active' ? (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      disabled={isReadOnly || isBusy}
                                      onClick={() => void handleSuspend(member)}
                                    >
                                      <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>Suspend</span>
                                    </Button>
                                  ) : (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      size="sm"
                                      disabled={isReadOnly || isBusy}
                                      onClick={() => void handleReactivate(member)}
                                    >
                                      <PlayCircle className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>Reactivate</span>
                                    </Button>
                                  )}
                                  {isOwner && canFullStaffManage && (
                                    <Button
                                      type="button"
                                      variant="danger"
                                      size="sm"
                                      disabled={isReadOnly || isBusy}
                                      onClick={() => setRevokeTarget(member)}
                                    >
                                      <UserX className="h-3.5 w-3.5" aria-hidden="true" />
                                      <span>Revoke</span>
                                    </Button>
                                  )}
                                </div>
                              ) : (
                                <span className="text-xs text-[#71717A]">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          {/* Pending Invitations */}
          {pendingInvitations.length > 0 && (
            <Card className="overflow-hidden">
              <div className="border-b border-[#E4E4E7] px-6 py-4">
                <h2 className="text-base font-semibold text-[#18181B]">Pending invitations</h2>
              </div>
              <ul className="divide-y divide-[#E4E4E7] text-sm">
                {pendingInvitations.map((inv) => (
                  <li
                    key={inv.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-6 py-3.5"
                  >
                    <div>
                      <p className="font-medium text-[#18181B]">{inv.email}</p>
                      <p className="text-xs text-[#52525B]">{formatRoleLabel(inv.role)}</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <p className="font-mono-tabular text-xs text-[#52525B]">
                        Expires {new Date(inv.expiresAt).toLocaleDateString()}
                      </p>
                      {canRevokeInvitation(inv) && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={isReadOnly}
                          onClick={() => void handleRevokeInvitation(inv)}
                        >
                          Revoke invite
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      ) : (
        /* Approved 5-Role Permission Matrix Tab */
        <Card className="overflow-hidden">
          <div className="border-b border-[#E4E4E7] px-6 py-4">
            <h2 className="text-base font-semibold text-[#18181B]">
              Approved Business Role Matrix
            </h2>
            <p className="mt-1 text-xs text-[#52525B]">
              Platform Admin accounts are strictly isolated from business roles. Owner-ceiling
              permissions (marked with a lock) can never be delegated via overrides.
            </p>
          </div>
          {!roleMatrix ? (
            <div className="p-6">
              <LoadingSkeleton rows={5} label="Loading approved role matrix..." />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E4E4E7] bg-[#F4F5F7] font-semibold text-[#52525B]">
                  <tr>
                    <th className="px-4 py-3">Module / Permission</th>
                    <th className="px-3 py-3">Action</th>
                    {roleMatrix.roles.map((r) => (
                      <th key={r.code} className="px-3 py-3 text-center whitespace-nowrap">
                        {r.displayName}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {permissionsByModule.map(([moduleKey, perms]) =>
                    perms.map((perm, idx) => (
                      <tr key={perm.code} className="hover:bg-[#F4F5F7]/50">
                        <td className="px-4 py-2.5">
                          {idx === 0 && (
                            <p className="mb-0.5 text-[11px] font-semibold uppercase tracking-wide text-[#991B1B]">
                              {MODULE_LABELS[moduleKey] ?? moduleKey}
                            </p>
                          )}
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-[#18181B]">{perm.label}</span>
                            {perm.ownerCeiling && (
                              <span
                                title="Owner-only ceiling permission — cannot be delegated"
                                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[#991B1B]"
                              >
                                <Lock className="h-3 w-3" aria-hidden="true" />
                                Owner only
                              </span>
                            )}
                          </div>
                          <p className="font-mono text-[11px] text-[#71717A]">{perm.code}</p>
                        </td>
                        <td className="px-3 py-2.5 font-mono uppercase text-[#52525B]">
                          {perm.action}
                        </td>
                        {roleMatrix.roles.map((roleItem) => {
                          const granted = roleItem.permissions.includes(perm.code);
                          return (
                            <td key={roleItem.code} className="px-3 py-2.5 text-center">
                              {granted ? (
                                <span
                                  aria-label={`${roleItem.displayName} has ${perm.label}`}
                                  className="inline-flex items-center justify-center text-[#16A34A]"
                                >
                                  <Check className="h-4 w-4" aria-hidden="true" />
                                </span>
                              ) : (
                                <span className="text-[#D4D4D8]">—</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {/* Owner-only Per-Staff Permission Overrides Modal */}
      <Modal
        open={Boolean(overrideTarget)}
        onClose={() => {
          if (!savingOverrides) {
            setOverrideTarget(null);
          }
        }}
        title={
          overrideTarget
            ? `Permission Overrides — ${overrideTarget.fullName ?? overrideTarget.email ?? overrideTarget.userId}`
            : 'Permission Overrides'
        }
        description={
          overrideTarget
            ? `Base role: ${formatRoleLabel(overrideTarget.role)}. Grant or deny bounded module permissions below the Owner ceiling.`
            : undefined
        }
        size="lg"
      >
        {overrideTarget && (
          <form onSubmit={(e) => void handleSavePermissionOverrides(e)} className="space-y-4">
            {overrideError && <AlertBanner tone="error">{overrideError}</AlertBanner>}

            <div className="max-h-[48vh] space-y-4 overflow-y-auto pr-1">
              {permissionsByModule.map(([moduleKey, perms]) => (
                <div key={moduleKey} className="rounded-lg border border-[#E4E4E7] p-3.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-[#991B1B]">
                    {MODULE_LABELS[moduleKey] ?? moduleKey}
                  </h3>
                  <div className="mt-2.5 divide-y divide-[#E4E4E7]">
                    {perms.map((perm) => {
                      const baseGranted = canRoleAccess(overrideTarget.role, perm.code);
                      const currentSelection = overrideMap[perm.code] ?? 'default';

                      return (
                        <div
                          key={perm.code}
                          className="flex flex-wrap items-center justify-between gap-2 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-medium text-[#18181B]">
                              {perm.label}{' '}
                              <span className="font-mono text-[11px] font-normal text-[#71717A]">
                                ({perm.action})
                              </span>
                            </p>
                            <p className="text-[11px] text-[#52525B]">
                              Base role: {baseGranted ? 'Allowed' : 'Denied'}
                            </p>
                          </div>
                          {perm.ownerCeiling ? (
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-[#991B1B]">
                              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                              Owner ceiling (locked)
                            </span>
                          ) : (
                            <select
                              aria-label={`Override for ${perm.code}`}
                              value={currentSelection}
                              onChange={(e) => {
                                const nextVal = e.target.value as 'default' | 'grant' | 'deny';
                                setOverrideMap((prev) => {
                                  const next = { ...prev };
                                  if (nextVal === 'default') {
                                    delete next[perm.code];
                                  } else {
                                    next[perm.code] = nextVal;
                                  }
                                  return next;
                                });
                              }}
                              className="min-h-[34px] rounded-md border border-[#E4E4E7] bg-white px-2.5 py-1 text-xs font-medium text-[#18181B]"
                            >
                              <option value="default">
                                Role default ({baseGranted ? 'Allow' : 'Deny'})
                              </option>
                              <option value="grant">Grant override</option>
                              <option value="deny">Deny override</option>
                            </select>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            <FormField id="override-reason" label="Audit reason for permission change" required>
              <Input
                id="override-reason"
                type="text"
                required
                minLength={3}
                maxLength={240}
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                placeholder="e.g., Temporary approval to apply counter discounts during holiday sale"
              />
            </FormField>

            <div className="flex items-center justify-end gap-2 border-t border-[#E4E4E7] pt-3">
              <Button
                type="button"
                variant="secondary"
                disabled={savingOverrides}
                onClick={() => setOverrideTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                loading={savingOverrides}
                loadingLabel="Saving..."
                disabled={isReadOnly}
              >
                Save permission overrides
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Invite Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(confirmDraft)}
        title="Send staff invitation email"
        description={
          confirmDraft
            ? `Send an invitation email via Gmail to ${confirmDraft.email} to join ${
                activeMembership?.businessName ?? 'your business'
              } as ${formatRoleLabel(confirmDraft.role)}?`
            : ''
        }
        confirmLabel="Confirm & Send Email"
        cancelLabel="Cancel"
        loading={submitting}
        onConfirm={handleConfirmSendInvite}
        onClose={() => {
          if (!submitting) {
            setConfirmDraft(null);
          }
        }}
      >
        {confirmDraft && (
          <div className="space-y-1.5 rounded-lg border border-[#E4E4E7] bg-[#F4F5F7] p-3.5 text-xs text-[#52525B]">
            <p>
              <span className="font-semibold text-[#18181B]">Recipient:</span> {confirmDraft.email}
            </p>
            <p>
              <span className="font-semibold text-[#18181B]">Approved role:</span>{' '}
              {formatRoleLabel(confirmDraft.role)}
            </p>
            <p>
              <span className="font-semibold text-[#18181B]">Delivery:</span>{' '}
              {gmailAccessToken && gmailSenderEmail
                ? `Direct email from ${gmailSenderEmail} via Gmail`
                : 'You will be prompted to confirm Gmail sending permission before the email is sent'}
            </p>
          </div>
        )}
      </ConfirmDialog>

      {/* Permanent Revocation Confirmation Dialog */}
      <ConfirmDialog
        open={Boolean(revokeTarget)}
        title="Permanently revoke staff access"
        description={
          revokeTarget
            ? `Permanently revoke ${revokeTarget.fullName ?? revokeTarget.email ?? revokeTarget.userId} (${formatRoleLabel(revokeTarget.role)})? All registered offline devices owned by this staff member will be revoked immediately.`
            : ''
        }
        confirmLabel="Revoke Access & Devices"
        cancelLabel="Cancel"
        destructive
        loading={Boolean(revokeTarget && busyUserId === revokeTarget.userId)}
        onConfirm={handleConfirmRevoke}
        onClose={() => setRevokeTarget(null)}
      />
    </div>
  );
}
