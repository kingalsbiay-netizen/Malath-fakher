-- 0014_units_pricing_phase3: متطلبات المرحلة 3 (الوحدات وأنواعها والأسعار + لوحة حالة الوحدات)
--
-- التبرير (فجوات مقابل المخطط المعتمد 0003/0004/0007):
--   1) rate_plans: لا يوجد عمود للسعر الأسبوعي (المطلوب: يومي/أسبوعي/شهري/سنوي) ولا سعر نهاية الأسبوع،
--      كما أن CHECK(base_price >= 0) يمنع خطة شهرية/سنوية بسعر 0.
--      → نستبدل القيد بـ (base_price >= 0 OR monthly_price >= 0 OR yearly_price >= 0) ونضيف weekly_price.
--   2) seasons: لا يوجد تسعير مختلف لأيام الأسبوع (نهاية الأسبوع) ولا ربط اختياري بنوع وحدة.
--      → نضيف adjustment_amount (مبلغ ثابت) + weekend_adjustment_* (تعديل يُطبَّق للخميس/الجمعة) + unit_type_id اختياري.
--   3) tax_profiles: لا يوجد "رسوم أخرى قابلة للضبط" (خدمة/بلدية/نظافة) مع طريقة احتساب ونسبة شاملة.
--      → نضيف extra_fee_* (اسم/نوع/قيمة/شامل الضريبة) + tax_included_in_price? موجود مسبقاً prices_include_vat.
--   4) unit_types: لا يوجد "عدد الأسرّة" ولا "الصور".
--      → نضيف beds (smallint) + images (jsonb مصفوفة URLs) + amenity_ids تكرار للسهولة (علاقة N×N عبر unit_types_amenities).
--   5) units: لا يوجد "حالة تنظيف" مستقلة عن الحالة التشغيلية (مطلوب: نظيفة/متسخة/قيد التنظيف/تم التفتيش)
--      ولا "علامات" (مقفلة/تحتاج صيانة) ولا "type" للتأثير على RLS.
--      → نضيف cleaning_status + cleaning_updated_at + flags (jsonb) + maintenance_flag boolean.
--   6) unit_status_history: كافٍ كما هو (from/to/changed_by/changed_at/reason) — لا تغيير.
--   7) صلاحيات جديدة: units.create/update/delete/bulk, unit_types.*, rates.view/manage, promotions.*, unit_status.change/history.view
--      المسجَّلة في seeders (ليست schema).
--   8) v_unit_board: يحتاج إرجاع cleaning_status/flags لتعتمد عليه الواجهة.
--      → نعيد إنشاء الـ view (مع الحفاظ على نفس الأعمدة السابقة) بجعل رؤوس العناوين (العناوين الحالية).
--   9) دالة إحصاء لوحة الوحدات (board_counts) لا داعي لها كـ view — تُحسب في الاستعلام.

