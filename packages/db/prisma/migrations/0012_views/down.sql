-- rollback 0012_views
DROP FUNCTION IF EXISTS refresh_dashboard_views();
DROP VIEW IF EXISTS v_dashboard_daily;
DROP MATERIALIZED VIEW IF EXISTS mv_branch_dashboard_daily;
DROP VIEW IF EXISTS v_reservation_timeline;
DROP VIEW IF EXISTS v_cashbox_balances;
DROP VIEW IF EXISTS v_reservation_financials;
DROP VIEW IF EXISTS v_in_house_guests;
DROP VIEW IF EXISTS v_today_departures;
DROP VIEW IF EXISTS v_today_arrivals;
DROP VIEW IF EXISTS v_unit_board;
