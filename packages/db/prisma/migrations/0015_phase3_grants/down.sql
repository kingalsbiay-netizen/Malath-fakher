-- rollback 0015_phase3_grants
REVOKE SELECT ON v_unit_board FROM app_rw, app_ro;
REVOKE SELECT ON TABLE unit_type_amenities FROM app_ro;
REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE unit_type_amenities FROM app_rw;
