-- 0016_phase4_frontdesk_crm_billing: متطلبات المرحلة 4 (الحجز، العملاء CRM، خدمة الغرف والصيانة، المالية)
--
-- الفجوات مقابل المخطط 0005–0012:
--   1) الموردون (suppliers): غير موجودين أصلاً — جدول مستوى المستأجر + متعاقدون مع الشركات (اختياري).
--   2) إعدادات إصدار الفاتورة: اسم البائع/الرقم الضريبي/العنوان تُقرأ من إعدادات org.invoice_* (tenant-level)
--      مع سقوط إلى branches.* — نزرع القيم الافتراضية هنا لتكون الفواتير الجديدة متوافقة مع ZATCA.
--   3) إعدادات العملاء والفروع: إعادة ترقيم مسموح بها — لا تغيير.
--   4) صلاحيات/RLS/أدوار app_rw/app_ro للجدول الجديد + إعدادات.
--   5) عمود maintenance_tickets.out_of_order_auto: لا حاجة — القيمة out_of_order الحالية كافية (نُسجّل الحالة السابقة
--      في سجل الحالة unit_status_history عند الإيقاف التلقائي ونستعيد الشاغرة عند الإغلاق).
--   6) cash_boxes.opening_balance/current_balance/uq_shifts_open_per_cashbox جاهزة لإقفال الوردية.
--   7) فهارس مساعدة لاستعلامات المرحلة 4: بحث العملاء ببطاقة وصول + فهارس الحجوزات بحسب التاريخ والفرع.

-- ============================================================
-- 1) الموردون (suppliers) — مستوى المستأجر (مشتركون بين الفروع)
-- ============================================================
CREATE TABLE IF NOT EXISTS suppliers (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code          text NOT NULL,
  name_ar       text NOT NULL,
  name_en       text,
  category      text,
  contact_person text,
  phone         text,
  email         citext,
  address       text,
  vat_number    text CHECK (vat_number IS NULL OR vat_number ~ '^[0-9]{15}$'),
  cr_number     text,
  payment_terms_days smallint NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'blocked')),
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz,
  version       integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_tenant_code ON suppliers (tenant_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_suppliers_name_trgm ON suppliers USING gin (name_ar gin_trgm_ops);
CREATE INDEX IF NOT EXISTS ix_suppliers_tenant ON suppliers (tenant_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE suppliers IS 'الموردون: قائمة موحّدة بين الفروع (مستلزمات الضيافة، النظافة، الصيانة، ...)';

-- ============================================================
-- 2) إعدادات منشأة الفاتورة (ZATCA) على مستوى المستأجر — مع سقوط للفروع
-- ============================================================
INSERT INTO settings (tenant_id, branch_id, key, value, description)
SELECT t.id, NULL, 'org.invoice_seller_name', to_jsonb(t.name_ar), 'اسم البائع في الفاتورة الضريبية'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.branch_id IS NULL AND s.key = 'org.invoice_seller_name' AND s.deleted_at IS NULL);

INSERT INTO settings (tenant_id, branch_id, key, value, description)
SELECT t.id, NULL, 'org.invoice_vat_number', to_jsonb(COALESCE(t.vat_number, '300000000000003')), 'الرقم الضريبي للمنشأة (ZATCA)'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.branch_id IS NULL AND s.key = 'org.invoice_vat_number' AND s.deleted_at IS NULL);

INSERT INTO settings (tenant_id, branch_id, key, value, description)
SELECT t.id, NULL, 'org.invoice_seller_address', to_jsonb(COALESCE((SELECT b.address FROM branches b WHERE b.tenant_id = t.id AND b.deleted_at IS NULL ORDER BY b.is_default DESC, b.code LIMIT 1), 'الرياض — المملكة العربية السعودية')), 'عنوان البائع في الفاتورة الضريبية'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.branch_id IS NULL AND s.key = 'org.invoice_seller_address' AND s.deleted_at IS NULL);

-- ============================================================
-- 2.5) العملاء: ربط العميل بشركة متعاقدة (اختياري) + ملاحظات العملاء (ملف موحّد)
-- ============================================================
ALTER TABLE guests
  ADD COLUMN IF NOT EXISTS company_id uuid REFERENCES companies(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_guests_company ON guests (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS guest_notes (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id   uuid REFERENCES branches(id) ON DELETE RESTRICT,
  guest_id    uuid NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  note        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  deleted_at  timestamptz,
  version     integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS ix_guest_notes_guest ON guest_notes (guest_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_guest_notes_tenant ON guest_notes (tenant_id, guest_id) WHERE deleted_at IS NULL;
ALTER TABLE guest_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_branch_isolation ON guest_notes;
CREATE POLICY tenant_branch_isolation ON guest_notes FOR ALL TO app_rw, app_ro
  USING (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))
  WITH CHECK (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE guest_notes TO app_rw;
GRANT SELECT ON TABLE guest_notes TO app_ro;
DROP TRIGGER IF EXISTS trg_guest_notes_audit ON guest_notes;
CREATE TRIGGER trg_guest_notes_audit BEFORE UPDATE ON guest_notes FOR EACH ROW EXECUTE FUNCTION set_row_audit();
COMMENT ON TABLE guest_notes IS 'ملاحظات العملاء في الملف الموحّد (مشتركة بين الفروع)';

-- ============================================================
-- 3) فهارس مساعدة
-- ============================================================
-- بحث بطاقة الوصول (صورة/لوحة سيارة/هاتف) — فهرس trgm على لوحة السيارة والدولة/المدينة موجودة في 0006
CREATE INDEX IF NOT EXISTS ix_guests_tenant_class ON guests (tenant_id, guest_class) WHERE deleted_at IS NULL;
-- الحجوزات: البحث برقم الحجز الخارجي والالتزام عند إعادة التسكين
CREATE INDEX IF NOT EXISTS ix_reservations_tenant_branch_created ON reservations (tenant_id, branch_id, created_at DESC) WHERE deleted_at IS NULL;
-- مهام التدبير المنزلي: التاريخ
CREATE INDEX IF NOT EXISTS ix_housekeeping_due ON housekeeping_tasks (tenant_id, branch_id, due_at) WHERE deleted_at IS NULL;

-- ============================================================
-- 4) RLS + الصلاحيات
-- ============================================================
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON suppliers;
CREATE POLICY tenant_isolation ON suppliers FOR ALL TO app_rw, app_ro
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE suppliers TO app_rw;
GRANT SELECT ON TABLE suppliers TO app_ro;

-- إعدادات مستوى المستأجر: القراءة للجميع، والكتابة تتطلب bypass_branch (مُطبّق في 0011) — لا تغيير.

-- ============================================================
-- 5) Triggers التدقيق
-- ============================================================
DROP TRIGGER IF EXISTS trg_suppliers_audit ON suppliers;
CREATE TRIGGER trg_suppliers_audit BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION set_row_audit();
