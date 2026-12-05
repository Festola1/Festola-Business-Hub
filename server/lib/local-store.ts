import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  InMemoryCommerceRepository,
  type SerializedCommerceState,
} from '../modules/commerce/commerce.repository.ts';
import type {
  CreateBusinessRepoInput,
  IdentityRepository,
  PendingInvitationLookup,
  UpdateBusinessSettingsRepoInput,
} from '../modules/identity/identity.repository.ts';
import type {
  ActiveTenantMembership,
  AuditLogQueryFilters,
  AuditLogRecord,
  BusinessLocationRecord,
  BusinessMembershipRecord,
  BusinessRecord,
  BusinessRole,
  BusinessSubscriptionRecord,
  InvitableRole,
  MembershipStatus,
  PermissionOverrideEffect,
  RegisteredDeviceRecord,
  StaffInvitationRecord,
  StaffPermissionOverrideRecord,
  SubscriptionPlanLimits,
  UserProfileRecord,
} from '../modules/identity/identity.types.ts';
import { resolveEffectivePermissions } from './rbac.ts';
import type {
  PlatformAdminAuditInput,
  PlatformAdminRepository,
} from '../modules/platform-admin/platform-admin.repository.ts';
import type {
  PlatformAdminAuditLogRecord,
  PlatformAdminIdentity,
  PlatformTenantSummary,
} from '../modules/platform-admin/platform-admin.types.ts';
import { InMemoryIdempotencyRecordStore, type IdempotencyRecordStore } from './tx.ts';

const DEFAULT_TRIAL_LIMITS: SubscriptionPlanLimits = {
  planId: '00000000-0000-4000-8000-000000000001',
  planCode: 'free_trial_14d',
  displayName: '14-Day Free Trial',
  maxStaff: 3,
  maxProducts: 250,
  maxOfflineDevices: 2,
};

interface SerializedLocalStore {
  version: 1;
  profiles: Array<[string, UserProfileRecord]>;
  businesses: Array<[string, BusinessRecord]>;
  locations: Array<[string, BusinessLocationRecord]>;
  subscriptions: Array<[string, BusinessSubscriptionRecord]>;
  memberships: Array<[string, BusinessMembershipRecord]>;
  permissionOverrides?: Array<[string, StaffPermissionOverrideRecord]>;
  invitations: Array<[string, StaffInvitationRecord]>;
  devices: Array<[string, RegisteredDeviceRecord]>;
  auditLogs: AuditLogRecord[];
  platformAdmins: Array<[string, PlatformAdminIdentity]>;
  platformAdminAuditLogs: PlatformAdminAuditLogRecord[];
  commerce: SerializedCommerceState;
}

class LocalStoreState {
  profiles = new Map<string, UserProfileRecord>();
  businesses = new Map<string, BusinessRecord>();
  locations = new Map<string, BusinessLocationRecord>();
  subscriptions = new Map<string, BusinessSubscriptionRecord>();
  memberships = new Map<string, BusinessMembershipRecord>();
  permissionOverrides = new Map<string, StaffPermissionOverrideRecord>();
  invitations = new Map<string, StaffInvitationRecord>();
  devices = new Map<string, RegisteredDeviceRecord>();
  auditLogs: AuditLogRecord[] = [];
  platformAdmins = new Map<string, PlatformAdminIdentity>();
  platformAdminAuditLogs: PlatformAdminAuditLogRecord[] = [];
}

class LocalIdentityRepository implements IdentityRepository {
  private readonly store: LocalStoreState;
  private readonly commerce: InMemoryCommerceRepository;
  private readonly persist: () => void;
  private readonly defaultLimits: SubscriptionPlanLimits;

  constructor(
    store: LocalStoreState,
    commerce: InMemoryCommerceRepository,
    persist: () => void,
    defaultLimits: SubscriptionPlanLimits = DEFAULT_TRIAL_LIMITS,
  ) {
    this.store = store;
    this.commerce = commerce;
    this.persist = persist;
    this.defaultLimits = defaultLimits;
  }

  private pushAudit(input: {
    businessId: string;
    actorUserId: string | null;
    actorRole: BusinessRole | 'system' | null;
    action: string;
    entityType: string;
    entityId: string | null;
    metadata?: Record<string, unknown>;
  }): void {
    this.store.auditLogs.unshift({
      id: randomUUID(),
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      metadata: input.metadata ?? {},
      createdAt: new Date().toISOString(),
    });
  }

