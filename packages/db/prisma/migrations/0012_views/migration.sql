-- 0012_views: Views و Materialized Views للوحة المعلومات والتقارير الأساسية
-- كل الـ Views بـ security_invoker = true لاحترام RLS على الجداول الأساسية.
-- الـ MV لا يدعم RLS، لذا لا تُمنح صلاحية مباشرة لأدوار التطبيق؛ القراءة عبر v_dashboard_daily المُفلترة.

-- ============================================================
-- 1) لوحة الوحدات (حالة مشتقة للعرض)
-- ============================================================
CREATE VIEW v_unit_board WITH (security_invoker = true) AS
SELECT
  u.id AS unit_id, u.tenant_id, u.branch_id, u.code AS unit_code, u.name AS unit_name,
  u.unit_type_id, ut.name_ar AS unit_type_name,
  u.building_id, b.name_ar AS building_name,
  u.floor_id, f.floor_number,
  u.status AS housekeeping_status, u.is_active,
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
COMMENT ON VIEW v_unit_board IS 'لوحة الوحدات: board_status مشتقة (occupied/awaiting_checkin/vacant_dirty/vacant_clean/out_of_order/maintenance)';

-- ============================================================
-- 2) وصول اليوم
-- ============================================================
CREATE VIEW v_today_arrivals WITH (security_invoker = true) AS
SELECT
  r.id AS reservation_id, r.tenant_id, r.branch_id, r.reservation_number, r.status,
  r.check_in, r.check_out, r.adults, r.children, r.rental_mode,
  r.total_amount, r.paid_amount, r.balance,
  ru.id AS reservation_unit_id, ru.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  r.guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  r.company_id, co.name_ar AS company_name,
  s.id AS stay_id
FROM reservations r
JOIN reservation_units ru ON ru.reservation_id = r.id AND ru.deleted_at IS NULL AND ru.status IN ('reserved', 'checked_in')
LEFT JOIN units u ON u.id = ru.unit_id
LEFT JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = r.guest_id
LEFT JOIN companies co ON co.id = r.company_id
LEFT JOIN stays s ON s.reservation_unit_id = ru.id AND s.status = 'in_house' AND s.deleted_at IS NULL
WHERE r.deleted_at IS NULL
  AND r.status IN ('tentative', 'confirmed')
  AND ru.check_in >= date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
  AND ru.check_in < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh';
COMMENT ON VIEW v_today_arrivals IS 'حجوزات الوصول المتوقعة اليوم (توقيت الرياض) — تبويب الوصول في لوحة المعلومات';

-- ============================================================
-- 3) مغادرة اليوم
-- ============================================================
CREATE VIEW v_today_departures WITH (security_invoker = true) AS
SELECT
  s.id AS stay_id, s.tenant_id, s.branch_id, s.reservation_id, r.reservation_number,
  s.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  s.guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  s.actual_check_in, s.expected_check_out,
  CASE WHEN s.expected_check_out < now() THEN true ELSE false END AS is_overdue
FROM stays s
JOIN reservations r ON r.id = s.reservation_id
JOIN units u ON u.id = s.unit_id
JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = s.guest_id
WHERE s.deleted_at IS NULL
  AND s.status = 'in_house'
  AND s.expected_check_out >= date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
  AND s.expected_check_out < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh';
COMMENT ON VIEW v_today_departures IS 'المغادرون المتوقعون اليوم — is_overdue = تجاوز وقت المغادرة (متأخر عن الخروج)';

-- ============================================================
-- 4) النزلاء المقيمون حالياً
-- ============================================================
CREATE VIEW v_in_house_guests WITH (security_invoker = true) AS
SELECT
  s.id AS stay_id, s.tenant_id, s.branch_id, s.reservation_id, r.reservation_number,
  s.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  s.guest_id, g.phone, g.guest_type,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  s.actual_check_in, s.expected_check_out, s.adults, s.children
