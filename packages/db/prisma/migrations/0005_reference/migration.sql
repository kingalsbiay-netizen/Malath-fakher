-- 0005_reference: القوائم المرجعية، طرق الدفع، قوالب الرسائل، الإعدادات، تسلسلات المستندات

CREATE TABLE lookup_sources (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code        text NOT NULL,
  name_ar     text NOT NULL,
  name_en     text,
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  deleted_at  timestamptz,
  version     integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_lookup_sources_tenant_code ON lookup_sources (tenant_id, code) WHERE deleted_at IS NULL;
COMMENT ON TABLE lookup_sources IS 'مصادر الحجز (مباشر، موقع، وسيط، شركة...) — قابلة للإدارة لكل مستأجر';

CREATE TABLE lookup_purposes (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code        text NOT NULL,
  name_ar     text NOT NULL,
  name_en     text,
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  smallint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  deleted_at  timestamptz,
  version     integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_lookup_purposes_tenant_code ON lookup_purposes (tenant_id, code) WHERE deleted_at IS NULL;
COMMENT ON TABLE lookup_purposes IS 'أغراض الزيارة (سياحة، عمل، علاج، استقبال...) — قابلة للإدارة لكل مستأجر';

CREATE TABLE payment_methods (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code                text NOT NULL,
  name_ar             text NOT NULL,
  name_en             text,
  kind                text NOT NULL DEFAULT 'other' CHECK (kind IN ('cash', 'card', 'bank_transfer', 'online', 'credit', 'other')),
  requires_reference  boolean NOT NULL DEFAULT false,
  is_credit           boolean NOT NULL DEFAULT false,
  is_active           boolean NOT NULL DEFAULT true,
  sort_order          smallint NOT NULL DEFAULT 0,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_payment_methods_tenant_code ON payment_methods (tenant_id, code) WHERE deleted_at IS NULL;
COMMENT ON TABLE payment_methods IS 'طرق الدفع لكل مستأجر: نقد، شبكة، مدى، فيزا، ماستركارد، تحويل بنكي، دفع إلكتروني، آجل';

CREATE TABLE message_templates (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code        text NOT NULL,
  channel     text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'whatsapp', 'email', 'in_app', 'push')),
  name        text NOT NULL,
  subject     text,
  body        text NOT NULL,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  deleted_at  timestamptz,
  version     integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_message_templates_tenant_code_channel ON message_templates (tenant_id, code, channel) WHERE deleted_at IS NULL;

CREATE TABLE settings (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id    uuid REFERENCES branches(id) ON DELETE RESTRICT,
  key          text NOT NULL,
  value        jsonb NOT NULL,
  description  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz,
  version      integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_settings_scope_key ON settings (tenant_id, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), key) WHERE deleted_at IS NULL;
CREATE INDEX ix_settings_tenant_branch ON settings (tenant_id, branch_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE settings IS 'إعدادات المستأجر (branch_id NULL) أو الفرع (branch_id محدد)';

-- ============================================================
-- تسلسلات المستندات: ترقيم متسلسل بلا ثغرات لكل فرع
-- ============================================================
CREATE TABLE document_sequences (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id    uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  doc_type     text NOT NULL,
  period_key   text NOT NULL,
  last_number  bigint NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz,
  version      integer NOT NULL DEFAULT 1,
  CONSTRAINT uq_document_sequences UNIQUE (branch_id, doc_type, period_key)
);
COMMENT ON TABLE document_sequences IS 'عدّادات الترقيم: صف لكل (فرع، نوع مستند، فترة). القفل عبر UPDATE داخل معاملة المستند (SELECT ... FOR UPDATE الضمني)';
COMMENT ON COLUMN document_sequences.doc_type IS 'reservation | invoice | credit_note | receipt_voucher | payment_voucher | order_voucher | payment | folio | expense | maintenance_ticket | shift';
COMMENT ON COLUMN document_sequences.period_key IS 'مفتاح الفترة؛ الافتراضي ALL (ترقيم متصل بلا إعادة سنوية) لأن أرقام المستندات فريدة لكل فرع عبر السنوات (UNIQUE(branch_id, number))';

CREATE OR REPLACE FUNCTION next_document_number(p_branch uuid, p_doc_type text, p_period text DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant uuid;
  v_period text;
  v_next   bigint;
BEGIN
  SELECT tenant_id INTO v_tenant FROM branches WHERE id = p_branch;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'BRANCH_NOT_FOUND: %', p_branch USING ERRCODE = 'P0002';
  END IF;

  v_period := coalesce(p_period, 'ALL');

  -- إنشاء صف العدّاد إن لم يوجد (آمن تحت التزامن بفضل القيد الفريد)
  INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
  VALUES (v_tenant, p_branch, p_doc_type, v_period, 0)
  ON CONFLICT (branch_id, doc_type, period_key) DO NOTHING;

  -- قفل الصف وتزايد العدّاد: المعاملات المتزامنة تنتظر هنا حتى الالتزام/التراجع
  UPDATE document_sequences
     SET last_number = last_number + 1,
         updated_at  = now(),
         version     = version + 1
   WHERE branch_id = p_branch AND doc_type = p_doc_type AND period_key = v_period
  RETURNING last_number INTO v_next;

  RETURN v_next;
END;
$$;

COMMENT ON FUNCTION next_document_number(uuid, text, text) IS 'يُستدعى داخل معاملة إصدار المستند؛ يعيد الرقم التالي ويثبّت الصف حتى الالتزام (بلا ثغرات عند التراجع)';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lookup_sources','lookup_purposes','payment_methods','message_templates','settings','document_sequences'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