  async ensureUserProfile(input: {
    id: string;
    email: string;
    fullName: string;
  }): Promise<UserProfileRecord> {
    const now = new Date().toISOString();
    const existing = this.store.profiles.get(input.id);
    if (existing) {
      const updated: UserProfileRecord = {
        ...existing,
        email: input.email.toLowerCase(),
        fullName: existing.fullName || input.fullName,
        updatedAt: now,
      };
      this.store.profiles.set(input.id, updated);
      this.persist();
      return structuredClone(updated);
    }

    const created: UserProfileRecord = {
      id: input.id,
      email: input.email.toLowerCase(),
      fullName: input.fullName,
      phone: null,
      acceptedTermsAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.profiles.set(input.id, created);
    this.persist();
    return structuredClone(created);
  }

  async updateUserProfile(
    userId: string,
    patch: { fullName?: string; phone?: string | null; acceptTerms?: boolean },
  ): Promise<UserProfileRecord> {
    const existing = this.store.profiles.get(userId);
    const now = new Date().toISOString();
    if (!existing) {
      const created: UserProfileRecord = {
        id: userId,
        email: '',
        fullName: patch.fullName ?? 'Business Owner',
        phone: patch.phone ?? null,
        acceptedTermsAt: patch.acceptTerms ? now : null,
        createdAt: now,
        updatedAt: now,
      };
      this.store.profiles.set(userId, created);
      this.persist();
      return structuredClone(created);
    }

    const updated: UserProfileRecord = {
      ...existing,
      fullName: patch.fullName ?? existing.fullName,
      phone: patch.phone !== undefined ? patch.phone : existing.phone,
      acceptedTermsAt:
        patch.acceptTerms === true && !existing.acceptedTermsAt ? now : existing.acceptedTermsAt,
      updatedAt: now,
    };
    this.store.profiles.set(userId, updated);
    this.persist();
    return structuredClone(updated);
  }

  async listUserActiveMemberships(userId: string): Promise<ActiveTenantMembership[]> {
    const results: ActiveTenantMembership[] = [];
    for (const mem of this.store.memberships.values()) {
      if (mem.userId === userId && mem.status === 'active') {
        const active = await this.getActiveTenantMembership(userId, mem.businessId);
        if (active) {
          results.push(active);
        }
      }
    }
    return results;
  }

  private getUserOverrides(businessId: string, userId: string): StaffPermissionOverrideRecord[] {
    return [...this.store.permissionOverrides.values()]
      .filter((o) => o.businessId === businessId && o.userId === userId)
      .sort((a, b) => a.permissionCode.localeCompare(b.permissionCode))
      .map((o) => structuredClone(o));
  }

  async getActiveTenantMembership(
    userId: string,
    businessId: string,
  ): Promise<ActiveTenantMembership | null> {
    const membership = [...this.store.memberships.values()].find(
      (m) => m.businessId === businessId && m.userId === userId && m.status === 'active',
    );
    if (!membership) return null;

    const business = this.store.businesses.get(businessId);
    if (!business || business.status !== 'active') return null;

    const subscription = this.store.subscriptions.get(businessId);
    const location = [...this.store.locations.values()].find(
      (l) => l.businessId === businessId && l.isActive,
    );
    if (!subscription || !location) return null;

    const permissionOverrides = this.getUserOverrides(businessId, userId);

    return {
      businessId: business.id,
      businessName: business.name,
      userId: membership.userId,
      role: membership.role,
      membershipStatus: membership.status,
      subscriptionStatus: subscription.status,
      limits: structuredClone(subscription.limits),
      defaultLocationId: location.id,
      permissionOverrides,
      effectivePermissions: resolveEffectivePermissions(membership.role, permissionOverrides),
    };
  }

  async getMembershipStatusForAudit(
    userId: string,
    businessId: string,
  ): Promise<{ membershipId: string; role: BusinessRole; status: MembershipStatus } | null> {
    const membership = [...this.store.memberships.values()].find(
      (m) => m.businessId === businessId && m.userId === userId,
    );
    if (!membership) return null;
    return {
      membershipId: membership.id,
      role: membership.role,
      status: membership.status,
    };
  }

  async createBusinessWithDefaults(input: CreateBusinessRepoInput) {
    const now = new Date();
    const nowIso = now.toISOString();
    const trialEndIso = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const businessId = randomUUID();
    const locationId = randomUUID();

    const business: BusinessRecord = {
      id: businessId,
      name: input.name,
      slug: input.slug,
      currencyCode: input.currencyCode,
      timezone: input.timezone,
      phone: input.phone,
      address: input.address,
      logoUrl: null,
      taxId: null,
      taxEnabled: false,
      taxMode: 'exclusive',
      taxRate: '0.00',
      allowNegativeStock: false,
      receiptFooter: null,
      status: 'active',
      createdBy: input.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const defaultLocation: BusinessLocationRecord = {
      id: locationId,
      businessId,
      name: input.locationName,
      address: input.address,
      phone: input.phone,
      isDefault: true,
      isActive: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const subscription: BusinessSubscriptionRecord = {
      id: randomUUID(),
      businessId,
      planId: this.defaultLimits.planId,
      status: 'trialing',
      trialEndsAt: trialEndIso,
      currentPeriodStart: nowIso,
      currentPeriodEnd: trialEndIso,
      graceEndsAt: null,
      limits: structuredClone(this.defaultLimits),
    };

    const profile = this.store.profiles.get(input.userId);
    const membership: BusinessMembershipRecord = {
      id: randomUUID(),
      businessId,
      userId: input.userId,
      role: 'owner',
      status: 'active',
      email: profile?.email,
      fullName: profile?.fullName,
      invitedBy: null,
      revokedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.store.businesses.set(businessId, business);
    this.store.locations.set(locationId, defaultLocation);
    this.store.subscriptions.set(businessId, subscription);
    this.store.memberships.set(membership.id, membership);

    this.pushAudit({
      businessId,
      actorUserId: input.userId,
      actorRole: 'owner',
      action: 'business.created',
      entityType: 'business',
      entityId: businessId,
      metadata: {
        currencyCode: input.currencyCode,
        timezone: input.timezone,
        trialPlanCode: 'free_trial_14d',
      },
    });

    this.commerce.seedBusinessConfig({
      businessId,
      businessName: business.name,
      currencyCode: business.currencyCode,
      taxEnabled: business.taxEnabled,
      taxMode: business.taxMode,
      taxRate: business.taxRate,
      allowNegativeStock: business.allowNegativeStock,
      receiptFooter: business.receiptFooter,
      defaultLocationId: locationId,
      locationName: defaultLocation.name,
      locationAddress: defaultLocation.address,
      locationPhone: defaultLocation.phone,
    });

    this.persist();
    return {
      business: structuredClone(business),
      defaultLocation: structuredClone(defaultLocation),
      subscription: structuredClone(subscription),
      membership: structuredClone(membership),
    };
  }

  async getBusinessWithDefaults(businessId: string, _actorUserId: string) {
    const business = this.store.businesses.get(businessId);
    const defaultLocation = [...this.store.locations.values()].find(
      (l) => l.businessId === businessId && l.isActive,
    );
    const subscription = this.store.subscriptions.get(businessId);
    if (!business || !defaultLocation || !subscription) {
      return null;
    }
    return {
      business: structuredClone(business),
      defaultLocation: structuredClone(defaultLocation),
      subscription: structuredClone(subscription),
    };
  }

  async updateBusinessSettings(
    businessId: string,
    actorUserId: string,
    actorRole: BusinessRole,
    patch: UpdateBusinessSettingsRepoInput,
  ): Promise<BusinessRecord> {
    const existing = this.store.businesses.get(businessId);
    if (!existing) {
      throw new Error('Business not found.');
    }

    const updated: BusinessRecord = {
      ...existing,
      name: patch.name ?? existing.name,
      phone: patch.phone !== undefined ? patch.phone : existing.phone,
      address: patch.address !== undefined ? patch.address : existing.address,
      taxId: patch.taxId !== undefined ? patch.taxId : existing.taxId,
      taxEnabled: patch.taxEnabled ?? existing.taxEnabled,
      taxMode: patch.taxMode ?? existing.taxMode,
      taxRate: patch.taxRate !== undefined ? patch.taxRate.toFixed(2) : existing.taxRate,
      allowNegativeStock: patch.allowNegativeStock ?? existing.allowNegativeStock,
      receiptFooter:
        patch.receiptFooter !== undefined ? patch.receiptFooter : existing.receiptFooter,
      updatedAt: new Date().toISOString(),
    };

    this.store.businesses.set(businessId, updated);
    this.commerce.updateBusinessConfig(businessId, {
      businessName: updated.name,
      taxEnabled: updated.taxEnabled,
      taxMode: updated.taxMode,
      taxRate: updated.taxRate,
      allowNegativeStock: updated.allowNegativeStock,
      receiptFooter: updated.receiptFooter,
      locationAddress: updated.address,
      locationPhone: updated.phone,
    });

    this.pushAudit({
      businessId,
      actorUserId,
      actorRole,
      action: 'business.settings_updated',
      entityType: 'business',
      entityId: businessId,
      metadata: { changedFields: Object.keys(patch) },
    });

    this.persist();
    return structuredClone(updated);
  }

  async listStaffMembers(businessId: string): Promise<BusinessMembershipRecord[]> {
    return [...this.store.memberships.values()]
      .filter((m) => m.businessId === businessId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((m) => {
        const profile = this.store.profiles.get(m.userId);
        const permissionOverrides = this.getUserOverrides(businessId, m.userId);
        return structuredClone({
          ...m,
          email: m.email ?? profile?.email,
          fullName: m.fullName ?? profile?.fullName,
          permissionOverrides,
          effectivePermissions: resolveEffectivePermissions(m.role, permissionOverrides),
        });
      });
  }

  async getStaffMemberByUserId(
    businessId: string,
    _actorUserId: string,
    targetUserId: string,
  ): Promise<BusinessMembershipRecord | null> {
    const member = [...this.store.memberships.values()].find(
      (m) => m.businessId === businessId && m.userId === targetUserId,
    );
    if (!member) return null;
    const profile = this.store.profiles.get(member.userId);
    const permissionOverrides = this.getUserOverrides(businessId, member.userId);
    return structuredClone({
      ...member,
      email: member.email ?? profile?.email,
      fullName: member.fullName ?? profile?.fullName,
      permissionOverrides,
      effectivePermissions: resolveEffectivePermissions(member.role, permissionOverrides),
    });
  }

  async countActiveStaff(businessId: string): Promise<number> {
    return [...this.store.memberships.values()].filter(
      (m) => m.businessId === businessId && m.status === 'active',
    ).length;
  }

  async createStaffInvitation(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    email: string;
    role: InvitableRole;
    tokenHash: string;
    expiresAt: string;
  }): Promise<StaffInvitationRecord> {
    const invitation: StaffInvitationRecord = {
      id: randomUUID(),
      businessId: input.businessId,
      email: input.email.toLowerCase(),
      role: input.role,
      tokenHash: input.tokenHash,
      status: 'pending',
      invitedBy: input.actorUserId,
      expiresAt: input.expiresAt,
      acceptedBy: null,
      acceptedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.store.invitations.set(invitation.id, invitation);
    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.invited',
      entityType: 'staff_invitation',
      entityId: invitation.id,
      metadata: { role: input.role },
    });
    this.persist();
    return structuredClone(invitation);
  }

  async listPendingInvitations(businessId: string): Promise<StaffInvitationRecord[]> {
    return [...this.store.invitations.values()]
      .filter((i) => i.businessId === businessId && i.status === 'pending')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((i) => structuredClone(i));
  }

  async lookupInvitationByTokenHash(tokenHash: string): Promise<PendingInvitationLookup | null> {
    const found = [...this.store.invitations.values()].find((i) => i.tokenHash === tokenHash);
    if (!found) return null;
    return {
      id: found.id,
      businessId: found.businessId,
      email: found.email,
      role: found.role,
      status: found.status,
      expiresAt: found.expiresAt,
    };
  }

  async acceptStaffInvitation(input: {
    invitationId: string;
    businessId: string;
    userId: string;
    role: InvitableRole;
  }): Promise<BusinessMembershipRecord> {
    const now = new Date().toISOString();
    const inv = this.store.invitations.get(input.invitationId);
    if (inv && inv.businessId === input.businessId) {
      inv.status = 'accepted';
      inv.acceptedBy = input.userId;
      inv.acceptedAt = now;
    }

    const profile = this.store.profiles.get(input.userId);
    const existing = [...this.store.memberships.values()].find(
      (m) => m.businessId === input.businessId && m.userId === input.userId,
    );

    let membership: BusinessMembershipRecord;
    if (existing) {
      existing.role = input.role;
      existing.status = 'active';
      existing.revokedAt = null;
      existing.updatedAt = now;
      membership = existing;
    } else {
      membership = {
        id: randomUUID(),
        businessId: input.businessId,
        userId: input.userId,
        role: input.role,
        status: 'active',
        email: profile?.email,
        fullName: profile?.fullName,
        invitedBy: inv?.invitedBy ?? null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.store.memberships.set(membership.id, membership);
    }

    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.userId,
      actorRole: input.role,
      action: 'staff.invitation_accepted',
      entityType: 'business_membership',
      entityId: membership.id,
      metadata: { role: input.role },
    });
    this.persist();
    return structuredClone(membership);
  }

  async updateStaffRole(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    targetUserId: string;
    newRole: InvitableRole;
  }): Promise<BusinessMembershipRecord | null> {
    const target = [...this.store.memberships.values()].find(
      (m) =>
        m.businessId === input.businessId &&
        m.userId === input.targetUserId &&
        m.role !== 'owner' &&
        m.status === 'active',
    );
    if (!target) return null;

    const previousRole = target.role;
    target.role = input.newRole;
    target.updatedAt = new Date().toISOString();
    const permissionOverrides = this.getUserOverrides(input.businessId, input.targetUserId);
    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.role_updated',
      entityType: 'business_membership',
      entityId: target.id,
      metadata: { targetUserId: input.targetUserId, previousRole, newRole: input.newRole },
    });
    this.persist();
    return structuredClone({
      ...target,
      permissionOverrides,
      effectivePermissions: resolveEffectivePermissions(target.role, permissionOverrides),
    });
  }

  async setStaffPermissionOverrides(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    targetUserId: string;
    reason: string;
    overrides: Array<{ permissionCode: string; effect: PermissionOverrideEffect }>;
  }): Promise<BusinessMembershipRecord | null> {
    const target = [...this.store.memberships.values()].find(
      (m) =>
        m.businessId === input.businessId &&
        m.userId === input.targetUserId &&
        m.role !== 'owner' &&
        m.status !== 'revoked',
    );
    if (!target) return null;

    const previousOverrides = this.getUserOverrides(input.businessId, input.targetUserId).map(
      (o) => ({ permissionCode: o.permissionCode, effect: o.effect }),
    );

    for (const [key, item] of this.store.permissionOverrides.entries()) {
      if (item.businessId === input.businessId && item.userId === input.targetUserId) {
        this.store.permissionOverrides.delete(key);
      }
    }

    const now = new Date().toISOString();
    const saved: StaffPermissionOverrideRecord[] = [];
    for (const ov of input.overrides) {
      const record: StaffPermissionOverrideRecord = {
        id: randomUUID(),
        businessId: input.businessId,
        userId: input.targetUserId,
        permissionCode: ov.permissionCode,
        effect: ov.effect,
        reason: input.reason,
        grantedBy: input.actorUserId,
        createdAt: now,
        updatedAt: now,
      };
      this.store.permissionOverrides.set(record.id, record);
      saved.push(record);
    }

    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.permissions_updated',
      entityType: 'business_membership',
      entityId: target.id,
      metadata: {
        targetUserId: input.targetUserId,
        targetRole: target.role,
        reason: input.reason,
        previousOverrides,
        newOverrides: input.overrides,
      },
    });
    this.persist();
    const profile = this.store.profiles.get(target.userId);
    return structuredClone({
      ...target,
      email: target.email ?? profile?.email,
      fullName: target.fullName ?? profile?.fullName,
      permissionOverrides: saved,
      effectivePermissions: resolveEffectivePermissions(target.role, saved),
    });
  }

  async revokeStaffMember(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    targetUserId: string;
  }): Promise<{ membership: BusinessMembershipRecord; revokedDevicesCount: number } | null> {
    const target = [...this.store.memberships.values()].find(
      (m) =>
        m.businessId === input.businessId &&
        m.userId === input.targetUserId &&
        m.role !== 'owner' &&
        m.status !== 'revoked',
    );
    if (!target) return null;

    const now = new Date().toISOString();
    target.status = 'revoked';
    target.revokedAt = now;
    target.updatedAt = now;

    for (const [key, item] of this.store.permissionOverrides.entries()) {
      if (item.businessId === input.businessId && item.userId === input.targetUserId) {
        this.store.permissionOverrides.delete(key);
      }
    }

    let revokedDevicesCount = 0;
    for (const dev of this.store.devices.values()) {
      if (
        dev.businessId === input.businessId &&
        dev.userId === input.targetUserId &&
        dev.status === 'active'
      ) {
        dev.status = 'revoked';
        dev.revokedAt = now;
        dev.revokedBy = input.actorUserId;
        this.commerce.removeDevice(dev.id);
        revokedDevicesCount += 1;
      }
    }

    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.revoked',
      entityType: 'business_membership',
      entityId: target.id,
      metadata: { targetUserId: input.targetUserId, revokedDevicesCount },
    });
    this.persist();
    return { membership: structuredClone(target), revokedDevicesCount };
  }

  async listRegisteredDevices(businessId: string): Promise<RegisteredDeviceRecord[]> {
    return [...this.store.devices.values()]
      .filter((d) => d.businessId === businessId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d) => structuredClone(d));
  }

  async getRegisteredDeviceById(
    businessId: string,
    _actorUserId: string,
    deviceId: string,
  ): Promise<RegisteredDeviceRecord | null> {
    const dev = this.store.devices.get(deviceId);
    if (!dev || dev.businessId !== businessId) return null;
    return structuredClone(dev);
  }

  async getRegisteredDeviceForRequest(
    businessId: string,
    deviceId: string,
  ): Promise<RegisteredDeviceRecord | null> {
    const dev = this.store.devices.get(deviceId);
    if (!dev || dev.businessId !== businessId) return null;
    return structuredClone(dev);
  }

  async countActiveDevices(businessId: string): Promise<number> {
    return [...this.store.devices.values()].filter(
      (d) => d.businessId === businessId && d.status === 'active',
    ).length;
  }

  async registerDevice(input: {
    businessId: string;
    userId: string;
    actorRole: BusinessRole;
    deviceCode: string;
    deviceFingerprintHash: string;
    deviceName: string;
    offlineExpiresAt: string;
  }): Promise<RegisteredDeviceRecord> {
    const now = new Date().toISOString();
    const device: RegisteredDeviceRecord = {
      id: randomUUID(),
      businessId: input.businessId,
      userId: input.userId,
      deviceCode: input.deviceCode,
      deviceFingerprintHash: input.deviceFingerprintHash,
      deviceName: input.deviceName,
      status: 'active',
      lastVerifiedAt: now,
      offlineExpiresAt: input.offlineExpiresAt,
      revokedAt: null,
      revokedBy: null,
      createdAt: now,
    };
    this.store.devices.set(device.id, device);
    this.commerce.seedDevice({
      id: device.id,
      businessId: device.businessId,
      userId: device.userId,
      deviceCode: device.deviceCode,
      status: 'active',
      offlineExpiresAt: device.offlineExpiresAt,
    });
    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.userId,
      actorRole: input.actorRole,
      action: 'device.registered',
      entityType: 'registered_device',
      entityId: device.id,
      metadata: { deviceCode: device.deviceCode, deviceName: device.deviceName },
    });
    this.persist();
    return structuredClone(device);
  }

  async revokeDevice(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    deviceId: string;
  }): Promise<RegisteredDeviceRecord | null> {
    const device = this.store.devices.get(input.deviceId);
    if (!device || device.businessId !== input.businessId || device.status !== 'active') {
      return null;
    }
    const now = new Date().toISOString();
    device.status = 'revoked';
    device.revokedAt = now;
    device.revokedBy = input.actorUserId;
    this.commerce.removeDevice(device.id);
    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'device.revoked',
      entityType: 'registered_device',
      entityId: device.id,
      metadata: { deviceCode: device.deviceCode },
    });
    this.persist();
    return structuredClone(device);
  }

  async revokeInvitation(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    invitationId: string;
  }): Promise<StaffInvitationRecord | null> {
    const invitation = this.store.invitations.get(input.invitationId);
    if (
      !invitation ||
      invitation.businessId !== input.businessId ||
      invitation.status !== 'pending'
    ) {
      return null;
    }
    invitation.status = 'revoked';
    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.invitation_revoked',
      entityType: 'staff_invitation',
      entityId: invitation.id,
      metadata: { email: invitation.email },
    });
    this.persist();
    return structuredClone(invitation);
  }

  async suspendStaffMember(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    targetUserId: string;
  }): Promise<{ membership: BusinessMembershipRecord; revokedDevicesCount: number } | null> {
    const target = [...this.store.memberships.values()].find(
      (m) =>
        m.businessId === input.businessId &&
        m.userId === input.targetUserId &&
        m.role !== 'owner' &&
        m.status === 'active',
    );
    if (!target) return null;

    const now = new Date().toISOString();
    target.status = 'suspended';
    target.updatedAt = now;

    let revokedDevicesCount = 0;
    for (const dev of this.store.devices.values()) {
      if (
        dev.businessId === input.businessId &&
        dev.userId === input.targetUserId &&
        dev.status === 'active'
      ) {
        dev.status = 'revoked';
        dev.revokedAt = now;
        dev.revokedBy = input.actorUserId;
        this.commerce.removeDevice(dev.id);
        revokedDevicesCount += 1;
      }
    }

    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.suspended',
      entityType: 'business_membership',
      entityId: target.id,
      metadata: { targetUserId: input.targetUserId, revokedDevicesCount },
    });
    this.persist();
    return { membership: structuredClone(target), revokedDevicesCount };
  }

  async reactivateStaffMember(input: {
    businessId: string;
    actorUserId: string;
    actorRole: BusinessRole;
    targetUserId: string;
  }): Promise<BusinessMembershipRecord | null> {
    const target = [...this.store.memberships.values()].find(
      (m) =>
        m.businessId === input.businessId &&
        m.userId === input.targetUserId &&
        m.role !== 'owner' &&
        m.status === 'suspended',
    );
    if (!target) return null;

    target.status = 'active';
    target.updatedAt = new Date().toISOString();
    this.pushAudit({
      businessId: input.businessId,
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: 'staff.reactivated',
      entityType: 'business_membership',
      entityId: target.id,
      metadata: { targetUserId: input.targetUserId },
    });
    this.persist();
    return structuredClone(target);
  }

  async heartbeatDevice(input: {
    businessId: string;
    userId: string;
    deviceId: string;
    offlineExpiresAt: string;
  }): Promise<{ device: RegisteredDeviceRecord; status: 'active' | 'revoked' } | null> {
    const device = this.store.devices.get(input.deviceId);
    if (!device || device.businessId !== input.businessId || device.userId !== input.userId) {
      return null;
    }
    if (device.status === 'revoked') {
      return { device: structuredClone(device), status: 'revoked' };
    }
    device.lastVerifiedAt = new Date().toISOString();
    device.offlineExpiresAt = input.offlineExpiresAt;
    this.commerce.seedDevice({
      id: device.id,
      businessId: device.businessId,
      userId: device.userId,
      deviceCode: device.deviceCode,
      status: 'active',
      offlineExpiresAt: device.offlineExpiresAt,
    });
    this.persist();
    return { device: structuredClone(device), status: 'active' };
  }

  async recordSecurityAuditLog(input: {
    businessId: string;
    actorUserId: string | null;
    actorRole: BusinessRole | 'system' | null;
    action: string;
    entityType: string;
    entityId: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    this.pushAudit(input);
    this.persist();
  }

  async listAuditLogs(
    businessId: string,
    _actorUserId: string,
    limit: number,
    offset: number,
    filters?: Omit<AuditLogQueryFilters, 'limit' | 'offset'>,
  ): Promise<AuditLogRecord[]> {
    let merged = [
      ...this.store.auditLogs.filter((a) => a.businessId === businessId),
      ...this.commerce.getAuditLogs(businessId),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    if (filters?.action) {
      merged = merged.filter((a) => a.action === filters.action);
    }
    if (filters?.actorRole) {
      merged = merged.filter((a) => a.actorRole === filters.actorRole);
    }
    if (filters?.entityType) {
      merged = merged.filter((a) => a.entityType === filters.entityType);
    }
    if (filters?.from) {
      const fromMs = new Date(filters.from).getTime();
      merged = merged.filter((a) => new Date(a.createdAt).getTime() >= fromMs);
    }
    if (filters?.to) {
      const toMs = new Date(filters.to).getTime();
      merged = merged.filter((a) => new Date(a.createdAt).getTime() <= toMs);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase();
      merged = merged.filter(
        (a) =>
          a.action.toLowerCase().includes(q) ||
          a.entityType.toLowerCase().includes(q) ||
          JSON.stringify(a.metadata ?? {})
            .toLowerCase()
            .includes(q),
      );
    }

    return merged.slice(offset, offset + limit).map((row) => structuredClone(row));
  }
}

class LocalPlatformAdminRepository implements PlatformAdminRepository {
  private readonly store: LocalStoreState;
  private readonly persist: () => void;

  constructor(store: LocalStoreState, persist: () => void) {
    this.store = store;
    this.persist = persist;
  }

  async getActivePlatformAdmin(userId: string): Promise<PlatformAdminIdentity | null> {
    const admin = this.store.platformAdmins.get(userId);
    return admin && admin.isActive ? structuredClone(admin) : null;
  }

  async listTenantSummaries(limit: number, offset: number): Promise<PlatformTenantSummary[]> {
    const summaries: PlatformTenantSummary[] = [...this.store.businesses.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(offset, offset + limit)
      .map((biz) => {
        const sub = this.store.subscriptions.get(biz.id);
        const activeStaffCount = [...this.store.memberships.values()].filter(
          (m) => m.businessId === biz.id && m.status === 'active',
        ).length;
        const activeDeviceCount = [...this.store.devices.values()].filter(
          (d) => d.businessId === biz.id && d.status === 'active',
        ).length;
        return {
          businessId: biz.id,
          name: biz.name,
          slug: biz.slug,
          currencyCode: biz.currencyCode,
          status: biz.status,
          subscriptionStatus: sub?.status ?? 'trialing',
          planCode: sub?.limits.planCode ?? 'free_trial_14d',
          activeStaffCount,
          activeDeviceCount,
          createdAt: biz.createdAt,
        };
      });
    return summaries;
  }

  async updateTenantStatus(input: {
    businessId: string;
    newStatus: 'active' | 'suspended';
    audit: PlatformAdminAuditInput;
  }): Promise<PlatformTenantSummary | null> {
    const biz = this.store.businesses.get(input.businessId);
    if (!biz || biz.status === 'deletion_pending') return null;

    biz.status = input.newStatus;
    biz.updatedAt = new Date().toISOString();
    await this.recordAuditLog(input.audit);
    const summaries = await this.listTenantSummaries(100, 0);
    return summaries.find((s) => s.businessId === input.businessId) ?? null;
  }

  async recordAuditLog(input: PlatformAdminAuditInput): Promise<PlatformAdminAuditLogRecord> {
    const entry: PlatformAdminAuditLogRecord = {
      id: randomUUID(),
      adminUserId: input.adminUserId,
      adminRole: input.adminRole,
      action: input.action,
      targetBusinessId: input.targetBusinessId,
      targetEntityType: input.targetEntityType,
      targetEntityId: input.targetEntityId,
      supportTicketRef: input.supportTicketRef,
      reason: input.reason,
      metadata: input.metadata ?? {},
      createdAt: new Date().toISOString(),
    };
    this.store.platformAdminAuditLogs.unshift(entry);
    this.persist();
    return structuredClone(entry);
  }

  async listAuditLogs(limit: number, offset: number): Promise<PlatformAdminAuditLogRecord[]> {
    return this.store.platformAdminAuditLogs
      .slice(offset, offset + limit)
      .map((entry) => structuredClone(entry));
  }
}

export interface LocalPersistentRepositories {
  identityRepository: IdentityRepository;
  platformAdminRepository: PlatformAdminRepository;
  commerceRepository: InMemoryCommerceRepository;
  idempotencyStore: IdempotencyRecordStore;
}

const DEFAULT_STORE_PATH = path.resolve(process.cwd(), '.festola-data', 'local-store.json');

export interface LocalPersistentRepositoriesOptions {
  defaultLimits?: Partial<SubscriptionPlanLimits>;
  seedPlatformAdmins?: PlatformAdminIdentity[];
}

export function createLocalPersistentRepositories(
  filePath: string = DEFAULT_STORE_PATH,
  options?: LocalPersistentRepositoriesOptions,
): LocalPersistentRepositories {
  const store = new LocalStoreState();
  const commerce = new InMemoryCommerceRepository();
  const resolvedDefaultLimits: SubscriptionPlanLimits = {
    ...DEFAULT_TRIAL_LIMITS,
    ...options?.defaultLimits,
  };

  commerce.seedPlan({
    id: '00000000-0000-4000-8000-000000000001',
    planCode: 'free_trial_14d',
    displayName: '14-Day Free Trial',
    billingInterval: 'trial',
    priceAmount: '0.00',
    currencyCode: 'NGN',
    maxStaff: 3,
    maxProducts: 250,
    maxOfflineDevices: 2,
    isActive: true,
  });
  commerce.seedPlan({
    id: '00000000-0000-4000-8000-000000000002',
    planCode: 'starter_monthly',
    displayName: 'Starter Monthly',
    billingInterval: 'monthly',
    priceAmount: '7500.00',
    currencyCode: 'NGN',
    maxStaff: 5,
    maxProducts: 1000,
    maxOfflineDevices: 3,
    isActive: true,
  });
  commerce.seedPlan({
    id: '00000000-0000-4000-8000-000000000003',
    planCode: 'growth_monthly',
    displayName: 'Growth Monthly',
    billingInterval: 'monthly',
    priceAmount: '18000.00',
    currencyCode: 'NGN',
    maxStaff: 20,
    maxProducts: 10000,
    maxOfflineDevices: 10,
    isActive: true,
  });

  if (fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<SerializedLocalStore>;
      if (Array.isArray(raw.profiles)) store.profiles = new Map(raw.profiles);
      if (Array.isArray(raw.businesses)) store.businesses = new Map(raw.businesses);
      if (Array.isArray(raw.locations)) store.locations = new Map(raw.locations);
      if (Array.isArray(raw.subscriptions)) store.subscriptions = new Map(raw.subscriptions);
      if (Array.isArray(raw.memberships)) store.memberships = new Map(raw.memberships);
      if (Array.isArray(raw.permissionOverrides)) {
        store.permissionOverrides = new Map(raw.permissionOverrides);
      }
      if (Array.isArray(raw.invitations)) store.invitations = new Map(raw.invitations);
      if (Array.isArray(raw.devices)) store.devices = new Map(raw.devices);
      if (Array.isArray(raw.auditLogs)) store.auditLogs = raw.auditLogs;
      if (Array.isArray(raw.platformAdmins)) store.platformAdmins = new Map(raw.platformAdmins);
      if (Array.isArray(raw.platformAdminAuditLogs)) {
        store.platformAdminAuditLogs = raw.platformAdminAuditLogs;
      }
      if (raw.commerce) {
        commerce.importSerializedState(raw.commerce);
      }
    } catch {
      // Ignore corrupt snapshot file and initialize clean local store
      store.profiles.clear();
    }
  }

  const persist = (): void => {
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const payload: SerializedLocalStore = {
        version: 1,
        profiles: [...store.profiles.entries()],
        businesses: [...store.businesses.entries()],
        locations: [...store.locations.entries()],
        subscriptions: [...store.subscriptions.entries()],
        memberships: [...store.memberships.entries()],
        permissionOverrides: [...store.permissionOverrides.entries()],
        invitations: [...store.invitations.entries()],
        devices: [...store.devices.entries()],
        auditLogs: store.auditLogs,
        platformAdmins: [...store.platformAdmins.entries()],
        platformAdminAuditLogs: store.platformAdminAuditLogs,
        commerce: commerce.exportSerializedState(),
      };
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Non-fatal in read-only sandboxes; state stays intact in memory
      return;
    }
  };

  if (options?.seedPlatformAdmins) {
    for (const admin of options.seedPlatformAdmins) {
      store.platformAdmins.set(admin.userId, structuredClone(admin));
    }
  }

  commerce.setOnCommit(persist);

  return {
    identityRepository: new LocalIdentityRepository(
      store,
      commerce,
      persist,
      resolvedDefaultLimits,
    ),
    platformAdminRepository: new LocalPlatformAdminRepository(store, persist),
    commerceRepository: commerce,
    idempotencyStore: new InMemoryIdempotencyRecordStore(),
  };
}

let sharedLocalRepos: LocalPersistentRepositories | null = null;

export function getSharedLocalPersistentRepositories(): LocalPersistentRepositories {
  if (!sharedLocalRepos) {
    sharedLocalRepos = createLocalPersistentRepositories();
  }
  return sharedLocalRepos;
}