FROM stays s
JOIN reservations r ON r.id = s.reservation_id
JOIN units u ON u.id = s.unit_id
JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = s.guest_id
WHERE s.deleted_at IS NULL AND s.status = 'in_house';
COMMENT ON VIEW v_in_house_guests IS 'النزلاء المقيمون حالياً (الإقامات النشطة)';

-- ============================================================
-- 5) الملخص المالي للحجوزات
-- ============================================================
CREATE VIEW v_reservation_financials WITH (security_invoker = true) AS
SELECT
  r.id AS reservation_id, r.tenant_id, r.branch_id, r.reservation_number, r.status, r.currency,
  r.total_amount, r.paid_amount AS recorded_paid_amount, r.balance AS recorded_balance,
  COALESCE(fi.charges, 0) AS folio_charges,
  COALESCE(fi.tax, 0) AS folio_tax,
  COALESCE(p.receipts, 0) AS receipts_total,
  COALESCE(d.held, 0) AS deposits_held,
  COALESCE(fi.charges, 0) + COALESCE(fi.tax, 0) - COALESCE(p.receipts, 0) AS computed_balance
FROM reservations r
LEFT JOIN (
  SELECT f.reservation_id,
         SUM(x.line_total) FILTER (WHERE x.item_type NOT IN ('tax', 'discount') AND NOT x.is_voided) AS charges,
         SUM(x.tax_amount) FILTER (WHERE x.item_type NOT IN ('tax', 'discount') AND NOT x.is_voided) AS tax
  FROM folios f
  JOIN folio_items x ON x.folio_id = f.id AND x.deleted_at IS NULL
  WHERE f.deleted_at IS NULL AND f.reservation_id IS NOT NULL
  GROUP BY f.reservation_id
) fi ON fi.reservation_id = r.id
LEFT JOIN (
  SELECT p.reservation_id, SUM(p.amount) AS receipts
  FROM payments p
  WHERE p.deleted_at IS NULL AND p.status = 'completed' AND p.direction = 'receipt' AND p.reservation_id IS NOT NULL
  GROUP BY p.reservation_id
) p ON p.reservation_id = r.id
LEFT JOIN (
  SELECT d.reservation_id, SUM(d.amount - d.applied_amount - d.refunded_amount) AS held
  FROM deposits d
  WHERE d.deleted_at IS NULL AND d.status IN ('held', 'partially_applied')
  GROUP BY d.reservation_id
) d ON d.reservation_id = r.id
WHERE r.deleted_at IS NULL;
COMMENT ON VIEW v_reservation_financials IS 'أرصدة الحجوزات: folio_charges + folio_tax - receipts_total = computed_balance (مدين موجب/دائن سالب)';

-- ============================================================
-- 6) أرصدة الصناديق
-- ============================================================
CREATE VIEW v_cashbox_balances WITH (security_invoker = true) AS
SELECT
  cb.id AS cash_box_id, cb.tenant_id, cb.branch_id, cb.code, cb.name_ar, cb.opening_balance,
  cb.current_balance AS recorded_balance, cb.is_active,
  COALESCE(t.cash_in, 0) AS total_in,
  COALESCE(t.cash_out, 0) AS total_out,
  cb.opening_balance + COALESCE(t.cash_in, 0) - COALESCE(t.cash_out, 0) AS computed_balance
FROM cash_boxes cb
LEFT JOIN (
  SELECT cash_box_id,
         SUM(amount) FILTER (WHERE direction = 'in') AS cash_in,
         SUM(amount) FILTER (WHERE direction = 'out') AS cash_out
  FROM cash_box_transactions
  GROUP BY cash_box_id
) t ON t.cash_box_id = cb.id
WHERE cb.deleted_at IS NULL;
COMMENT ON VIEW v_cashbox_balances IS 'رصيد الصندوق: المبدئي + الوارد - الصادر (من دفتر الحركات)';

-- ============================================================
-- 7) Timeline الحجوزات (وحدات الحجز)
-- ============================================================
CREATE VIEW v_reservation_timeline WITH (security_invoker = true) AS
SELECT
  ru.id AS reservation_unit_id, ru.tenant_id, ru.branch_id, ru.reservation_id, r.reservation_number,
  r.status AS reservation_status, ru.status AS unit_status,
  ru.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  ru.check_in, ru.check_out, ru.rate, ru.rental_mode,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  r.balance, r.currency
