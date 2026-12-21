-- 0010_integrations_system: التكاملات وسجلاتها، الإشعارات، Webhooks، التدقيق، الإشعارات، المرفقات، Outbox
-- الجداول الضخمة (integration_logs, notifications, audit_logs) مقسّمة شهرياً بالتاريخ + Partition افتراضي.

CREATE TYPE log_status AS ENUM ('success', 'failed', 'pending');
CREATE TYPE notification_status AS ENUM ('pending', 'sent', 'failed', 'read', 'cancelled');
CREATE TYPE outbox_status AS ENUM ('pending', 'processing', 'processed', 'failed');

-- ============================================================
-- دالة إنشاء أقسام شهرية (تُستدعى من Migration ومن Script الصيانة الدورية)
-- ============================================================
CREATE OR REPLACE FUNCTION create_monthly_partitions(p_parent text, p_prefix text, p_start date, p_months integer)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  i        integer;
  m        date;
  v_part   text;
  v_from   timestamptz;
  v_to     timestamptz;
BEGIN
  FOR i IN 0 .. (p_months - 1) LOOP
    m := (date_trunc('month', p_start::timestamp) + make_interval(months => i))::date;
    v_part := p_prefix || to_char(m, 'YYYY_MM');
    v_from := m::timestamp AT TIME ZONE 'UTC';
    v_to   := (m + interval '1 month')::timestamp AT TIME ZONE 'UTC';
    IF to_regclass(format('public.%I', v_part)) IS NULL THEN
      EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)', v_part, p_parent, v_from, v_to);
    END IF;
  END LOOP;
END;
$$;
COMMENT ON FUNCTION create_monthly_partitions(text, text, date, integer) IS 'ينشئ أقساماً شهرية ناقصة (idempotent) للجدول المقسّم بالتاريخ';

