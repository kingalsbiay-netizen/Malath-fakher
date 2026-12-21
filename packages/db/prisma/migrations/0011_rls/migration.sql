-- 0011_rls: تفعيل Row Level Security على كل الجداول التشغيلية + السياسات + الصلاحيات
-- الأدوار (تُنشأ في تهيئة العنقود): app_rw (التطبيق، بلا BYPASSRLS)، app_ro (قراءة)، migrator (المالك)، backup
-- السياسات تعتمد على: app.tenant_id، app.branch_ids، app.bypass_branch (تضبطها طبقة withTenantTx لكل معاملة)

-- ============================================================
-- 1) الصلاحيات الأساسية
-- ============================================================
GRANT USAGE ON SCHEMA public TO app_rw, app_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_rw;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO app_ro;

-- permissions: مرجع عام للقراءة فقط
REVOKE ALL ON TABLE permissions FROM app_rw, app_ro;
GRANT SELECT ON TABLE permissions TO app_rw, app_ro;

-- الجلسات: لا وصول لدور القراءة
REVOKE ALL ON TABLE sessions FROM app_ro;

-- الجداول الإضافية فقط (immutable/append-only)
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs, integration_logs, cash_box_transactions, credit_notes FROM app_rw;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs, integration_logs, cash_box_transactions FROM app_ro;
GRANT SELECT, INSERT ON TABLE audit_logs, integration_logs, cash_box_transactions, credit_notes TO app_rw;
GRANT SELECT ON TABLE audit_logs, integration_logs, cash_box_transactions, credit_notes TO app_ro;

-- أقسام الجداول المقسّمة (audit_logs_* / integration_logs_* / notifications_*):
-- RLS يُطبَّق على الجدول الأب فقط، لذا نسحب كل الصلاحيات المباشرة على الأقسام من أدوار التطبيق
-- (الوصول مسموح فقط عبر الجدول الأب حيث تُطبَّق السياسات)
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relispartition AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM app_rw, app_ro, PUBLIC', r.relname);
  END LOOP;
END $$;

-- دالة الترقيم: تُستدعى من التطبيق فقط (SECURITY DEFINER)
REVOKE ALL ON FUNCTION next_document_number(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION next_document_number(uuid, text, text) TO app_rw;

-- جدول سجل ترحيلات Prisma ليس جزءاً من تطبيق المستأجر — يُمنع وصول أدوار التطبيق إليه
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public._prisma_migrations FROM app_rw, app_ro, PUBLIC';
  END IF;
END $$;

-- ============================================================
-- 2) tenants: الصف = المستأجر الحالي
-- ============================================================
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenants_isolation ON tenants
  FOR ALL TO app_rw, app_ro
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());

-- ============================================================
-- 3) branches: نطاق الفرع على العمود id
-- ============================================================
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
CREATE POLICY branches_isolation ON branches
  FOR ALL TO app_rw, app_ro
  USING (tenant_id = app_current_tenant() AND (app_bypass_branch() OR app_has_branch(id)))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_bypass_branch() OR app_has_branch(id)));

-- ============================================================
-- 4) permissions: قراءة عامة فقط (لا سياسة كتابة → مرفوضة افتراضياً)
-- ============================================================
ALTER TABLE permissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY permissions_read ON permissions FOR SELECT TO app_rw, app_ro USING (true);

-- ============================================================
-- 5) جداول مستوى المستأجر فقط (tenant_id = app_current_tenant())
--    users/roles/... : مستوى المستأجر (بلا تقييد فرع) — التقييد عليها بصلاحيات (PermissionsGuard)
--    user_branch_roles: مستأجر فقط أيضاً (يُقرأ لبناء نطاق الفروع قبل معرفة الفروع نفسها)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'roles', 'role_permissions', 'sessions', 'amenities', 'guests', 'guest_identities',
    'companies', 'payment_methods', 'lookup_sources', 'lookup_purposes', 'message_templates', 'webhooks'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF t = 'sessions' THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I FOR ALL TO app_rw USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    ELSE
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I FOR ALL TO app_rw, app_ro USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- 6) جداول مستوى المستأجر + فرع إلزامي (branch_id NOT NULL)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'user_branch_roles',
    'buildings', 'floors', 'unit_types', 'units', 'unit_status_history', 'unit_amenities',
    'tax_profiles', 'rate_plans', 'seasons', 'promotions',
    'reservations', 'reservation_units', 'reservation_guests', 'stays', 'stay_extensions',
    'folios', 'folio_items', 'invoices', 'invoice_lines',
    'receipt_vouchers', 'payment_vouchers', 'order_vouchers', 'deposits', 'payments',
    'cash_boxes', 'shifts', 'shift_closings', 'expenses',
    'housekeeping_tasks', 'maintenance_tickets',
    'document_sequences'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF t = 'user_branch_roles' THEN
      -- يُقرأ في مرحلة بناء السياق (AuthGuard) قبل معرفة الفروع المسموحة:
      -- تصفية المستأجر فقط (لا فرع)، لأن فرع الإسناد نفسه هو ما نستخرج منه نطاق الفروع.
      -- (مقابل ذلك: جدول users/roles بلا تصفية فرع أصلاً — والتقييد على من يملك صلاحية الإدارة.)
      EXECUTE 'CREATE POLICY tenant_isolation ON user_branch_roles FOR ALL TO app_rw, app_ro '
              'USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())';
    ELSE
      EXECUTE format(
        'CREATE POLICY tenant_branch_isolation ON %I FOR ALL TO app_rw, app_ro '
        'USING (tenant_id = app_current_tenant() AND app_has_branch(branch_id)) '
        'WITH CHECK (tenant_id = app_current_tenant() AND app_has_branch(branch_id))', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- 7) جداول مستوى المستأجر + فرع اختياري (branch_id NULL = إعداد/سجل على مستوى المستأجر)
--    جدول settings: الفرع NULL مقروء للجميع، والكتابة عليه تتطلب bypass (إعدادات مركزية)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'api_keys', 'company_contracts', 'blacklist', 'integrations', 'notifications',
    'settings', 'attachments', 'domain_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_branch_isolation ON %I FOR ALL TO app_rw, app_ro '
      'USING (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id))) '
      'WITH CHECK (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))', t);
  END LOOP;
END $$;

-- ============================================================
-- 8) الجداول الإضافية فقط (SELECT + INSERT بلا UPDATE/DELETE)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_logs', 'integration_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY append_only_select ON %I FOR SELECT TO app_rw, app_ro '
      'USING (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))', t);
    EXECUTE format(
      'CREATE POLICY append_only_insert ON %I FOR INSERT TO app_rw '
      'WITH CHECK (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['cash_box_transactions', 'credit_notes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY append_only_select ON %I FOR SELECT TO app_rw, app_ro '
      'USING (tenant_id = app_current_tenant() AND app_has_branch(branch_id))', t);
    EXECUTE format(
      'CREATE POLICY append_only_insert ON %I FOR INSERT TO app_rw '
      'WITH CHECK (tenant_id = app_current_tenant() AND app_has_branch(branch_id))', t);
  END LOOP;
END $$;

-- ============================================================
-- 9) فحص سريع: يجب أن تكون كل الجداول في public (عدا _prisma_migrations) مفعّلة RLS
--    (اختبار آلي في tests/rls.test.ts يتحقق من ذلك)
-- ============================================================
