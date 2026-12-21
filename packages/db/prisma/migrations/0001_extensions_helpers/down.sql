-- rollback 0001_extensions_helpers
DROP FUNCTION IF EXISTS prevent_mutation() CASCADE;
DROP FUNCTION IF EXISTS set_row_audit() CASCADE;
DROP FUNCTION IF EXISTS app_has_branch(uuid) CASCADE;
DROP FUNCTION IF EXISTS app_bypass_branch() CASCADE;
DROP FUNCTION IF EXISTS app_current_user() CASCADE;
DROP FUNCTION IF EXISTS app_current_tenant() CASCADE;
DROP FUNCTION IF EXISTS uuid_generate_v7() CASCADE;
