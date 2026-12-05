-- ============================================================================
-- Migration: 0014_approved_staff_role_matrix_and_overrides.sql
-- Scope:     Approved 5-Role Staff Matrix (Owner, Manager, Cashier,
--            Inventory Officer, Finance Officer), Granular Module Permissions
--            (view/create/edit/approve/reverse/export), Owner-Only Per-Staff
--            Permission Overrides Bounded Below Owner Ceiling, Database-Level
--            Privilege Escalation Guards & Platform Admin Separation
-- Standards: UUID keys, TIMESTAMPTZ, ENABLE + FORCE RLS, transactional DDL
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. EXPAND CANONICAL BUSINESS ROLES TO APPROVED 5-ROLE MATRIX
--    Strictly excludes platform admin roles (super_admin, support_readonly).
-- ============================================================================
ALTER TABLE public.roles
  DROP CONSTRAINT IF EXISTS roles_code_check;

ALTER TABLE public.roles
  ADD CONSTRAINT roles_code_check
  CHECK (code IN ('owner', 'manager', 'cashier', 'inventory_officer', 'finance_officer'));

ALTER TABLE public.business_memberships
  DROP CONSTRAINT IF EXISTS business_memberships_role_check;

ALTER TABLE public.business_memberships
  ADD CONSTRAINT business_memberships_role_check
  CHECK (role IN ('owner', 'manager', 'cashier', 'inventory_officer', 'finance_officer'));

ALTER TABLE public.staff_invitations
  DROP CONSTRAINT IF EXISTS staff_invitations_role_check;

ALTER TABLE public.staff_invitations
  ADD CONSTRAINT staff_invitations_role_check
  CHECK (role IN ('manager', 'cashier', 'inventory_officer', 'finance_officer'));

ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_actor_role_check;

ALTER TABLE public.audit_logs
  ADD CONSTRAINT audit_logs_actor_role_check
  CHECK (
    actor_role IS NULL
    OR actor_role IN (
      'owner',
      'manager',
      'cashier',
      'inventory_officer',
      'finance_officer',
      'system'
    )
  );

INSERT INTO public.roles (code, display_name, description, is_system)
VALUES
  (
    'owner',
    'Owner',
    'Full business administration, governance, permission overrides, settings, billing, and audit logs.',
    true
  ),
  (
    'manager',
    'Manager',
    'Store operations, sales approvals/reversals, inventory, expenses, reports, and operational staff supervision.',
    true
  ),
  (
    'cashier',
    'Cashier',
    'Front-counter POS sales, receipts, customer lookup/edits, debt collection, and counter device registration.',
    true
  ),
  (
    'inventory_officer',
    'Inventory Officer',
    'Product catalog, cost prices, restock batches, stock adjustments, stock counts, and inventory valuation.',
    true
  ),
  (
    'finance_officer',
    'Finance Officer',
    'Expenses, receipts, customer receivables/adjustments/reversals, financial P&L reports, CSV exports, and audit log review.',
    true
  )
ON CONFLICT (code) DO UPDATE
  SET display_name = EXCLUDED.display_name,
      description = EXCLUDED.description;

-- ============================================================================
-- 2. EXTEND PERMISSIONS CATALOG WITH ACTION CLASSIFICATION & OWNER CEILING
-- ============================================================================
ALTER TABLE public.permissions
  ADD COLUMN IF NOT EXISTS action text NOT NULL DEFAULT 'view';

ALTER TABLE public.permissions
  DROP CONSTRAINT IF EXISTS permissions_action_check;

ALTER TABLE public.permissions
  ADD CONSTRAINT permissions_action_check
  CHECK (action IN ('view', 'create', 'edit', 'approve', 'reverse', 'export'));

ALTER TABLE public.permissions
  ADD COLUMN IF NOT EXISTS is_owner_ceiling boolean NOT NULL DEFAULT false;

