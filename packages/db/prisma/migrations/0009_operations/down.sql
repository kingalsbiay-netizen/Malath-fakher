-- rollback 0009_operations
DROP TABLE IF EXISTS maintenance_tickets CASCADE;
DROP TABLE IF EXISTS housekeeping_tasks CASCADE;
DROP TYPE IF EXISTS maintenance_status;
DROP TYPE IF EXISTS priority_level;
DROP TYPE IF EXISTS housekeeping_status;
DROP TYPE IF EXISTS housekeeping_task_type;
