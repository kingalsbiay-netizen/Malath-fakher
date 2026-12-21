-- 0018_phase5_offline_sync: سجل عمليات قائمة الانتظار (Offline) لمزامنة الاستقبال عند عودة الاتصال
CREATE TABLE sync_operations (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  client_id   text NOT NULL,
  operation   text NOT NULL,
  status      text NOT NULL DEFAULT 'done' CHECK (status IN ('done', 'failed')),
  result      jsonb,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, client_id)
);
ALTER TABLE sync_operations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sync_operations FOR ALL TO app_rw, app_ro
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
COMMENT ON TABLE sync_operations IS 'عمليات الاستقبال المُزامنة من قائمة انتظار Offline — معرّف العملية من العميل يضمن التنفيذ مرة واحدة (Idempotency)';
COMMENT ON COLUMN sync_operations.client_id IS 'معرّف العملية من العميل (UUID/ULID) لضمان التنفيذ مرة واحدة';