INSERT INTO public.permissions (code, module, action, is_owner_ceiling, description)
VALUES
  -- Sales & POS
  ('receipts.view', 'sales', 'view', false, 'View sales history and reprint receipts'),
  ('pos.sell', 'sales', 'create', false, 'Create POS sales and issue customer receipts'),
  ('sales.apply_discount', 'sales', 'approve', false, 'Approve and apply sales discounts'),
  ('sales.authorize_credit_override', 'sales', 'approve', false, 'Approve credit limit overrides and customer credit limits'),
  ('sales.void_or_return', 'sales', 'reverse', false, 'Void completed sales and process returns or refunds'),
  -- Catalog & Products
  ('products.view_selling', 'products', 'view', false, 'View product catalog and selling prices'),
  ('products.view_cost', 'products', 'view', false, 'View product WAC cost prices, COGS, and margins'),
  ('products.manage', 'products', 'edit', false, 'Create, edit, and archive products and categories'),
  -- Inventory
  ('inventory.view', 'inventory', 'view', false, 'View stock balances, movements, restocks, and reconciliation'),
  ('inventory.receive_and_adjust', 'inventory', 'create', false, 'Receive restocks, post stock adjustments, and record stock counts'),
  -- Customers & Receivables
  ('customers.view', 'customers', 'view', false, 'View customer profiles, purchase history, and statements'),
  ('customers.manage', 'customers', 'edit', false, 'Create and update customer contact profiles'),
  ('debts.collect', 'customers', 'create', false, 'Record customer debt repayments and payment reminders'),
  ('debts.approve_adjustment', 'customers', 'approve', false, 'Approve customer credit notes and debt adjustments'),
  ('debts.reverse', 'customers', 'reverse', false, 'Reverse posted debt repayments and debt adjustments'),
  -- Expenses
  ('expenses.view', 'expenses', 'view', false, 'View operating expenses, categories, attachments, and audit trails'),
  ('expenses.create', 'expenses', 'create', false, 'Create operating expenses and expense categories'),
  ('expenses.edit', 'expenses', 'edit', false, 'Post authorized expense corrections'),
  ('expenses.reverse', 'expenses', 'reverse', false, 'Reverse posted operating expenses'),
  ('expenses.manage', 'expenses', 'approve', false, 'Approve and manage full operating expense lifecycle'),
  ('attachments.manage', 'expenses', 'create', false, 'Upload and manage controlled receipt and operational attachments'),
  -- Reports & Analytics
  ('reports.view_basic', 'reports', 'view', false, 'View financial P&L, sales, and debtors aging reports'),
  ('reports.view_inventory', 'reports', 'view', false, 'View inventory valuation report'),
  ('reports.export', 'reports', 'export', false, 'Export financial and operational CSV reports'),
  -- Offline Sync
  ('sync_conflicts.resolve', 'sync', 'approve', false, 'Review and resolve offline sync conflicts'),
  -- Staff & Governance
  ('staff.view', 'staff', 'view', false, 'View staff directory, roles, permission overrides, and invitations'),
  ('staff.invite', 'staff', 'create', false, 'Invite staff members within authorized role hierarchy'),
  ('staff.suspend_operational', 'staff', 'edit', false, 'Suspend or reactivate operational staff (Cashier, Inventory Officer)'),
  ('staff.manage', 'staff', 'edit', true, 'Owner-only: assign all roles, permanently revoke staff, and manage managers/finance'),
  ('staff.permissions_manage', 'staff', 'approve', true, 'Owner-only: grant or deny bounded per-staff permission overrides'),
  -- Devices
  ('devices.view', 'devices', 'view', false, 'View registered offline POS devices'),
  ('devices.register', 'devices', 'create', false, 'Register an authenticated browser or counter device'),
  ('devices.revoke_operational', 'devices', 'reverse', false, 'Revoke registered devices owned by operational staff'),
  ('devices.revoke', 'devices', 'reverse', true, 'Owner-only: immediately revoke any registered business device'),
  -- Audit & Activity Logs
  ('audit_logs.view', 'audit', 'view', false, 'View immutable business activity and security audit logs'),
  ('audit_logs.export', 'audit', 'export', false, 'Export immutable business activity and audit logs'),
  -- Settings & Billing
  ('settings.manage', 'settings', 'edit', true, 'Owner-only: update business profile, tax settings, and store policies'),
  ('billing.manage', 'settings', 'approve', true, 'Owner-only: manage subscription plans, checkout, and invoices')
