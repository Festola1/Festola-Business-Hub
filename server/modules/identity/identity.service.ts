import { createHash, randomBytes } from 'node:crypto';
import type { z } from 'zod';
import { sanitizeCsvCell } from '../../lib/money.ts';
import {
  canActorManageTarget,
  getApprovedRoleMatrixSnapshot,
  isOwnerCeilingPermission,
  isValidPermission,
  resolveEffectivePermissions,
} from '../../lib/rbac.ts';
import type { AuthTokenVerifier, VerifiedAuthUser } from '../../lib/supabase-admin.ts';
import { ApiError } from '../../middleware/error-handler.ts';
import type { IdentityRepository } from './identity.repository.ts';
import type {
  ActiveTenantMembership,
  AuditLogQueryFilters,
  CreateBusinessSchema,
  InviteStaffSchema,
  RegisterDeviceSchema,
  UpdateBusinessSettingsSchema,
  UpdateProfileSchema,
  UpdateStaffPermissionsSchema,
  UpdateStaffRoleSchema,
} from './identity.types.ts';

const INVITATION_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours
const OFFLINE_DEVICE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // D-09: 7-day offline window
const OFFLINE_WARNING_THRESHOLD_MS = 2 * 24 * 60 * 60 * 1000; // Day 5+ warning (<= 2 days left)

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function buildBusinessSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = randomBytes(3).toString('hex');
  return `${base || 'business'}-${suffix}`;
}

function generateDeviceCode(): string {
  return randomBytes(2).toString('hex').toUpperCase();
}

function normalizeAuditDateBound(raw: string | undefined, bound: 'from' | 'to'): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return bound === 'from' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
  }
  return new Date(trimmed).toISOString();
}

export class IdentityService {
  private readonly repo: IdentityRepository;
  private readonly authVerifier: AuthTokenVerifier | null;

  constructor(repo: IdentityRepository, authVerifier: AuthTokenVerifier | null = null) {
    this.repo = repo;
    this.authVerifier = authVerifier;
  }

  private async logEscalationAttempt(
    tenant: ActiveTenantMembership,
    attemptedAction: string,
    entityType: string,
    entityId: string | null,
    details: Record<string, unknown>,
  ): Promise<void> {
    await this.repo.recordSecurityAuditLog?.({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      action: 'security.privilege_escalation_blocked',
      entityType,
      entityId,
      metadata: {
        attemptedAction,
        ...details,
      },
    });
  }

  async getMe(user: VerifiedAuthUser) {
    const profile = await this.repo.ensureUserProfile({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
    });
    const rawMemberships = await this.repo.listUserActiveMemberships(user.id);
    const memberships = rawMemberships.map((m) => ({
      ...m,
      effectivePermissions:
        m.effectivePermissions ?? resolveEffectivePermissions(m.role, m.permissionOverrides ?? []),
    }));
    return { profile, memberships };
  }

  async updateMe(user: VerifiedAuthUser, input: z.infer<typeof UpdateProfileSchema>) {
    await this.repo.ensureUserProfile({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
    });
    return this.repo.updateUserProfile(user.id, input);
  }

  async createBusiness(user: VerifiedAuthUser, input: z.infer<typeof CreateBusinessSchema>) {
    await this.repo.ensureUserProfile({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
    });

    return this.repo.createBusinessWithDefaults({
      userId: user.id,
      name: input.name,
      slug: buildBusinessSlug(input.name),
      currencyCode: input.currencyCode,
      timezone: input.timezone,
      phone: input.phone ?? null,
      address: input.address ?? null,
      locationName: input.locationName,
    });
  }

  async getCurrentBusiness(tenant: ActiveTenantMembership) {
    const data = await this.repo.getBusinessWithDefaults(tenant.businessId, tenant.userId);
    if (!data) {
      throw new ApiError(404, 'BUSINESS_NOT_FOUND', 'Requested business was not found.');
    }
    return data;
  }

