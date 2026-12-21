-- rollback 0014_units_pricing_phase3
DROP POLICY IF EXISTS tenant_branch_isolation ON unit_type_amenities;
DROP TABLE IF EXISTS unit_type_amenities;

DROP VIEW IF EXISTS v_unit_board;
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
GRANT SELECT ON v_unit_board TO app_rw, app_ro;

ALTER TABLE units
  DROP COLUMN IF EXISTS needs_maintenance,
  DROP COLUMN IF EXISTS flags,
  DROP COLUMN IF EXISTS cleaning_updated_at,
  DROP COLUMN IF EXISTS cleaning_status;
DROP INDEX IF EXISTS ix_units_cleaning;
DROP TYPE IF EXISTS cleaning_status;

ALTER TABLE unit_types
  DROP COLUMN IF EXISTS sort_order,
  DROP COLUMN IF EXISTS images,
  DROP COLUMN IF EXISTS beds;

ALTER TABLE tax_profiles
  DROP COLUMN IF EXISTS extra_fee_min_nights,
  DROP COLUMN IF EXISTS extra_fee_taxable,
  DROP COLUMN IF EXISTS extra_fee_value,
  DROP COLUMN IF EXISTS extra_fee_type,
  DROP COLUMN IF EXISTS extra_fee_name;

ALTER TABLE seasons
  DROP COLUMN IF EXISTS unit_type_id,
  DROP COLUMN IF EXISTS weekend_days,
  DROP COLUMN IF EXISTS weekend_adjustment_value,
  DROP COLUMN IF EXISTS adjustment_amount_type;
DROP INDEX IF EXISTS ix_seasons_unit_type;

DROP INDEX IF EXISTS ix_rate_plans_company;
DROP INDEX IF EXISTS uq_rate_plans_unit_type_code;
ALTER TABLE rate_plans
  DROP CONSTRAINT IF EXISTS rate_plans_price_any,
  DROP COLUMN IF EXISTS company_contract_id,
  DROP COLUMN IF EXISTS company_id,
  DROP COLUMN IF EXISTS weekend_days,
  DROP COLUMN IF EXISTS weekend_price,
  DROP COLUMN IF EXISTS yearly_price,
  DROP COLUMN IF EXISTS monthly_price,
  DROP COLUMN IF EXISTS weekly_price;
ALTER TABLE rate_plans ALTER COLUMN base_price SET NOT NULL;
ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_base_price_check CHECK (base_price >= 0);
