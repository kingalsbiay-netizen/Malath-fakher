-- 0006_crm: العملاء (ملف موحّد بين الفروع)، وثائق الهوية المشفّرة، الشركات وعقودها، القائمة السوداء

CREATE TYPE gender AS ENUM ('male', 'female');
CREATE TYPE guest_type AS ENUM ('citizen', 'resident', 'gcc_citizen', 'visitor');
CREATE TYPE id_type AS ENUM ('national_id', 'iqama', 'passport', 'gcc_id', 'other');

CREATE TABLE guests (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  first_name_ar         text NOT NULL,
  father_name_ar        text,
  grandfather_name_ar   text,
  family_name_ar        text NOT NULL,
  first_name_en         text,
  father_name_en        text,
  grandfather_name_en   text,
  family_name_en        text,
  gender                gender,
  birth_date            date,
  birth_date_hijri      text,
  guest_class           text NOT NULL DEFAULT 'regular',
  nationality           char(2),
  guest_type            guest_type NOT NULL DEFAULT 'citizen',
  phone_country_code    text NOT NULL DEFAULT '+966',
  phone                 text,
  work_phone            text,
  email                 citext,
  address               text,
  city                  text,
  country               char(2) NOT NULL DEFAULT 'SA',
  plate_number          text,
  photo_url             text,
  notes                 text,
  tags                  text[] NOT NULL DEFAULT '{}',
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_guests_tenant_phone ON guests (tenant_id, phone) WHERE deleted_at IS NULL;
CREATE INDEX ix_guests_tenant_email ON guests (tenant_id, email) WHERE deleted_at IS NULL;
CREATE INDEX ix_guests_plate_trgm ON guests USING gin (plate_number gin_trgm_ops);
CREATE INDEX ix_guests_phone_trgm ON guests USING gin (phone gin_trgm_ops);
CREATE INDEX ix_guests_first_name_ar_trgm ON guests USING gin (first_name_ar gin_trgm_ops);
CREATE INDEX ix_guests_family_name_ar_trgm ON guests USING gin (family_name_ar gin_trgm_ops);
CREATE INDEX ix_guests_full_name_en_trgm ON guests USING gin (
  (coalesce(first_name_en, '') || ' ' || coalesce(father_name_en, '') || ' ' || coalesce(grandfather_name_en, '') || ' ' || coalesce(family_name_en, '')) gin_trgm_ops
);
CREATE INDEX ix_guests_full_name_ar_trgm ON guests USING gin (
  (first_name_ar || ' ' || coalesce(father_name_ar, '') || ' ' || coalesce(grandfather_name_ar, '') || ' ' || family_name_ar) gin_trgm_ops
);
COMMENT ON TABLE guests IS 'العملاء — ملف موحّد على مستوى المستأجر (مشترك بين الفروع)';
COMMENT ON COLUMN guests.first_name_ar IS 'الاسم الرباعي: first (العلم) + father + grandfather + family';

-- ============================================================
CREATE TABLE guest_identities (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  guest_id              uuid NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  id_type               id_type NOT NULL,
  id_number_encrypted   text NOT NULL,
  id_number_hash        text NOT NULL,
  id_number_last4       text NOT NULL CHECK (length(id_number_last4) <= 4),
  id_version            text,
  issuing_country       char(2),
  issue_date            date,
  issue_date_hijri      text,
  expiry_date           date,
  expiry_date_hijri     text,
  is_primary            boolean NOT NULL DEFAULT false,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_guest_identities_expiry CHECK (expiry_date IS NULL OR issue_date IS NULL OR expiry_date >= issue_date)
);
-- رقم الهوية الفعّال فريد لكل مستأجر (بصمة البحث الآمنة) — يسمح بالتكرار التاريخي بعد الحذف الناعم
CREATE UNIQUE INDEX uq_guest_identities_active ON guest_identities (tenant_id, id_type, id_number_hash) WHERE deleted_at IS NULL AND is_primary;
CREATE INDEX ix_guest_identities_tenant_hash ON guest_identities (tenant_id, id_number_hash);
CREATE INDEX ix_guest_identities_guest ON guest_identities (guest_id);
COMMENT ON COLUMN guest_identities.id_number_encrypted IS 'رقم الهوية مشفّر AES-256-GCM (iv:tag:cipherbase64) بمفتاح التطبيق FIELD_ENCRYPTION_KEY';
COMMENT ON COLUMN guest_identities.id_number_hash IS 'Blind Index: HMAC-SHA256(hex) للرقم المُطبَّع بمفتاح BLIND_INDEX_KEY — للبحث التطابقي الآمن';

-- ============================================================
CREATE TABLE companies (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code                text NOT NULL,
  name_ar             text NOT NULL,
  name_en             text,
  cr_number           text,
  vat_number          text CHECK (vat_number IS NULL OR vat_number ~ '^[0-9]{15}$'),
  contact_person      text,
  phone               text,
  email               citext,
  address             text,
  credit_limit        numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
  payment_terms_days  smallint NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'blocked')),
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_companies_tenant_code ON companies (tenant_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_companies_name_ar_trgm ON companies USING gin (name_ar gin_trgm_ops);
CREATE INDEX ix_companies_name_en_trgm ON companies USING gin (name_en gin_trgm_ops);

CREATE TABLE company_contracts (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           uuid REFERENCES branches(id) ON DELETE RESTRICT,
  company_id          uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contract_number     text NOT NULL,
  title               text,
  start_date          date NOT NULL,
  end_date            date NOT NULL,
  discount_type       discount_type,
  discount_value      numeric(14,2) CHECK (discount_value IS NULL OR discount_value >= 0),
  special_rates       jsonb NOT NULL DEFAULT '{}',
  credit_limit        numeric(14,2) CHECK (credit_limit IS NULL OR credit_limit >= 0),
  payment_terms_days  smallint CHECK (payment_terms_days IS NULL OR payment_terms_days >= 0),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'terminated')),
  document_url        text,
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_company_contracts_dates CHECK (end_date >= start_date),
  CONSTRAINT ck_company_contracts_percent CHECK (discount_type IS DISTINCT FROM 'percent' OR discount_value IS NULL OR discount_value <= 100)
);
CREATE UNIQUE INDEX uq_company_contracts_number ON company_contracts (tenant_id, contract_number) WHERE deleted_at IS NULL;
CREATE INDEX ix_company_contracts_company ON company_contracts (company_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_company_contracts_tenant_branch ON company_contracts (tenant_id, branch_id) WHERE deleted_at IS NULL;

-- ============================================================
CREATE TABLE blacklist (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid REFERENCES branches(id) ON DELETE RESTRICT,
  guest_id        uuid REFERENCES guests(id) ON DELETE SET NULL,
  id_number_hash  text,
  phone           text,
  full_name       text,
  reason          text NOT NULL,
  level           text NOT NULL DEFAULT 'warning' CHECK (level IN ('warning', 'block')),
  starts_at       timestamptz,
  ends_at         timestamptz,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_blacklist_period CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at)
);
CREATE INDEX ix_blacklist_tenant_active ON blacklist (tenant_id) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX ix_blacklist_guest ON blacklist (guest_id) WHERE guest_id IS NOT NULL;
CREATE INDEX ix_blacklist_hash ON blacklist (tenant_id, id_number_hash) WHERE id_number_hash IS NOT NULL;
CREATE INDEX ix_blacklist_phone ON blacklist (tenant_id, phone) WHERE phone IS NOT NULL;
COMMENT ON TABLE blacklist IS 'القائمة السوداء: تحذير أو منع — تُفحص عند التسكين (بالنزيل/الهوية/الجوال)';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['guests','guest_identities','companies','company_contracts','blacklist'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