  async updateBusinessSettings(
    tenant: ActiveTenantMembership,
    input: z.infer<typeof UpdateBusinessSettingsSchema>,
  ) {
    return this.repo.updateBusinessSettings(tenant.businessId, tenant.userId, tenant.role, input);
  }

  getRoleMatrix() {
    return getApprovedRoleMatrixSnapshot();
  }

  async listStaff(tenant: ActiveTenantMembership) {
    const [members, pendingInvitations] = await Promise.all([
      this.repo.listStaffMembers(tenant.businessId, tenant.userId),
      this.repo.listPendingInvitations(tenant.businessId, tenant.userId),
    ]);
    return {
      members: members.map((member) => ({
        ...member,
        permissionOverrides: member.permissionOverrides ?? [],
        effectivePermissions:
          member.effectivePermissions ??
          resolveEffectivePermissions(member.role, member.permissionOverrides ?? []),
      })),
      pendingInvitations: pendingInvitations.map(({ tokenHash: _hidden, ...safe }) => safe),
    };
  }

  async inviteStaff(tenant: ActiveTenantMembership, input: z.infer<typeof InviteStaffSchema>) {
    if (
      !canActorManageTarget({
        actorRole: tenant.role,
        actorEffectivePermissions: tenant.effectivePermissions,
        action: 'invite',
        targetRole: input.role,
      })
    ) {
      await this.logEscalationAttempt(tenant, 'staff.invite', 'staff_invitation', null, {
        requestedRole: input.role,
        email: input.email,
      });
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        `Your role (${tenant.role}) is not authorized to invite a ${input.role}.`,
      );
    }

    const activeStaffCount = await this.repo.countActiveStaff(tenant.businessId, tenant.userId);
    const pendingInvitations = await this.repo.listPendingInvitations(
      tenant.businessId,
      tenant.userId,
    );

