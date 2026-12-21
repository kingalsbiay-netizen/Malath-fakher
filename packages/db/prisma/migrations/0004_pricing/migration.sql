-- 0004_pricing: الملفات الضريبية، خطط الأسعار، المواسم، العروض

CREATE TYPE rental_mode AS ENUM ('daily', 'monthly', 'yearly');
CREATE TYPE discount_type AS ENUM ('percent', 'amount');

CREATE TABLE tax_profiles (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name                text NOT NULL,
  vat_number          text CHECK (vat_number IS NULL OR vat_number ~ '^[0-9]{15}$'),
  vat_rate            numeric(5,2) NOT NULL DEFAULT 15.00 CHECK (vat_rate >= 0 AND vat_rate <= 100),
  prices_include_vat  boolean NOT NULL DEFAULT false,
  rounding_mode       text NOT NULL DEFAULT 'half_up' CHECK (rounding_mode IN ('half_up', 'bankers')),
  is_default          boolean NOT NULL DEFAULT false,
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_tax_profiles_branch_default ON tax_profiles (branch_id) WHERE is_default AND deleted_at IS NULL;
CREATE INDEX ix_tax_profiles_tenant_branch ON tax_profiles (tenant_id, branch_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE tax_profiles IS 'ملفات الضريبة لكل فرع — نسبة VAT 15% قابلة للتهيئة ولا تُثبَّت في الكود';

CREATE TABLE rate_plans (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  unit_type_id       uuid NOT NULL REFERENCES unit_types(id) ON DELETE RESTRICT,
  code               text NOT NULL,
  name_ar            text NOT NULL,
  name_en            text,
  rental_mode        rental_mode NOT NULL DEFAULT 'daily',
  base_price         numeric(14,2) NOT NULL CHECK (base_price >= 0),
  extra_guest_price  numeric(14,2) NOT NULL DEFAULT 0 CHECK (extra_guest_price >= 0),
  min_nights         smallint NOT NULL DEFAULT 1 CHECK (min_nights >= 1),
  valid_from         date,
  valid_to           date,
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_rate_plans_valid_range CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX uq_rate_plans_branch_code ON rate_plans (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_rate_plans_tenant_branch ON rate_plans (tenant_id, branch_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_rate_plans_unit_type ON rate_plans (unit_type_id);

CREATE TABLE seasons (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name              text NOT NULL,
  start_date        date NOT NULL,
  end_date          date NOT NULL,
  adjustment_type   discount_type NOT NULL DEFAULT 'percent',
  adjustment_value  numeric(14,2) NOT NULL CHECK (adjustment_value >= 0),
  priority          smallint NOT NULL DEFAULT 0,
  is_active         boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_seasons_date_range CHECK (end_date >= start_date)
);
CREATE INDEX ix_seasons_tenant_branch_dates ON seasons (tenant_id, branch_id, start_date, end_date) WHERE is_active AND deleted_at IS NULL;

CREATE TABLE promotions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  code            text NOT NULL,
  name_ar         text NOT NULL,
  name_en         text,
  discount_type   discount_type NOT NULL DEFAULT 'percent',
  discount_value  numeric(14,2) NOT NULL CHECK (discount_value >= 0),
  min_nights      smallint NOT NULL DEFAULT 1 CHECK (min_nights >= 0),
  max_discount    numeric(14,2) CHECK (max_discount IS NULL OR max_discount >= 0),
  starts_at       timestamptz,
  ends_at         timestamptz,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_promotions_period CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at),
  CONSTRAINT ck_promotions_percent CHECK (discount_type <> 'percent' OR discount_value <= 100)
);
CREATE UNIQUE INDEX uq_promotions_branch_code ON promotions (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_promotions_tenant_branch ON promotions (tenant_id, branch_id) WHERE is_active AND deleted_at IS NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tax_profiles','rate_plans','seasons','promotions'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