ON CONFLICT (code) DO UPDATE
  SET module = EXCLUDED.module,
      action = EXCLUDED.action,
      is_owner_ceiling = EXCLUDED.is_owner_ceiling,
      description = EXCLUDED.description;

-- Refresh canonical role-permission mappings cleanly
DELETE FROM public.role_permissions
WHERE role_code IN ('owner', 'manager', 'cashier', 'inventory_officer', 'finance_officer');

INSERT INTO public.role_permissions (role_code, permission_code)
VALUES
  -- OWNER: all permissions
  ('owner', 'receipts.view'),
  ('owner', 'pos.sell'),
  ('owner', 'sales.apply_discount'),
  ('owner', 'sales.authorize_credit_override'),
  ('owner', 'sales.void_or_return'),
  ('owner', 'products.view_selling'),
  ('owner', 'products.view_cost'),
  ('owner', 'products.manage'),
  ('owner', 'inventory.view'),
  ('owner', 'inventory.receive_and_adjust'),
  ('owner', 'customers.view'),
  ('owner', 'customers.manage'),
  ('owner', 'debts.collect'),
  ('owner', 'debts.approve_adjustment'),
  ('owner', 'debts.reverse'),
  ('owner', 'expenses.view'),
  ('owner', 'expenses.create'),
  ('owner', 'expenses.edit'),
  ('owner', 'expenses.reverse'),
  ('owner', 'expenses.manage'),
  ('owner', 'attachments.manage'),
  ('owner', 'reports.view_basic'),
  ('owner', 'reports.view_inventory'),
  ('owner', 'reports.export'),
  ('owner', 'sync_conflicts.resolve'),
  ('owner', 'staff.view'),
  ('owner', 'staff.invite'),
  ('owner', 'staff.suspend_operational'),
  ('owner', 'staff.manage'),
  ('owner', 'staff.permissions_manage'),
  ('owner', 'devices.view'),
  ('owner', 'devices.register'),
  ('owner', 'devices.revoke_operational'),
  ('owner', 'devices.revoke'),
  ('owner', 'audit_logs.view'),
  ('owner', 'audit_logs.export'),
  ('owner', 'settings.manage'),
  ('owner', 'billing.manage'),

  -- MANAGER: store operations + operational staff supervision; NO Owner-ceiling or audit logs
  ('manager', 'receipts.view'),
  ('manager', 'pos.sell'),
  ('manager', 'sales.apply_discount'),
  ('manager', 'sales.authorize_credit_override'),
  ('manager', 'sales.void_or_return'),
  ('manager', 'products.view_selling'),
  ('manager', 'products.view_cost'),
  ('manager', 'products.manage'),
  ('manager', 'inventory.view'),
  ('manager', 'inventory.receive_and_adjust'),
  ('manager', 'customers.view'),
  ('manager', 'customers.manage'),
  ('manager', 'debts.collect'),
  ('manager', 'debts.approve_adjustment'),
  ('manager', 'debts.reverse'),
  ('manager', 'expenses.view'),
  ('manager', 'expenses.create'),
  ('manager', 'expenses.edit'),
  ('manager', 'expenses.reverse'),
  ('manager', 'expenses.manage'),
  ('manager', 'attachments.manage'),
  ('manager', 'reports.view_basic'),
  ('manager', 'reports.view_inventory'),
  ('manager', 'reports.export'),
  ('manager', 'sync_conflicts.resolve'),
  ('manager', 'staff.view'),
  ('manager', 'staff.invite'),
  ('manager', 'staff.suspend_operational'),
  ('manager', 'devices.view'),
  ('manager', 'devices.register'),
  ('manager', 'devices.revoke_operational'),

  -- CASHIER: front-counter execution only; zero cost/COGS, reports, voids, expenses, inventory adjustments
  ('cashier', 'receipts.view'),
  ('cashier', 'pos.sell'),
  ('cashier', 'products.view_selling'),
  ('cashier', 'customers.view'),
  ('cashier', 'customers.manage'),
  ('cashier', 'debts.collect'),
  ('cashier', 'devices.register'),

  -- INVENTORY OFFICER: catalog, cost valuation, restocks, stock adjustments/counts, inventory valuation report
  ('inventory_officer', 'products.view_selling'),
  ('inventory_officer', 'products.view_cost'),
  ('inventory_officer', 'products.manage'),
  ('inventory_officer', 'inventory.view'),
  ('inventory_officer', 'inventory.receive_and_adjust'),
  ('inventory_officer', 'attachments.manage'),
  ('inventory_officer', 'reports.view_inventory'),
  ('inventory_officer', 'devices.register'),

  -- FINANCE OFFICER: expenses, receivables/adjustments/reversals, financial P&L reports, CSV export, audit logs
  ('finance_officer', 'receipts.view'),
  ('finance_officer', 'sales.authorize_credit_override'),
  ('finance_officer', 'products.view_selling'),
  ('finance_officer', 'products.view_cost'),
  ('finance_officer', 'inventory.view'),
  ('finance_officer', 'customers.view'),
  ('finance_officer', 'customers.manage'),
  ('finance_officer', 'debts.collect'),
  ('finance_officer', 'debts.approve_adjustment'),
  ('finance_officer', 'debts.reverse'),
  ('finance_officer', 'expenses.view'),
  ('finance_officer', 'expenses.create'),
  ('finance_officer', 'expenses.edit'),
  ('finance_officer', 'expenses.reverse'),
  ('finance_officer', 'expenses.manage'),
  ('finance_officer', 'attachments.manage'),
  ('finance_officer', 'reports.view_basic'),
  ('finance_officer', 'reports.view_inventory'),
  ('finance_officer', 'reports.export'),
  ('finance_officer', 'audit_logs.view'),
  ('finance_officer', 'audit_logs.export')
