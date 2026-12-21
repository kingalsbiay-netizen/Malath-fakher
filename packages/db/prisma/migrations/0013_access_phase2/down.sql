DROP INDEX IF EXISTS ix_users_locked;
DROP INDEX IF EXISTS ix_sessions_expires;
DROP INDEX IF EXISTS ix_sessions_user_active;
ALTER TABLE sessions DROP COLUMN IF EXISTS revoked_reason, DROP COLUMN IF EXISTS revoked_by, DROP COLUMN IF EXISTS stage;
