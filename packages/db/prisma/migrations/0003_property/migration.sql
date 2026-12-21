-- 0003_property: المباني، الطوابق، أنواع الوحدات، الوحدات، المرافق، تاريخ حالة الوحدات

CREATE TYPE unit_status AS ENUM ('vacant_clean', 'vacant_dirty', 'occupied', 'out_of_order', 'maintenance');

CREATE TABLE buildings (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name_ar        text NOT NULL,
  name_en        text,
  code           text NOT NULL,
  floors_count   smallint NOT NULL DEFAULT 1 CHECK (floors_count > 0),
  description    text,
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_buildings_branch_code ON buildings (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_buildings_tenant_branch ON buildings (tenant_id, branch_id) WHERE deleted_at IS NULL;

CREATE TABLE floors (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  building_id    uuid NOT NULL REFERENCES buildings(id) ON DELETE RESTRICT,
  floor_number   integer NOT NULL,
  name           text,
  description    text,
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_floors_building_number ON floors (building_id, floor_number) WHERE deleted_at IS NULL;
CREATE INDEX ix_floors_tenant_branch ON floors (tenant_id, branch_id) WHERE deleted_at IS NULL;

CREATE TABLE unit_types (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id            uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  code                 text NOT NULL,
  name_ar              text NOT NULL,
  name_en              text,
  description          text,
  area_sqm             numeric(8,2) CHECK (area_sqm IS NULL OR area_sqm >= 0),
  bedrooms             smallint NOT NULL DEFAULT 1 CHECK (bedrooms >= 0),
  bathrooms            smallint NOT NULL DEFAULT 1 CHECK (bathrooms >= 0),
  max_guests           smallint NOT NULL DEFAULT 2 CHECK (max_guests > 0),
  base_guests          smallint NOT NULL DEFAULT 1 CHECK (base_guests > 0 AND base_guests <= max_guests),
  base_price_daily     numeric(14,2) NOT NULL DEFAULT 0 CHECK (base_price_daily >= 0),
  base_price_monthly   numeric(14,2) CHECK (base_price_monthly IS NULL OR base_price_monthly >= 0),
  base_price_yearly    numeric(14,2) CHECK (base_price_yearly IS NULL OR base_price_yearly >= 0),
  extra_guest_price    numeric(14,2) NOT NULL DEFAULT 0 CHECK (extra_guest_price >= 0),
  sort_order           smallint NOT NULL DEFAULT 0,
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz,
  version              integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_unit_types_branch_code ON unit_types (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_unit_types_tenant_branch ON unit_types (tenant_id, branch_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_unit_types_name_trgm ON unit_types USING gin (name_ar gin_trgm_ops);

CREATE TABLE units (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id              uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  building_id            uuid NOT NULL REFERENCES buildings(id) ON DELETE RESTRICT,
  floor_id               uuid NOT NULL REFERENCES floors(id) ON DELETE RESTRICT,
  unit_type_id           uuid NOT NULL REFERENCES unit_types(id) ON DELETE RESTRICT,
  code                   text NOT NULL,
  name                   text,
  status                 unit_status NOT NULL DEFAULT 'vacant_clean',
  is_active              boolean NOT NULL DEFAULT true,
  is_smoking             boolean NOT NULL DEFAULT false,
  max_guests             smallint CHECK (max_guests IS NULL OR max_guests > 0),
  notes                  text,
  sort_order             integer NOT NULL DEFAULT 0,
  out_of_order_reason    text,
  out_of_order_until     timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  created_by             uuid,
  updated_by             uuid,
  deleted_at             timestamptz,
  version                integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_units_branch_code ON units (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_units_tenant_branch_status ON units (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_units_unit_type ON units (unit_type_id);
CREATE INDEX ix_units_floor ON units (floor_id);
CREATE INDEX ix_units_code_trgm ON units USING gin (code gin_trgm_ops);
CREATE INDEX ix_units_name_trgm ON units USING gin (name gin_trgm_ops);
COMMENT ON TABLE units IS 'الوحدات (غرف/شقق) — الحالة التشغيلية المخزّنة، وتُشتق حالات اللوحة (بانتظار الدخول/خروج اليوم) من الحجوزات والإقامات';
COMMENT ON COLUMN units.code IS 'رقم/رمز الوحدة — فريد لكل فرع بين غير المحذوفة';

CREATE TABLE unit_status_history (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  unit_id         uuid NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  from_status     unit_status,
  to_status       unit_status NOT NULL,
  reason          text,
  reference_type  text,
  reference_id    uuid,
  changed_by      uuid,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_unit_status_history_unit_time ON unit_status_history (unit_id, changed_at DESC);
CREATE INDEX ix_unit_status_history_tenant_branch_time ON unit_status_history (tenant_id, branch_id, changed_at DESC);

CREATE TABLE amenities (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code        text NOT NULL,
  name_ar     text NOT NULL,
  name_en     text,
  icon        text,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  deleted_at  timestamptz,
  version     integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_amenities_tenant_code ON amenities (tenant_id, code) WHERE deleted_at IS NULL;

CREATE TABLE unit_amenities (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  unit_id        uuid NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  amenity_id     uuid NOT NULL REFERENCES amenities(id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_unit_amenities ON unit_amenities (unit_id, amenity_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_unit_amenities_tenant_branch ON unit_amenities (tenant_id, branch_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['buildings','floors','unit_types','units','unit_status_history','amenities','unit_amenities'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