ON CONFLICT (role_code, permission_code) DO NOTHING;

-- ============================================================================
-- 3. OWNER-ONLY BOUNDED PER-STAFF PERMISSION OVERRIDES TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.staff_permission_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses (id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES public.user_profiles (id) ON DELETE RESTRICT,
  permission_code text NOT NULL REFERENCES public.permissions (code) ON DELETE RESTRICT,
  effect text NOT NULL CHECK (effect IN ('grant', 'deny')),
  reason text NOT NULL CHECK (length(trim(reason)) >= 3),
  granted_by uuid NOT NULL REFERENCES public.user_profiles (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_staff_permission_override UNIQUE (business_id, user_id, permission_code)
);

CREATE INDEX IF NOT EXISTS idx_staff_permission_overrides_biz_user
  ON public.staff_permission_overrides (business_id, user_id);

DROP TRIGGER IF EXISTS trg_staff_permission_overrides_updated_at ON public.staff_permission_overrides;
CREATE TRIGGER trg_staff_permission_overrides_updated_at
  BEFORE UPDATE ON public.staff_permission_overrides
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 4. DATABASE-LEVEL ROLE & EFFECTIVE PERMISSION ENFORCEMENT HELPERS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.has_business_role(
  target_business_id uuid,
  allowed_roles text[]
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT target_business_id IS NOT NULL
     AND target_business_id = public.current_business_id()
     AND EXISTS (
       SELECT 1
       FROM public.business_memberships bm
       INNER JOIN public.businesses b ON b.id = bm.business_id
       WHERE bm.business_id = target_business_id
         AND bm.user_id = public.effective_actor_user_id()
         AND bm.status = 'active'
         AND b.status = 'active'
         AND bm.role = ANY(allowed_roles)
     );
$$;

CREATE OR REPLACE FUNCTION public.actor_has_permission(
  target_business_id uuid,
  required_permission text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH active_member AS (
    SELECT bm.user_id, bm.role
    FROM public.business_memberships bm
    INNER JOIN public.businesses b ON b.id = bm.business_id
    WHERE bm.business_id = target_business_id
      AND bm.user_id = public.effective_actor_user_id()
      AND bm.status = 'active'
      AND b.status = 'active'
      AND target_business_id = public.current_business_id()
    LIMIT 1
  ),
  explicit_override AS (
    SELECT spo.effect, p.is_owner_ceiling
    FROM public.staff_permission_overrides spo
    INNER JOIN public.permissions p ON p.code = spo.permission_code
    INNER JOIN active_member am ON am.user_id = spo.user_id
    WHERE spo.business_id = target_business_id
      AND spo.permission_code = required_permission
    LIMIT 1
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM active_member) THEN false
    WHEN (SELECT role FROM active_member) = 'owner' THEN true
    WHEN (SELECT effect FROM explicit_override) = 'deny' THEN false
    WHEN (SELECT effect FROM explicit_override) = 'grant'
      AND COALESCE((SELECT is_owner_ceiling FROM explicit_override), true) = false THEN true
    ELSE EXISTS (
      SELECT 1
      FROM public.role_permissions rp
      INNER JOIN active_member am ON am.role = rp.role_code
      WHERE rp.permission_code = required_permission
    )
  END;
$$;

-- ============================================================================
-- 5. DATABASE-LEVEL PRIVILEGE ESCALATION PREVENTION TRIGGERS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.guard_staff_permission_override()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_target_role text;
  v_granter_role text;
  v_is_ceiling boolean;
BEGIN
  IF NEW.granted_by = NEW.user_id THEN
    RAISE EXCEPTION 'Staff members cannot modify their own permissions.'
      USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_granter_role
  FROM public.business_memberships
  WHERE business_id = NEW.business_id
    AND user_id = NEW.granted_by
    AND status = 'active'
  LIMIT 1;

  IF v_granter_role IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'Only an active business owner may grant or modify permission overrides.'
      USING ERRCODE = '42501';
  END IF;

  SELECT role INTO v_target_role
  FROM public.business_memberships
  WHERE business_id = NEW.business_id
    AND user_id = NEW.user_id
  LIMIT 1;

  IF v_target_role IS NULL OR v_target_role = 'owner' THEN
    RAISE EXCEPTION 'Permission overrides cannot target owner accounts or non-members.'
      USING ERRCODE = '42501';
  END IF;

  SELECT is_owner_ceiling INTO v_is_ceiling
  FROM public.permissions
  WHERE code = NEW.permission_code;

  IF NEW.effect = 'grant' AND COALESCE(v_is_ceiling, true) = true THEN
    RAISE EXCEPTION 'Owner-ceiling permission "%" cannot be granted via override.', NEW.permission_code
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_staff_permission_override ON public.staff_permission_overrides;
CREATE TRIGGER trg_guard_staff_permission_override
  BEFORE INSERT OR UPDATE ON public.staff_permission_overrides
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_staff_permission_override();

CREATE OR REPLACE FUNCTION public.guard_membership_privilege_escalation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- Prevent non-owner membership from being escalated to owner via UPDATE
  IF TG_OP = 'UPDATE' AND OLD.role <> 'owner' AND NEW.role = 'owner' THEN
    RAISE EXCEPTION 'Escalating an existing staff membership to owner is prohibited.'
      USING ERRCODE = '42501';
  END IF;

  -- Prevent owner membership from being demoted, suspended, or revoked
  IF TG_OP = 'UPDATE' AND OLD.role = 'owner' AND (NEW.role <> 'owner' OR NEW.status <> 'active') THEN
    RAISE EXCEPTION 'Business owner membership cannot be demoted, suspended, or revoked.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_membership_privilege_escalation ON public.business_memberships;
CREATE TRIGGER trg_guard_membership_privilege_escalation
  BEFORE UPDATE ON public.business_memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_membership_privilege_escalation();

-- ============================================================================
-- 6. ENABLE + FORCE RLS ON staff_permission_overrides
-- ============================================================================
ALTER TABLE public.staff_permission_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_permission_overrides FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS staff_permission_overrides_select_policy ON public.staff_permission_overrides;
CREATE POLICY staff_permission_overrides_select_policy
  ON public.staff_permission_overrides
  FOR SELECT
  USING (
    public.has_active_tenant_access(business_id)
    AND (
      user_id = public.effective_actor_user_id()
      OR public.has_business_role(business_id, ARRAY['owner', 'manager'])
    )
  );

DROP POLICY IF EXISTS staff_permission_overrides_mutate_policy ON public.staff_permission_overrides;
CREATE POLICY staff_permission_overrides_mutate_policy
  ON public.staff_permission_overrides
  FOR ALL
  USING (public.has_business_role(business_id, ARRAY['owner']))
  WITH CHECK (public.has_business_role(business_id, ARRAY['owner']));

COMMIT;