-- ============================================================
-- 1) rate_plans: أسعار يومي/أسبوعي/شهري/سنوي + سعر نهاية الأسبوع
-- ============================================================
ALTER TABLE rate_plans
  ADD COLUMN IF NOT EXISTS weekly_price      numeric(14,2) CHECK (weekly_price IS NULL OR weekly_price >= 0),
  ADD COLUMN IF NOT EXISTS monthly_price     numeric(14,2) CHECK (monthly_price IS NULL OR monthly_price >= 0),
  ADD COLUMN IF NOT EXISTS yearly_price      numeric(14,2) CHECK (yearly_price IS NULL OR yearly_price >= 0),
  ADD COLUMN IF NOT EXISTS weekend_price     numeric(14,2) CHECK (weekend_price IS NULL OR weekend_price >= 0),
  ADD COLUMN IF NOT EXISTS weekend_days      smallint[] NOT NULL DEFAULT ARRAY[4, 5],
  ADD COLUMN IF NOT EXISTS company_id        uuid REFERENCES companies(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS company_contract_id uuid REFERENCES company_contracts(id) ON DELETE SET NULL;
ALTER TABLE rate_plans ALTER COLUMN base_price SET DEFAULT 0;
ALTER TABLE rate_plans DROP CONSTRAINT IF EXISTS rate_plans_base_price_check;
ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_price_any CHECK (
  base_price >= 0 OR (weekly_price IS NOT NULL AND weekly_price >= 0)
  OR (monthly_price IS NOT NULL AND monthly_price >= 0) OR (yearly_price IS NOT NULL AND yearly_price >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_plans_unit_type_code ON rate_plans (branch_id, unit_type_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_rate_plans_company ON rate_plans (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;

-- ============================================================
-- 2) seasons: تعديل مبلغ ثابت + نهاية الأسبوع + نوع وحدة اختياري (NULL = كل الأنواع)
-- ============================================================
ALTER TABLE seasons
  ADD COLUMN IF NOT EXISTS adjustment_amount_type boolean NOT NULL DEFAULT false;
ALTER TABLE seasons
  ADD COLUMN IF NOT EXISTS weekend_adjustment_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (weekend_adjustment_value >= 0),
  ADD COLUMN IF NOT EXISTS weekend_days smallint[] NOT NULL DEFAULT ARRAY[4, 5],
  ADD COLUMN IF NOT EXISTS unit_type_id uuid REFERENCES unit_types(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS ix_seasons_unit_type ON seasons (unit_type_id) WHERE unit_type_id IS NOT NULL;
COMMENT ON COLUMN seasons.adjustment_amount_type IS 'false = adjustment_value نسبة %، true = adjustment_value مبلغ ثابت';
COMMENT ON COLUMN seasons.weekend_days IS 'أيام نهاية الأسبوع بتسمية ISO (1=الاثنين … 7=الأحد) — افتراضياً الخميس والجمعة (4,5)';

-- ============================================================
-- 3) tax_profiles: رسوم أخرى قابلة للضبط (خدمة/بلدية/نظافة) + طريقة الاحتساب
-- ============================================================
ALTER TABLE tax_profiles
  ADD COLUMN IF NOT EXISTS extra_fee_name     text,
  ADD COLUMN IF NOT EXISTS extra_fee_type     text NOT NULL DEFAULT 'none' CHECK (extra_fee_type IN ('none', 'percent', 'per_night')),
  ADD COLUMN IF NOT EXISTS extra_fee_value    numeric(14,2) NOT NULL DEFAULT 0 CHECK (extra_fee_value >= 0),
  ADD COLUMN IF NOT EXISTS extra_fee_taxable  boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS extra_fee_min_nights smallint NOT NULL DEFAULT 1 CHECK (extra_fee_min_nights >= 0);
COMMENT ON COLUMN tax_profiles.extra_fee_type IS 'none = بلا رسوم، percent = نسبة من الإيجار، per_night = مبلغ لكل ليلة';
COMMENT ON COLUMN tax_profiles.extra_fee_taxable IS 'true = تُضاف الرسوم إلى الوعاء الضريبي (تُطبَّق عليها الضريبة)';
COMMENT ON COLUMN tax_profiles.extra_fee_min_nights IS 'رسوم الليالي تُحتسب إذا كانت مدة الإقامة ≥ هذا الحد الأدنى (0 = دائماً)';

-- ============================================================
-- 4) unit_types: عدد الأسرّة + الصور + مرافق على مستوى النوع (many-to-many)
-- ============================================================
ALTER TABLE unit_types
  ADD COLUMN IF NOT EXISTS beds        smallint NOT NULL DEFAULT 1 CHECK (beds >= 0),
  ADD COLUMN IF NOT EXISTS images      jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS sort_order  smallint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS unit_type_amenities (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  unit_type_id   uuid NOT NULL REFERENCES unit_types(id) ON DELETE CASCADE,
  amenity_id     uuid NOT NULL REFERENCES amenities(id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_type_amenities ON unit_type_amenities (unit_type_id, amenity_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_unit_type_amenities_tenant_branch ON unit_type_amenities (tenant_id, branch_id);
DROP TRIGGER IF EXISTS trg_unit_type_amenities_audit ON unit_type_amenities;
CREATE TRIGGER trg_unit_type_amenities_audit BEFORE UPDATE ON unit_type_amenities FOR EACH ROW EXECUTE FUNCTION set_row_audit();

-- ============================================================
-- 5) units: حالة التنظيف المستقلة + العلامات/الأيقونات
-- ============================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cleaning_status') THEN
    CREATE TYPE cleaning_status AS ENUM ('clean', 'dirty', 'cleaning', 'inspected');
  END IF;
END $$;
ALTER TABLE units
  ADD COLUMN IF NOT EXISTS cleaning_status      cleaning_status NOT NULL DEFAULT 'clean',
  ADD COLUMN IF NOT EXISTS cleaning_updated_at  timestamptz,
  ADD COLUMN IF NOT EXISTS flags                jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS needs_maintenance    boolean NOT NULL DEFAULT false;
-- تهيئة الحالة من الحالة التشغيلية الحالية (vacant_dirty → dirty، وإلا clean)
UPDATE units SET cleaning_status = 'dirty' WHERE status = 'vacant_dirty' AND cleaning_status = 'clean';
CREATE INDEX IF NOT EXISTS ix_units_cleaning ON units (tenant_id, branch_id, cleaning_status) WHERE deleted_at IS NULL;
COMMENT ON COLUMN units.cleaning_status IS 'حالة التنظيف المستقلة (نظيفة/متسخة/قيد التنظيف/تم التفتيش)';
COMMENT ON COLUMN units.flags IS 'علامات/أيقونات: {"locked":true, "needsMaintenance":true, "vip":true, ...}';

-- ============================================================
-- 6) v_unit_board: إضافة cleaning_status/flags/is_active للمستهلك الأمامي
-- ============================================================
DROP VIEW IF EXISTS v_unit_board;
CREATE VIEW v_unit_board WITH (security_invoker = true) AS
SELECT
  u.id AS unit_id, u.tenant_id, u.branch_id, u.code AS unit_code, u.name AS unit_name,
  u.unit_type_id, ut.name_ar AS unit_type_name, ut.code AS unit_type_code,
  u.building_id, b.name_ar AS building_name,
  u.floor_id, f.floor_number,
  u.status AS housekeeping_status, u.cleaning_status, u.is_active, u.flags,
  CASE
    WHEN u.status IN ('out_of_order', 'maintenance') THEN u.status::text
    WHEN s.id IS NOT NULL THEN 'occupied'
    WHEN EXISTS (
      SELECT 1 FROM reservation_units ru
      WHERE ru.unit_id = u.id AND ru.deleted_at IS NULL AND ru.status = 'reserved'
        AND ru.check_in < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh'
        AND ru.check_out > date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
    ) THEN 'awaiting_checkin'
    WHEN u.status = 'vacant_dirty' THEN 'vacant_dirty'
    ELSE 'vacant_clean'
  END AS board_status,
  s.id AS current_stay_id,
  s.reservation_id AS current_reservation_id,
  s.guest_id AS current_guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS current_guest_name,
  s.actual_check_in,
  s.expected_check_out
FROM units u
JOIN unit_types ut ON ut.id = u.unit_type_id
JOIN buildings b ON b.id = u.building_id
JOIN floors f ON f.id = u.floor_id
LEFT JOIN LATERAL (
  SELECT st.id, st.reservation_id, st.guest_id, st.actual_check_in, st.expected_check_out
  FROM stays st
  WHERE st.unit_id = u.id AND st.status = 'in_house' AND st.deleted_at IS NULL
  ORDER BY st.actual_check_in DESC
  LIMIT 1
) s ON true
LEFT JOIN guests g ON g.id = s.guest_id
WHERE u.deleted_at IS NULL;

-- ============================================================
-- 7) RLS للجدول الجديد unit_type_amenities (إلزامي الفرع)
-- ============================================================
ALTER TABLE unit_type_amenities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_branch_isolation ON unit_type_amenities;
CREATE POLICY tenant_branch_isolation ON unit_type_amenities FOR ALL TO app_rw, app_ro
  USING (tenant_id = app_current_tenant() AND app_has_branch(branch_id))
  WITH CHECK (tenant_id = app_current_tenant() AND app_has_branch(branch_id));

-- ============================================================
-- 8) الصلاحيات للجدول والـ View الجديدين (0014 بعد 0011/0012)
-- ============================================================
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE unit_type_amenities TO app_rw;
GRANT SELECT ON TABLE unit_type_amenities TO app_ro;
GRANT SELECT ON v_unit_board TO app_rw, app_ro;