FROM reservation_units ru
JOIN reservations r ON r.id = ru.reservation_id
JOIN units u ON u.id = ru.unit_id
JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = coalesce(ru.guest_id, r.guest_id)
WHERE ru.deleted_at IS NULL AND r.deleted_at IS NULL;
COMMENT ON VIEW v_reservation_timeline IS 'Timeline/Gantt: كل وحدة حجز مع فترة الحجز وحالة الوحدة والحجز';

-- ============================================================
-- 8) Materialized View: لوحة المعلومات اليومية لكل فرع
-- ============================================================
CREATE MATERIALIZED VIEW mv_branch_dashboard_daily AS
WITH today AS (
  SELECT
    (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh'))::date AS d,
    date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh' AS day_start,
    (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh' AS day_end
),
units AS (
  SELECT tenant_id, branch_id,
         COUNT(*) FILTER (WHERE is_active) AS total_units,
         COUNT(*) FILTER (WHERE is_active AND status = 'occupied') AS occupied_units,
         COUNT(*) FILTER (WHERE is_active AND status IN ('vacant_clean', 'vacant_dirty')) AS vacant_units,
         COUNT(*) FILTER (WHERE is_active AND status IN ('out_of_order', 'maintenance')) AS out_of_order_units
  FROM units WHERE deleted_at IS NULL GROUP BY tenant_id, branch_id
),
rev AS (
  SELECT fi.tenant_id, fi.branch_id,
         COALESCE(SUM(fi.line_total) FILTER (WHERE fi.item_type NOT IN ('tax', 'discount') AND NOT fi.is_voided), 0) AS revenue_today,
         COALESCE(SUM(fi.line_total) FILTER (WHERE fi.item_type = 'room_charge' AND NOT fi.is_voided), 0) AS room_revenue_today,
         COALESCE(SUM(fi.tax_amount) FILTER (WHERE NOT fi.is_voided), 0) AS tax_today
  FROM folio_items fi, today
  WHERE fi.deleted_at IS NULL AND fi.posted_at >= today.day_start AND fi.posted_at < today.day_end
  GROUP BY fi.tenant_id, fi.branch_id
),
pay AS (
  SELECT p.tenant_id, p.branch_id,
         COALESCE(SUM(p.amount) FILTER (WHERE p.direction IN ('receipt', 'deposit_receipt')), 0) AS collections_today,
         COALESCE(SUM(p.amount) FILTER (WHERE p.direction IN ('payment', 'deposit_refund', 'refund')), 0) AS payouts_today
  FROM payments p, today
  WHERE p.deleted_at IS NULL AND p.status = 'completed' AND p.paid_at >= today.day_start AND p.paid_at < today.day_end
  GROUP BY p.tenant_id, p.branch_id
),
arr AS (
  SELECT ru.tenant_id, ru.branch_id, COUNT(*) AS arrivals_today
  FROM reservation_units ru, today
  WHERE ru.deleted_at IS NULL AND ru.status = 'reserved'
    AND ru.check_in >= today.day_start AND ru.check_in < today.day_end
  GROUP BY ru.tenant_id, ru.branch_id
),
dep AS (
  SELECT s.tenant_id, s.branch_id, COUNT(*) AS departures_today
  FROM stays s, today
  WHERE s.deleted_at IS NULL AND s.status = 'in_house'
    AND s.expected_check_out >= today.day_start AND s.expected_check_out < today.day_end
  GROUP BY s.tenant_id, s.branch_id
)
SELECT
  b.tenant_id, b.id AS branch_id, today.d AS metric_date,
  COALESCE(u.total_units, 0) AS total_units,
  COALESCE(u.occupied_units, 0) AS occupied_units,
  COALESCE(u.vacant_units, 0) AS vacant_units,
  COALESCE(u.out_of_order_units, 0) AS out_of_order_units,
  CASE WHEN COALESCE(u.total_units, 0) > 0 THEN ROUND(u.occupied_units::numeric / u.total_units * 100, 2) ELSE 0 END AS occupancy_rate,
  COALESCE(rev.revenue_today, 0) AS revenue_today,
  COALESCE(rev.room_revenue_today, 0) AS room_revenue_today,
  COALESCE(rev.tax_today, 0) AS tax_today,
  COALESCE(pay.collections_today, 0) AS collections_today,
  COALESCE(pay.payouts_today, 0) AS payouts_today,
  CASE WHEN COALESCE(u.occupied_units, 0) > 0 THEN ROUND(COALESCE(rev.room_revenue_today, 0) / u.occupied_units, 2) ELSE 0 END AS adr,
  CASE WHEN COALESCE(u.total_units, 0) > 0 THEN ROUND(COALESCE(rev.room_revenue_today, 0) / u.total_units, 2) ELSE 0 END AS revpar,
  COALESCE(arr.arrivals_today, 0) AS arrivals_today,
  COALESCE(dep.departures_today, 0) AS departures_today
FROM branches b
CROSS JOIN today
LEFT JOIN units u ON u.branch_id = b.id AND u.tenant_id = b.tenant_id
LEFT JOIN rev ON rev.branch_id = b.id AND rev.tenant_id = b.tenant_id
LEFT JOIN pay ON pay.branch_id = b.id AND pay.tenant_id = b.tenant_id
LEFT JOIN arr ON arr.branch_id = b.id AND arr.tenant_id = b.tenant_id
LEFT JOIN dep ON dep.branch_id = b.id AND dep.tenant_id = b.tenant_id
WHERE b.deleted_at IS NULL;

CREATE UNIQUE INDEX uq_mv_branch_dashboard_daily ON mv_branch_dashboard_daily (tenant_id, branch_id, metric_date);
COMMENT ON MATERIALIZED VIEW mv_branch_dashboard_daily IS 'لقطة يومية: إشغال، إيراد، مقبوضات/مدفوعات، ADR، RevPAR، وصول/مغادرة — تُحدَّث عبر refresh_dashboard_views()';

-- واجهة آمنة للـ MV تحترم عزل المستأجر/الفرع (الـ MV نفسه بلا RLS ولا صلاحيات مباشرة لأدوار التطبيق).
-- ملاحظة: security_invoker = false مقصودة هنا لأن المستدعي لا يملك صلاحية على الـ MV؛
-- العزل مضمون بشرط WHERE أدناه (tenant + الفروع المسموحة من متغيرات الجلسة).
CREATE VIEW v_dashboard_daily WITH (security_invoker = false) AS
SELECT m.*
FROM mv_branch_dashboard_daily m
WHERE m.tenant_id = app_current_tenant()
  AND (app_bypass_branch() OR app_has_branch(m.branch_id));
COMMENT ON VIEW v_dashboard_daily IS 'لوحة المعلومات اليومية لكل فرع — مفلترة بالمستأجر والفروع المسموحة';

CREATE OR REPLACE FUNCTION refresh_dashboard_views() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- REFRESH ... CONCURRENTLY غير مسموح داخل دالة/معاملة؛ نستخدم REFRESH العادي (قفل قصير على MV صغير)
  REFRESH MATERIALIZED VIEW mv_branch_dashboard_daily;
END;
$$;
COMMENT ON FUNCTION refresh_dashboard_views() IS 'تحديث Materialized View للوحة المعلومات (يُستدعى من عامل دوري أو بعد أحداث مالية/تشغيلية)';

-- ============================================================
-- الصلاحيات
-- ============================================================
GRANT SELECT ON v_unit_board, v_today_arrivals, v_today_departures, v_in_house_guests,
  v_reservation_financials, v_cashbox_balances, v_reservation_timeline, v_dashboard_daily
  TO app_rw, app_ro;
REVOKE ALL ON mv_branch_dashboard_daily FROM app_rw, app_ro, PUBLIC;
REVOKE ALL ON FUNCTION refresh_dashboard_views() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION refresh_dashboard_views() TO app_rw;
