-- 0019_phase5_guest_portal_docs: مرفقات هوية النزيل من بوابة العميل (تسجيل ذاتي)
CREATE TABLE guest_portal_documents (
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id            uuid NOT NULL DEFAULT uuid_generate_v7(),
  branch_id     uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id uuid NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  guest_id      uuid REFERENCES guests(id) ON DELETE SET NULL,
  doc_type      text NOT NULL DEFAULT 'national_id' CHECK (doc_type IN ('national_id', 'passport', 'iqama', 'driver_license', 'other')),
  file_name     text NOT NULL,
  mime_type     text NOT NULL,
  content       bytea NOT NULL,
  file_size     integer NOT NULL,
  sha256        text NOT NULL,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX ix_guest_portal_documents_reservation ON guest_portal_documents (tenant_id, reservation_id);
ALTER TABLE guest_portal_documents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON guest_portal_documents FOR ALL TO app_rw, app_ro
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
COMMENT ON TABLE guest_portal_documents IS 'صور الهوية المرفوعة من بوابة العميل عند التسجيل الذاتي — تُخزَّن مؤقتاً للتحقق من الاستقبال';
