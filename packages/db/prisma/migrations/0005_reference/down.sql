-- rollback 0005_reference
DROP FUNCTION IF EXISTS next_document_number(uuid, text, text);
DROP TABLE IF EXISTS document_sequences CASCADE;
DROP TABLE IF EXISTS settings CASCADE;
DROP TABLE IF EXISTS message_templates CASCADE;
DROP TABLE IF EXISTS payment_methods CASCADE;
DROP TABLE IF EXISTS lookup_purposes CASCADE;
DROP TABLE IF EXISTS lookup_sources CASCADE;