    // D-01: enforce backend staff capacity limit (active staff + pending invites)
    if (activeStaffCount + pendingInvitations.length >= tenant.limits.maxStaff) {
      throw new ApiError(
        403,
        'SUBSCRIPTION_LIMIT_REACHED',
        `Staff limit (${tenant.limits.maxStaff}) reached for your current plan.`,
        { maxStaff: tenant.limits.maxStaff },
      );
    }

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + INVITATION_TTL_MS).toISOString();

    const invitation = await this.repo.createStaffInvitation({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      email: input.email,
      role: input.role,
      tokenHash,
      expiresAt,
    });

    const { tokenHash: _hidden, ...safeInvitation } = invitation;
    return {
      invitation: safeInvitation,
      // Returned once to caller/email dispatcher; only SHA-256 hash is persisted.
      inviteToken: rawToken,
    };
  }

  async acceptInvitation(user: VerifiedAuthUser, rawToken: string) {
    const tokenHash = sha256Hex(rawToken);
    const lookup = await this.repo.lookupInvitationByTokenHash(tokenHash);

    if (!lookup || lookup.status !== 'pending') {
      throw new ApiError(404, 'NOT_FOUND', 'Invitation is invalid or has already been used.');
    }

    if (new Date(lookup.expiresAt).getTime() <= Date.now()) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Invitation has expired.');
    }

    if (lookup.email.toLowerCase() !== user.email.toLowerCase()) {
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        'This invitation was issued to a different email address.',
      );
    }

    await this.repo.ensureUserProfile({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
    });

    return this.repo.acceptStaffInvitation({
      invitationId: lookup.id,
      businessId: lookup.businessId,
      userId: user.id,
      role: lookup.role,
    });
  }

  async updateStaffRole(
    tenant: ActiveTenantMembership,
    targetUserId: string,
    input: z.infer<typeof UpdateStaffRoleSchema>,
  ) {
    if (targetUserId === tenant.userId) {
      await this.logEscalationAttempt(tenant, 'staff.self_role_change', 'business_membership', targetUserId, {
        requestedRole: input.role,
      });
      throw new ApiError(400, 'VALIDATION_ERROR', 'Staff members cannot modify their own role.');
    }

    const target = this.repo.getStaffMemberByUserId
      ? await this.repo.getStaffMemberByUserId(tenant.businessId, tenant.userId, targetUserId)
      : (await this.repo.listStaffMembers(tenant.businessId, tenant.userId)).find(
          (m) => m.userId === targetUserId,
        ) ?? null;

    if (!target) {
      throw new ApiError(404, 'NOT_FOUND', 'Active non-owner staff member was not found.');
    }

    if (
      !canActorManageTarget({
        actorRole: tenant.role,
        actorEffectivePermissions: tenant.effectivePermissions,
        action: 'change_role',
        targetRole: target.role,
        newRole: input.role,
      })
    ) {
      await this.logEscalationAttempt(tenant, 'staff.role_change', 'business_membership', target.id, {
        targetUserId,
        targetRole: target.role,
        requestedRole: input.role,
      });
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        `Your role (${tenant.role}) is not authorized to change ${target.role} to ${input.role}.`,
      );
    }

    const updated = await this.repo.updateStaffRole({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      targetUserId,
      newRole: input.role,
    });

    if (!updated) {
      throw new ApiError(404, 'NOT_FOUND', 'Active non-owner staff member was not found.');
    }
    return updated;
  }

  async updateStaffPermissions(
    tenant: ActiveTenantMembership,
    targetUserId: string,
    input: z.infer<typeof UpdateStaffPermissionsSchema>,
  ) {
    if (tenant.role !== 'owner') {
      await this.logEscalationAttempt(
        tenant,
        'staff.permissions_manage',
        'business_membership',
        targetUserId,
        { requestedOverrides: input.overrides },
      );
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        'Only the business Owner may grant or deny per-staff permission overrides.',
      );
    }

    if (targetUserId === tenant.userId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Owner cannot modify their own permission overrides.',
      );
    }

    const target = this.repo.getStaffMemberByUserId
      ? await this.repo.getStaffMemberByUserId(tenant.businessId, tenant.userId, targetUserId)
      : (await this.repo.listStaffMembers(tenant.businessId, tenant.userId)).find(
          (m) => m.userId === targetUserId,
        ) ?? null;

    if (!target || target.status === 'revoked') {
      throw new ApiError(404, 'NOT_FOUND', 'Target staff member was not found.');
    }

    if (target.role === 'owner') {
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        'Owner account permissions cannot be overridden.',
      );
    }

    const deduped = new Map<string, 'grant' | 'deny'>();
    for (const item of input.overrides) {
      if (!isValidPermission(item.permissionCode)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `Unknown permission code "${item.permissionCode}".`,
        );
      }

      if (item.effect === 'grant' && isOwnerCeilingPermission(item.permissionCode)) {
        await this.logEscalationAttempt(
          tenant,
          'staff.permissions_ceiling_violation',
          'business_membership',
          target.id,
          {
            targetUserId,
            targetRole: target.role,
            blockedPermission: item.permissionCode,
          },
        );
        throw new ApiError(
          403,
          'PERMISSION_DENIED',
          `Owner-ceiling permission "${item.permissionCode}" cannot be granted to non-owner staff.`,
          { permissionCode: item.permissionCode },
        );
      }

      deduped.set(item.permissionCode, item.effect);
    }

    if (!this.repo.setStaffPermissionOverrides) {
      throw new ApiError(
        501,
        'INTERNAL_SERVER_ERROR',
        'Permission override storage is not configured in this repository.',
      );
    }

    const updated = await this.repo.setStaffPermissionOverrides({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      targetUserId,
      reason: input.reason,
      overrides: [...deduped.entries()].map(([permissionCode, effect]) => ({
        permissionCode,
        effect,
      })),
    });

    if (!updated) {
      throw new ApiError(404, 'NOT_FOUND', 'Target staff member was not found.');
    }

    return updated;
  }

  async logout(user: VerifiedAuthUser) {
    if (this.authVerifier?.signOutUser) {
      await this.authVerifier.signOutUser(user.id);
    }
    return { signedOut: true };
  }

  async revokeInvitation(tenant: ActiveTenantMembership, invitationId: string) {
    const pending = await this.repo.listPendingInvitations(tenant.businessId, tenant.userId);
    const targetInv = pending.find((inv) => inv.id === invitationId);
    if (!targetInv) {
      throw new ApiError(404, 'NOT_FOUND', 'Pending staff invitation was not found.');
    }

    if (
      !canActorManageTarget({
        actorRole: tenant.role,
        actorEffectivePermissions: tenant.effectivePermissions,
        action: 'invite',
        targetRole: targetInv.role,
      })
    ) {
      await this.logEscalationAttempt(
        tenant,
        'staff.invitation_revoke',
        'staff_invitation',
        invitationId,
        { targetRole: targetInv.role },
      );
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        `Your role (${tenant.role}) is not authorized to revoke a ${targetInv.role} invitation.`,
      );
    }

    const revoked = await this.repo.revokeInvitation({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      invitationId,
    });
    if (!revoked) {
      throw new ApiError(404, 'NOT_FOUND', 'Pending staff invitation was not found.');
    }
    const { tokenHash: _hidden, ...safe } = revoked;
    return safe;
  }

  async suspendStaffMember(tenant: ActiveTenantMembership, targetUserId: string) {
    if (targetUserId === tenant.userId) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Staff members cannot suspend their own access.');
    }

    const target = this.repo.getStaffMemberByUserId
      ? await this.repo.getStaffMemberByUserId(tenant.businessId, tenant.userId, targetUserId)
      : (await this.repo.listStaffMembers(tenant.businessId, tenant.userId)).find(
          (m) => m.userId === targetUserId,
        ) ?? null;

    if (!target) {
      throw new ApiError(404, 'NOT_FOUND', 'Active non-owner staff member was not found.');
    }

    if (
      !canActorManageTarget({
        actorRole: tenant.role,
        actorEffectivePermissions: tenant.effectivePermissions,
        action: 'suspend',
        targetRole: target.role,
      })
    ) {
      await this.logEscalationAttempt(tenant, 'staff.suspend', 'business_membership', target.id, {
        targetUserId,
        targetRole: target.role,
      });
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        `Your role (${tenant.role}) is not authorized to suspend a ${target.role}.`,
      );
    }

    const suspended = await this.repo.suspendStaffMember({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      targetUserId,
    });

    if (!suspended) {
      throw new ApiError(404, 'NOT_FOUND', 'Active non-owner staff member was not found.');
    }

    if (this.authVerifier?.signOutUser) {
      await this.authVerifier.signOutUser(targetUserId);
    }

    return suspended;
  }

  async reactivateStaffMember(tenant: ActiveTenantMembership, targetUserId: string) {
    const target = this.repo.getStaffMemberByUserId
      ? await this.repo.getStaffMemberByUserId(tenant.businessId, tenant.userId, targetUserId)
      : (await this.repo.listStaffMembers(tenant.businessId, tenant.userId)).find(
          (m) => m.userId === targetUserId,
        ) ?? null;

    if (!target) {
      throw new ApiError(
        404,
        'NOT_FOUND',
        'Suspended non-owner staff member was not found (revoked staff must be re-invited).',
      );
    }

    if (
      !canActorManageTarget({
        actorRole: tenant.role,
        actorEffectivePermissions: tenant.effectivePermissions,
        action: 'reactivate',
        targetRole: target.role,
      })
    ) {
      await this.logEscalationAttempt(tenant, 'staff.reactivate', 'business_membership', target.id, {
        targetUserId,
        targetRole: target.role,
      });
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        `Your role (${tenant.role}) is not authorized to reactivate a ${target.role}.`,
      );
    }

    const reactivated = await this.repo.reactivateStaffMember({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      targetUserId,
    });

    if (!reactivated) {
      throw new ApiError(
        404,
        'NOT_FOUND',
        'Suspended non-owner staff member was not found (revoked staff must be re-invited).',
      );
    }

    return reactivated;
  }

  async revokeStaffMember(tenant: ActiveTenantMembership, targetUserId: string) {
    if (targetUserId === tenant.userId) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Owner cannot revoke their own access.');
    }

    const target = this.repo.getStaffMemberByUserId
      ? await this.repo.getStaffMemberByUserId(tenant.businessId, tenant.userId, targetUserId)
      : (await this.repo.listStaffMembers(tenant.businessId, tenant.userId)).find(
          (m) => m.userId === targetUserId,
        ) ?? null;

    if (!target) {
      throw new ApiError(404, 'NOT_FOUND', 'Active non-owner staff member was not found.');
    }

    if (
      !canActorManageTarget({
        actorRole: tenant.role,
        actorEffectivePermissions: tenant.effectivePermissions,
        action: 'revoke_staff',
        targetRole: target.role,
      })
    ) {
      await this.logEscalationAttempt(tenant, 'staff.revoke', 'business_membership', target.id, {
        targetUserId,
        targetRole: target.role,
      });
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        'Only the business Owner may permanently revoke staff accounts.',
      );
    }

    const revoked = await this.repo.revokeStaffMember({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      targetUserId,
    });

    if (!revoked) {
      throw new ApiError(404, 'NOT_FOUND', 'Active non-owner staff member was not found.');
    }

    if (this.authVerifier?.signOutUser) {
      await this.authVerifier.signOutUser(targetUserId);
    }

    return revoked;
  }

  async listDevices(tenant: ActiveTenantMembership) {
    const [devices, members] = await Promise.all([
      this.repo.listRegisteredDevices(tenant.businessId, tenant.userId),
      this.repo.listStaffMembers(tenant.businessId, tenant.userId),
    ]);
    const memberByUserId = new Map(members.map((m) => [m.userId, m]));

    return devices.map(({ deviceFingerprintHash: _hidden, ...safe }) => {
      const owner = memberByUserId.get(safe.userId);
      return {
        ...safe,
        userRole: owner?.role ?? null,
        userFullName: owner?.fullName ?? null,
        userEmail: owner?.email ?? null,
      };
    });
  }

  async registerDevice(
    tenant: ActiveTenantMembership,
    input: z.infer<typeof RegisterDeviceSchema>,
  ) {
    const activeDevicesCount = await this.repo.countActiveDevices(tenant.businessId, tenant.userId);
    // D-01: enforce backend registered offline device capacity limit
    if (activeDevicesCount >= tenant.limits.maxOfflineDevices) {
      throw new ApiError(
        403,
        'SUBSCRIPTION_LIMIT_REACHED',
        `Registered offline device limit (${tenant.limits.maxOfflineDevices}) reached for your current plan.`,
        { maxOfflineDevices: tenant.limits.maxOfflineDevices },
      );
    }

    const device = await this.repo.registerDevice({
      businessId: tenant.businessId,
      userId: tenant.userId,
      actorRole: tenant.role,
      deviceCode: generateDeviceCode(),
      deviceFingerprintHash: sha256Hex(input.deviceFingerprint),
      deviceName: input.deviceName,
      offlineExpiresAt: new Date(Date.now() + OFFLINE_DEVICE_WINDOW_MS).toISOString(),
    });

    const { deviceFingerprintHash: _hidden, ...safeDevice } = device;
    return safeDevice;
  }

  async revokeDevice(tenant: ActiveTenantMembership, deviceId: string) {
    const targetDevice = this.repo.getRegisteredDeviceById
      ? await this.repo.getRegisteredDeviceById(tenant.businessId, tenant.userId, deviceId)
      : (await this.repo.listRegisteredDevices(tenant.businessId, tenant.userId)).find(
          (d) => d.id === deviceId,
        ) ?? null;

    if (!targetDevice || targetDevice.status !== 'active') {
      throw new ApiError(404, 'NOT_FOUND', 'Active registered device was not found.');
    }

    // Owners can revoke any device; Managers can only revoke operational staff devices
    if (tenant.role !== 'owner') {
      const deviceOwner = this.repo.getStaffMemberByUserId
        ? await this.repo.getStaffMemberByUserId(
            tenant.businessId,
            tenant.userId,
            targetDevice.userId,
          )
        : (await this.repo.listStaffMembers(tenant.businessId, tenant.userId)).find(
            (m) => m.userId === targetDevice.userId,
          ) ?? null;

      const ownerRole = deviceOwner?.role ?? 'owner';
      if (
        !canActorManageTarget({
          actorRole: tenant.role,
          actorEffectivePermissions: tenant.effectivePermissions,
          action: 'revoke_device',
          targetRole: ownerRole,
        })
      ) {
        await this.logEscalationAttempt(
          tenant,
          'device.revoke',
          'registered_device',
          targetDevice.id,
          { targetUserId: targetDevice.userId, targetRole: ownerRole },
        );
        throw new ApiError(
          403,
          'PERMISSION_DENIED',
          `Your role (${tenant.role}) can only revoke devices belonging to operational staff.`,
        );
      }
    }

    const revoked = await this.repo.revokeDevice({
      businessId: tenant.businessId,
      actorUserId: tenant.userId,
      actorRole: tenant.role,
      deviceId,
    });
    if (!revoked) {
      throw new ApiError(404, 'NOT_FOUND', 'Active registered device was not found.');
    }
    const { deviceFingerprintHash: _hidden, ...safeDevice } = revoked;
    return safeDevice;
  }

  async heartbeatDevice(tenant: ActiveTenantMembership, deviceId: string) {
    const offlineExpiresAt = new Date(Date.now() + OFFLINE_DEVICE_WINDOW_MS).toISOString();
    const result = await this.repo.heartbeatDevice({
      businessId: tenant.businessId,
      userId: tenant.userId,
      deviceId,
      offlineExpiresAt,
    });

    if (!result) {
      throw new ApiError(404, 'NOT_FOUND', 'Registered device was not found for this user.');
    }

    if (result.status === 'revoked') {
      throw new ApiError(
        403,
        'PERMISSION_DENIED',
        'This registered offline device has been revoked. Sign out and wipe local offline storage.',
        {
          reason: 'DEVICE_REVOKED',
          action: 'force_logout_and_wipe_local_db',
          deviceId: result.device.id,
        },
      );
    }

    const msRemaining = new Date(result.device.offlineExpiresAt).getTime() - Date.now();
    const { deviceFingerprintHash: _hidden, ...safeDevice } = result.device;
    return {
      device: safeDevice,
      expiryWarning: msRemaining <= OFFLINE_WARNING_THRESHOLD_MS,
    };
  }

  async listAuditLogs(
    tenant: ActiveTenantMembership,
    query: AuditLogQueryFilters,
  ) {
    const from = normalizeAuditDateBound(query.from, 'from');
    const to = normalizeAuditDateBound(query.to, 'to');
    if (from && to && new Date(from).getTime() > new Date(to).getTime()) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Filter "from" date cannot be after "to" date.');
    }

    return this.repo.listAuditLogs(tenant.businessId, tenant.userId, query.limit, query.offset, {
      action: query.action,
      actorRole: query.actorRole,
      entityType: query.entityType,
      search: query.search,
      from,
      to,
    });
  }

  async exportAuditLogsCsv(
    tenant: ActiveTenantMembership,
    query: AuditLogQueryFilters,
  ): Promise<{ filename: string; csv: string }> {
    const logs = await this.listAuditLogs(tenant, {
      ...query,
      limit: Math.min(query.limit, 100),
    });

    const header = [
      'Timestamp',
      'Action',
      'Actor Role',
      'Actor User ID',
      'Entity Type',
      'Entity ID',
      'Metadata',
    ];
    const rows = logs.map((log) =>
      [
        log.createdAt,
        log.action,
        log.actorRole ?? 'system',
        log.actorUserId ?? '',
        log.entityType,
        log.entityId ?? '',
        JSON.stringify(log.metadata ?? {}),
      ]
        .map((cell) => sanitizeCsvCell(cell))
        .join(','),
    );

    const dateStamp = new Date().toISOString().slice(0, 10);
    return {
      filename: `festola-activity-logs-${dateStamp}.csv`,
      csv: [header.join(','), ...rows].join('\n'),
    };
  }
}
