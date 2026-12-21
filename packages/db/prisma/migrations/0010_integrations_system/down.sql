-- rollback 0010_integrations_system
DROP FUNCTION IF EXISTS ensure_log_partitions(integer);
DROP TABLE IF EXISTS domain_events CASCADE;
DROP TABLE IF EXISTS attachments CASCADE;
DROP TABLE IF EXISTS webhooks CASCADE;
DROP TABLE IF EXISTS audit_logs CASCADE;
DROP TABLE IF EXISTS notifications CASCADE;
DROP TABLE IF EXISTS integration_logs CASCADE;
DROP TABLE IF EXISTS integrations CASCADE;
DROP FUNCTION IF EXISTS create_monthly_partitions(text, text, date, integer);
DROP TYPE IF EXISTS outbox_status;
DROP TYPE IF EXISTS notification_status;
DROP TYPE IF EXISTS log_status;
