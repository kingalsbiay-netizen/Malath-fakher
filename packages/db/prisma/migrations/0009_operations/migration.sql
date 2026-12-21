-- 0009_operations: التدبير المنزلي (خدمة الغرف) وبلاغات الصيانة

CREATE TYPE housekeeping_task_type AS ENUM ('checkout_clean', 'stayover_clean', 'deep_clean', 'inspection', 'turndown', 'other');
CREATE TYPE housekeeping_status AS ENUM ('pending', 'in_progress', 'done', 'cancelled');
CREATE TYPE priority_level AS ENUM ('low', 'medium', 'high', 'urgent');
CREATE TYPE maintenance_status AS ENUM ('open', 'in_progress', 'resolved', 'closed');

CREATE TABLE housekeeping_tasks (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  unit_id         uuid NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  task_type       housekeeping_task_type NOT NULL DEFAULT 'checkout_clean',
  status          housekeeping_status NOT NULL DEFAULT 'pending',
  priority        priority_level NOT NULL DEFAULT 'medium',
  assigned_to     uuid REFERENCES users(id) ON DELETE SET NULL,
  reservation_id  uuid REFERENCES reservations(id) ON DELETE SET NULL,
  stay_id         uuid REFERENCES stays(id) ON DELETE SET NULL,
  notes           text,
  due_at          timestamptz,
  started_at      timestamptz,
  completed_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_housekeeping_times CHECK (completed_at IS NULL OR started_at IS NULL OR completed_at >= started_at)
);
CREATE INDEX ix_housekeeping_tenant_branch_status ON housekeeping_tasks (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_housekeeping_open ON housekeeping_tasks (tenant_id, branch_id, priority, due_at)
  WHERE status IN ('pending', 'in_progress') AND deleted_at IS NULL;
CREATE INDEX ix_housekeeping_unit ON housekeeping_tasks (unit_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_housekeeping_assigned ON housekeeping_tasks (assigned_to) WHERE assigned_to IS NOT NULL AND status IN ('pending', 'in_progress');
COMMENT ON TABLE housekeeping_tasks IS 'مهام التنظيف: توزيع على العاملات، أولوية، أوقات البدء/الانتهاء، تنبيه عند خروج نزيل';

CREATE TABLE maintenance_tickets (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  ticket_number     bigint NOT NULL,
  unit_id           uuid REFERENCES units(id) ON DELETE RESTRICT,
  title             text NOT NULL,
  description       text,
  category          text,
  severity          priority_level NOT NULL DEFAULT 'medium',
  status            maintenance_status NOT NULL DEFAULT 'open',
  reported_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  assigned_to       uuid REFERENCES users(id) ON DELETE SET NULL,
  out_of_order      boolean NOT NULL DEFAULT false,
  started_at        timestamptz,
  resolved_at       timestamptz,
  closed_at         timestamptz,
  resolution_notes  text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_maintenance_tickets_branch_number ON maintenance_tickets (branch_id, ticket_number);
CREATE INDEX ix_maintenance_tenant_branch_status ON maintenance_tickets (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_maintenance_unit ON maintenance_tickets (unit_id) WHERE unit_id IS NOT NULL AND status IN ('open', 'in_progress') AND deleted_at IS NULL;
COMMENT ON COLUMN maintenance_tickets.out_of_order IS 'عند true تُوقَف الوحدة تلقائياً (status=out_of_order) وتُعاد عند الإغلاق';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['housekeeping_tasks','maintenance_tickets'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
