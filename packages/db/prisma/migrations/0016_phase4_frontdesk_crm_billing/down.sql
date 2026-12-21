-- rollback 0016_phase4_frontdesk_crm_billing
DROP TRIGGER IF EXISTS trg_guest_notes_audit ON guest_notes;
DROP POLICY IF EXISTS tenant_branch_isolation ON guest_notes;
DROP TABLE IF EXISTS guest_notes;
DROP INDEX IF EXISTS ix_guests_company;
ALTER TABLE guests DROP COLUMN IF EXISTS company_id;

DROP TRIGGER IF EXISTS trg_suppliers_audit ON suppliers;
DROP POLICY IF EXISTS tenant_isolation ON suppliers;
DROP TABLE IF EXISTS suppliers;

DELETE FROM settings WHERE branch_id IS NULL AND key IN ('org.invoice_seller_name', 'org.invoice_vat_number', 'org.invoice_seller_address');

DROP INDEX IF EXISTS ix_guests_tenant_class;
DROP INDEX IF EXISTS ix_reservations_tenant_branch_created;
DROP INDEX IF EXISTS ix_housekeeping_due;