-- ============================================================
CREATE TABLE integrations (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid REFERENCES branches(id) ON DELETE RESTRICT,
  provider         text NOT NULL,
  category         text NOT NULL DEFAULT 'other' CHECK (category IN ('government', 'security', 'tourism', 'payment', 'messaging', 'accounting', 'other')),
  name_ar          text NOT NULL,
  name_en          text,
  status           text NOT NULL DEFAULT 'disabled' CHECK (status IN ('connected', 'disconnected', 'error', 'disabled')),
  last_status      text NOT NULL DEFAULT 'unknown' CHECK (last_status IN ('success', 'failed', 'unknown')),
  last_sync_at     timestamptz,
  config           jsonb NOT NULL DEFAULT '{}',
  secrets_encrypted text,
  is_active        boolean NOT NULL DEFAULT true,
  sort_order       smallint NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_integrations_tenant ON integrations (tenant_id, provider) WHERE deleted_at IS NULL;
CREATE INDEX ix_integrations_tenant_branch ON integrations (tenant_id, branch_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE integrations IS 'التكاملات الخارجية (حكومية/أمنية، سياحة، دفع، رسائل...) — شريط الحالة أعلى شاشة الحجز يقرأ status/last_status';
COMMENT ON COLUMN integrations.secrets_encrypted IS 'مفاتيح/بيانات اعتماد التكامل مشفّرة — لا تُخزَّن كنص صريح';

-- ============================================================
CREATE TABLE integration_logs (
  id                uuid NOT NULL DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL,
  branch_id         uuid,
  integration_id    uuid,
  direction         text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  action            text NOT NULL,
  status            log_status NOT NULL DEFAULT 'pending',
  request_payload   jsonb,
  response_payload  jsonb,
  http_status       integer,
  error_message     text,
  correlation_id    uuid,
  duration_ms       integer,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE integration_logs_default PARTITION OF integration_logs DEFAULT;
CREATE INDEX ix_integration_logs_tenant_time ON integration_logs (tenant_id, created_at DESC);
CREATE INDEX ix_integration_logs_integration_time ON integration_logs (integration_id, created_at DESC);
CREATE INDEX ix_integration_logs_status ON integration_logs (status) WHERE status IN ('failed', 'pending');
CREATE TRIGGER trg_integration_logs_immutable BEFORE UPDATE OR DELETE ON integration_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
COMMENT ON TABLE integration_logs IS 'سجلات التكاملات — مقسّمة شهرياً، إضافية فقط (لا تعديل/حذف)';

-- ============================================================
CREATE TABLE notifications (
  id          uuid NOT NULL DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL,
  branch_id   uuid,
  user_id     uuid,
  title       text NOT NULL,
  body        text,
  category    text,
  channel     text NOT NULL DEFAULT 'in_app' CHECK (channel IN ('in_app', 'sms', 'email', 'whatsapp', 'push')),
  status      notification_status NOT NULL DEFAULT 'pending',
  data        jsonb NOT NULL DEFAULT '{}',
  sent_at     timestamptz,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE notifications_default PARTITION OF notifications DEFAULT;
CREATE INDEX ix_notifications_tenant_user_time ON notifications (tenant_id, user_id, created_at DESC);
CREATE INDEX ix_notifications_unread ON notifications (tenant_id, user_id) WHERE read_at IS NULL AND status <> 'cancelled';
CREATE INDEX ix_notifications_pending ON notifications (tenant_id, created_at) WHERE status = 'pending';
COMMENT ON TABLE notifications IS 'إشعارات المستخدمين (داخل التطبيق/رسائل) — مقسّمة شهرياً';

-- ============================================================
CREATE TABLE audit_logs (
  id           uuid NOT NULL DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL,
  branch_id    uuid,
  user_id      uuid,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    uuid,
  before_data  jsonb,
  after_data   jsonb,
  ip           inet,
  user_agent   text,
  request_id   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE audit_logs_default PARTITION OF audit_logs DEFAULT;
CREATE INDEX ix_audit_logs_tenant_time ON audit_logs (tenant_id, created_at DESC);
CREATE INDEX ix_audit_logs_tenant_entity ON audit_logs (tenant_id, entity_type, entity_id, created_at DESC);
CREATE INDEX ix_audit_logs_user_time ON audit_logs (user_id, created_at DESC);
CREATE TRIGGER trg_audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
COMMENT ON TABLE audit_logs IS 'سجل التدقيق — مقسّم شهرياً، إضافي فقط (Trigger + صلاحيات INSERT/SELECT فقط)';
COMMENT ON COLUMN audit_logs.before_data IS 'لقطة القيم قبل التغيير JSONB (يجب تنقيتها من الحقول الحسّاسة)';

-- ============================================================
CREATE TABLE webhooks (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  url                text NOT NULL,
  description        text,
  secret_encrypted   text,
  events             text[] NOT NULL DEFAULT '{}',
  is_active          boolean NOT NULL DEFAULT true,
  last_triggered_at  timestamptz,
  last_status_code   integer,
  failure_count      integer NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_webhooks_tenant_active ON webhooks (tenant_id) WHERE is_active AND deleted_at IS NULL;

CREATE TABLE attachments (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id     uuid REFERENCES branches(id) ON DELETE RESTRICT,
  entity_type   text NOT NULL,
  entity_id     uuid,
  file_name     text NOT NULL,
  mime_type     text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes > 0),
  bucket        text NOT NULL,
  storage_key   text NOT NULL UNIQUE,
  checksum      text,
  is_public     boolean NOT NULL DEFAULT false,
  uploaded_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz,
  version       integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_attachments_tenant_entity ON attachments (tenant_id, entity_type, entity_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_attachments_tenant_branch ON attachments (tenant_id, branch_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE attachments IS 'مرفقات (صور هوية، عقود، PDF) في تخزين S3 متوافق — storage_key مسار الكائن، checksum SHA-256';

-- ============================================================
CREATE TABLE domain_events (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL,
  branch_id       uuid,
  aggregate_type  text NOT NULL,
  aggregate_id    uuid NOT NULL,
  event_type      text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}',
  status          outbox_status NOT NULL DEFAULT 'pending',
  attempts        smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at    timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  version         integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_domain_events_pending ON domain_events (available_at) WHERE status IN ('pending', 'failed');
CREATE INDEX ix_domain_events_aggregate ON domain_events (aggregate_type, aggregate_id);
CREATE INDEX ix_domain_events_tenant_time ON domain_events (tenant_id, created_at DESC);
COMMENT ON TABLE domain_events IS 'Outbox للأحداث الداخلية: تُكتب مع معاملة العملية ثم يعالجها outbox-relay إلى BullMQ/WebSocket';

-- ============================================================
-- إنشاء الأقسام الشهرية: شهر سابق + الشهر الحالي + 12 شهراً قادمة
SELECT create_monthly_partitions('audit_logs', 'audit_logs_', (date_trunc('month', now()) - interval '1 month')::date, 14);
SELECT create_monthly_partitions('integration_logs', 'integration_logs_', (date_trunc('month', now()) - interval '1 month')::date, 14);
SELECT create_monthly_partitions('notifications', 'notifications_', (date_trunc('month', now()) - interval '1 month')::date, 14);

-- دالة صيانة دورية (تُستدعى شهرياً من Cron/BullMQ repeatable job)
CREATE OR REPLACE FUNCTION ensure_log_partitions(p_months_ahead integer DEFAULT 3)
RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_start date;
BEGIN
  v_start := date_trunc('month', now())::date;
  PERFORM create_monthly_partitions('audit_logs', 'audit_logs_', v_start, p_months_ahead + 1);
  PERFORM create_monthly_partitions('integration_logs', 'integration_logs_', v_start, p_months_ahead + 1);
  PERFORM create_monthly_partitions('notifications', 'notifications_', v_start, p_months_ahead + 1);
END;
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['integrations','webhooks','attachments','domain_events'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
