-- ============================================================
-- ملاذ فاخر — Supabase setup (مخطط + بيانات)
-- شغّل هذا الملف كاملاً في Supabase SQL Editor
-- ============================================================

-- >>> migration 0001_extensions_helpers
-- 0001_extensions_helpers
-- الإضافات، مولّد UUIDv7، دوال سياق RLS، ودوال Triggers المشتركة.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================
-- UUIDv7 (RFC 9562): 48-bit unix ms + version 7 + variant + random
-- ============================================================
CREATE OR REPLACE FUNCTION uuid_generate_v7() RETURNS uuid
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ts_ms bytea;
  rnd bytea;
  b bytea;
BEGIN
  ts_ms := substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3);
  rnd := extensions.gen_random_bytes(10);
  b := ts_ms || rnd;
  b := set_byte(b, 6, (get_byte(b, 6) & 15) | 112);   -- version 7
  b := set_byte(b, 8, (get_byte(b, 8) & 63) | 128);   -- variant 10xx
  RETURN encode(b, 'hex')::uuid;
END;
$$;

-- ============================================================
-- دوال سياق الطلب (تُضبط من التطبيق داخل كل معاملة)
--   app.tenant_id      uuid
--   app.user_id        uuid
--   app.branch_ids     نص CSV لمعرفات الفروع المسموحة
--   app.bypass_branch  on/off  (للمستخدمين ذوي صلاحية كل الفروع)
-- ============================================================
CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_current_user() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_bypass_branch() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT lower(coalesce(current_setting('app.bypass_branch', true), '')) IN ('on', 'true', '1')
$$;

CREATE OR REPLACE FUNCTION app_has_branch(p_branch uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT app_bypass_branch()
      OR coalesce(p_branch::text = ANY (
           string_to_array(coalesce(nullif(current_setting('app.branch_ids', true), ''), ''), ',')
         ), false)
$$;

-- ============================================================
-- Trigger: تحديث updated_at وزيادة version (Optimistic Locking)
-- ============================================================
CREATE OR REPLACE FUNCTION set_row_audit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  IF TG_OP = 'UPDATE' AND NEW.version IS NOT DISTINCT FROM OLD.version THEN
    NEW.version := OLD.version + 1;
  END IF;
  IF app_current_user() IS NOT NULL THEN
    NEW.updated_by := app_current_user();
  END IF;
  RETURN NEW;
END;
$$;

-- ============================================================
-- Trigger: منع أي تعديل أو حذف على سجل ثابت (Immutable)
-- ============================================================
CREATE OR REPLACE FUNCTION prevent_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_RECORD: % on % is not allowed', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END;
$$;


-- >>> migration 0002_access
-- 0002_access: المستأجرون، الفروع، المستخدمون، الأدوار والصلاحيات، الجلسات، مفاتيح API

CREATE TYPE user_status AS ENUM ('active', 'inactive', 'suspended', 'locked');
CREATE TYPE branch_type AS ENUM ('hotel', 'serviced_apartments', 'resort', 'mixed');

-- ============================================================
CREATE TABLE tenants (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name_ar            text NOT NULL,
  name_en            text,
  slug               citext NOT NULL UNIQUE,
  email              citext,
  phone              text,
  vat_number         text CHECK (vat_number IS NULL OR vat_number ~ '^[0-9]{15}$'),
  cr_number          text,
  logo_url           text,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'trial')),
  default_currency   char(3) NOT NULL DEFAULT 'SAR',
  default_locale     text NOT NULL DEFAULT 'ar' CHECK (default_locale IN ('ar', 'en')),
  timezone           text NOT NULL DEFAULT 'Asia/Riyadh',
  hijri_enabled      boolean NOT NULL DEFAULT true,
  enforce_2fa        boolean NOT NULL DEFAULT false,
  subscription_plan  text,
  trial_ends_at      timestamptz,
  settings           jsonb NOT NULL DEFAULT '{}',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);

-- ============================================================
CREATE TABLE branches (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name_ar           text NOT NULL,
  name_en           text,
  code              text NOT NULL,
  branch_type       branch_type NOT NULL DEFAULT 'hotel',
  vat_number        text CHECK (vat_number IS NULL OR vat_number ~ '^[0-9]{15}$'),
  cr_number         text,
  phone             text,
  email             citext,
  address           text,
  city              text,
  country           char(2) NOT NULL DEFAULT 'SA',
  timezone          text NOT NULL DEFAULT 'Asia/Riyadh',
  currency          char(3) NOT NULL DEFAULT 'SAR',
  check_in_time     time NOT NULL DEFAULT '14:00',
  check_out_time    time NOT NULL DEFAULT '12:00',
  is_active         boolean NOT NULL DEFAULT true,
  is_default        boolean NOT NULL DEFAULT false,
  settings          jsonb NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_branches_tenant_code ON branches (tenant_id, code) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_branches_tenant_default ON branches (tenant_id) WHERE is_default AND deleted_at IS NULL;
CREATE INDEX ix_branches_tenant ON branches (tenant_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE branches IS 'الفروع / المنشآت: كل فرع نظام تشغيلي ومحاسبي مستقل داخل المستأجر';

-- ============================================================
CREATE TABLE users (
  id                            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id                     uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id                     uuid REFERENCES branches(id) ON DELETE RESTRICT,
  email                         citext NOT NULL,
  phone                         text,
  full_name_ar                  text NOT NULL,
  full_name_en                  text,
  password_hash                 text NOT NULL,
  status                        user_status NOT NULL DEFAULT 'active',
  is_owner                      boolean NOT NULL DEFAULT false,
  must_change_password          boolean NOT NULL DEFAULT false,
  preferred_locale              text NOT NULL DEFAULT 'ar' CHECK (preferred_locale IN ('ar', 'en')),
  preferred_theme               text NOT NULL DEFAULT 'system' CHECK (preferred_theme IN ('light', 'dark', 'system')),
  avatar_url                    text,
  two_factor_enabled            boolean NOT NULL DEFAULT false,
  two_factor_secret_encrypted   text,
  two_factor_recovery_hashes    jsonb NOT NULL DEFAULT '[]',
  last_login_at                 timestamptz,
  failed_login_attempts         smallint NOT NULL DEFAULT 0,
  locked_until                  timestamptz,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  created_by                    uuid,
  updated_by                    uuid,
  deleted_at                    timestamptz,
  version                       integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_users_tenant_email ON users (tenant_id, email) WHERE deleted_at IS NULL;
CREATE INDEX ix_users_tenant_status ON users (tenant_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_users_tenant_branch ON users (tenant_id, branch_id) WHERE deleted_at IS NULL;
COMMENT ON COLUMN users.password_hash IS 'scrypt: scrypt$N$r$p$salt_b64$hash_b64';
COMMENT ON COLUMN users.two_factor_secret_encrypted IS 'سر TOTP مشفّر AES-256-GCM على مستوى التطبيق';

-- ============================================================
CREATE TABLE roles (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code                   text NOT NULL,
  name_ar                text NOT NULL,
  name_en                text,
  description            text,
  is_system              boolean NOT NULL DEFAULT false,
  max_discount_percent   numeric(5,2) NOT NULL DEFAULT 0 CHECK (max_discount_percent >= 0 AND max_discount_percent <= 100),
  max_discount_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (max_discount_amount >= 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  created_by             uuid,
  updated_by             uuid,
  deleted_at             timestamptz,
  version                integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_roles_tenant_code ON roles (tenant_id, code) WHERE deleted_at IS NULL;
COMMENT ON COLUMN roles.max_discount_percent IS 'أقصى نسبة خصم يمنحها حامل الدور (حد الخصم لكل دور)';
COMMENT ON COLUMN roles.max_discount_amount IS 'أقصى مبلغ خصم يمنحه حامل الدور';

-- ============================================================
-- جدول مرجعي عام (غير تابع لمستأجر) — للقراءة فقط من التطبيق
CREATE TABLE permissions (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  code        text NOT NULL UNIQUE,
  module      text NOT NULL,
  resource    text NOT NULL,
  action      text NOT NULL,
  name_ar     text NOT NULL,
  name_en     text NOT NULL,
  description text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE permissions IS 'صلاحيات ذرّية عامة بصيغة resource.action — مرجعية لا تُعدَّل من التطبيق';

CREATE TABLE role_permissions (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  role_id        uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id  uuid NOT NULL REFERENCES permissions(id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_role_permissions_role_perm ON role_permissions (role_id, permission_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_role_permissions_tenant ON role_permissions (tenant_id);

-- ============================================================
CREATE TABLE user_branch_roles (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id      uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  role_id        uuid NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  all_branches   boolean NOT NULL DEFAULT false,
  is_primary     boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_user_branch_roles ON user_branch_roles (user_id, branch_id, role_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_user_branch_roles_tenant_branch ON user_branch_roles (tenant_id, branch_id);
CREATE INDEX ix_user_branch_roles_user ON user_branch_roles (user_id);
COMMENT ON COLUMN user_branch_roles.all_branches IS 'الدور يسري على كل فروع المستأجر (الفرع المذكور نقطة ارتكاز فقط)';

-- ============================================================
CREATE TABLE sessions (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash  text NOT NULL UNIQUE,
  family_id           uuid NOT NULL,
  user_agent          text,
  ip                  inet,
  device_name         text,
  expires_at          timestamptz NOT NULL,
  last_used_at        timestamptz,
  revoked_at          timestamptz,
  revoked_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX ix_sessions_family ON sessions (family_id);
CREATE INDEX ix_sessions_tenant ON sessions (tenant_id);
COMMENT ON COLUMN sessions.refresh_token_hash IS 'SHA-256 للـ Refresh Token — الرمز الخام لا يُخزَّن أبداً';

-- ============================================================
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id     uuid REFERENCES branches(id) ON DELETE RESTRICT,
  name          text NOT NULL,
  key_prefix    text NOT NULL,
  key_hash      text NOT NULL UNIQUE,
  scopes        jsonb NOT NULL DEFAULT '[]',
  is_active     boolean NOT NULL DEFAULT true,
  last_used_at  timestamptz,
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz,
  version       integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_api_keys_tenant ON api_keys (tenant_id) WHERE is_active AND deleted_at IS NULL;

-- ============================================================
-- Triggers: updated_at + version
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants','branches','users','roles','role_permissions','user_branch_roles','sessions','api_keys'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;


-- >>> migration 0003_property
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


-- >>> migration 0004_pricing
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


-- >>> migration 0005_reference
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


-- >>> migration 0006_crm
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


-- >>> migration 0007_frontdesk
-- 0007_frontdesk: الحجوزات، وحدات الحجز (مع منع الحجز المزدوج)، نزلاء الحجز، الإقامات، التمديد

CREATE TYPE reservation_status AS ENUM ('tentative', 'confirmed', 'checked_in', 'checked_out', 'cancelled', 'no_show');
CREATE TYPE reservation_unit_status AS ENUM ('reserved', 'checked_in', 'checked_out', 'cancelled', 'no_show');
CREATE TYPE stay_status AS ENUM ('in_house', 'checked_out', 'cancelled');

-- ============================================================
CREATE TABLE reservations (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id             uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_number    bigint NOT NULL,
  booking_type          text NOT NULL DEFAULT 'individual' CHECK (booking_type IN ('individual', 'group')),
  status                reservation_status NOT NULL DEFAULT 'tentative',
  source_id             uuid REFERENCES lookup_sources(id) ON DELETE RESTRICT,
  external_source_ref   text,
  purpose_id            uuid REFERENCES lookup_purposes(id) ON DELETE RESTRICT,
  rental_mode           rental_mode NOT NULL DEFAULT 'daily',
  check_in              timestamptz NOT NULL,
  check_out             timestamptz NOT NULL,
  nights                integer NOT NULL CHECK (nights >= 0),
  adults                smallint NOT NULL DEFAULT 1 CHECK (adults >= 0),
  children              smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  auto_extend           boolean NOT NULL DEFAULT false,
  end_date              date,
  end_date_hijri        text,
  guest_id              uuid REFERENCES guests(id) ON DELETE RESTRICT,
  company_id            uuid REFERENCES companies(id) ON DELETE RESTRICT,
  contract_id           uuid REFERENCES company_contracts(id) ON DELETE RESTRICT,
  currency              char(3) NOT NULL DEFAULT 'SAR',
  room_total            numeric(14,2) NOT NULL DEFAULT 0 CHECK (room_total >= 0),
  services_total        numeric(14,2) NOT NULL DEFAULT 0 CHECK (services_total >= 0),
  discount_type         discount_type,
  discount_value        numeric(14,2) CHECK (discount_value IS NULL OR discount_value >= 0),
  discount_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  penalty_total         numeric(14,2) NOT NULL DEFAULT 0 CHECK (penalty_total >= 0),
  subtotal              numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  tax_amount            numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount          numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  paid_amount           numeric(14,2) NOT NULL DEFAULT 0,
  balance               numeric(14,2) NOT NULL DEFAULT 0,
  discount_approved_by  uuid REFERENCES users(id) ON DELETE RESTRICT,
  notes                 text,
  cancellation_reason   text,
  cancelled_at          timestamptz,
  cancelled_by          uuid REFERENCES users(id) ON DELETE RESTRICT,
  checked_in_at         timestamptz,
  checked_out_at        timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_reservations_period CHECK (check_out > check_in),
  CONSTRAINT ck_reservations_discount_percent CHECK (discount_type IS DISTINCT FROM 'percent' OR discount_value IS NULL OR discount_value <= 100)
);
CREATE UNIQUE INDEX uq_reservations_branch_number ON reservations (branch_id, reservation_number);
CREATE INDEX ix_reservations_tenant_branch_status ON reservations (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_tenant_branch_checkin ON reservations (tenant_id, branch_id, check_in) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_tenant_branch_checkout ON reservations (tenant_id, branch_id, check_out) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_open ON reservations (tenant_id, branch_id, check_in, check_out)
  WHERE status IN ('tentative', 'confirmed', 'checked_in') AND deleted_at IS NULL;
CREATE INDEX ix_reservations_guest ON reservations (guest_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservations_company ON reservations (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ix_reservations_external_ref_trgm ON reservations USING gin (external_source_ref gin_trgm_ops);
COMMENT ON TABLE reservations IS 'رأس الحجز: التواريخ المخططة، الحالة، المصدر والغرض، الملخص المالي';
COMMENT ON COLUMN reservations.status IS 'tentative=مؤقت، confirmed=غير مؤقت، checked_in، checked_out، cancelled، no_show';
COMMENT ON COLUMN reservations.balance IS 'الرصيد: موجب = مدين على النزيل، سالب = دائن/رصيد له';

-- ============================================================
CREATE TABLE reservation_units (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id  uuid NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  unit_id         uuid NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  guest_id        uuid REFERENCES guests(id) ON DELETE RESTRICT,
  status          reservation_unit_status NOT NULL DEFAULT 'reserved',
  rental_mode     rental_mode NOT NULL DEFAULT 'daily',
  check_in        timestamptz NOT NULL,
  check_out       timestamptz NOT NULL,
  nights          integer NOT NULL DEFAULT 1 CHECK (nights >= 0),
  rate            numeric(14,2) NOT NULL DEFAULT 0 CHECK (rate >= 0),
  adults          smallint NOT NULL DEFAULT 1 CHECK (adults >= 0),
  children        smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  notes           text,
  checked_in_at   timestamptz,
  checked_out_at  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_reservation_units_period CHECK (check_out > check_in),
  -- القيد الحاكم لمنع الحجز المزدوج للوحدة على فترات متداخلة (ما لم يكن الحجز ملغى/عدم حضور)
  CONSTRAINT ex_reservation_units_no_overlap EXCLUDE USING gist (
    unit_id WITH =,
    tstzrange(check_in, check_out, '[)') WITH &&
  ) WHERE (status NOT IN ('cancelled', 'no_show'))
);
CREATE INDEX ix_reservation_units_reservation ON reservation_units (reservation_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservation_units_unit_period ON reservation_units USING gist (unit_id, tstzrange(check_in, check_out, '[)'));
CREATE INDEX ix_reservation_units_tenant_branch_dates ON reservation_units (tenant_id, branch_id, check_in, check_out) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservation_units_active ON reservation_units (tenant_id, branch_id, unit_id)
  WHERE status IN ('reserved', 'checked_in') AND deleted_at IS NULL;
COMMENT ON CONSTRAINT ex_reservation_units_no_overlap ON reservation_units IS 'يمنع حجز الوحدة لفترتين متداخلتين [check_in, check_out) إلا إذا كانت الحالة cancelled/no_show';
COMMENT ON TABLE reservation_units IS 'جدول وحدات الحجز: يمكن لعدة وحدات أن تنتمي لحجز واحد؛ القيد EXCLUDE على مستوى الوحدة';

-- ============================================================
CREATE TABLE reservation_guests (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id            uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id       uuid NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  reservation_unit_id  uuid REFERENCES reservation_units(id) ON DELETE SET NULL,
  guest_id             uuid NOT NULL REFERENCES guests(id) ON DELETE RESTRICT,
  guest_role           text NOT NULL DEFAULT 'companion' CHECK (guest_role IN ('primary', 'companion')),
  is_primary           boolean NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz,
  version              integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_reservation_guests ON reservation_guests (reservation_id, guest_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_reservation_guests_primary ON reservation_guests (reservation_id) WHERE is_primary AND deleted_at IS NULL;
CREATE INDEX ix_reservation_guests_guest ON reservation_guests (guest_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_reservation_guests_tenant_branch ON reservation_guests (tenant_id, branch_id);

-- ============================================================
CREATE TABLE stays (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id            uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id       uuid NOT NULL REFERENCES reservations(id) ON DELETE RESTRICT,
  reservation_unit_id  uuid NOT NULL REFERENCES reservation_units(id) ON DELETE RESTRICT,
  unit_id              uuid NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
  guest_id             uuid REFERENCES guests(id) ON DELETE RESTRICT,
  status               stay_status NOT NULL DEFAULT 'in_house',
  actual_check_in      timestamptz NOT NULL DEFAULT now(),
  expected_check_out   timestamptz NOT NULL,
  actual_check_out     timestamptz,
  adults               smallint NOT NULL DEFAULT 1 CHECK (adults >= 0),
  children             smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  notes                text,
  checked_in_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  checked_out_by       uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  created_by           uuid,
  updated_by           uuid,
  deleted_at           timestamptz,
  version              integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_stays_period CHECK (expected_check_out > actual_check_in),
  CONSTRAINT ck_stays_actual_out CHECK (actual_check_out IS NULL OR actual_check_out >= actual_check_in)
);
CREATE UNIQUE INDEX uq_stays_unit_in_house ON stays (unit_id) WHERE status = 'in_house' AND deleted_at IS NULL;
CREATE INDEX ix_stays_tenant_branch_status ON stays (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_stays_reservation ON stays (reservation_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_stays_expected_checkout ON stays (tenant_id, branch_id, expected_check_out) WHERE status = 'in_house' AND deleted_at IS NULL;
CREATE INDEX ix_stays_guest ON stays (guest_id) WHERE guest_id IS NOT NULL;
COMMENT ON TABLE stays IS 'الإقامة الفعلية (تسكين/مغادرة) — قيد فريد يضمن إقامة واحدة نشطة لكل وحدة';
COMMENT ON COLUMN stays.expected_check_out IS 'تاريخ/وقت المغادرة المتوقع — يُحدَّث عند التمديد';

-- ============================================================
CREATE TABLE stay_extensions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  stay_id         uuid NOT NULL REFERENCES stays(id) ON DELETE CASCADE,
  old_check_out   timestamptz NOT NULL,
  new_check_out   timestamptz NOT NULL,
  extra_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (extra_amount >= 0),
  reason          text,
  approved_by     uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_stay_extensions_period CHECK (new_check_out > old_check_out)
);
CREATE INDEX ix_stay_extensions_stay ON stay_extensions (stay_id);
CREATE INDEX ix_stay_extensions_tenant_branch ON stay_extensions (tenant_id, branch_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reservations','reservation_units','reservation_guests','stays','stay_extensions'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;


-- >>> migration 0008_billing
-- 0008_billing: كشوف الحساب، الفواتير والإشعارات، السندات، التأمينات، المدفوعات، الصناديق، الورديات، المصروفات

CREATE TYPE folio_status AS ENUM ('open', 'closed', 'settled');
CREATE TYPE folio_item_type AS ENUM ('room_charge', 'service', 'discount', 'penalty', 'tax', 'adjustment');
CREATE TYPE invoice_type AS ENUM ('standard', 'simplified');
CREATE TYPE invoice_status AS ENUM ('draft', 'issued');
CREATE TYPE einvoice_status AS ENUM ('not_submitted', 'pending', 'submitted', 'cleared', 'reported', 'rejected');
CREATE TYPE credit_note_type AS ENUM ('credit', 'debit');
CREATE TYPE voucher_status AS ENUM ('issued', 'cancelled');
CREATE TYPE deposit_status AS ENUM ('held', 'partially_applied', 'applied', 'refunded', 'forfeited');
CREATE TYPE payment_direction AS ENUM ('receipt', 'payment', 'refund', 'deposit_receipt', 'deposit_refund', 'order');
CREATE TYPE cash_tx_type AS ENUM ('opening', 'receipt', 'payment', 'deposit_receipt', 'deposit_refund', 'order', 'settlement', 'adjustment');
CREATE TYPE cash_tx_direction AS ENUM ('in', 'out');
CREATE TYPE shift_status AS ENUM ('open', 'closed');

-- ============================================================
-- حماية الفواتير الصادرة (وتعديل بنودها) — التصحيح عبر إشعار دائن فقط
-- ============================================================
CREATE OR REPLACE FUNCTION prevent_issued_invoice_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_invoice uuid;
  v_status  invoice_status;
BEGIN
  IF TG_TABLE_NAME = 'invoices' THEN
    IF OLD.status = 'issued' THEN
      RAISE EXCEPTION 'INVOICE_IMMUTABLE: issued invoice cannot be %', lower(TG_OP) USING ERRCODE = 'P0001';
    END IF;
  ELSE
    -- invoice_lines
    IF TG_OP = 'INSERT' THEN
      v_invoice := NEW.invoice_id;
    ELSE
      v_invoice := OLD.invoice_id;
    END IF;
    SELECT status INTO v_status FROM invoices WHERE id = v_invoice;
    IF v_status = 'issued' THEN
      RAISE EXCEPTION 'INVOICE_IMMUTABLE: lines of an issued invoice cannot be %', lower(TG_OP) USING ERRCODE = 'P0001';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id THEN
      SELECT status INTO v_status FROM invoices WHERE id = NEW.invoice_id;
      IF v_status = 'issued' THEN
        RAISE EXCEPTION 'INVOICE_IMMUTABLE: cannot attach lines to an issued invoice' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

-- ============================================================
CREATE TABLE folios (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  folio_number    bigint NOT NULL,
  reservation_id  uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  guest_id        uuid REFERENCES guests(id) ON DELETE RESTRICT,
  company_id      uuid REFERENCES companies(id) ON DELETE RESTRICT,
  status          folio_status NOT NULL DEFAULT 'open',
  currency        char(3) NOT NULL DEFAULT 'SAR',
  total_charges   numeric(14,2) NOT NULL DEFAULT 0,
  total_payments  numeric(14,2) NOT NULL DEFAULT 0,
  total_discounts numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_discounts >= 0),
  balance         numeric(14,2) NOT NULL DEFAULT 0,
  closed_at       timestamptz,
  closed_by       uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_folios_branch_number ON folios (branch_id, folio_number);
CREATE INDEX ix_folios_tenant_branch_status ON folios (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_folios_reservation ON folios (reservation_id) WHERE reservation_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ix_folios_guest ON folios (guest_id) WHERE guest_id IS NOT NULL AND deleted_at IS NULL;
COMMENT ON TABLE folios IS 'كشف حساب الحجز/النزيل — مجمّعات تُحدَّث من التطبيق داخل معاملة الترحيل';

CREATE TABLE folio_items (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  folio_id         uuid NOT NULL REFERENCES folios(id) ON DELETE CASCADE,
  item_type        folio_item_type NOT NULL,
  description      text NOT NULL,
  quantity         numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  unit_price       numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  discount_amount  numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_rate         numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  tax_amount       numeric(14,2) NOT NULL DEFAULT 0,
  line_total       numeric(14,2) NOT NULL,
  source_table     text,
  source_id        uuid,
  service_date     date,
  posted_at        timestamptz NOT NULL DEFAULT now(),
  posted_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  is_voided        boolean NOT NULL DEFAULT false,
  voided_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  voided_at        timestamptz,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_folio_items_folio ON folio_items (folio_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_folio_items_tenant_branch_posted ON folio_items (tenant_id, branch_id, posted_at) WHERE deleted_at IS NULL AND NOT is_voided;
CREATE INDEX ix_folio_items_source ON folio_items (source_table, source_id);
COMMENT ON TABLE folio_items IS 'بنود كشف الحساب: رسوم إيجار، خدمات، خصومات، غرامات، ضرائب، تسويات — الإلغاء عبر is_voided لا بالحذف';

-- ============================================================
CREATE TABLE invoices (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  invoice_number     bigint,
  invoice_uuid       uuid NOT NULL DEFAULT uuid_generate_v7(),
  invoice_type       invoice_type NOT NULL DEFAULT 'standard',
  status             invoice_status NOT NULL DEFAULT 'draft',
  einvoice_status    einvoice_status NOT NULL DEFAULT 'not_submitted',
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  guest_id           uuid REFERENCES guests(id) ON DELETE RESTRICT,
  company_id         uuid REFERENCES companies(id) ON DELETE RESTRICT,
  issue_date         timestamptz,
  supply_date        date,
  due_date           date,
  currency           char(3) NOT NULL DEFAULT 'SAR',
  seller_name        text NOT NULL,
  seller_vat_number  text NOT NULL CHECK (seller_vat_number ~ '^[0-9]{15}$'),
  seller_address     text,
  buyer_name         text,
  buyer_vat_number   text,
  buyer_address      text,
  buyer_id_type      text,
  buyer_id_number    text,
  subtotal           numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total     numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  tax_total          numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  total              numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  paid_amount        numeric(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  qr_code            text,
  xml_hash           text,
  zatca_response     jsonb,
  notes              text,
  issued_by          uuid REFERENCES users(id) ON DELETE RESTRICT,
  issued_at          timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_invoices_total CHECK (total = subtotal - discount_total + tax_total),
  CONSTRAINT ck_invoices_issued_fields CHECK (status <> 'issued' OR (invoice_number IS NOT NULL AND issue_date IS NOT NULL AND issued_at IS NOT NULL)),
  CONSTRAINT ck_invoices_uuid UNIQUE (invoice_uuid)
);
CREATE UNIQUE INDEX uq_invoices_branch_number ON invoices (branch_id, invoice_number) WHERE invoice_number IS NOT NULL;
CREATE INDEX ix_invoices_tenant_branch_status ON invoices (tenant_id, branch_id, status, issue_date) WHERE deleted_at IS NULL;
CREATE INDEX ix_invoices_tenant_branch_einvoice ON invoices (tenant_id, branch_id, einvoice_status) WHERE status = 'issued' AND deleted_at IS NULL;
CREATE INDEX ix_invoices_folio ON invoices (folio_id) WHERE folio_id IS NOT NULL;
CREATE INDEX ix_invoices_reservation ON invoices (reservation_id) WHERE reservation_id IS NOT NULL;
CREATE INDEX ix_invoices_lookup_trgm ON invoices USING gin ((invoice_number::text) gin_trgm_ops);
COMMENT ON TABLE invoices IS 'الفواتير الضريبية: تُنشأ draft ثم تُصدر (status=issued) برقم تسلسلي و QR؛ بعد الإصدار غير قابلة للتعديل أو الحذف';
COMMENT ON COLUMN invoices.qr_code IS 'ZATCA المرحلة 1: TLV Base64 (اسم البائع، الرقم الضريبي، الطابع الزمني، الإجمالي، مبلغ الضريبة)';
COMMENT ON COLUMN invoices.invoice_uuid IS 'UUID العالمي للفاتورة في منصة فاتورة (ZATCA)';

CREATE TRIGGER trg_invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION prevent_issued_invoice_change();

CREATE TABLE invoice_lines (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id             uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  invoice_id            uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_number           smallint NOT NULL CHECK (line_number > 0),
  description           text NOT NULL,
  quantity              numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price            numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  discount_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_rate              numeric(5,2) NOT NULL DEFAULT 15.00 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  tax_amount            numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  line_total            numeric(14,2) NOT NULL,
  line_total_with_tax   numeric(14,2) NOT NULL,
  source_folio_item_id  uuid REFERENCES folio_items(id) ON DELETE RESTRICT,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_invoice_lines_tax_total CHECK (line_total_with_tax = line_total + tax_amount)
);
CREATE UNIQUE INDEX uq_invoice_lines_number ON invoice_lines (invoice_id, line_number) WHERE deleted_at IS NULL;
CREATE INDEX ix_invoice_lines_invoice ON invoice_lines (invoice_id);
CREATE INDEX ix_invoice_lines_tenant_branch ON invoice_lines (tenant_id, branch_id);

CREATE TRIGGER trg_invoice_lines_immutable BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION prevent_issued_invoice_change();

-- ============================================================
CREATE TABLE credit_notes (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  note_number      bigint NOT NULL,
  note_uuid        uuid NOT NULL DEFAULT uuid_generate_v7(),
  note_type        credit_note_type NOT NULL DEFAULT 'credit',
  invoice_id       uuid NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  invoice_number   bigint NOT NULL,
  reason           text NOT NULL,
  subtotal         numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  tax_total        numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  total            numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  currency         char(3) NOT NULL DEFAULT 'SAR',
  qr_code          text,
  xml_hash         text,
  issued_at        timestamptz NOT NULL DEFAULT now(),
  issued_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_credit_notes_total CHECK (total = subtotal + tax_total)
);
CREATE UNIQUE INDEX uq_credit_notes_branch_number ON credit_notes (branch_id, note_number);
CREATE UNIQUE INDEX uq_credit_notes_uuid ON credit_notes (note_uuid);
CREATE INDEX ix_credit_notes_invoice ON credit_notes (invoice_id);
CREATE INDEX ix_credit_notes_tenant_branch ON credit_notes (tenant_id, branch_id, issued_at);
COMMENT ON TABLE credit_notes IS 'إشعارات دائنة/مدينة: الطريقة الوحيدة لتصحيح الفاتورة الصادرة — غير قابلة للتعديل أو الحذف';
CREATE TRIGGER trg_credit_notes_immutable BEFORE UPDATE OR DELETE ON credit_notes FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- ============================================================
CREATE TABLE cash_boxes (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  code             text NOT NULL,
  name_ar          text NOT NULL,
  name_en          text,
  opening_balance  numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_balance >= 0),
  current_balance  numeric(14,2) NOT NULL DEFAULT 0,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_cash_boxes_branch_code ON cash_boxes (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_cash_boxes_tenant_branch ON cash_boxes (tenant_id, branch_id) WHERE deleted_at IS NULL;

CREATE TABLE shifts (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  cash_box_id       uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  shift_number      bigint NOT NULL,
  status            shift_status NOT NULL DEFAULT 'open',
  opened_at         timestamptz NOT NULL DEFAULT now(),
  opening_balance   numeric(14,2) NOT NULL DEFAULT 0,
  closed_at         timestamptz,
  closing_expected  numeric(14,2),
  closing_actual    numeric(14,2),
  difference        numeric(14,2),
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_shifts_branch_cashbox_number ON shifts (branch_id, cash_box_id, shift_number);
CREATE UNIQUE INDEX uq_shifts_open_per_cashbox ON shifts (cash_box_id) WHERE status = 'open' AND deleted_at IS NULL;
CREATE INDEX ix_shifts_tenant_branch_status ON shifts (tenant_id, branch_id, status) WHERE deleted_at IS NULL;

-- ============================================================
CREATE TABLE deposits (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id      uuid NOT NULL REFERENCES reservations(id) ON DELETE RESTRICT,
  stay_id             uuid REFERENCES stays(id) ON DELETE SET NULL,
  guest_id            uuid REFERENCES guests(id) ON DELETE RESTRICT,
  payment_method_id   uuid REFERENCES payment_methods(id) ON DELETE RESTRICT,
  deposit_type        text NOT NULL DEFAULT 'cash' CHECK (deposit_type IN ('cash', 'card', 'transfer', 'online', 'other')),
  amount              numeric(14,2) NOT NULL CHECK (amount > 0),
  applied_amount      numeric(14,2) NOT NULL DEFAULT 0 CHECK (applied_amount >= 0),
  refunded_amount     numeric(14,2) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  currency            char(3) NOT NULL DEFAULT 'SAR',
  status              deposit_status NOT NULL DEFAULT 'held',
  received_at         timestamptz NOT NULL DEFAULT now(),
  refunded_at         timestamptz,
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_deposits_consumption CHECK (applied_amount + refunded_amount <= amount)
);
CREATE INDEX ix_deposits_tenant_branch_status ON deposits (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_deposits_reservation ON deposits (reservation_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE deposits IS 'التأمينات: قبض/صرف/استرداد/تطبيق على الفاتورة — مرتبطة بالحجز';

-- ============================================================
CREATE TABLE receipt_vouchers (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_number     bigint NOT NULL,
  status             voucher_status NOT NULL DEFAULT 'issued',
  payment_method_id  uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  invoice_id         uuid REFERENCES invoices(id) ON DELETE RESTRICT,
  deposit_id         uuid REFERENCES deposits(id) ON DELETE RESTRICT,
  payer_name         text NOT NULL,
  purpose            text,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  payment_time       timestamptz NOT NULL DEFAULT now(),
  reference_no       text,
  notes              text,
  received_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  printed_count      smallint NOT NULL DEFAULT 0 CHECK (printed_count >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_receipt_vouchers_branch_number ON receipt_vouchers (branch_id, voucher_number);
CREATE INDEX ix_receipt_vouchers_tenant_branch_time ON receipt_vouchers (tenant_id, branch_id, payment_time DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_receipt_vouchers_shift ON receipt_vouchers (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_receipt_vouchers_reservation ON receipt_vouchers (reservation_id) WHERE reservation_id IS NOT NULL;
COMMENT ON TABLE receipt_vouchers IS 'سندات القبض: المستلم من، الغرض، طريقة الدفع، المبلغ، الوقت، تعليق';

CREATE TABLE expenses (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  expense_number     bigint NOT NULL,
  category           text,
  description        text NOT NULL,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  payment_method_id  uuid REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  payment_voucher_id uuid,
  expense_date       date NOT NULL DEFAULT CURRENT_DATE,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_expenses_branch_number ON expenses (branch_id, expense_number);
CREATE INDEX ix_expenses_tenant_branch_date ON expenses (tenant_id, branch_id, expense_date DESC) WHERE deleted_at IS NULL;

CREATE TABLE payment_vouchers (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_number     bigint NOT NULL,
  status             voucher_status NOT NULL DEFAULT 'issued',
  payment_method_id  uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  expense_id         uuid REFERENCES expenses(id) ON DELETE RESTRICT,
  payee_name         text NOT NULL,
  purpose            text,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  payment_time       timestamptz NOT NULL DEFAULT now(),
  reference_no       text,
  notes              text,
  paid_by            uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_payment_vouchers_branch_number ON payment_vouchers (branch_id, voucher_number);
CREATE INDEX ix_payment_vouchers_tenant_branch_time ON payment_vouchers (tenant_id, branch_id, payment_time DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_payment_vouchers_shift ON payment_vouchers (shift_id) WHERE shift_id IS NOT NULL;
COMMENT ON TABLE payment_vouchers IS 'سندات الصرف: المدفوع له، الغرض، المبلغ، طريقة الدفع';

CREATE TABLE order_vouchers (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_number    bigint NOT NULL,
  status            voucher_status NOT NULL DEFAULT 'issued',
  order_type        text NOT NULL DEFAULT 'bank_deposit' CHECK (order_type IN ('bank_deposit', 'transfer', 'other')),
  cash_box_id       uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id          uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  beneficiary_name  text NOT NULL,
  amount            numeric(14,2) NOT NULL CHECK (amount > 0),
  currency          char(3) NOT NULL DEFAULT 'SAR',
  order_time        timestamptz NOT NULL DEFAULT now(),
  reference_no      text,
  notes             text,
  issued_by         uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_order_vouchers_branch_number ON order_vouchers (branch_id, voucher_number);
CREATE INDEX ix_order_vouchers_tenant_branch_time ON order_vouchers (tenant_id, branch_id, order_time DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_order_vouchers_shift ON order_vouchers (shift_id) WHERE shift_id IS NOT NULL;
COMMENT ON TABLE order_vouchers IS 'سندات الأمر (إيداع نقدي/تحويل من الصندوق إلى البنك)';

-- ============================================================
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  payment_number     bigint NOT NULL,
  direction          payment_direction NOT NULL DEFAULT 'receipt',
  voucher_type       text CHECK (voucher_type IN ('receipt', 'payment', 'order')),
  voucher_id         uuid,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  invoice_id         uuid REFERENCES invoices(id) ON DELETE RESTRICT,
  deposit_id         uuid REFERENCES deposits(id) ON DELETE RESTRICT,
  payment_method_id  uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  status             text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'voided', 'pending')),
  reference_no       text,
  paid_at            timestamptz NOT NULL DEFAULT now(),
  notes              text,
  received_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_payments_branch_number ON payments (branch_id, payment_number);
CREATE INDEX ix_payments_tenant_branch_paid_at ON payments (tenant_id, branch_id, paid_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_payments_reservation ON payments (reservation_id) WHERE reservation_id IS NOT NULL;
CREATE INDEX ix_payments_folio ON payments (folio_id) WHERE folio_id IS NOT NULL;
CREATE INDEX ix_payments_shift ON payments (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_payments_deposit ON payments (deposit_id) WHERE deposit_id IS NOT NULL;
COMMENT ON TABLE payments IS 'المدفوعات: سجل موحّد لكل حركة نقدية مرتبطة بسند (قبض/صرف/أمر) — مصدر الحقيقة لأرصدة الحجوزات والصناديق';

CREATE TABLE shift_closings (
  id                       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id                uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id                uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  shift_id                 uuid NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  cash_box_id              uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  opening_balance          numeric(14,2) NOT NULL DEFAULT 0,
  receipts_total           numeric(14,2) NOT NULL DEFAULT 0,
  payments_total           numeric(14,2) NOT NULL DEFAULT 0,
  deposit_receipts_total   numeric(14,2) NOT NULL DEFAULT 0,
  deposit_refunds_total    numeric(14,2) NOT NULL DEFAULT 0,
  orders_total             numeric(14,2) NOT NULL DEFAULT 0,
  settlement_amount        numeric(14,2) NOT NULL DEFAULT 0,
  expected_cash            numeric(14,2) NOT NULL DEFAULT 0,
  counted_cash             numeric(14,2) NOT NULL DEFAULT 0,
  difference               numeric(14,2) NOT NULL DEFAULT 0,
  denominations            jsonb NOT NULL DEFAULT '{}',
  notes                    text,
  closed_by                uuid REFERENCES users(id) ON DELETE RESTRICT,
  closed_at                timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  created_by               uuid,
  updated_by               uuid,
  deleted_at               timestamptz,
  version                  integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_shift_closings_difference CHECK (difference = counted_cash - expected_cash)
);
CREATE UNIQUE INDEX uq_shift_closings_shift ON shift_closings (shift_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_shift_closings_tenant_branch ON shift_closings (tenant_id, branch_id, closed_at DESC);

CREATE TABLE cash_box_transactions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  cash_box_id     uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id        uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  tx_type         cash_tx_type NOT NULL,
  direction       cash_tx_direction NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  balance_after   numeric(14,2) NOT NULL,
  reference_type  text,
  reference_id    uuid,
  description     text,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_cash_box_transactions_box_time ON cash_box_transactions (cash_box_id, occurred_at DESC);
CREATE INDEX ix_cash_box_transactions_tenant_branch_time ON cash_box_transactions (tenant_id, branch_id, occurred_at DESC);
CREATE INDEX ix_cash_box_transactions_shift ON cash_box_transactions (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_cash_box_transactions_ref ON cash_box_transactions (reference_type, reference_id);
COMMENT ON TABLE cash_box_transactions IS 'حركات الصندوق: دفتر إضافي فقط (Append-only) — يُمنع تعديله أو حذفه بـ Trigger وصلاحيات';
CREATE TRIGGER trg_cash_box_transactions_immutable BEFORE UPDATE OR DELETE ON cash_box_transactions
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['folios','folio_items','invoices','invoice_lines','deposits','cash_boxes','shifts','receipt_vouchers','expenses','payment_vouchers','order_vouchers','payments','shift_closings'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;


-- >>> migration 0009_operations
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


-- >>> migration 0010_integrations_system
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


-- >>> migration 0011_rls
-- 0011_rls: تفعيل Row Level Security على كل الجداول التشغيلية + السياسات + الصلاحيات
-- الأدوار (تُنشأ في تهيئة العنقود): postgres (التطبيق، بلا BYPASSRLS)، postgres (قراءة)، postgres (المالك)، backup
-- السياسات تعتمد على: app.tenant_id، app.branch_ids، app.bypass_branch (تضبطها طبقة withTenantTx لكل معاملة)

-- ============================================================
-- 1) الصلاحيات الأساسية
-- ============================================================
GRANT USAGE ON SCHEMA public TO postgres, postgres;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO postgres;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO postgres;

-- permissions: مرجع عام للقراءة فقط
REVOKE ALL ON TABLE permissions FROM postgres, postgres;
GRANT SELECT ON TABLE permissions TO postgres, postgres;

-- الجلسات: لا وصول لدور القراءة
REVOKE ALL ON TABLE sessions FROM postgres;

-- الجداول الإضافية فقط (immutable/append-only)
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs, integration_logs, cash_box_transactions, credit_notes FROM postgres;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs, integration_logs, cash_box_transactions FROM postgres;
GRANT SELECT, INSERT ON TABLE audit_logs, integration_logs, cash_box_transactions, credit_notes TO postgres;
GRANT SELECT ON TABLE audit_logs, integration_logs, cash_box_transactions, credit_notes TO postgres;

-- أقسام الجداول المقسّمة (audit_logs_* / integration_logs_* / notifications_*):
-- RLS يُطبَّق على الجدول الأب فقط، لذا نسحب كل الصلاحيات المباشرة على الأقسام من أدوار التطبيق
-- (الوصول مسموح فقط عبر الجدول الأب حيث تُطبَّق السياسات)
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relispartition AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM postgres, postgres, PUBLIC', r.relname);
  END LOOP;
END $$;

-- دالة الترقيم: تُستدعى من التطبيق فقط (SECURITY DEFINER)
REVOKE ALL ON FUNCTION next_document_number(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION next_document_number(uuid, text, text) TO postgres;

-- جدول سجل ترحيلات Prisma ليس جزءاً من تطبيق المستأجر — يُمنع وصول أدوار التطبيق إليه
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON TABLE public._prisma_migrations FROM postgres, postgres, PUBLIC';
  END IF;
END $$;

-- ============================================================
-- 2) tenants: الصف = المستأجر الحالي
-- ============================================================
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenants_isolation ON tenants
  FOR ALL TO postgres, postgres
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());

-- ============================================================
-- 3) branches: نطاق الفرع على العمود id
-- ============================================================
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
CREATE POLICY branches_isolation ON branches
  FOR ALL TO postgres, postgres
  USING (tenant_id = app_current_tenant() AND (app_bypass_branch() OR app_has_branch(id)))
  WITH CHECK (tenant_id = app_current_tenant() AND (app_bypass_branch() OR app_has_branch(id)));

-- ============================================================
-- 4) permissions: قراءة عامة فقط (لا سياسة كتابة → مرفوضة افتراضياً)
-- ============================================================
ALTER TABLE permissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY permissions_read ON permissions FOR SELECT TO postgres, postgres USING (true);

-- ============================================================
-- 5) جداول مستوى المستأجر فقط (tenant_id = app_current_tenant())
--    users/roles/... : مستوى المستأجر (بلا تقييد فرع) — التقييد عليها بصلاحيات (PermissionsGuard)
--    user_branch_roles: مستأجر فقط أيضاً (يُقرأ لبناء نطاق الفروع قبل معرفة الفروع نفسها)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'roles', 'role_permissions', 'sessions', 'amenities', 'guests', 'guest_identities',
    'companies', 'payment_methods', 'lookup_sources', 'lookup_purposes', 'message_templates', 'webhooks'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF t = 'sessions' THEN
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I FOR ALL TO postgres USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    ELSE
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I FOR ALL TO postgres, postgres USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- 6) جداول مستوى المستأجر + فرع إلزامي (branch_id NOT NULL)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'user_branch_roles',
    'buildings', 'floors', 'unit_types', 'units', 'unit_status_history', 'unit_amenities',
    'tax_profiles', 'rate_plans', 'seasons', 'promotions',
    'reservations', 'reservation_units', 'reservation_guests', 'stays', 'stay_extensions',
    'folios', 'folio_items', 'invoices', 'invoice_lines',
    'receipt_vouchers', 'payment_vouchers', 'order_vouchers', 'deposits', 'payments',
    'cash_boxes', 'shifts', 'shift_closings', 'expenses',
    'housekeeping_tasks', 'maintenance_tickets',
    'document_sequences'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF t = 'user_branch_roles' THEN
      -- يُقرأ في مرحلة بناء السياق (AuthGuard) قبل معرفة الفروع المسموحة:
      -- تصفية المستأجر فقط (لا فرع)، لأن فرع الإسناد نفسه هو ما نستخرج منه نطاق الفروع.
      -- (مقابل ذلك: جدول users/roles بلا تصفية فرع أصلاً — والتقييد على من يملك صلاحية الإدارة.)
      EXECUTE 'CREATE POLICY tenant_isolation ON user_branch_roles FOR ALL TO postgres, postgres '
              'USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant())';
    ELSE
      EXECUTE format(
        'CREATE POLICY tenant_branch_isolation ON %I FOR ALL TO postgres, postgres '
        'USING (tenant_id = app_current_tenant() AND app_has_branch(branch_id)) '
        'WITH CHECK (tenant_id = app_current_tenant() AND app_has_branch(branch_id))', t);
    END IF;
  END LOOP;
END $$;

-- ============================================================
-- 7) جداول مستوى المستأجر + فرع اختياري (branch_id NULL = إعداد/سجل على مستوى المستأجر)
--    جدول settings: الفرع NULL مقروء للجميع، والكتابة عليه تتطلب bypass (إعدادات مركزية)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'api_keys', 'company_contracts', 'blacklist', 'integrations', 'notifications',
    'settings', 'attachments', 'domain_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_branch_isolation ON %I FOR ALL TO postgres, postgres '
      'USING (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id))) '
      'WITH CHECK (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))', t);
  END LOOP;
END $$;

-- ============================================================
-- 8) الجداول الإضافية فقط (SELECT + INSERT بلا UPDATE/DELETE)
-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_logs', 'integration_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY append_only_select ON %I FOR SELECT TO postgres, postgres '
      'USING (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))', t);
    EXECUTE format(
      'CREATE POLICY append_only_insert ON %I FOR INSERT TO postgres '
      'WITH CHECK (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY['cash_box_transactions', 'credit_notes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY append_only_select ON %I FOR SELECT TO postgres, postgres '
      'USING (tenant_id = app_current_tenant() AND app_has_branch(branch_id))', t);
    EXECUTE format(
      'CREATE POLICY append_only_insert ON %I FOR INSERT TO postgres '
      'WITH CHECK (tenant_id = app_current_tenant() AND app_has_branch(branch_id))', t);
  END LOOP;
END $$;

-- ============================================================
-- 9) فحص سريع: يجب أن تكون كل الجداول في public (عدا _prisma_migrations) مفعّلة RLS
--    (اختبار آلي في tests/rls.test.ts يتحقق من ذلك)
-- ============================================================


-- >>> migration 0012_views
-- 0012_views: Views و Materialized Views للوحة المعلومات والتقارير الأساسية
-- كل الـ Views بـ security_invoker = true لاحترام RLS على الجداول الأساسية.
-- الـ MV لا يدعم RLS، لذا لا تُمنح صلاحية مباشرة لأدوار التطبيق؛ القراءة عبر v_dashboard_daily المُفلترة.

-- ============================================================
-- 1) لوحة الوحدات (حالة مشتقة للعرض)
-- ============================================================
CREATE VIEW v_unit_board WITH (security_invoker = true) AS
SELECT
  u.id AS unit_id, u.tenant_id, u.branch_id, u.code AS unit_code, u.name AS unit_name,
  u.unit_type_id, ut.name_ar AS unit_type_name,
  u.building_id, b.name_ar AS building_name,
  u.floor_id, f.floor_number,
  u.status AS housekeeping_status, u.is_active,
  CASE
    WHEN u.status IN ('out_of_order', 'maintenance') THEN u.status::text
    WHEN s.id IS NOT NULL THEN 'occupied'
    WHEN EXISTS (
      SELECT 1 FROM reservation_units ru
      WHERE ru.unit_id = u.id AND ru.deleted_at IS NULL AND ru.status = 'reserved'
        AND ru.check_in < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh'
        AND ru.check_out > date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
    ) THEN 'awaiting_checkin'
    WHEN u.status = 'vacant_dirty' THEN 'vacant_dirty'
    ELSE 'vacant_clean'
  END AS board_status,
  s.id AS current_stay_id,
  s.reservation_id AS current_reservation_id,
  s.guest_id AS current_guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS current_guest_name,
  s.actual_check_in,
  s.expected_check_out
FROM units u
JOIN unit_types ut ON ut.id = u.unit_type_id
JOIN buildings b ON b.id = u.building_id
JOIN floors f ON f.id = u.floor_id
LEFT JOIN LATERAL (
  SELECT st.id, st.reservation_id, st.guest_id, st.actual_check_in, st.expected_check_out
  FROM stays st
  WHERE st.unit_id = u.id AND st.status = 'in_house' AND st.deleted_at IS NULL
  ORDER BY st.actual_check_in DESC
  LIMIT 1
) s ON true
LEFT JOIN guests g ON g.id = s.guest_id
WHERE u.deleted_at IS NULL;
COMMENT ON VIEW v_unit_board IS 'لوحة الوحدات: board_status مشتقة (occupied/awaiting_checkin/vacant_dirty/vacant_clean/out_of_order/maintenance)';

-- ============================================================
-- 2) وصول اليوم
-- ============================================================
CREATE VIEW v_today_arrivals WITH (security_invoker = true) AS
SELECT
  r.id AS reservation_id, r.tenant_id, r.branch_id, r.reservation_number, r.status,
  r.check_in, r.check_out, r.adults, r.children, r.rental_mode,
  r.total_amount, r.paid_amount, r.balance,
  ru.id AS reservation_unit_id, ru.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  r.guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  r.company_id, co.name_ar AS company_name,
  s.id AS stay_id
FROM reservations r
JOIN reservation_units ru ON ru.reservation_id = r.id AND ru.deleted_at IS NULL AND ru.status IN ('reserved', 'checked_in')
LEFT JOIN units u ON u.id = ru.unit_id
LEFT JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = r.guest_id
LEFT JOIN companies co ON co.id = r.company_id
LEFT JOIN stays s ON s.reservation_unit_id = ru.id AND s.status = 'in_house' AND s.deleted_at IS NULL
WHERE r.deleted_at IS NULL
  AND r.status IN ('tentative', 'confirmed')
  AND ru.check_in >= date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
  AND ru.check_in < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh';
COMMENT ON VIEW v_today_arrivals IS 'حجوزات الوصول المتوقعة اليوم (توقيت الرياض) — تبويب الوصول في لوحة المعلومات';

-- ============================================================
-- 3) مغادرة اليوم
-- ============================================================
CREATE VIEW v_today_departures WITH (security_invoker = true) AS
SELECT
  s.id AS stay_id, s.tenant_id, s.branch_id, s.reservation_id, r.reservation_number,
  s.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  s.guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  s.actual_check_in, s.expected_check_out,
  CASE WHEN s.expected_check_out < now() THEN true ELSE false END AS is_overdue
FROM stays s
JOIN reservations r ON r.id = s.reservation_id
JOIN units u ON u.id = s.unit_id
JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = s.guest_id
WHERE s.deleted_at IS NULL
  AND s.status = 'in_house'
  AND s.expected_check_out >= date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
  AND s.expected_check_out < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh';
COMMENT ON VIEW v_today_departures IS 'المغادرون المتوقعون اليوم — is_overdue = تجاوز وقت المغادرة (متأخر عن الخروج)';

-- ============================================================
-- 4) النزلاء المقيمون حالياً
-- ============================================================
CREATE VIEW v_in_house_guests WITH (security_invoker = true) AS
SELECT
  s.id AS stay_id, s.tenant_id, s.branch_id, s.reservation_id, r.reservation_number,
  s.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  s.guest_id, g.phone, g.guest_type,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  s.actual_check_in, s.expected_check_out, s.adults, s.children
FROM stays s
JOIN reservations r ON r.id = s.reservation_id
JOIN units u ON u.id = s.unit_id
JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = s.guest_id
WHERE s.deleted_at IS NULL AND s.status = 'in_house';
COMMENT ON VIEW v_in_house_guests IS 'النزلاء المقيمون حالياً (الإقامات النشطة)';

-- ============================================================
-- 5) الملخص المالي للحجوزات
-- ============================================================
CREATE VIEW v_reservation_financials WITH (security_invoker = true) AS
SELECT
  r.id AS reservation_id, r.tenant_id, r.branch_id, r.reservation_number, r.status, r.currency,
  r.total_amount, r.paid_amount AS recorded_paid_amount, r.balance AS recorded_balance,
  COALESCE(fi.charges, 0) AS folio_charges,
  COALESCE(fi.tax, 0) AS folio_tax,
  COALESCE(p.receipts, 0) AS receipts_total,
  COALESCE(d.held, 0) AS deposits_held,
  COALESCE(fi.charges, 0) + COALESCE(fi.tax, 0) - COALESCE(p.receipts, 0) AS computed_balance
FROM reservations r
LEFT JOIN (
  SELECT f.reservation_id,
         SUM(x.line_total) FILTER (WHERE x.item_type NOT IN ('tax', 'discount') AND NOT x.is_voided) AS charges,
         SUM(x.tax_amount) FILTER (WHERE x.item_type NOT IN ('tax', 'discount') AND NOT x.is_voided) AS tax
  FROM folios f
  JOIN folio_items x ON x.folio_id = f.id AND x.deleted_at IS NULL
  WHERE f.deleted_at IS NULL AND f.reservation_id IS NOT NULL
  GROUP BY f.reservation_id
) fi ON fi.reservation_id = r.id
LEFT JOIN (
  SELECT p.reservation_id, SUM(p.amount) AS receipts
  FROM payments p
  WHERE p.deleted_at IS NULL AND p.status = 'completed' AND p.direction = 'receipt' AND p.reservation_id IS NOT NULL
  GROUP BY p.reservation_id
) p ON p.reservation_id = r.id
LEFT JOIN (
  SELECT d.reservation_id, SUM(d.amount - d.applied_amount - d.refunded_amount) AS held
  FROM deposits d
  WHERE d.deleted_at IS NULL AND d.status IN ('held', 'partially_applied')
  GROUP BY d.reservation_id
) d ON d.reservation_id = r.id
WHERE r.deleted_at IS NULL;
COMMENT ON VIEW v_reservation_financials IS 'أرصدة الحجوزات: folio_charges + folio_tax - receipts_total = computed_balance (مدين موجب/دائن سالب)';

-- ============================================================
-- 6) أرصدة الصناديق
-- ============================================================
CREATE VIEW v_cashbox_balances WITH (security_invoker = true) AS
SELECT
  cb.id AS cash_box_id, cb.tenant_id, cb.branch_id, cb.code, cb.name_ar, cb.opening_balance,
  cb.current_balance AS recorded_balance, cb.is_active,
  COALESCE(t.cash_in, 0) AS total_in,
  COALESCE(t.cash_out, 0) AS total_out,
  cb.opening_balance + COALESCE(t.cash_in, 0) - COALESCE(t.cash_out, 0) AS computed_balance
FROM cash_boxes cb
LEFT JOIN (
  SELECT cash_box_id,
         SUM(amount) FILTER (WHERE direction = 'in') AS cash_in,
         SUM(amount) FILTER (WHERE direction = 'out') AS cash_out
  FROM cash_box_transactions
  GROUP BY cash_box_id
) t ON t.cash_box_id = cb.id
WHERE cb.deleted_at IS NULL;
COMMENT ON VIEW v_cashbox_balances IS 'رصيد الصندوق: المبدئي + الوارد - الصادر (من دفتر الحركات)';

-- ============================================================
-- 7) Timeline الحجوزات (وحدات الحجز)
-- ============================================================
CREATE VIEW v_reservation_timeline WITH (security_invoker = true) AS
SELECT
  ru.id AS reservation_unit_id, ru.tenant_id, ru.branch_id, ru.reservation_id, r.reservation_number,
  r.status AS reservation_status, ru.status AS unit_status,
  ru.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
  ru.check_in, ru.check_out, ru.rate, ru.rental_mode,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS guest_name,
  r.balance, r.currency
FROM reservation_units ru
JOIN reservations r ON r.id = ru.reservation_id
JOIN units u ON u.id = ru.unit_id
JOIN unit_types ut ON ut.id = u.unit_type_id
LEFT JOIN guests g ON g.id = coalesce(ru.guest_id, r.guest_id)
WHERE ru.deleted_at IS NULL AND r.deleted_at IS NULL;
COMMENT ON VIEW v_reservation_timeline IS 'Timeline/Gantt: كل وحدة حجز مع فترة الحجز وحالة الوحدة والحجز';

-- ============================================================
-- 8) Materialized View: لوحة المعلومات اليومية لكل فرع
-- ============================================================
CREATE MATERIALIZED VIEW mv_branch_dashboard_daily AS
WITH today AS (
  SELECT
    (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh'))::date AS d,
    date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh' AS day_start,
    (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh' AS day_end
),
units AS (
  SELECT tenant_id, branch_id,
         COUNT(*) FILTER (WHERE is_active) AS total_units,
         COUNT(*) FILTER (WHERE is_active AND status = 'occupied') AS occupied_units,
         COUNT(*) FILTER (WHERE is_active AND status IN ('vacant_clean', 'vacant_dirty')) AS vacant_units,
         COUNT(*) FILTER (WHERE is_active AND status IN ('out_of_order', 'maintenance')) AS out_of_order_units
  FROM units WHERE deleted_at IS NULL GROUP BY tenant_id, branch_id
),
rev AS (
  SELECT fi.tenant_id, fi.branch_id,
         COALESCE(SUM(fi.line_total) FILTER (WHERE fi.item_type NOT IN ('tax', 'discount') AND NOT fi.is_voided), 0) AS revenue_today,
         COALESCE(SUM(fi.line_total) FILTER (WHERE fi.item_type = 'room_charge' AND NOT fi.is_voided), 0) AS room_revenue_today,
         COALESCE(SUM(fi.tax_amount) FILTER (WHERE NOT fi.is_voided), 0) AS tax_today
  FROM folio_items fi, today
  WHERE fi.deleted_at IS NULL AND fi.posted_at >= today.day_start AND fi.posted_at < today.day_end
  GROUP BY fi.tenant_id, fi.branch_id
),
pay AS (
  SELECT p.tenant_id, p.branch_id,
         COALESCE(SUM(p.amount) FILTER (WHERE p.direction IN ('receipt', 'deposit_receipt')), 0) AS collections_today,
         COALESCE(SUM(p.amount) FILTER (WHERE p.direction IN ('payment', 'deposit_refund', 'refund')), 0) AS payouts_today
  FROM payments p, today
  WHERE p.deleted_at IS NULL AND p.status = 'completed' AND p.paid_at >= today.day_start AND p.paid_at < today.day_end
  GROUP BY p.tenant_id, p.branch_id
),
arr AS (
  SELECT ru.tenant_id, ru.branch_id, COUNT(*) AS arrivals_today
  FROM reservation_units ru, today
  WHERE ru.deleted_at IS NULL AND ru.status = 'reserved'
    AND ru.check_in >= today.day_start AND ru.check_in < today.day_end
  GROUP BY ru.tenant_id, ru.branch_id
),
dep AS (
  SELECT s.tenant_id, s.branch_id, COUNT(*) AS departures_today
  FROM stays s, today
  WHERE s.deleted_at IS NULL AND s.status = 'in_house'
    AND s.expected_check_out >= today.day_start AND s.expected_check_out < today.day_end
  GROUP BY s.tenant_id, s.branch_id
)
SELECT
  b.tenant_id, b.id AS branch_id, today.d AS metric_date,
  COALESCE(u.total_units, 0) AS total_units,
  COALESCE(u.occupied_units, 0) AS occupied_units,
  COALESCE(u.vacant_units, 0) AS vacant_units,
  COALESCE(u.out_of_order_units, 0) AS out_of_order_units,
  CASE WHEN COALESCE(u.total_units, 0) > 0 THEN ROUND(u.occupied_units::numeric / u.total_units * 100, 2) ELSE 0 END AS occupancy_rate,
  COALESCE(rev.revenue_today, 0) AS revenue_today,
  COALESCE(rev.room_revenue_today, 0) AS room_revenue_today,
  COALESCE(rev.tax_today, 0) AS tax_today,
  COALESCE(pay.collections_today, 0) AS collections_today,
  COALESCE(pay.payouts_today, 0) AS payouts_today,
  CASE WHEN COALESCE(u.occupied_units, 0) > 0 THEN ROUND(COALESCE(rev.room_revenue_today, 0) / u.occupied_units, 2) ELSE 0 END AS adr,
  CASE WHEN COALESCE(u.total_units, 0) > 0 THEN ROUND(COALESCE(rev.room_revenue_today, 0) / u.total_units, 2) ELSE 0 END AS revpar,
  COALESCE(arr.arrivals_today, 0) AS arrivals_today,
  COALESCE(dep.departures_today, 0) AS departures_today
FROM branches b
CROSS JOIN today
LEFT JOIN units u ON u.branch_id = b.id AND u.tenant_id = b.tenant_id
LEFT JOIN rev ON rev.branch_id = b.id AND rev.tenant_id = b.tenant_id
LEFT JOIN pay ON pay.branch_id = b.id AND pay.tenant_id = b.tenant_id
LEFT JOIN arr ON arr.branch_id = b.id AND arr.tenant_id = b.tenant_id
LEFT JOIN dep ON dep.branch_id = b.id AND dep.tenant_id = b.tenant_id
WHERE b.deleted_at IS NULL;

CREATE UNIQUE INDEX uq_mv_branch_dashboard_daily ON mv_branch_dashboard_daily (tenant_id, branch_id, metric_date);
COMMENT ON MATERIALIZED VIEW mv_branch_dashboard_daily IS 'لقطة يومية: إشغال، إيراد، مقبوضات/مدفوعات، ADR، RevPAR، وصول/مغادرة — تُحدَّث عبر refresh_dashboard_views()';

-- واجهة آمنة للـ MV تحترم عزل المستأجر/الفرع (الـ MV نفسه بلا RLS ولا صلاحيات مباشرة لأدوار التطبيق).
-- ملاحظة: security_invoker = false مقصودة هنا لأن المستدعي لا يملك صلاحية على الـ MV؛
-- العزل مضمون بشرط WHERE أدناه (tenant + الفروع المسموحة من متغيرات الجلسة).
CREATE VIEW v_dashboard_daily WITH (security_invoker = false) AS
SELECT m.*
FROM mv_branch_dashboard_daily m
WHERE m.tenant_id = app_current_tenant()
  AND (app_bypass_branch() OR app_has_branch(m.branch_id));
COMMENT ON VIEW v_dashboard_daily IS 'لوحة المعلومات اليومية لكل فرع — مفلترة بالمستأجر والفروع المسموحة';

CREATE OR REPLACE FUNCTION refresh_dashboard_views() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- REFRESH ... CONCURRENTLY غير مسموح داخل دالة/معاملة؛ نستخدم REFRESH العادي (قفل قصير على MV صغير)
  REFRESH MATERIALIZED VIEW mv_branch_dashboard_daily;
END;
$$;
COMMENT ON FUNCTION refresh_dashboard_views() IS 'تحديث Materialized View للوحة المعلومات (يُستدعى من عامل دوري أو بعد أحداث مالية/تشغيلية)';

-- ============================================================
-- الصلاحيات
-- ============================================================
GRANT SELECT ON v_unit_board, v_today_arrivals, v_today_departures, v_in_house_guests,
  v_reservation_financials, v_cashbox_balances, v_reservation_timeline, v_dashboard_daily
  TO postgres, postgres;
REVOKE ALL ON mv_branch_dashboard_daily FROM postgres, postgres, PUBLIC;
REVOKE ALL ON FUNCTION refresh_dashboard_views() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION refresh_dashboard_views() TO postgres;


-- >>> migration 0013_access_phase2
-- 0013_access_phase2: هيكل الجلسات لدورة المصادقة الكاملة (مع/بدون 2FA)
-- stage: 2fa_pending (بعد كلمة المرور الصحيحة، ينتظر OTP) → active (بعد التحقق الكامل)
-- revoked_by: من قام بإبطال الجلسة (المستخدم نفسه / أدمن / إعادة استخدام الرمز)

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT '2fa_pending'
    CHECK (stage IN ('2fa_pending', 'active')),
  ADD COLUMN IF NOT EXISTS revoked_by uuid;

-- revoked_reason (موجود من 0002 كـ text بلا قيد) — نضيف قيد القيم المعتمدة (مُدرج لاعتبارات الاستعلام والتقارير)
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_revoked_reason_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_revoked_reason_check
  CHECK (revoked_reason IS NULL OR revoked_reason IN (
    'logout', 'password_changed', 'user_revoked', 'user_revoked_all', 'admin_revoked',
    'rotated', 'refresh_reuse', 'expired', 'account_locked'
  ));

CREATE INDEX IF NOT EXISTS ix_sessions_user_active ON sessions (user_id) WHERE revoked_at IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions (expires_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_users_locked ON users (tenant_id) WHERE locked_until IS NOT NULL AND deleted_at IS NULL;


-- >>> migration 0014_units_pricing_phase3
-- 0014_units_pricing_phase3: متطلبات المرحلة 3 (الوحدات وأنواعها والأسعار + لوحة حالة الوحدات)
--
-- التبرير (فجوات مقابل المخطط المعتمد 0003/0004/0007):
--   1) rate_plans: لا يوجد عمود للسعر الأسبوعي (المطلوب: يومي/أسبوعي/شهري/سنوي) ولا سعر نهاية الأسبوع،
--      كما أن CHECK(base_price >= 0) يمنع خطة شهرية/سنوية بسعر 0.
--      → نستبدل القيد بـ (base_price >= 0 OR monthly_price >= 0 OR yearly_price >= 0) ونضيف weekly_price.
--   2) seasons: لا يوجد تسعير مختلف لأيام الأسبوع (نهاية الأسبوع) ولا ربط اختياري بنوع وحدة.
--      → نضيف adjustment_amount (مبلغ ثابت) + weekend_adjustment_* (تعديل يُطبَّق للخميس/الجمعة) + unit_type_id اختياري.
--   3) tax_profiles: لا يوجد "رسوم أخرى قابلة للضبط" (خدمة/بلدية/نظافة) مع طريقة احتساب ونسبة شاملة.
--      → نضيف extra_fee_* (اسم/نوع/قيمة/شامل الضريبة) + tax_included_in_price? موجود مسبقاً prices_include_vat.
--   4) unit_types: لا يوجد "عدد الأسرّة" ولا "الصور".
--      → نضيف beds (smallint) + images (jsonb مصفوفة URLs) + amenity_ids تكرار للسهولة (علاقة N×N عبر unit_types_amenities).
--   5) units: لا يوجد "حالة تنظيف" مستقلة عن الحالة التشغيلية (مطلوب: نظيفة/متسخة/قيد التنظيف/تم التفتيش)
--      ولا "علامات" (مقفلة/تحتاج صيانة) ولا "type" للتأثير على RLS.
--      → نضيف cleaning_status + cleaning_updated_at + flags (jsonb) + maintenance_flag boolean.
--   6) unit_status_history: كافٍ كما هو (from/to/changed_by/changed_at/reason) — لا تغيير.
--   7) صلاحيات جديدة: units.create/update/delete/bulk, unit_types.*, rates.view/manage, promotions.*, unit_status.change/history.view
--      المسجَّلة في seeders (ليست schema).
--   8) v_unit_board: يحتاج إرجاع cleaning_status/flags لتعتمد عليه الواجهة.
--      → نعيد إنشاء الـ view (مع الحفاظ على نفس الأعمدة السابقة) بجعل رؤوس العناوين (العناوين الحالية).
--   9) دالة إحصاء لوحة الوحدات (board_counts) لا داعي لها كـ view — تُحسب في الاستعلام.

-- ============================================================
-- 1) rate_plans: أسعار يومي/أسبوعي/شهري/سنوي + سعر نهاية الأسبوع
-- ============================================================
ALTER TABLE rate_plans
  ADD COLUMN IF NOT EXISTS weekly_price      numeric(14,2) CHECK (weekly_price IS NULL OR weekly_price >= 0),
  ADD COLUMN IF NOT EXISTS monthly_price     numeric(14,2) CHECK (monthly_price IS NULL OR monthly_price >= 0),
  ADD COLUMN IF NOT EXISTS yearly_price      numeric(14,2) CHECK (yearly_price IS NULL OR yearly_price >= 0),
  ADD COLUMN IF NOT EXISTS weekend_price     numeric(14,2) CHECK (weekend_price IS NULL OR weekend_price >= 0),
  ADD COLUMN IF NOT EXISTS weekend_days      smallint[] NOT NULL DEFAULT ARRAY[4, 5],
  ADD COLUMN IF NOT EXISTS company_id        uuid REFERENCES companies(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS company_contract_id uuid REFERENCES company_contracts(id) ON DELETE SET NULL;
ALTER TABLE rate_plans ALTER COLUMN base_price SET DEFAULT 0;
ALTER TABLE rate_plans DROP CONSTRAINT IF EXISTS rate_plans_base_price_check;
ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_price_any CHECK (
  base_price >= 0 OR (weekly_price IS NOT NULL AND weekly_price >= 0)
  OR (monthly_price IS NOT NULL AND monthly_price >= 0) OR (yearly_price IS NOT NULL AND yearly_price >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_rate_plans_unit_type_code ON rate_plans (branch_id, unit_type_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_rate_plans_company ON rate_plans (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;

-- ============================================================
-- 2) seasons: تعديل مبلغ ثابت + نهاية الأسبوع + نوع وحدة اختياري (NULL = كل الأنواع)
-- ============================================================
ALTER TABLE seasons
  ADD COLUMN IF NOT EXISTS adjustment_amount_type boolean NOT NULL DEFAULT false;
ALTER TABLE seasons
  ADD COLUMN IF NOT EXISTS weekend_adjustment_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (weekend_adjustment_value >= 0),
  ADD COLUMN IF NOT EXISTS weekend_days smallint[] NOT NULL DEFAULT ARRAY[4, 5],
  ADD COLUMN IF NOT EXISTS unit_type_id uuid REFERENCES unit_types(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS ix_seasons_unit_type ON seasons (unit_type_id) WHERE unit_type_id IS NOT NULL;
COMMENT ON COLUMN seasons.adjustment_amount_type IS 'false = adjustment_value نسبة %، true = adjustment_value مبلغ ثابت';
COMMENT ON COLUMN seasons.weekend_days IS 'أيام نهاية الأسبوع بتسمية ISO (1=الاثنين … 7=الأحد) — افتراضياً الخميس والجمعة (4,5)';

-- ============================================================
-- 3) tax_profiles: رسوم أخرى قابلة للضبط (خدمة/بلدية/نظافة) + طريقة الاحتساب
-- ============================================================
ALTER TABLE tax_profiles
  ADD COLUMN IF NOT EXISTS extra_fee_name     text,
  ADD COLUMN IF NOT EXISTS extra_fee_type     text NOT NULL DEFAULT 'none' CHECK (extra_fee_type IN ('none', 'percent', 'per_night')),
  ADD COLUMN IF NOT EXISTS extra_fee_value    numeric(14,2) NOT NULL DEFAULT 0 CHECK (extra_fee_value >= 0),
  ADD COLUMN IF NOT EXISTS extra_fee_taxable  boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS extra_fee_min_nights smallint NOT NULL DEFAULT 1 CHECK (extra_fee_min_nights >= 0);
COMMENT ON COLUMN tax_profiles.extra_fee_type IS 'none = بلا رسوم، percent = نسبة من الإيجار، per_night = مبلغ لكل ليلة';
COMMENT ON COLUMN tax_profiles.extra_fee_taxable IS 'true = تُضاف الرسوم إلى الوعاء الضريبي (تُطبَّق عليها الضريبة)';
COMMENT ON COLUMN tax_profiles.extra_fee_min_nights IS 'رسوم الليالي تُحتسب إذا كانت مدة الإقامة ≥ هذا الحد الأدنى (0 = دائماً)';

-- ============================================================
-- 4) unit_types: عدد الأسرّة + الصور + مرافق على مستوى النوع (many-to-many)
-- ============================================================
ALTER TABLE unit_types
  ADD COLUMN IF NOT EXISTS beds        smallint NOT NULL DEFAULT 1 CHECK (beds >= 0),
  ADD COLUMN IF NOT EXISTS images      jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS sort_order  smallint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS unit_type_amenities (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id      uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  unit_type_id   uuid NOT NULL REFERENCES unit_types(id) ON DELETE CASCADE,
  amenity_id     uuid NOT NULL REFERENCES amenities(id) ON DELETE RESTRICT,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid,
  updated_by     uuid,
  deleted_at     timestamptz,
  version        integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_type_amenities ON unit_type_amenities (unit_type_id, amenity_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_unit_type_amenities_tenant_branch ON unit_type_amenities (tenant_id, branch_id);
DROP TRIGGER IF EXISTS trg_unit_type_amenities_audit ON unit_type_amenities;
CREATE TRIGGER trg_unit_type_amenities_audit BEFORE UPDATE ON unit_type_amenities FOR EACH ROW EXECUTE FUNCTION set_row_audit();

-- ============================================================
-- 5) units: حالة التنظيف المستقلة + العلامات/الأيقونات
-- ============================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cleaning_status') THEN
    CREATE TYPE cleaning_status AS ENUM ('clean', 'dirty', 'cleaning', 'inspected');
  END IF;
END $$;
ALTER TABLE units
  ADD COLUMN IF NOT EXISTS cleaning_status      cleaning_status NOT NULL DEFAULT 'clean',
  ADD COLUMN IF NOT EXISTS cleaning_updated_at  timestamptz,
  ADD COLUMN IF NOT EXISTS flags                jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS needs_maintenance    boolean NOT NULL DEFAULT false;
-- تهيئة الحالة من الحالة التشغيلية الحالية (vacant_dirty → dirty، وإلا clean)
UPDATE units SET cleaning_status = 'dirty' WHERE status = 'vacant_dirty' AND cleaning_status = 'clean';
CREATE INDEX IF NOT EXISTS ix_units_cleaning ON units (tenant_id, branch_id, cleaning_status) WHERE deleted_at IS NULL;
COMMENT ON COLUMN units.cleaning_status IS 'حالة التنظيف المستقلة (نظيفة/متسخة/قيد التنظيف/تم التفتيش)';
COMMENT ON COLUMN units.flags IS 'علامات/أيقونات: {"locked":true, "needsMaintenance":true, "vip":true, ...}';

-- ============================================================
-- 6) v_unit_board: إضافة cleaning_status/flags/is_active للمستهلك الأمامي
-- ============================================================
DROP VIEW IF EXISTS v_unit_board;
CREATE VIEW v_unit_board WITH (security_invoker = true) AS
SELECT
  u.id AS unit_id, u.tenant_id, u.branch_id, u.code AS unit_code, u.name AS unit_name,
  u.unit_type_id, ut.name_ar AS unit_type_name, ut.code AS unit_type_code,
  u.building_id, b.name_ar AS building_name,
  u.floor_id, f.floor_number,
  u.status AS housekeeping_status, u.cleaning_status, u.is_active, u.flags,
  CASE
    WHEN u.status IN ('out_of_order', 'maintenance') THEN u.status::text
    WHEN s.id IS NOT NULL THEN 'occupied'
    WHEN EXISTS (
      SELECT 1 FROM reservation_units ru
      WHERE ru.unit_id = u.id AND ru.deleted_at IS NULL AND ru.status = 'reserved'
        AND ru.check_in < (date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') + interval '1 day') AT TIME ZONE 'Asia/Riyadh'
        AND ru.check_out > date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
    ) THEN 'awaiting_checkin'
    WHEN u.status = 'vacant_dirty' THEN 'vacant_dirty'
    ELSE 'vacant_clean'
  END AS board_status,
  s.id AS current_stay_id,
  s.reservation_id AS current_reservation_id,
  s.guest_id AS current_guest_id,
  NULLIF(trim(coalesce(g.first_name_ar, '') || ' ' || coalesce(g.father_name_ar, '') || ' ' ||
              coalesce(g.grandfather_name_ar, '') || ' ' || coalesce(g.family_name_ar, '')), '') AS current_guest_name,
  s.actual_check_in,
  s.expected_check_out
FROM units u
JOIN unit_types ut ON ut.id = u.unit_type_id
JOIN buildings b ON b.id = u.building_id
JOIN floors f ON f.id = u.floor_id
LEFT JOIN LATERAL (
  SELECT st.id, st.reservation_id, st.guest_id, st.actual_check_in, st.expected_check_out
  FROM stays st
  WHERE st.unit_id = u.id AND st.status = 'in_house' AND st.deleted_at IS NULL
  ORDER BY st.actual_check_in DESC
  LIMIT 1
) s ON true
LEFT JOIN guests g ON g.id = s.guest_id
WHERE u.deleted_at IS NULL;

-- ============================================================
-- 7) RLS للجدول الجديد unit_type_amenities (إلزامي الفرع)
-- ============================================================
ALTER TABLE unit_type_amenities ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_branch_isolation ON unit_type_amenities;
CREATE POLICY tenant_branch_isolation ON unit_type_amenities FOR ALL TO postgres, postgres
  USING (tenant_id = app_current_tenant() AND app_has_branch(branch_id))
  WITH CHECK (tenant_id = app_current_tenant() AND app_has_branch(branch_id));

-- ============================================================
-- 8) الصلاحيات للجدول والـ View الجديدين (0014 بعد 0011/0012)
-- ============================================================
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE unit_type_amenities TO postgres;
GRANT SELECT ON TABLE unit_type_amenities TO postgres;
GRANT SELECT ON v_unit_board TO postgres, postgres;


-- >>> migration 0015_phase3_grants
-- 0015_phase3_grants: منح صلاحيات الجدول والـ View المُنشأين في 0014 لأدوار التطبيق
-- (0014 أُعيد إنشاء v_unit_board بعد ترحيل الصلاحيات 0012، وأنشأ جدول unit_type_amenities بعد 0011)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE unit_type_amenities TO postgres;
GRANT SELECT ON TABLE unit_type_amenities TO postgres;
GRANT SELECT ON v_unit_board TO postgres, postgres;


-- >>> migration 0016_phase4_frontdesk_crm_billing
-- 0016_phase4_frontdesk_crm_billing: متطلبات المرحلة 4 (الحجز، العملاء CRM، خدمة الغرف والصيانة، المالية)
--
-- الفجوات مقابل المخطط 0005–0012:
--   1) الموردون (suppliers): غير موجودين أصلاً — جدول مستوى المستأجر + متعاقدون مع الشركات (اختياري).
--   2) إعدادات إصدار الفاتورة: اسم البائع/الرقم الضريبي/العنوان تُقرأ من إعدادات org.invoice_* (tenant-level)
--      مع سقوط إلى branches.* — نزرع القيم الافتراضية هنا لتكون الفواتير الجديدة متوافقة مع ZATCA.
--   3) إعدادات العملاء والفروع: إعادة ترقيم مسموح بها — لا تغيير.
--   4) صلاحيات/RLS/أدوار postgres/postgres للجدول الجديد + إعدادات.
--   5) عمود maintenance_tickets.out_of_order_auto: لا حاجة — القيمة out_of_order الحالية كافية (نُسجّل الحالة السابقة
--      في سجل الحالة unit_status_history عند الإيقاف التلقائي ونستعيد الشاغرة عند الإغلاق).
--   6) cash_boxes.opening_balance/current_balance/uq_shifts_open_per_cashbox جاهزة لإقفال الوردية.
--   7) فهارس مساعدة لاستعلامات المرحلة 4: بحث العملاء ببطاقة وصول + فهارس الحجوزات بحسب التاريخ والفرع.

-- ============================================================
-- 1) الموردون (suppliers) — مستوى المستأجر (مشتركون بين الفروع)
-- ============================================================
CREATE TABLE IF NOT EXISTS suppliers (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code          text NOT NULL,
  name_ar       text NOT NULL,
  name_en       text,
  category      text,
  contact_person text,
  phone         text,
  email         citext,
  address       text,
  vat_number    text CHECK (vat_number IS NULL OR vat_number ~ '^[0-9]{15}$'),
  cr_number     text,
  payment_terms_days smallint NOT NULL DEFAULT 0 CHECK (payment_terms_days >= 0),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'blocked')),
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz,
  version       integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_tenant_code ON suppliers (tenant_id, code) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_suppliers_name_trgm ON suppliers USING gin (name_ar gin_trgm_ops);
CREATE INDEX IF NOT EXISTS ix_suppliers_tenant ON suppliers (tenant_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE suppliers IS 'الموردون: قائمة موحّدة بين الفروع (مستلزمات الضيافة، النظافة، الصيانة، ...)';

-- ============================================================
-- 2) إعدادات منشأة الفاتورة (ZATCA) على مستوى المستأجر — مع سقوط للفروع
-- ============================================================
INSERT INTO settings (tenant_id, branch_id, key, value, description)
SELECT t.id, NULL, 'org.invoice_seller_name', to_jsonb(t.name_ar), 'اسم البائع في الفاتورة الضريبية'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.branch_id IS NULL AND s.key = 'org.invoice_seller_name' AND s.deleted_at IS NULL);

INSERT INTO settings (tenant_id, branch_id, key, value, description)
SELECT t.id, NULL, 'org.invoice_vat_number', to_jsonb(COALESCE(t.vat_number, '300000000000003')), 'الرقم الضريبي للمنشأة (ZATCA)'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.branch_id IS NULL AND s.key = 'org.invoice_vat_number' AND s.deleted_at IS NULL);

INSERT INTO settings (tenant_id, branch_id, key, value, description)
SELECT t.id, NULL, 'org.invoice_seller_address', to_jsonb(COALESCE((SELECT b.address FROM branches b WHERE b.tenant_id = t.id AND b.deleted_at IS NULL ORDER BY b.is_default DESC, b.code LIMIT 1), 'الرياض — المملكة العربية السعودية')), 'عنوان البائع في الفاتورة الضريبية'
  FROM tenants t
 WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.tenant_id = t.id AND s.branch_id IS NULL AND s.key = 'org.invoice_seller_address' AND s.deleted_at IS NULL);

-- ============================================================
-- 2.5) العملاء: ربط العميل بشركة متعاقدة (اختياري) + ملاحظات العملاء (ملف موحّد)
-- ============================================================
ALTER TABLE guests
  ADD COLUMN IF NOT EXISTS company_id uuid REFERENCES companies(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS ix_guests_company ON guests (company_id) WHERE company_id IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS guest_notes (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id   uuid REFERENCES branches(id) ON DELETE RESTRICT,
  guest_id    uuid NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  note        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_by  uuid,
  deleted_at  timestamptz,
  version     integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS ix_guest_notes_guest ON guest_notes (guest_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_guest_notes_tenant ON guest_notes (tenant_id, guest_id) WHERE deleted_at IS NULL;
ALTER TABLE guest_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_branch_isolation ON guest_notes;
CREATE POLICY tenant_branch_isolation ON guest_notes FOR ALL TO postgres, postgres
  USING (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)))
  WITH CHECK (tenant_id = app_current_tenant() AND (branch_id IS NULL OR app_bypass_branch() OR app_has_branch(branch_id)));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE guest_notes TO postgres;
GRANT SELECT ON TABLE guest_notes TO postgres;
DROP TRIGGER IF EXISTS trg_guest_notes_audit ON guest_notes;
CREATE TRIGGER trg_guest_notes_audit BEFORE UPDATE ON guest_notes FOR EACH ROW EXECUTE FUNCTION set_row_audit();
COMMENT ON TABLE guest_notes IS 'ملاحظات العملاء في الملف الموحّد (مشتركة بين الفروع)';

-- ============================================================
-- 3) فهارس مساعدة
-- ============================================================
-- بحث بطاقة الوصول (صورة/لوحة سيارة/هاتف) — فهرس trgm على لوحة السيارة والدولة/المدينة موجودة في 0006
CREATE INDEX IF NOT EXISTS ix_guests_tenant_class ON guests (tenant_id, guest_class) WHERE deleted_at IS NULL;
-- الحجوزات: البحث برقم الحجز الخارجي والالتزام عند إعادة التسكين
CREATE INDEX IF NOT EXISTS ix_reservations_tenant_branch_created ON reservations (tenant_id, branch_id, created_at DESC) WHERE deleted_at IS NULL;
-- مهام التدبير المنزلي: التاريخ
CREATE INDEX IF NOT EXISTS ix_housekeeping_due ON housekeeping_tasks (tenant_id, branch_id, due_at) WHERE deleted_at IS NULL;

-- ============================================================
-- 4) RLS + الصلاحيات
-- ============================================================
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON suppliers;
CREATE POLICY tenant_isolation ON suppliers FOR ALL TO postgres, postgres
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE suppliers TO postgres;
GRANT SELECT ON TABLE suppliers TO postgres;

-- إعدادات مستوى المستأجر: القراءة للجميع، والكتابة تتطلب bypass_branch (مُطبّق في 0011) — لا تغيير.

-- ============================================================
-- 5) Triggers التدقيق
-- ============================================================
DROP TRIGGER IF EXISTS trg_suppliers_audit ON suppliers;
CREATE TRIGGER trg_suppliers_audit BEFORE UPDATE ON suppliers FOR EACH ROW EXECUTE FUNCTION set_row_audit();


-- >>> migration 0017_phase5_rbac_security
-- 0017_phase5_rbac_security: IP allowlist + إعداد وردية مفتوحة + أدوار جديدة (مُعرّفة في Seed)
ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_ips inet[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN users.allowed_ips IS 'قائمة IP مسموحة (اختيارية) — إن لم تكن فارغة يُرفض الدخول من عناوين أخرى';


-- >>> migration 0018_phase5_offline_sync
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
CREATE POLICY tenant_isolation ON sync_operations FOR ALL TO postgres, postgres
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
COMMENT ON TABLE sync_operations IS 'عمليات الاستقبال المُزامنة من قائمة انتظار Offline — معرّف العملية من العميل يضمن التنفيذ مرة واحدة (Idempotency)';
COMMENT ON COLUMN sync_operations.client_id IS 'معرّف العملية من العميل (UUID/ULID) لضمان التنفيذ مرة واحدة';


-- >>> migration 0019_phase5_guest_portal_docs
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
CREATE POLICY tenant_isolation ON guest_portal_documents FOR ALL TO postgres, postgres
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
COMMENT ON TABLE guest_portal_documents IS 'صور الهوية المرفوعة من بوابة العميل عند التسجيل الذاتي — تُخزَّن مؤقتاً للتحقق من الاستقبال';


-- >>> migration 0020_phase5_self_checkin
-- 0020_phase5_self_checkin: طلب تسجيل دخول/خروج ذاتي من بوابة النزيل (يؤكده الاستقبال)
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS self_checkin_requested_at timestamptz;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS self_checkout_requested_at timestamptz;
COMMENT ON COLUMN reservations.self_checkin_requested_at IS 'وقت طلب النزيل تسجيل الدخول ذاتياً عبر البوابة — يحتاج تأكيد الاستقبال';
COMMENT ON COLUMN reservations.self_checkout_requested_at IS 'وقت طلب النزيل تسجيل الخروج ذاتياً عبر البوابة — يحتاج تأكيد الاستقبال';


-- >>> migration 0021_document_numbering
-- ============================================================
-- 0021: نظام ترقيم المستندات الموحّد (P0-2)
-- التبرير:
--   * أرقام الفواتير/السندات كانت عدّادات bigint متسلسلة بلا كود نوع/سنة/فرع في نص العرض،
--     ما أنتج أرقاماً خاماً مثل «#1» متكررة بصرياً بين الفواتير القياسية/المبسطة والسندات،
--     ولا يمكن تمييزها في الطباعة ولا في ZATCA.
--   * نضيف:
--       - period_key سنوي: YYYY (مع الإبقاء على ALL للسجلات القديمة؛ UNIQUE(branch_id, doc_type, period_key) قائم)
--       - عمود display_number نصّي على invoices / receipt_vouchers / payment_vouchers / order_vouchers
--       - فهرس فريد جزئي (branch_id, doc_type, doc_year, seq) عبر أعمدة مولّدة (تستبعد الإلغاء والمسودات)
--       - دالة format_document_number() لتوليد الصيغة القياسية
--       - next_document_number_year() التي تزيد عدّاد السنة وتعيد (seq, display_number) معاً
--       - Backfill لأرقام المستندات الصادرة الحالية مع تحديث العدّادات إلى أعلى رقم مستخدم
--   * لا نغيّر أعمدة الترقيم القديمة (invoice_number / voucher_number) ولا نكسر الصفوف الحالية.
--   * Rollback: down.sql (إزالة display_number والفهارس والدوال — الأعمدة القديمة تبقى كما هي)
-- ============================================================

-- 1) دالة تنسيق رقم المستند
CREATE OR REPLACE FUNCTION format_document_number(
  p_prefix text,
  p_branch_code text,
  p_year integer,
  p_seq bigint
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT upper(btrim(coalesce(p_prefix, '')))
         || '-' || upper(coalesce(p_branch_code, 'XXX'))
         || '-' || coalesce(p_year::text, '0000')
         || '-' || lpad(coalesce(p_seq, 0)::text, 6, '0');
$$;
COMMENT ON FUNCTION format_document_number(text, text, integer, bigint) IS 'صيغة رقم المستند الموحّدة: PREFIX-BRANCH-YYYY-NNNNNN (مثال INV-RUH-2026-000001)';

-- 1.5) أدنى قيمة للعدّاد السنوي: أعلى رقم قديم مستخدم فعلياً في الجدول/الفرع (لتفادي تصادم الفهارس القديمة
--      المتصلة عبر السنوات مثل UNIQUE(branch_id, voucher_number) و UNIQUE(branch_id, invoice_number)).
CREATE OR REPLACE FUNCTION _legacy_number_floor(p_branch uuid, p_doc_type text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  v_max bigint := 0;
BEGIN
  IF p_doc_type IN ('receipt_voucher', 'payment_voucher', 'order_voucher') THEN
    EXECUTE format('SELECT COALESCE(max(voucher_number), 0) FROM %I WHERE branch_id = $1',
                   CASE p_doc_type WHEN 'receipt_voucher' THEN 'receipt_vouchers'
                                   WHEN 'payment_voucher' THEN 'payment_vouchers'
                                   ELSE 'order_vouchers' END)
      INTO v_max USING p_branch;
    IF p_doc_type = 'receipt_voucher' THEN
      v_max := GREATEST(v_max, (SELECT COALESCE(max(last_number), 0) FROM document_sequences
                                 WHERE branch_id = p_branch AND doc_type = 'receipt_voucher' AND period_key <> 'ALL'));
    ELSIF p_doc_type = 'payment_voucher' THEN
      v_max := GREATEST(v_max, (SELECT COALESCE(max(last_number), 0) FROM document_sequences
                                 WHERE branch_id = p_branch AND doc_type = 'payment_voucher' AND period_key <> 'ALL'));
    ELSE
      v_max := GREATEST(v_max, (SELECT COALESCE(max(last_number), 0) FROM document_sequences
                                 WHERE branch_id = p_branch AND doc_type = 'order_voucher' AND period_key <> 'ALL'));
    END IF;
  ELSIF p_doc_type IN ('invoice_standard', 'invoice_simplified', 'invoice') THEN
    SELECT COALESCE(max(invoice_number), 0) INTO v_max FROM invoices WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'credit_note' THEN
    SELECT COALESCE(max(note_number), 0) INTO v_max FROM credit_notes WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'reservation' THEN
    SELECT COALESCE(max(reservation_number), 0) INTO v_max FROM reservations WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'folio' THEN
    SELECT COALESCE(max(folio_number), 0) INTO v_max FROM folios WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'expense' THEN
    SELECT COALESCE(max(expense_number), 0) INTO v_max FROM expenses WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'maintenance_ticket' THEN
    SELECT COALESCE(max(ticket_number), 0) INTO v_max FROM maintenance_tickets WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'payment' THEN
    SELECT COALESCE(max(payment_number), 0) INTO v_max FROM payments WHERE branch_id = p_branch;
  END IF;
  RETURN v_max;
END;
$$;

-- 1.6) هل الرقم محجوز فعلياً في الجدول (فهرس قديم متصل عبر السنوات)؟ يُستخدم لتخطي أي رقم مستخدم مسبقاً.
CREATE OR REPLACE FUNCTION _legacy_number_taken(p_branch uuid, p_doc_type text, p_number bigint) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  v_taken boolean := false;
BEGIN
  IF p_doc_type IN ('receipt_voucher', 'payment_voucher', 'order_voucher') THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE branch_id = $1 AND voucher_number = $2)',
                   CASE p_doc_type WHEN 'receipt_voucher' THEN 'receipt_vouchers'
                                   WHEN 'payment_voucher' THEN 'payment_vouchers'
                                   ELSE 'order_vouchers' END)
      INTO v_taken USING p_branch, p_number;
  ELSIF p_doc_type IN ('invoice_standard', 'invoice_simplified', 'invoice') THEN
    SELECT EXISTS (SELECT 1 FROM invoices WHERE branch_id = p_branch AND invoice_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'credit_note' THEN
    SELECT EXISTS (SELECT 1 FROM credit_notes WHERE branch_id = p_branch AND note_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'reservation' THEN
    SELECT EXISTS (SELECT 1 FROM reservations WHERE branch_id = p_branch AND reservation_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'folio' THEN
    SELECT EXISTS (SELECT 1 FROM folios WHERE branch_id = p_branch AND folio_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'expense' THEN
    SELECT EXISTS (SELECT 1 FROM expenses WHERE branch_id = p_branch AND expense_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'maintenance_ticket' THEN
    SELECT EXISTS (SELECT 1 FROM maintenance_tickets WHERE branch_id = p_branch AND ticket_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'payment' THEN
    SELECT EXISTS (SELECT 1 FROM payments WHERE branch_id = p_branch AND payment_number = p_number) INTO v_taken;
  END IF;
  RETURN v_taken;
END;
$$;

-- 2) رقم المستند التالي للسنة (يُستدعى داخل معاملة الإصدار — القفل على صف العدّاد)
--    يعيد max_seq (الرقم التسلسلي) و display_number (المنسّق).
--    p_prefix: متى يُحسب prefix من نوع المستند؟
CREATE OR REPLACE FUNCTION next_document_number_year(
  p_branch uuid,
  p_doc_type text,
  p_prefix text,
  p_year integer DEFAULT NULL
) RETURNS TABLE (seq bigint, display_number text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant   uuid;
  v_code     text;
  v_period   text;
  v_next     bigint;
  v_prefix   text;
BEGIN
  SELECT tenant_id, code INTO v_tenant, v_code FROM branches WHERE id = p_branch;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'BRANCH_NOT_FOUND: %', p_branch USING ERRCODE = 'P0002';
  END IF;

  v_period := COALESCE(p_year::text, to_char(now() AT TIME ZONE 'Asia/Riyadh', 'YYYY'));

  -- للأرقام القديمة: الفهارس الفريدة القديمة (branch_id, voucher_number) و(invoice_number) متصلة عبر السنوات،
  -- لذا لا يبدأ العدّاد السنوي من الصفر بل من أعلى رقم قديم مسجّل لنفس الجدول/الفرع لتفادي التصادم.
  INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
  VALUES (v_tenant, p_branch, p_doc_type, v_period, _legacy_number_floor(p_branch, p_doc_type))
  ON CONFLICT (branch_id, doc_type, period_key) DO NOTHING;

  UPDATE document_sequences
     SET last_number = last_number + 1,
         updated_at  = now(),
         version     = version + 1
   WHERE branch_id = p_branch AND doc_type = p_doc_type AND period_key = v_period
  RETURNING last_number INTO v_next;

  -- ضمان إضافي تحت التزامن/الترحيل الجزئي: إن كان الرقم التالي محجوزاً فعلياً في المستندات (من مسارات قديمة
  -- أو فهارس قديمة متصلة بالسنوات) تخطَّه حتى لا يتعارض مع الفهرس الفريد القديم.
  WHILE _legacy_number_taken(p_branch, p_doc_type, v_next) LOOP
    UPDATE document_sequences
       SET last_number = last_number + 1,
           updated_at  = now(),
           version     = version + 1
     WHERE branch_id = p_branch AND doc_type = p_doc_type AND period_key = v_period
    RETURNING last_number INTO v_next;
  END LOOP;

  v_prefix := COALESCE(NULLIF(p_prefix, ''), 'DOC');
  seq := v_next;
  display_number := format_document_number(v_prefix, v_code, v_period::integer, v_next);
  RETURN NEXT;
END;
$$;
COMMENT ON FUNCTION next_document_number_year(uuid, text, text, integer) IS 'ترقيم سنوي للمستندات: يزيد العدّاد للفترة YYYY ويعيد الرقم التسلسلي والرقم المنسّق';
REVOKE ALL ON FUNCTION next_document_number_year(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION next_document_number_year(uuid, text, text, integer) TO postgres;
GRANT EXECUTE ON FUNCTION format_document_number(text, text, integer, bigint) TO postgres;

-- 3) أعمدة رقم العرض المنسّق (nullable: المسودات بلا رقم، والمستندات القديمة يُعاد ملؤها)
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;
ALTER TABLE receipt_vouchers
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;
ALTER TABLE payment_vouchers
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;
ALTER TABLE order_vouchers
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;

COMMENT ON COLUMN invoices.display_number IS 'رقم الفاتورة المنسّق (INV-RUH-2026-000001 / SIM-...) — يُملأ عند الإصدار فقط';
COMMENT ON COLUMN receipt_vouchers.display_number IS 'رقم سند القبض المنسّق (RCV-RUH-2026-000001)';
COMMENT ON COLUMN payment_vouchers.display_number IS 'رقم سند الصرف المنسّق (PV-RUH-2026-000001)';
COMMENT ON COLUMN order_vouchers.display_number IS 'رقم سند الأمر المنسّق (ORD-RUH-2026-000001)';

-- 4) Backfill أرقام العرض للمستندات الحالية (يُستخدم سنة تاريخ الإصدار/الدفع)
--    الفواتير الصادرة محمية بـ Trigger (0008) — نستخدم تريغر مؤقتاً يسمح فقط بتعبئة أعمدة الترقيم الجديدة
--    (ولا يسمح بتغيير أي حقل مالي/تعريفي آخر) ثم نزيله.
CREATE OR REPLACE FUNCTION _tmp_allow_invoice_numbering_backfill() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'issued'
     AND NEW.status = OLD.status
     AND NEW.invoice_number IS NOT DISTINCT FROM OLD.invoice_number
     AND NEW.total = OLD.total AND NEW.subtotal = OLD.subtotal AND NEW.tax_total = OLD.tax_total
     AND NEW.buyer_name IS NOT DISTINCT FROM OLD.buyer_name AND NEW.seller_vat_number = OLD.seller_vat_number
     AND NEW.qr_code IS NOT DISTINCT FROM OLD.qr_code
     AND (OLD.display_number IS NULL) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'INVOICE_IMMUTABLE: issued invoice cannot be %', lower(TG_OP) USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS trg_invoices_immutable ON invoices;
CREATE TRIGGER trg_invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION _tmp_allow_invoice_numbering_backfill();

UPDATE invoices i
   SET doc_year = coalesce(extract(year FROM coalesce(i.issued_at, i.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = i.invoice_number,
       display_number = format_document_number(
                          CASE WHEN i.invoice_type = 'simplified' THEN 'SIM' ELSE 'INV' END,
                          (SELECT b.code FROM branches b WHERE b.id = i.branch_id),
                          coalesce(extract(year FROM coalesce(i.issued_at, i.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          i.invoice_number)
 WHERE i.display_number IS NULL AND i.invoice_number IS NOT NULL;

DROP TRIGGER IF EXISTS trg_invoices_immutable ON invoices;
CREATE TRIGGER trg_invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION prevent_issued_invoice_change();
DROP FUNCTION IF EXISTS _tmp_allow_invoice_numbering_backfill();

UPDATE receipt_vouchers rv
   SET doc_year = coalesce(extract(year FROM coalesce(rv.payment_time, rv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = rv.voucher_number,
       display_number = format_document_number('RCV',
                          (SELECT b.code FROM branches b WHERE b.id = rv.branch_id),
                          coalesce(extract(year FROM coalesce(rv.payment_time, rv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          rv.voucher_number)
 WHERE rv.display_number IS NULL;

UPDATE payment_vouchers pv
   SET doc_year = coalesce(extract(year FROM coalesce(pv.payment_time, pv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = pv.voucher_number,
       display_number = format_document_number('PV',
                          (SELECT b.code FROM branches b WHERE b.id = pv.branch_id),
                          coalesce(extract(year FROM coalesce(pv.payment_time, pv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          pv.voucher_number)
 WHERE pv.display_number IS NULL;

UPDATE order_vouchers ov
   SET doc_year = coalesce(extract(year FROM coalesce(ov.order_time, ov.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = ov.voucher_number,
       display_number = format_document_number('ORD',
                          (SELECT b.code FROM branches b WHERE b.id = ov.branch_id),
                          coalesce(extract(year FROM coalesce(ov.order_time, ov.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          ov.voucher_number)
 WHERE ov.display_number IS NULL;

-- فهارس فريدة على الرقم المنسّق (المسودات والملغى مستبعدة)
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_display_number ON invoices (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_doc_seq ON invoices (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipt_vouchers_display_number ON receipt_vouchers (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipt_vouchers_doc_seq ON receipt_vouchers (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_vouchers_display_number ON payment_vouchers (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_vouchers_doc_seq ON payment_vouchers (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_vouchers_display_number ON order_vouchers (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_vouchers_doc_seq ON order_vouchers (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;

-- فهارس بحث للرقم المنسّق
CREATE INDEX IF NOT EXISTS ix_invoices_display_number_trgm ON invoices USING gin ((display_number) gin_trgm_ops) WHERE display_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_receipt_vouchers_display_number_trgm ON receipt_vouchers USING gin ((display_number) gin_trgm_ops) WHERE display_number IS NOT NULL;

-- 5) مواءمة عدّادات document_sequences مع الأرقام الحالية (منع التصادم بعد Backfill)
--    * الفواتير: نوعان مستقلان (invoice_standard / invoice_simplified) لكل منهما عدّاد سنوي؛
--      نرفع العدّاد إلى أعلى seq مستخدم فعلياً لكل (فرع، نوع، سنة).
--    * السندات: الأرقام القديمة كانت متصلة عبر السنوات لكل فرع (UNIQUE(branch_id, voucher_number))،
--      لذا نرفع عدّاد السنة الحالية والأعوام السابقة إلى أعلى رقم قديم لكل فرع لتفادي التصادم.
INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT i.tenant_id, i.branch_id,
       CASE WHEN i.invoice_type = 'simplified' THEN 'invoice_simplified' ELSE 'invoice_standard' END,
       i.doc_year::text, max(i.doc_seq)
  FROM invoices i
 WHERE i.doc_seq IS NOT NULL
 GROUP BY i.tenant_id, i.branch_id, i.invoice_type, i.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT rv.tenant_id, rv.branch_id, 'receipt_voucher', rv.doc_year::text,
       GREATEST(max(rv.doc_seq), (SELECT max(x.voucher_number) FROM receipt_vouchers x WHERE x.branch_id = rv.branch_id))
  FROM receipt_vouchers rv
 WHERE rv.doc_seq IS NOT NULL
 GROUP BY rv.tenant_id, rv.branch_id, rv.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT pv.tenant_id, pv.branch_id, 'payment_voucher', pv.doc_year::text,
       GREATEST(max(pv.doc_seq), (SELECT max(x.voucher_number) FROM payment_vouchers x WHERE x.branch_id = pv.branch_id))
  FROM payment_vouchers pv
 WHERE pv.doc_seq IS NOT NULL
 GROUP BY pv.tenant_id, pv.branch_id, pv.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT ov.tenant_id, ov.branch_id, 'order_voucher', ov.doc_year::text,
       GREATEST(max(ov.doc_seq), (SELECT max(x.voucher_number) FROM order_vouchers x WHERE x.branch_id = ov.branch_id))
  FROM order_vouchers ov
 WHERE ov.doc_seq IS NOT NULL
 GROUP BY ov.tenant_id, ov.branch_id, ov.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

-- 6) تحديث وصف مستندات الأنواع
COMMENT ON COLUMN document_sequences.period_key IS 'مفتاح الفترة: YYYY (ترقيم سنوي) أو ALL (وضع قديم)؛ UNIQUE(branch_id, doc_type, period_key)';
COMMENT ON COLUMN document_sequences.doc_type IS 'reservation | invoice | invoice_standard | invoice_simplified | credit_note | receipt_voucher | payment_voucher | order_voucher | payment | folio | expense | maintenance_ticket | shift';


-- >>> migration 0022_voucher_permissions
-- ============================================================
-- 0022: صلاحيتا تعديل واسترداد السندات (finance.vouchers.update / finance.vouchers.refund)
-- التبرير:
--   * شاشة «المالية والمدفوعات» في الحجز تعرض السندات وتحتاج إجراءات: تعديل بيانات السند
--     (المستلم منه/الغرض/المرجع/الملاحظات) وإنشاء سند استرداد — مع التحكم بها بحسب صلاحية المستخدم.
--   * لم تكن هناك صلاحيتان مخصصتان: التعديل والاسترداد عمليتان حسّاستان (تعديل بيانات مستند مالي، وصرف نقدي)
--     ولا يصح ربطهما بصلاحية الإلغاء أو الإنشاء.
--   * الإضافة بيانات فقط (صفوف في permissions + إسنادها لأدوار النظام الحالية) — لا تغيير على الجداول أو الأعمدة.
--   * Rollback: down.sql يحذف الإسنادات والصلاحيتين (fail آمن إن كانتا مستخدمتين في أدوار مخصصة — يُرفض الحذف بالاعتماديات).
-- ============================================================

INSERT INTO permissions (id, code, name_ar, name_en, module, resource, action)
VALUES
  (uuid_generate_v7(), 'finance.vouchers.update', 'تعديل السندات', 'Update vouchers', 'finance', 'finance', 'vouchers.update'),
  (uuid_generate_v7(), 'finance.vouchers.refund', 'استرداد السندات', 'Refund vouchers', 'finance', 'finance', 'vouchers.refund')
ON CONFLICT (code) DO NOTHING;

-- إسناد الصلاحيتين للأدوار النظامية التي تدير المالية (نفس سياسة الإلغاء الحالية)
INSERT INTO role_permissions (id, tenant_id, role_id, permission_id, created_by)
SELECT uuid_generate_v7(), rp.tenant_id, rp.role_id, p_new.id, NULL
  FROM role_permissions rp
  JOIN permissions p_old ON p_old.id = rp.permission_id AND p_old.code = 'finance.vouchers.cancel'
  JOIN permissions p_new ON p_new.code IN ('finance.vouchers.update', 'finance.vouchers.refund')
 WHERE rp.deleted_at IS NULL
ON CONFLICT (role_id, permission_id) WHERE deleted_at IS NULL DO NOTHING;


-- >>> migration 0023_reservation_dates_permission
-- ============================================================
-- 0023: صلاحية تعديل تواريخ الحجز (reservations.dates.update)
-- التبرير:
--   * نافذة العقد التي تُفتح من لوحة الوحدات عند الضغط على وحدة مؤجّرة تسمح بتعديل تواريخ
--     الدخول/الخروج (وما يرتبط بها: نوع الإيجار، المدة، تمديد تلقائي، تاريخ الانتهاء).
--   * تعديل التواريخ على حجز قائم (وخاصة المسجّل الدخول) عملية حسّاسة تُغيّر أسعار الإقامة
--     وبنود كشف الحساب وتواريخ الإقامات، لذا يجب أن تكون بصلاحية المالك أو المدير فقط
--     (وليست ضمن صلاحية reservations.update العامة الممنوحة لموظف الاستقبال).
--   * الإضافة بيانات فقط (صف في permissions + إسناده لأدوار المالك/المدير) — لا تغيير على الجداول أو الأعمدة.
--   * Rollback: down.sql يحذف الإسنادات ثم الصلاحية.
-- ============================================================

INSERT INTO permissions (id, code, name_ar, name_en, module, resource, action)
VALUES
  (uuid_generate_v7(), 'reservations.dates.update', 'تعديل تواريخ الحجز', 'Edit reservation dates', 'reservations', 'reservations', 'dates.update')
ON CONFLICT (code) DO NOTHING;

-- إسناد الصلاحية لأدوار المالك والمدير فقط (المالك/المدير العام/مدير الفرع/مدير الاستقبال)
INSERT INTO role_permissions (id, tenant_id, role_id, permission_id, created_by)
SELECT uuid_generate_v7(), r.tenant_id, r.id, p.id, NULL
  FROM roles r
  JOIN permissions p ON p.code = 'reservations.dates.update'
 WHERE r.code IN ('owner', 'general_manager', 'branch_manager', 'reception_manager')
   AND r.deleted_at IS NULL
ON CONFLICT (role_id, permission_id) WHERE deleted_at IS NULL DO NOTHING;


-- ============================================================
-- البيانات (من النسخة الحيّة)
-- ============================================================
-- amenities (8 rows)
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000003c', '00000000-0000-7000-8000-000000000001', 'wifi', 'واي فاي', 'wifi', 'wifi', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000003d', '00000000-0000-7000-8000-000000000001', 'ac', 'تكييف', 'ac', 'snowflake', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000003e', '00000000-0000-7000-8000-000000000001', 'tv', 'شاشة ذكية', 'tv', 'tv', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000003f', '00000000-0000-7000-8000-000000000001', 'kitchen', 'مطبخ مجهز', 'kitchen', 'utensils', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000040', '00000000-0000-7000-8000-000000000001', 'parking', 'موقف خاص', 'parking', 'car', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000041', '00000000-0000-7000-8000-000000000001', 'breakfast', 'إفطار', 'breakfast', 'coffee', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000042', '00000000-0000-7000-8000-000000000001', 'washer', 'غسالة', 'washer', 'washing-machine', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "amenities" ("id", "tenant_id", "code", "name_ar", "name_en", "icon", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000043', '00000000-0000-7000-8000-000000000001', 'balcony', 'شرفة', 'balcony', 'sun', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- audit_logs (45 rows)
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('00000000-0000-7000-8000-0000000002f8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000001a', 'invoice.issued', 'invoice', '00000000-0000-7000-8000-000000000226', NULL, '{"total": 862.5, "invoice_number": "1", "einvoice_status": "not_submitted"}', NULL, NULL, 'seed-audit-1', '2026-12-18 11:40:00+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('00000000-0000-7000-8000-0000000002f9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000015', 'blacklist.created', 'blacklist', '00000000-0000-7000-8000-0000000000f4', NULL, '{"level": "block", "guest_id": "00000000-0000-7000-8000-0000000000db"}', NULL, NULL, 'seed-audit-2', '2026-12-14 10:00:00+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b1-b08a-7127-9bdb-8d6fc3a07711', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'units.cleaning_update', 'unit', '00000000-0000-7000-8000-000000000131', '{"cleaning_status": "dirty"}', '{"note": null, "cleaning_status": "clean"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'a7236ca9-c134-4d5d-ae47-2a533c23d9a3', '2026-12-20 07:24:31.049636+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b1-b0c1-7238-83e5-5edefe330dc9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'unit_status.change', 'unit', '00000000-0000-7000-8000-000000000131', '{"status": "vacant_dirty", "cleaning_status": "clean"}', '{"reason": null, "status": "vacant_clean"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '8b731d02-61d8-4bf0-80f3-c7113137ed07', '2026-12-20 07:24:31.149322+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b4-9d06-74b6-b24a-dd47d8025db1', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'guest.created', 'guest', '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, '{"guestType": "citizen", "hasIdentity": false, "nationality": "SA"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '41678b02-5b05-4e10-a800-035529972c19', '2026-12-20 07:27:42.674675+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b4-9ddb-713d-ac2d-540bcebdb845', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a291b4-9db4-78d2-9a10-0323da8034a3', NULL, '{"total": 402.5, "units": ["00000000-0000-7000-8000-000000000131"], "status": "confirmed", "reservation_number": "13"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '41678b02-5b05-4e10-a800-035529972c19', '2026-12-20 07:27:42.674675+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291bf-69e5-7aec-bdff-bb14003a2b1c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000193', NULL, '{"units": ["104"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '62a39b1d-32b0-4604-b89f-a25eef806e0f', '2026-12-20 07:39:30.46397+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f6-41a2-791c-bcc4-e06391124a03', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', NULL, '{"total": 402.5, "units": ["00000000-0000-7000-8000-00000000012c"], "status": "tentative", "reservation_number": "14"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c4a8a180-deb0-494c-b2db-ab454aa35aa2', '2026-12-20 08:39:24.505125+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f7-f8fb-76ac-8ee7-85d13cad939f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a291f7-f8e2-7837-8ddf-0731b2986665', NULL, '{"total": 402.5, "units": ["00000000-0000-7000-8000-000000000132"], "status": "confirmed", "reservation_number": "15"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '2de8286d-4ae9-47f4-a1ef-1069d43f17de', '2026-12-20 08:41:17.080673+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f9-0fae-7e53-a073-5aabe104f033', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.cancelled', 'reservation', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', NULL, '{"reason": "اختبار واجهة الحجز الجديدة (تنظيف بيانات)"}', '::1/128', 'node', '47c653ce-c202-46bb-ab01-84f910b9de72', '2026-12-20 08:42:28.476606+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f9-1035-7711-8871-540cff79c2c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.cancelled', 'reservation', '01a291f7-f8e2-7837-8ddf-0731b2986665', NULL, '{"reason": "اختبار واجهة الحجز الجديدة (تنظيف بيانات)"}', '::1/128', 'node', '0eae75b0-f95d-4412-bb05-c3c6cac9d4d8', '2026-12-20 08:42:28.651543+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2920d-c90a-7a23-99fb-0a2bee703315', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a2920d-c8ef-76de-8426-3195ed5ab45c', NULL, '{"total": 460, "units": ["00000000-0000-7000-8000-000000000132"], "status": "confirmed", "reservation_number": "16"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'e32cf3cf-e9cf-4ce5-a62e-529b741fd523', '2026-12-20 09:05:06.553161+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2920e-2bac-7242-89f1-093ab404e107', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.cancelled', 'reservation', '01a2920d-c8ef-76de-8426-3195ed5ab45c', NULL, '{"reason": "اختبار سعر شامل الضريبة (تنظيف بيانات)"}', '::1/128', 'node', 'fbfe6873-200d-4948-b5e5-4d1fa27da727', '2026-12-20 09:05:31.93608+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a293f8-81b0-738a-9123-09289cbd4755', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'receipt_voucher.created', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', NULL, '{"payer": "راجح مبارك فهيد العتيبي", "amount": 100, "display_number": "RCV-RUH-2026-000004", "reservation_id": "00000000-0000-7000-8000-00000000019e", "voucher_number": "4"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '271c6806-3468-4f61-8a51-307c3b6c8f53', '2026-12-20 18:01:06.393051+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a293f9-06bf-74d7-a7a1-b9f0eedca640', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'receipt_voucher.updated', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', '{"notes": null, "purpose": null, "payer_name": "راجح مبارك فهيد العتيبي", "reference_no": null}', '{"notes": null, "purpose": null, "payer_name": "راجح العتيبي — معدّل", "reference_no": null}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c8f60d89-ef28-46d6-a4ff-29ac165386e4', '2026-12-20 18:01:40.652893+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a293f9-4cb0-7045-90df-995a0db93341', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'receipt_voucher.refunded', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', NULL, '{"amount": 100, "refund_payment_id": "01a293f9-4c9b-7dd0-9fe4-0be0814c3290"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '984ad750-5650-4096-9800-26113abc784f', '2026-12-20 18:01:58.507973+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29418-6bf9-7ff7-9dfc-569a10a25701', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', '{"check_in": {}, "check_out": {}, "rental_mode": "daily"}', '{"total": 2070, "check_in": "2026-12-19T10:00:00.000Z", "check_out": "2026-12-23T09:00:00.000Z", "rental_mode": "daily", "datesChanged": true}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c05728ef-5896-40bc-98b4-77e8adc52e25', '2026-12-20 18:35:57.810128+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29418-d2f0-7299-81a8-e45e207c7931', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', '{"check_in": {}, "check_out": {}, "rental_mode": "daily"}', '{"total": 1552.5, "check_in": "2026-12-19T10:00:00.000Z", "check_out": "2026-12-22T09:00:00.000Z", "rental_mode": "daily", "datesChanged": true}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '9e89fbbb-0315-4bad-831b-c054974444f0', '2026-12-20 18:36:24.525179+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2941f-81eb-7573-8825-edf884a8334f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"total": 1725}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'e245fd1b-f52c-4ea2-b2e6-4b462ffb4aa7', '2026-12-20 18:43:42.344774+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2941f-b0e4-7336-9a63-7bec07d72d6c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"total": 1552.5}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'd0dbbb77-2111-4a32-b57a-ff18dbdff499', '2026-12-20 18:43:54.569756+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2948c-ed59-7b30-a110-13c50ba7254e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'deposit.received', 'deposit', '01a2948c-ec48-7a98-898a-c1ca17e735cf', NULL, '{"amount": 250, "reservation_id": "00000000-0000-7000-8000-000000000194"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c0c3b7a6-aafc-4b29-84a4-5b1d06713a0a', '2026-12-20 20:43:13.107856+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29493-c8fa-7f0a-8337-568806d974e6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'deposit.refunded', 'deposit', '01a2948c-ec48-7a98-898a-c1ca17e735cf', NULL, '{"amount": 250, "status": "refunded", "refunded_amount": 250}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'e85629e0-2afd-4e71-ab1e-a118937b30a9', '2026-12-20 20:50:42.829003+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29499-a2ca-7bf1-9f3a-e6d76ec0a191', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'deposit.received', 'deposit', '01a29499-a284-7d3a-96f4-57479426742a', NULL, '{"amount": 100, "reservation_id": "00000000-0000-7000-8000-000000000194"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '035edf25-8bb0-4fff-89d8-15b2ffc10481', '2026-12-20 20:57:06.242514+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294b3-e32b-77dd-acd5-0edadf1ffa85', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'users.create', 'user', '01a294b3-e2f7-7d61-8881-4aafbe867b54', NULL, '{"id": "01a294b3-e2f7-7d61-8881-4aafbe867b54", "email": "malathfakher@gmail.com", "phone": null, "status": "active", "version": 1, "is_owner": false, "created_at": {}, "updated_at": {}, "full_name_ar": "المعز فاروق", "full_name_en": null, "preferred_theme": "system", "preferred_locale": "ar", "two_factor_enabled": false, "must_change_password": "[REDACTED]"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0', '7e29f2ab-baee-45c7-bb36-8eea927e7fd3', '2026-12-20 21:25:46.430686+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e5-6280-7009-acc3-286e5a3be8ca', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_in', 'reservation', '00000000-0000-7000-8000-00000000019c', NULL, '{"units": ["110", "111"], "alerts": 0, "blacklistOverride": false}', '::1/128', 'node', '61e394d2-342e-4e2c-ae6f-a30c98100137', '2026-12-20 22:19:50.403642+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e5-6318-7111-84de-0a3e2a0189c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-00000000019c', NULL, '{"units": ["110", "111"], "reservationStatus": "checked_out"}', '::1/128', 'node', 'cc1429a5-8657-4350-9db3-653bda492afd', '2026-12-20 22:19:50.763357+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e5-6379-7cf3-abd9-3c4db5ce3a8f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-00000000019c', '{"reservationStatus": "checked_out"}', '{"notes": "اختبار الاسترجاع", "units": ["110", "111"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a294e5-62fb-712d-a5e0-a564b661e422", "01a294e5-630f-756e-8ddc-3c80c6f256a5"]}', '::1/128', 'node', '00b878b5-71ef-4bfe-b360-2d8ca0726bd2', '2026-12-20 22:19:50.845115+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e9-09e2-72f9-a8a5-78ee2e46a4f6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"units": ["105"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'aaf059fa-6344-427c-b880-c9314edbdaf2', '2026-12-20 22:23:49.944835+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e9-4159-7634-9aa5-c84536ef46fe', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-000000000194', '{"reservationStatus": "checked_out"}', '{"notes": null, "units": ["105"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a294e9-09c8-7cb4-be57-9b296eaf216c"]}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'e82dce3c-00dd-4fdf-80bd-d3d01b2a2553', '2026-12-20 22:24:04.252556+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294ef-3fd4-7242-bbca-3eb326cdd8c1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'units.create', 'unit', '01a294ef-3fc6-725c-8c14-40f1e1a23bea', NULL, '{"id": "01a294ef-3fc6-725c-8c14-40f1e1a23bea", "code": "TEST-99", "name": "وحدة اختبار", "floor_id": "00000000-0000-7000-8000-00000000002a", "branch_id": "00000000-0000-7000-8000-000000000002", "building_id": "00000000-0000-7000-8000-000000000028", "unit_type_id": "00000000-0000-7000-8000-000000000033", "cleaning_status": "clean"}', '::1/128', 'node', '52d48fde-5fca-41a8-a148-66f642bf1cdc', '2026-12-20 22:30:37.096997+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294ef-4029-7aeb-a0ff-55c73fa24c86', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'units.delete', 'unit', '01a294ef-3fc6-725c-8c14-40f1e1a23bea', '{"id": "01a294ef-3fc6-725c-8c14-40f1e1a23bea", "code": "TEST-99", "status": "vacant_clean", "branch_id": "00000000-0000-7000-8000-000000000002"}', NULL, '::1/128', 'node', 'ecebfed2-db16-485b-aa3a-c9a0259e8811', '2026-12-20 22:30:37.168027+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2951f-46d4-7f10-b151-4421b4551f46', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"units": ["105"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '16b84e96-b9ab-45a5-af2b-5633b4d7e107', '2026-12-20 23:23:04.585619+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2951f-6580-7fb0-9208-4461c8add7a7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-000000000194', '{"reservationStatus": "checked_out"}', '{"notes": null, "units": ["105"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a2951f-46bf-737a-a778-b4cea21c0c51"]}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '19a20df2-2599-4722-8042-0da34f4547b4', '2026-12-20 23:23:12.442417+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a296c9-2101-78c4-a9a7-85fec7818fd6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000192', NULL, '{"units": ["103"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'ce6d5556-461a-4d52-98cd-9945715e8187', '2026-12-21 07:08:13.185342+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a296c9-3a47-7f4e-a720-23b4ea267c7d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-000000000192', '{"reservationStatus": "checked_out"}', '{"notes": null, "units": ["103"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a296c9-20e8-7b31-aacf-b15ab5941c04", "00000000-0000-7000-8000-0000000002c8"]}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '77ee441a-9e7c-4cc2-8384-7f4d73e93a79', '2026-12-21 07:08:19.730313+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a296ca-7b32-7244-ba1c-a1848d507917', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000192', NULL, '{"total": 500}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '6bc7505e-7fc9-44ec-80d8-d18896239b6a', '2026-12-21 07:09:41.778555+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29706-14af-7228-b8eb-052ff15b4a55', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'branches.update', 'branch', '00000000-0000-7000-8000-000000000002', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — الرياض", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — الرياض", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '::1/128', 'node', '870a341a-6ab2-45c9-802d-b1c754016e9a', '2026-12-21 08:14:47.843706+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29706-14c3-77be-96b8-c7eca606bc49', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000014', 'branches.update', 'branch', '00000000-0000-7000-8000-000000000003', '{"id": "00000000-0000-7000-8000-000000000003", "city": "جدة", "code": "JED", "email": "jeddah@malaz.local", "phone": "+966122345678", "address": "شارع الأمير سلطان، حي الروضة", "country": "SA", "name_ar": "ملاذ فاخر — جدة", "name_en": "Malaz Fakher Jeddah", "currency": "SAR", "settings": {}, "timezone": "Asia/Riyadh", "cr_number": "4030123456", "is_active": true, "is_default": false, "vat_number": "300000000000004", "branch_type": "hotel", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '{"id": "00000000-0000-7000-8000-000000000003", "city": "جدة", "code": "JED", "email": "jeddah@malaz.local", "phone": "+966122345678", "address": "شارع الأمير سلطان، حي الروضة", "country": "SA", "name_ar": "ملاذ فاخر — جدة", "name_en": "Malaz Fakher Jeddah", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 48 ساعة من موعد الوصول لأي تعديل على الحجز.", "تعديل المواعيد ضمن نفس النافذة الزمنية بلا رسوم؛ خارجها يخضع لتوفر الوحدات وسياسة السعر.", "تأخير الوصول بعد الساعة 12 ليلاً دون إبلاغ قد يؤدي إلى إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 48 ساعة من موعد الدخول يستحق استرداداً كاملاً بعد خصم أي رسوم إدارية.", "الإلغاء المتأخر يُحتجز منه ليلة واحدة كتعويض، وتُستثنى الفترات الموسمية وفق شروط الخطة.", "عدم الحضور (No-Show) يُحتجز منه قيمة الليلة الأولى ويُعاد جدولة الباقي حسب الطلب."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["تأمين قابل للاسترداد يُحتجز عند الدخول ويُفرج عنه بعد الفحص وتسوية المستحقات.", "الضيافة الإضافية والخدمات تُحتسب على كشف الحساب وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["تقديم الهوية سارية المفعول عند تسجيل الدخول وتسجيل بيانات المرافقين.", "ممنوع التدخين في الغرف والمناطق العامة؛ وتُطبق رسوم حسب اللائحة.", "احترام قواعد المرافق العامة (المسابح، الصالة الرياضية) وساعات الهدوء النظامية."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "4030123456", "is_active": true, "is_default": false, "vat_number": "300000000000004", "branch_type": "hotel", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '::1/128', 'node', 'ccf4b0f9-0528-4a15-98e5-c59498ea7c31', '2026-12-21 08:14:47.871995+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29714-8a1b-7ec5-a8ee-f2a190467097', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'roles.update', 'role', '00000000-0000-7000-8000-00000000000d', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 1, "is_system": true, "created_at": {}, "updated_at": {}, "description": null, "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.invoices.issue", "finance.view", "finance.vouchers.cancel", "finance.vouchers.create", "finance.vouchers.refund", "finance.vouchers.update", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "promotions.view", "rates.view", "reports.view", "reservations.cancel", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.update", "reservations.view", "unit_status.change", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "300.00", "max_discount_percent": "10.00"}', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 2, "is_system": true, "created_at": {}, "updated_at": {}, "description": "", "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.view", "finance.vouchers.create", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "rates.view", "reports.view", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.view", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "300.00", "max_discount_percent": "10.00"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'a70dc21f-7596-4669-9a1a-c2a8af3741d6', '2026-12-21 08:30:35.325305+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29715-2d35-72fd-9ac8-2139bb6b1c87', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'roles.update', 'role', '00000000-0000-7000-8000-00000000000d', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 2, "is_system": true, "created_at": {}, "updated_at": {}, "description": "", "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.view", "finance.vouchers.create", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "rates.view", "reports.view", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.view", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "300.00", "max_discount_percent": "10.00"}', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 3, "is_system": true, "created_at": {}, "updated_at": {}, "description": "", "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.view", "finance.vouchers.create", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "rates.view", "reports.view", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.view", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "0.00", "max_discount_percent": "0.00"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '814dd588-f687-48f3-8f20-8a67ae1c400d', '2026-12-21 08:31:17.15812+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a298b6-ebbf-7a61-85c7-d23bc1ecb732', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'branches.update', 'branch', '00000000-0000-7000-8000-000000000002', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — الرياض", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — XYZ -7", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "07:00:00", "check_out_time": "12:00:00"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'cfc53c87-7b69-4c06-8b91-5ad4925824a7', '2026-12-21 16:07:34.445514+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2993b-2939-7a19-abb2-c368275421ed', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'settlement_voucher.created', 'order_voucher', '01a2993b-290c-72d4-acae-c9b250b76050', NULL, '{"amount": 500, "order_type": "other", "beneficiary": "تصفية عجز الوردية", "display_number": "ORD-RUH-2026-000002", "voucher_number": "2"}', '::1/128', 'node', '52859b17-dbd9-425f-8b70-10e0b1d6efcd', '2026-12-21 18:32:00.864037+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2993b-295c-77d3-ba3c-7dfbb34ea1a8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'settlement_voucher.created', 'order_voucher', '01a2993b-2955-7fd4-a299-5f3b1c031348', NULL, '{"amount": 200, "order_type": "other", "beneficiary": "سحب نقدي للتصفية", "display_number": "ORD-RUH-2026-000003", "voucher_number": "3"}', '::1/128', 'node', 'b4b29af2-db71-49b1-aa6b-d2c99fdce6be', '2026-12-21 18:32:00.975439+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29945-a112-769e-b327-504b23da2a40', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'settlement_voucher.created', 'order_voucher', '01a29945-a0fa-76a2-88f1-32daf44439c0', NULL, '{"amount": 300, "order_type": "other", "beneficiary": "تصفية اختبارية من الواجهة", "display_number": "ORD-RUH-2026-000004", "voucher_number": "4"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '04aa851d-4b75-4fd8-b05c-c5c5e7c24523', '2026-12-21 18:43:26.909437+03');
INSERT INTO "audit_logs" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29a5f-c080-744d-8a0a-8cacbe8784e2', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'auth.login_failed', 'user', '00000000-0000-7000-8000-000000000014', NULL, '{"locked": false, "attempts": 1}', NULL, NULL, NULL, '2026-12-21 23:51:36.123754+03');

-- audit_logs_2026_12 (45 rows)
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('00000000-0000-7000-8000-0000000002f8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000001a', 'invoice.issued', 'invoice', '00000000-0000-7000-8000-000000000226', NULL, '{"total": 862.5, "invoice_number": "1", "einvoice_status": "not_submitted"}', NULL, NULL, 'seed-audit-1', '2026-12-18 11:40:00+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('00000000-0000-7000-8000-0000000002f9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000015', 'blacklist.created', 'blacklist', '00000000-0000-7000-8000-0000000000f4', NULL, '{"level": "block", "guest_id": "00000000-0000-7000-8000-0000000000db"}', NULL, NULL, 'seed-audit-2', '2026-12-14 10:00:00+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b1-b08a-7127-9bdb-8d6fc3a07711', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'units.cleaning_update', 'unit', '00000000-0000-7000-8000-000000000131', '{"cleaning_status": "dirty"}', '{"note": null, "cleaning_status": "clean"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'a7236ca9-c134-4d5d-ae47-2a533c23d9a3', '2026-12-20 07:24:31.049636+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b1-b0c1-7238-83e5-5edefe330dc9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'unit_status.change', 'unit', '00000000-0000-7000-8000-000000000131', '{"status": "vacant_dirty", "cleaning_status": "clean"}', '{"reason": null, "status": "vacant_clean"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '8b731d02-61d8-4bf0-80f3-c7113137ed07', '2026-12-20 07:24:31.149322+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b4-9d06-74b6-b24a-dd47d8025db1', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'guest.created', 'guest', '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, '{"guestType": "citizen", "hasIdentity": false, "nationality": "SA"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '41678b02-5b05-4e10-a800-035529972c19', '2026-12-20 07:27:42.674675+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291b4-9ddb-713d-ac2d-540bcebdb845', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a291b4-9db4-78d2-9a10-0323da8034a3', NULL, '{"total": 402.5, "units": ["00000000-0000-7000-8000-000000000131"], "status": "confirmed", "reservation_number": "13"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '41678b02-5b05-4e10-a800-035529972c19', '2026-12-20 07:27:42.674675+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291bf-69e5-7aec-bdff-bb14003a2b1c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000193', NULL, '{"units": ["104"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '62a39b1d-32b0-4604-b89f-a25eef806e0f', '2026-12-20 07:39:30.46397+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f6-41a2-791c-bcc4-e06391124a03', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', NULL, '{"total": 402.5, "units": ["00000000-0000-7000-8000-00000000012c"], "status": "tentative", "reservation_number": "14"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c4a8a180-deb0-494c-b2db-ab454aa35aa2', '2026-12-20 08:39:24.505125+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f7-f8fb-76ac-8ee7-85d13cad939f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a291f7-f8e2-7837-8ddf-0731b2986665', NULL, '{"total": 402.5, "units": ["00000000-0000-7000-8000-000000000132"], "status": "confirmed", "reservation_number": "15"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '2de8286d-4ae9-47f4-a1ef-1069d43f17de', '2026-12-20 08:41:17.080673+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f9-0fae-7e53-a073-5aabe104f033', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.cancelled', 'reservation', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', NULL, '{"reason": "اختبار واجهة الحجز الجديدة (تنظيف بيانات)"}', '::1/128', 'node', '47c653ce-c202-46bb-ab01-84f910b9de72', '2026-12-20 08:42:28.476606+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a291f9-1035-7711-8871-540cff79c2c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.cancelled', 'reservation', '01a291f7-f8e2-7837-8ddf-0731b2986665', NULL, '{"reason": "اختبار واجهة الحجز الجديدة (تنظيف بيانات)"}', '::1/128', 'node', '0eae75b0-f95d-4412-bb05-c3c6cac9d4d8', '2026-12-20 08:42:28.651543+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2920d-c90a-7a23-99fb-0a2bee703315', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.created', 'reservation', '01a2920d-c8ef-76de-8426-3195ed5ab45c', NULL, '{"total": 460, "units": ["00000000-0000-7000-8000-000000000132"], "status": "confirmed", "reservation_number": "16"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'e32cf3cf-e9cf-4ce5-a62e-529b741fd523', '2026-12-20 09:05:06.553161+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2920e-2bac-7242-89f1-093ab404e107', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.cancelled', 'reservation', '01a2920d-c8ef-76de-8426-3195ed5ab45c', NULL, '{"reason": "اختبار سعر شامل الضريبة (تنظيف بيانات)"}', '::1/128', 'node', 'fbfe6873-200d-4948-b5e5-4d1fa27da727', '2026-12-20 09:05:31.93608+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a293f8-81b0-738a-9123-09289cbd4755', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'receipt_voucher.created', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', NULL, '{"payer": "راجح مبارك فهيد العتيبي", "amount": 100, "display_number": "RCV-RUH-2026-000004", "reservation_id": "00000000-0000-7000-8000-00000000019e", "voucher_number": "4"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '271c6806-3468-4f61-8a51-307c3b6c8f53', '2026-12-20 18:01:06.393051+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a293f9-06bf-74d7-a7a1-b9f0eedca640', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'receipt_voucher.updated', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', '{"notes": null, "purpose": null, "payer_name": "راجح مبارك فهيد العتيبي", "reference_no": null}', '{"notes": null, "purpose": null, "payer_name": "راجح العتيبي — معدّل", "reference_no": null}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c8f60d89-ef28-46d6-a4ff-29ac165386e4', '2026-12-20 18:01:40.652893+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a293f9-4cb0-7045-90df-995a0db93341', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'receipt_voucher.refunded', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', NULL, '{"amount": 100, "refund_payment_id": "01a293f9-4c9b-7dd0-9fe4-0be0814c3290"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '984ad750-5650-4096-9800-26113abc784f', '2026-12-20 18:01:58.507973+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29418-6bf9-7ff7-9dfc-569a10a25701', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', '{"check_in": {}, "check_out": {}, "rental_mode": "daily"}', '{"total": 2070, "check_in": "2026-12-19T10:00:00.000Z", "check_out": "2026-12-23T09:00:00.000Z", "rental_mode": "daily", "datesChanged": true}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c05728ef-5896-40bc-98b4-77e8adc52e25', '2026-12-20 18:35:57.810128+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29418-d2f0-7299-81a8-e45e207c7931', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', '{"check_in": {}, "check_out": {}, "rental_mode": "daily"}', '{"total": 1552.5, "check_in": "2026-12-19T10:00:00.000Z", "check_out": "2026-12-22T09:00:00.000Z", "rental_mode": "daily", "datesChanged": true}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '9e89fbbb-0315-4bad-831b-c054974444f0', '2026-12-20 18:36:24.525179+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2941f-81eb-7573-8825-edf884a8334f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"total": 1725}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'e245fd1b-f52c-4ea2-b2e6-4b462ffb4aa7', '2026-12-20 18:43:42.344774+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2941f-b0e4-7336-9a63-7bec07d72d6c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"total": 1552.5}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'd0dbbb77-2111-4a32-b57a-ff18dbdff499', '2026-12-20 18:43:54.569756+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2948c-ed59-7b30-a110-13c50ba7254e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'deposit.received', 'deposit', '01a2948c-ec48-7a98-898a-c1ca17e735cf', NULL, '{"amount": 250, "reservation_id": "00000000-0000-7000-8000-000000000194"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'c0c3b7a6-aafc-4b29-84a4-5b1d06713a0a', '2026-12-20 20:43:13.107856+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29493-c8fa-7f0a-8337-568806d974e6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'deposit.refunded', 'deposit', '01a2948c-ec48-7a98-898a-c1ca17e735cf', NULL, '{"amount": 250, "status": "refunded", "refunded_amount": 250}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', 'e85629e0-2afd-4e71-ab1e-a118937b30a9', '2026-12-20 20:50:42.829003+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29499-a2ca-7bf1-9f3a-e6d76ec0a191', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'deposit.received', 'deposit', '01a29499-a284-7d3a-96f4-57479426742a', NULL, '{"amount": 100, "reservation_id": "00000000-0000-7000-8000-000000000194"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '035edf25-8bb0-4fff-89d8-15b2ffc10481', '2026-12-20 20:57:06.242514+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294b3-e32b-77dd-acd5-0edadf1ffa85', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'users.create', 'user', '01a294b3-e2f7-7d61-8881-4aafbe867b54', NULL, '{"id": "01a294b3-e2f7-7d61-8881-4aafbe867b54", "email": "malathfakher@gmail.com", "phone": null, "status": "active", "version": 1, "is_owner": false, "created_at": {}, "updated_at": {}, "full_name_ar": "المعز فاروق", "full_name_en": null, "preferred_theme": "system", "preferred_locale": "ar", "two_factor_enabled": false, "must_change_password": "[REDACTED]"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0', '7e29f2ab-baee-45c7-bb36-8eea927e7fd3', '2026-12-20 21:25:46.430686+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e5-6280-7009-acc3-286e5a3be8ca', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_in', 'reservation', '00000000-0000-7000-8000-00000000019c', NULL, '{"units": ["110", "111"], "alerts": 0, "blacklistOverride": false}', '::1/128', 'node', '61e394d2-342e-4e2c-ae6f-a30c98100137', '2026-12-20 22:19:50.403642+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e5-6318-7111-84de-0a3e2a0189c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-00000000019c', NULL, '{"units": ["110", "111"], "reservationStatus": "checked_out"}', '::1/128', 'node', 'cc1429a5-8657-4350-9db3-653bda492afd', '2026-12-20 22:19:50.763357+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e5-6379-7cf3-abd9-3c4db5ce3a8f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-00000000019c', '{"reservationStatus": "checked_out"}', '{"notes": "اختبار الاسترجاع", "units": ["110", "111"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a294e5-62fb-712d-a5e0-a564b661e422", "01a294e5-630f-756e-8ddc-3c80c6f256a5"]}', '::1/128', 'node', '00b878b5-71ef-4bfe-b360-2d8ca0726bd2', '2026-12-20 22:19:50.845115+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e9-09e2-72f9-a8a5-78ee2e46a4f6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"units": ["105"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'aaf059fa-6344-427c-b880-c9314edbdaf2', '2026-12-20 22:23:49.944835+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294e9-4159-7634-9aa5-c84536ef46fe', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-000000000194', '{"reservationStatus": "checked_out"}', '{"notes": null, "units": ["105"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a294e9-09c8-7cb4-be57-9b296eaf216c"]}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'e82dce3c-00dd-4fdf-80bd-d3d01b2a2553', '2026-12-20 22:24:04.252556+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294ef-3fd4-7242-bbca-3eb326cdd8c1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'units.create', 'unit', '01a294ef-3fc6-725c-8c14-40f1e1a23bea', NULL, '{"id": "01a294ef-3fc6-725c-8c14-40f1e1a23bea", "code": "TEST-99", "name": "وحدة اختبار", "floor_id": "00000000-0000-7000-8000-00000000002a", "branch_id": "00000000-0000-7000-8000-000000000002", "building_id": "00000000-0000-7000-8000-000000000028", "unit_type_id": "00000000-0000-7000-8000-000000000033", "cleaning_status": "clean"}', '::1/128', 'node', '52d48fde-5fca-41a8-a148-66f642bf1cdc', '2026-12-20 22:30:37.096997+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a294ef-4029-7aeb-a0ff-55c73fa24c86', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'units.delete', 'unit', '01a294ef-3fc6-725c-8c14-40f1e1a23bea', '{"id": "01a294ef-3fc6-725c-8c14-40f1e1a23bea", "code": "TEST-99", "status": "vacant_clean", "branch_id": "00000000-0000-7000-8000-000000000002"}', NULL, '::1/128', 'node', 'ecebfed2-db16-485b-aa3a-c9a0259e8811', '2026-12-20 22:30:37.168027+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2951f-46d4-7f10-b151-4421b4551f46', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000194', NULL, '{"units": ["105"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '16b84e96-b9ab-45a5-af2b-5633b4d7e107', '2026-12-20 23:23:04.585619+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2951f-6580-7fb0-9208-4461c8add7a7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-000000000194', '{"reservationStatus": "checked_out"}', '{"notes": null, "units": ["105"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a2951f-46bf-737a-a778-b4cea21c0c51"]}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '19a20df2-2599-4722-8042-0da34f4547b4', '2026-12-20 23:23:12.442417+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a296c9-2101-78c4-a9a7-85fec7818fd6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checked_out', 'reservation', '00000000-0000-7000-8000-000000000192', NULL, '{"units": ["103"], "reservationStatus": "checked_out"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'ce6d5556-461a-4d52-98cd-9945715e8187', '2026-12-21 07:08:13.185342+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a296c9-3a47-7f4e-a720-23b4ea267c7d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.checkout_reverted', 'reservation', '00000000-0000-7000-8000-000000000192', '{"reservationStatus": "checked_out"}', '{"notes": null, "units": ["103"], "reservationStatus": "checked_in", "cancelledHousekeepingTasks": ["01a296c9-20e8-7b31-aacf-b15ab5941c04", "00000000-0000-7000-8000-0000000002c8"]}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '77ee441a-9e7c-4cc2-8384-7f4d73e93a79', '2026-12-21 07:08:19.730313+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a296ca-7b32-7244-ba1c-a1848d507917', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'reservation.updated', 'reservation', '00000000-0000-7000-8000-000000000192', NULL, '{"total": 500}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '6bc7505e-7fc9-44ec-80d8-d18896239b6a', '2026-12-21 07:09:41.778555+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29706-14af-7228-b8eb-052ff15b4a55', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'branches.update', 'branch', '00000000-0000-7000-8000-000000000002', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — الرياض", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — الرياض", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '::1/128', 'node', '870a341a-6ab2-45c9-802d-b1c754016e9a', '2026-12-21 08:14:47.843706+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29706-14c3-77be-96b8-c7eca606bc49', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000014', 'branches.update', 'branch', '00000000-0000-7000-8000-000000000003', '{"id": "00000000-0000-7000-8000-000000000003", "city": "جدة", "code": "JED", "email": "jeddah@malaz.local", "phone": "+966122345678", "address": "شارع الأمير سلطان، حي الروضة", "country": "SA", "name_ar": "ملاذ فاخر — جدة", "name_en": "Malaz Fakher Jeddah", "currency": "SAR", "settings": {}, "timezone": "Asia/Riyadh", "cr_number": "4030123456", "is_active": true, "is_default": false, "vat_number": "300000000000004", "branch_type": "hotel", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '{"id": "00000000-0000-7000-8000-000000000003", "city": "جدة", "code": "JED", "email": "jeddah@malaz.local", "phone": "+966122345678", "address": "شارع الأمير سلطان، حي الروضة", "country": "SA", "name_ar": "ملاذ فاخر — جدة", "name_en": "Malaz Fakher Jeddah", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 48 ساعة من موعد الوصول لأي تعديل على الحجز.", "تعديل المواعيد ضمن نفس النافذة الزمنية بلا رسوم؛ خارجها يخضع لتوفر الوحدات وسياسة السعر.", "تأخير الوصول بعد الساعة 12 ليلاً دون إبلاغ قد يؤدي إلى إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 48 ساعة من موعد الدخول يستحق استرداداً كاملاً بعد خصم أي رسوم إدارية.", "الإلغاء المتأخر يُحتجز منه ليلة واحدة كتعويض، وتُستثنى الفترات الموسمية وفق شروط الخطة.", "عدم الحضور (No-Show) يُحتجز منه قيمة الليلة الأولى ويُعاد جدولة الباقي حسب الطلب."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["تأمين قابل للاسترداد يُحتجز عند الدخول ويُفرج عنه بعد الفحص وتسوية المستحقات.", "الضيافة الإضافية والخدمات تُحتسب على كشف الحساب وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["تقديم الهوية سارية المفعول عند تسجيل الدخول وتسجيل بيانات المرافقين.", "ممنوع التدخين في الغرف والمناطق العامة؛ وتُطبق رسوم حسب اللائحة.", "احترام قواعد المرافق العامة (المسابح، الصالة الرياضية) وساعات الهدوء النظامية."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "4030123456", "is_active": true, "is_default": false, "vat_number": "300000000000004", "branch_type": "hotel", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '::1/128', 'node', 'ccf4b0f9-0528-4a15-98e5-c59498ea7c31', '2026-12-21 08:14:47.871995+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29714-8a1b-7ec5-a8ee-f2a190467097', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'roles.update', 'role', '00000000-0000-7000-8000-00000000000d', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 1, "is_system": true, "created_at": {}, "updated_at": {}, "description": null, "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.invoices.issue", "finance.view", "finance.vouchers.cancel", "finance.vouchers.create", "finance.vouchers.refund", "finance.vouchers.update", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "promotions.view", "rates.view", "reports.view", "reservations.cancel", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.update", "reservations.view", "unit_status.change", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "300.00", "max_discount_percent": "10.00"}', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 2, "is_system": true, "created_at": {}, "updated_at": {}, "description": "", "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.view", "finance.vouchers.create", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "rates.view", "reports.view", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.view", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "300.00", "max_discount_percent": "10.00"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'a70dc21f-7596-4669-9a1a-c2a8af3741d6', '2026-12-21 08:30:35.325305+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29715-2d35-72fd-9ac8-2139bb6b1c87', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'roles.update', 'role', '00000000-0000-7000-8000-00000000000d', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 2, "is_system": true, "created_at": {}, "updated_at": {}, "description": "", "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.view", "finance.vouchers.create", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "rates.view", "reports.view", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.view", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "300.00", "max_discount_percent": "10.00"}', '{"id": "00000000-0000-7000-8000-00000000000d", "code": "receptionist", "name_ar": "موظف استقبال", "name_en": "Receptionist", "version": 3, "is_system": true, "created_at": {}, "updated_at": {}, "description": "", "permissions": ["companies.view", "crm.manage", "crm.view", "dashboard.view", "finance.deposits.manage", "finance.invoices.create", "finance.view", "finance.vouchers.create", "housekeeping.manage", "housekeeping.view", "maintenance.manage", "maintenance.view", "rates.view", "reports.view", "reservations.checkin", "reservations.checkout", "reservations.create", "reservations.view", "unit_status.history.view", "unit_types.view", "units.status.update", "units.view"], "max_discount_amount": "0.00", "max_discount_percent": "0.00"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', '814dd588-f687-48f3-8f20-8a67ae1c400d', '2026-12-21 08:31:17.15812+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a298b6-ebbf-7a61-85c7-d23bc1ecb732', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'branches.update', 'branch', '00000000-0000-7000-8000-000000000002', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — الرياض", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "14:00:00", "check_out_time": "12:00:00"}', '{"id": "00000000-0000-7000-8000-000000000002", "city": "الرياض", "code": "RUH", "email": "riyadh@malaz.local", "phone": "+966112345678", "address": "طريق الملك فهد، حي العليا", "country": "SA", "name_ar": "ملاذ فاخر — XYZ -7", "name_en": "Malaz Fakher Riyadh", "currency": "SAR", "settings": {"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}, "timezone": "Asia/Riyadh", "cr_number": "1010123456", "is_active": true, "is_default": true, "vat_number": "300000000000003", "branch_type": "serviced_apartments", "check_in_time": "07:00:00", "check_out_time": "12:00:00"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36', 'cfc53c87-7b69-4c06-8b91-5ad4925824a7', '2026-12-21 16:07:34.445514+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2993b-2939-7a19-abb2-c368275421ed', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'settlement_voucher.created', 'order_voucher', '01a2993b-290c-72d4-acae-c9b250b76050', NULL, '{"amount": 500, "order_type": "other", "beneficiary": "تصفية عجز الوردية", "display_number": "ORD-RUH-2026-000002", "voucher_number": "2"}', '::1/128', 'node', '52859b17-dbd9-425f-8b70-10e0b1d6efcd', '2026-12-21 18:32:00.864037+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a2993b-295c-77d3-ba3c-7dfbb34ea1a8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'settlement_voucher.created', 'order_voucher', '01a2993b-2955-7fd4-a299-5f3b1c031348', NULL, '{"amount": 200, "order_type": "other", "beneficiary": "سحب نقدي للتصفية", "display_number": "ORD-RUH-2026-000003", "voucher_number": "3"}', '::1/128', 'node', 'b4b29af2-db71-49b1-aa6b-d2c99fdce6be', '2026-12-21 18:32:00.975439+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29945-a112-769e-b327-504b23da2a40', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000014', 'settlement_voucher.created', 'order_voucher', '01a29945-a0fa-76a2-88f1-32daf44439c0', NULL, '{"amount": 300, "order_type": "other", "beneficiary": "تصفية اختبارية من الواجهة", "display_number": "ORD-RUH-2026-000004", "voucher_number": "4"}', '::1/128', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DeepAICode/0.3.60 Chrome/152.0.7977.169 Electron/44.11.5 Safari/537.36', '04aa851d-4b75-4fd8-b05c-c5c5e7c24523', '2026-12-21 18:43:26.909437+03');
INSERT INTO "audit_logs_2026_12" ("id", "tenant_id", "branch_id", "user_id", "action", "entity_type", "entity_id", "before_data", "after_data", "ip", "user_agent", "request_id", "created_at") VALUES ('01a29a5f-c080-744d-8a0a-8cacbe8784e2', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-000000000014', 'auth.login_failed', 'user', '00000000-0000-7000-8000-000000000014', NULL, '{"locked": false, "attempts": 1}', NULL, NULL, NULL, '2026-12-21 23:51:36.123754+03');

-- blacklist (1 rows)
INSERT INTO "blacklist" ("id", "tenant_id", "branch_id", "guest_id", "id_number_hash", "phone", "full_name", "reason", "level", "starts_at", "ends_at", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f4', '00000000-0000-7000-8000-000000000001', NULL, '00000000-0000-7000-8000-0000000000db', 'fa82e537e0318fa9e80a9ad93719944534fa5845a6ddcd1100053ed5a84dd816', '966510150461', 'هند الخالدي', 'عدم سداد مستحقات سابقة وإتلاف أثاث — مستوى المنع', 'block', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000015', NULL, NULL, '1');

-- branches (2 rows)
INSERT INTO "branches" ("id", "tenant_id", "name_ar", "name_en", "code", "branch_type", "vat_number", "cr_number", "phone", "email", "address", "city", "country", "timezone", "currency", "check_in_time", "check_out_time", "is_active", "is_default", "settings", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000001', 'ملاذ فاخر — جدة', 'Malaz Fakher Jeddah', 'JED', 'hotel', '300000000000004', '4030123456', '+966122345678', 'jeddah@malaz.local', 'شارع الأمير سلطان، حي الروضة', 'جدة', 'SA', 'Asia/Riyadh', 'SAR', '14:00:00', '12:00:00', 'true', 'false', '{"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 48 ساعة من موعد الوصول لأي تعديل على الحجز.", "تعديل المواعيد ضمن نفس النافذة الزمنية بلا رسوم؛ خارجها يخضع لتوفر الوحدات وسياسة السعر.", "تأخير الوصول بعد الساعة 12 ليلاً دون إبلاغ قد يؤدي إلى إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 48 ساعة من موعد الدخول يستحق استرداداً كاملاً بعد خصم أي رسوم إدارية.", "الإلغاء المتأخر يُحتجز منه ليلة واحدة كتعويض، وتُستثنى الفترات الموسمية وفق شروط الخطة.", "عدم الحضور (No-Show) يُحتجز منه قيمة الليلة الأولى ويُعاد جدولة الباقي حسب الطلب."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["تأمين قابل للاسترداد يُحتجز عند الدخول ويُفرج عنه بعد الفحص وتسوية المستحقات.", "الضيافة الإضافية والخدمات تُحتسب على كشف الحساب وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["تقديم الهوية سارية المفعول عند تسجيل الدخول وتسجيل بيانات المرافقين.", "ممنوع التدخين في الغرف والمناطق العامة؛ وتُطبق رسوم حسب اللائحة.", "احترام قواعد المرافق العامة (المسابح، الصالة الرياضية) وساعات الهدوء النظامية."], "title": "التزامات النزيل"}]}}', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:14:47.871995+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "branches" ("id", "tenant_id", "name_ar", "name_en", "code", "branch_type", "vat_number", "cr_number", "phone", "email", "address", "city", "country", "timezone", "currency", "check_in_time", "check_out_time", "is_active", "is_default", "settings", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000001', 'ملاذ فاخر — XYZ -7', 'Malaz Fakher Riyadh', 'RUH', 'serviced_apartments', '300000000000003', '1010123456', '+966112345678', 'riyadh@malaz.local', 'طريق الملك فهد، حي العليا', 'الرياض', 'SA', 'Asia/Riyadh', 'SAR', '07:00:00', '12:00:00', 'true', 'true', '{"contract": {"policies": [{"items": ["يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.", "التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.", "في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً."], "title": "سياسات تعديل الحجز"}, {"items": ["الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.", "الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.", "الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.", "الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها."], "title": "سياسات الإلغاء والإرجاع"}, {"items": ["يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.", "أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.", "الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة."], "title": "التأمينات والمستحقات"}, {"items": ["يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.", "ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.", "الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة."], "title": "التزامات النزيل"}]}}', '2026-12-19 21:58:53.831324+03', '2026-12-21 16:07:34.445514+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '3');

-- buildings (2 rows)
INSERT INTO "buildings" ("id", "tenant_id", "branch_id", "name_ar", "name_en", "code", "floors_count", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'المبنى الرئيسي — الرياض', 'Riyadh Main Building', 'RUH-B1', '3', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "buildings" ("id", "tenant_id", "branch_id", "name_ar", "name_en", "code", "floors_count", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'مبنى جدة', 'Jeddah Building', 'JED-B1', '2', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- cash_box_transactions (14 rows)
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('00000000-0000-7000-8000-000000000280', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a8', 'receipt', 'in', '862.50', '1862.50', 'receipt_voucher', '00000000-0000-7000-8000-00000000024e', 'سداد الفاتورة الضريبية', '2026-12-18 11:35:00+03', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('00000000-0000-7000-8000-000000000281', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'receipt', 'in', '500.00', '2362.50', 'receipt_voucher', '00000000-0000-7000-8000-000000000251', 'دفعة مقدمة على الإقامة', '2026-12-19 09:10:00+03', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('00000000-0000-7000-8000-000000000282', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'deposit_receipt', 'in', '500.00', '2862.50', 'receipt_voucher', '00000000-0000-7000-8000-00000000024f', 'تأمين حجز (مسترد)', '2026-12-19 09:40:00+03', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('00000000-0000-7000-8000-000000000283', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000006e', '00000000-0000-7000-8000-0000000002aa', 'receipt', 'in', '460.00', '1460.00', 'receipt_voucher', '00000000-0000-7000-8000-000000000250', 'سداد الفاتورة', '2026-12-18 11:45:00+03', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('00000000-0000-7000-8000-000000000284', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'payment', 'out', '150.00', '2712.50', 'payment_voucher', '00000000-0000-7000-8000-000000000258', 'سند صرف — مستلزمات نظافة', '2026-12-19 10:15:00+03', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('00000000-0000-7000-8000-000000000285', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'order', 'out', '1000.00', '1712.50', 'order_voucher', '00000000-0000-7000-8000-000000000262', 'سند أمر — إيداع بنكي', '2026-12-19 11:00:00+03', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a293f8-8173-725e-bbdb-4780dfa8c671', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'receipt', 'in', '100.00', '1812.50', 'receipt_voucher', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', 'نقد — راجح مبارك فهيد العتيبي', '2026-12-20 18:01:06.507+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 18:01:06.393051+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a293f9-4ca6-7c31-948d-b8334da03093', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'adjustment', 'out', '100.00', '1712.50', 'receipt_voucher_refund', '01a293f9-4c9b-7dd0-9fe4-0be0814c3290', 'استرداد من سند قبض RCV-RUH-2026-000004', '2026-12-20 18:01:58.517+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 18:01:58.507973+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a2948c-ed18-7ffc-88f5-d321fd530043', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'deposit_receipt', 'in', '250.00', '1962.50', 'receipt_voucher', '01a2948c-ecdf-73cc-b9bf-3864396f81f4', 'استلام تأمين حجز', '2026-12-20 20:43:13.2+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 20:43:13.107856+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a29493-c8ef-70f2-b33c-532a2d2264ae', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'deposit_refund', 'out', '250.00', '1712.50', 'deposit_refund', '01a29493-c8de-7b14-af73-de96b0bb239e', 'استرداد تأمين حجز', '2026-12-20 20:50:42.865+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 20:50:42.829003+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a29499-a2c1-7aad-b8f7-ce50f122e594', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'deposit_receipt', 'in', '100.00', '1812.50', 'receipt_voucher', '01a29499-a2b1-7d77-a727-75a34fab7623', 'استلام تأمين حجز', '2026-12-20 20:57:06.281+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 20:57:06.242514+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a2993b-2932-7296-9ab5-41acc509f5e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'settlement', 'in', '500.00', '2312.50', 'order_voucher', '01a2993b-290c-72d4-acae-c9b250b76050', 'سند تسوية صندوق — إيداع — تصفية عجز الوردية', '2026-12-21 18:32:00.905+03', '00000000-0000-7000-8000-000000000014', '2026-12-21 18:32:00.864037+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a2993b-295b-7396-b48c-cd9473814da7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'settlement', 'out', '200.00', '2112.50', 'order_voucher', '01a2993b-2955-7fd4-a299-5f3b1c031348', 'سند تسوية صندوق — سحب نقدي للتصفية', '2026-12-21 18:32:00.978+03', '00000000-0000-7000-8000-000000000014', '2026-12-21 18:32:00.975439+03');
INSERT INTO "cash_box_transactions" ("id", "tenant_id", "branch_id", "cash_box_id", "shift_id", "tx_type", "direction", "amount", "balance_after", "reference_type", "reference_id", "description", "occurred_at", "created_by", "created_at") VALUES ('01a29945-a108-71c0-b1f5-798082df7d3f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'settlement', 'out', '300.00', '1812.50', 'order_voucher', '01a29945-a0fa-76a2-88f1-32daf44439c0', 'سند تسوية صندوق — تصفية اختبارية من الواجهة', '2026-12-21 18:43:26.967+03', '00000000-0000-7000-8000-000000000014', '2026-12-21 18:43:26.909437+03');

-- cash_boxes (2 rows)
INSERT INTO "cash_boxes" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "opening_balance", "current_balance", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000006e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'JED-MAIN', 'الصندوق الرئيسي — جدة', 'Jeddah Main Cash Box', '1000.00', '1460.00', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "cash_boxes" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "opening_balance", "current_balance", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'RUH-MAIN', 'الصندوق الرئيسي — الرياض', 'Riyadh Main Cash Box', '1000.00', '1812.50', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-21 18:43:26.909437+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '10');

-- companies (2 rows)
INSERT INTO "companies" ("id", "tenant_id", "code", "name_ar", "name_en", "cr_number", "vat_number", "contact_person", "phone", "email", "address", "credit_limit", "payment_terms_days", "status", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f0', '00000000-0000-7000-8000-000000000001', 'ARAKAN', 'شركة أركان للتطوير العقاري', 'Arkan Real Estate Development', '1010777888', '310000000000003', 'م. سامي الحربي', '+966114567890', 'bookings@arkan.example', 'الرياض — حي الملقا', '50000.00', '30', 'active', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "companies" ("id", "tenant_id", "code", "name_ar", "name_en", "cr_number", "vat_number", "contact_person", "phone", "email", "address", "credit_limit", "payment_terms_days", "status", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f1', '00000000-0000-7000-8000-000000000001', 'RUWAD', 'مؤسسة رواد الأعمال', 'Ruwad Business Est.', '4030999111', '310000000000004', 'أ. هند العتيبي', '+966126543210', 'stay@ruwad.example', 'جدة — حي الروضة', '20000.00', '15', 'active', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- company_contracts (2 rows)
INSERT INTO "company_contracts" ("id", "tenant_id", "branch_id", "company_id", "contract_number", "title", "start_date", "end_date", "discount_type", "discount_value", "special_rates", "credit_limit", "payment_terms_days", "status", "document_url", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000000f0', 'ARAKAN-2026', 'عقد إسكان منسوبي أركان', '2026-01-01', '2026-12-31', 'percent', '15.00', '{"DLX": 380, "STD": 300}', '50000.00', '30', 'active', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "company_contracts" ("id", "tenant_id", "branch_id", "company_id", "contract_number", "title", "start_date", "end_date", "discount_type", "discount_value", "special_rates", "credit_limit", "payment_terms_days", "status", "document_url", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-0000000000f1', 'RUWAD-2026', 'عقد إسكان رواد', '2026-01-01', '2026-12-31', 'amount', '50.00', '{"STU": 350}', '20000.00', '15', 'active', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- deposits (3 rows)
INSERT INTO "deposits" ("id", "tenant_id", "branch_id", "reservation_id", "stay_id", "guest_id", "payment_method_id", "deposit_type", "amount", "applied_amount", "refunded_amount", "currency", "status", "received_at", "refunded_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000021c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019e', NULL, '00000000-0000-7000-8000-0000000000d6', '00000000-0000-7000-8000-000000000060', 'cash', '500.00', '0.00', '0.00', 'SAR', 'held', '2026-12-19 09:40:00+03', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "deposits" ("id", "tenant_id", "branch_id", "reservation_id", "stay_id", "guest_id", "payment_method_id", "deposit_type", "amount", "applied_amount", "refunded_amount", "currency", "status", "received_at", "refunded_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2948c-ec48-7a98-898a-c1ca17e735cf', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000194', NULL, '00000000-0000-7000-8000-0000000000cc', '00000000-0000-7000-8000-000000000060', 'cash', '250.00', '0.00', '250.00', 'SAR', 'refunded', '2026-12-20 20:43:13.2+03', '2026-12-20 20:50:42.865+03', 'اختبار سند تأمين من الواجهة', '2026-12-20 20:43:13.107856+03', '2026-12-20 20:50:42.829003+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "deposits" ("id", "tenant_id", "branch_id", "reservation_id", "stay_id", "guest_id", "payment_method_id", "deposit_type", "amount", "applied_amount", "refunded_amount", "currency", "status", "received_at", "refunded_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29499-a284-7d3a-96f4-57479426742a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000194', NULL, '00000000-0000-7000-8000-0000000000cc', '00000000-0000-7000-8000-000000000060', 'cash', '100.00', '0.00', '0.00', 'SAR', 'held', '2026-12-20 20:57:06.281+03', NULL, NULL, '2026-12-20 20:57:06.242514+03', '2026-12-20 20:57:06.242514+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');

-- document_sequences (14 rows)
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e306-7ec1-8cbc-14c637b2b80a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'reservation', 'ALL', '16', '2026-12-19 21:58:53.831324+03', '2026-12-20 09:05:06.553161+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '17');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e349-7f0e-8df4-c0361a5555f0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'reservation', 'ALL', '4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '5');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e402-7a89-bfb7-d83fb6cee2e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'receipt_voucher', '2026', '6', '2026-12-19 21:58:53.831324+03', '2026-12-20 20:57:06.242514+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '7');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e39c-71da-989c-55d5f024ecbb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'folio', 'ALL', '11', '2026-12-19 21:58:53.831324+03', '2026-12-21 07:09:41.778555+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '12');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e3c8-7efd-9e61-b4893a3688b0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'folio', 'ALL', '2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '3');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e3d1-70e5-b821-97007484f8a0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'invoice_standard', '2026', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e3ee-7b13-a8e2-3c00de012ae9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'invoice_simplified', '2026', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e442-76e6-8989-837d906f1e53', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'order_voucher', '2026', '4', '2026-12-19 21:58:53.831324+03', '2026-12-21 18:43:26.909437+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '5');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e410-7c29-9cf8-694a642d1a87', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'payment', 'ALL', '13', '2026-12-19 21:58:53.831324+03', '2026-12-21 18:43:26.909437+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '14');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e42b-70bf-ae9b-1ca83ba957f7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'receipt_voucher', '2026', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e42d-7d9c-ac76-285924a91c26', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'payment', 'ALL', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e42e-762a-a73c-8f04eb168ad3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'expense', 'ALL', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e433-7555-affe-946ffeb87876', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'payment_voucher', '2026', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '2');
INSERT INTO "document_sequences" ("id", "tenant_id", "branch_id", "doc_type", "period_key", "last_number", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a28fab-e45b-7bc5-9f3d-bc81928aaec0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'maintenance_ticket', 'ALL', '2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '3');

-- domain_events (1 rows)
INSERT INTO "domain_events" ("id", "tenant_id", "branch_id", "aggregate_type", "aggregate_id", "event_type", "payload", "status", "attempts", "available_at", "processed_at", "last_error", "created_at", "updated_at", "version") VALUES ('00000000-0000-7000-8000-000000000316', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'invoice', '00000000-0000-7000-8000-000000000226', 'invoice.issued', '{"total": 862.5, "invoice_number": "1"}', 'processed', '0', '2026-12-19 21:58:53.831324+03', '2026-12-18 11:40:00+03', NULL, '2026-12-18 11:40:00+03', '2026-12-19 21:58:53.831324+03', '1');

-- expenses (1 rows)
INSERT INTO "expenses" ("id", "tenant_id", "branch_id", "expense_number", "category", "description", "amount", "currency", "payment_method_id", "cash_box_id", "shift_id", "payment_voucher_id", "expense_date", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002bc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', 'مستلزمات نظافة', 'شراء مستلزمات تنظيف وضيافة', '150.00', 'SAR', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-000000000258', '2026-12-19', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-00000000001a', NULL, NULL, '2');

-- floors (5 rows)
INSERT INTO "floors" ("id", "tenant_id", "branch_id", "building_id", "floor_number", "name", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '1', 'الطابق 1', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "floors" ("id", "tenant_id", "branch_id", "building_id", "floor_number", "name", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '2', 'الطابق 2', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "floors" ("id", "tenant_id", "branch_id", "building_id", "floor_number", "name", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '3', 'الطابق 3', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "floors" ("id", "tenant_id", "branch_id", "building_id", "floor_number", "name", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '1', 'الطابق 1', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "floors" ("id", "tenant_id", "branch_id", "building_id", "floor_number", "name", "description", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '2', 'الطابق 2', NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- folio_items (18 rows)
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001f4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000001e0', 'room_charge', 'إيجار الوحدة 106 — ليلتان', '2.00', '350.00', '0.00', '15.00', '105.00', '700.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001f5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000001e0', 'service', 'خدمة غسيل ملابس', '1.00', '50.00', '0.00', '15.00', '7.50', '50.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001f6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000001e1', 'room_charge', 'إيجار الوحدة 104 — 4 ليالٍ', '4.00', '450.00', '0.00', '15.00', '270.00', '1800.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001f7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000001e2', 'room_charge', 'إيجار الوحدة 101 — ليلة واحدة', '1.00', '350.00', '0.00', '15.00', '52.50', '350.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001f8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-0000000001e3', 'room_charge', 'إيجار الوحدة 103 — ليلة واحدة', '1.00', '400.00', '0.00', '15.00', '60.00', '400.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001f9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-0000000001e4', 'room_charge', 'إيجار الوحدة 102 — ليلتان', '2.00', '400.00', '0.00', '15.00', '120.00', '800.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001fa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000001e5', 'room_charge', 'إيجار الوحدة 112 — ليلة واحدة', '1.00', '900.00', '0.00', '15.00', '135.00', '900.00', NULL, NULL, NULL, '2026-12-17 12:00:00+03', '00000000-0000-7000-8000-000000000018', 'false', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291b4-9dd7-7ec9-91dc-5e78cfaec1ec', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291b4-9dcf-76f5-bcac-abe3fd7fc253', 'room_charge', 'إيجار الوحدة 106 — 1 ليلة', '1.00', '350.00', '0.00', '15.00', '52.50', '350.00', 'reservation', '01a291b4-9db4-78d2-9a10-0323da8034a3', '2026-12-20', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', 'false', NULL, NULL, NULL, '2026-12-20 07:27:42.674675+03', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f6-4197-786e-8d26-dec6b24099e0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291f6-4188-7d06-b61d-92829a87cf8d', 'room_charge', 'إيجار الوحدة 101 — 1 ليلة', '1.00', '350.00', '0.00', '15.00', '52.50', '350.00', 'reservation', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', '2026-12-20', '2026-12-20 08:39:24.505125+03', '00000000-0000-7000-8000-000000000014', 'true', '00000000-0000-7000-8000-000000000014', '2026-12-20 08:42:28.476606+03', NULL, '2026-12-20 08:39:24.505125+03', '2026-12-20 08:42:28.476606+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f7-f8f6-7131-92b3-708566ab9abc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291f7-f8f1-7a1e-aec6-d2ccccc50f59', 'room_charge', 'إيجار الوحدة 107 — 1 ليلة', '1.00', '350.00', '0.00', '15.00', '52.50', '350.00', 'reservation', '01a291f7-f8e2-7837-8ddf-0731b2986665', '2026-12-20', '2026-12-20 08:41:17.080673+03', '00000000-0000-7000-8000-000000000014', 'true', '00000000-0000-7000-8000-000000000014', '2026-12-20 08:42:28.651543+03', NULL, '2026-12-20 08:41:17.080673+03', '2026-12-20 08:42:28.651543+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2920d-c905-7a1d-aa4c-2293848ed6b2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a2920d-c8fe-702a-856a-dfd3db12339d', 'room_charge', 'إيجار الوحدة 107 — 1 ليلة', '1.00', '400.00', '0.00', '15.00', '60.00', '400.00', 'reservation', '01a2920d-c8ef-76de-8426-3195ed5ab45c', '2026-12-20', '2026-12-20 09:05:06.553161+03', '00000000-0000-7000-8000-000000000014', 'true', '00000000-0000-7000-8000-000000000014', '2026-12-20 09:05:31.93608+03', NULL, '2026-12-20 09:05:06.553161+03', '2026-12-20 09:05:31.93608+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29418-6be7-7881-8bc0-be7eec66907d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a29418-6bd9-7b44-88e4-98026d4ed7a3', 'room_charge', 'إيجار الوحدة 105 — 4 ليلة', '4.00', '450.00', '0.00', '15.00', '270.00', '1800.00', 'reservation', '00000000-0000-7000-8000-000000000194', '2026-12-19', '2026-12-20 18:35:57.810128+03', '00000000-0000-7000-8000-000000000014', 'true', '00000000-0000-7000-8000-000000000014', '2026-12-20 18:36:24.525179+03', NULL, '2026-12-20 18:35:57.810128+03', '2026-12-20 18:36:24.525179+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29418-d2ec-7388-9679-f16efc720272', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a29418-6bd9-7b44-88e4-98026d4ed7a3', 'room_charge', 'إيجار الوحدة 105 — 3 ليلة', '3.00', '450.00', '0.00', '15.00', '202.50', '1350.00', 'reservation', '00000000-0000-7000-8000-000000000194', '2026-12-19', '2026-12-20 18:36:24.525179+03', '00000000-0000-7000-8000-000000000014', 'true', '00000000-0000-7000-8000-000000000014', '2026-12-20 18:43:42.344774+03', NULL, '2026-12-20 18:36:24.525179+03', '2026-12-20 18:43:42.344774+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2941f-81dc-7162-9ea5-240f86862989', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a29418-6bd9-7b44-88e4-98026d4ed7a3', 'room_charge', 'إيجار الوحدة 105 — 3 ليلة', '3.00', '500.00', '0.00', '15.00', '225.00', '1500.00', 'reservation', '00000000-0000-7000-8000-000000000194', '2026-12-19', '2026-12-20 18:43:42.344774+03', '00000000-0000-7000-8000-000000000014', 'true', '00000000-0000-7000-8000-000000000014', '2026-12-20 18:43:54.569756+03', NULL, '2026-12-20 18:43:42.344774+03', '2026-12-20 18:43:54.569756+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2941f-b0e0-75ee-a8ac-b6e1f7144279', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a29418-6bd9-7b44-88e4-98026d4ed7a3', 'room_charge', 'إيجار الوحدة 105 — 3 ليلة', '3.00', '450.00', '0.00', '15.00', '202.50', '1350.00', 'reservation', '00000000-0000-7000-8000-000000000194', '2026-12-19', '2026-12-20 18:43:54.569756+03', '00000000-0000-7000-8000-000000000014', 'false', NULL, NULL, NULL, '2026-12-20 18:43:54.569756+03', '2026-12-20 18:43:54.569756+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-626b-739c-82cf-2c5a06d64011', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a294e5-625c-79bb-94ce-0372422bd0ce', 'room_charge', 'إيجار الوحدة 110 — 3 ليلة', '3.00', '450.00', '0.00', '15.00', '202.50', '1350.00', 'reservation', '00000000-0000-7000-8000-00000000019c', '2026-12-29', '2026-12-20 22:19:50.403642+03', '00000000-0000-7000-8000-000000000014', 'false', NULL, NULL, NULL, '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.403642+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-626c-785d-a61c-3411ddfa5715', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a294e5-625c-79bb-94ce-0372422bd0ce', 'room_charge', 'إيجار الوحدة 111 — 3 ليلة', '3.00', '450.00', '0.00', '15.00', '202.50', '1350.00', 'reservation', '00000000-0000-7000-8000-00000000019c', '2026-12-29', '2026-12-20 22:19:50.403642+03', '00000000-0000-7000-8000-000000000014', 'false', NULL, NULL, NULL, '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.403642+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "folio_items" ("id", "tenant_id", "branch_id", "folio_id", "item_type", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "source_table", "source_id", "service_date", "posted_at", "posted_by", "is_voided", "voided_by", "voided_at", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a296ca-7b2c-75f5-addb-bc12b64553da', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a296ca-7b27-7b50-8b61-235bf0694273', 'room_charge', 'إيجار الوحدة 103 — 1 ليلة', '1.00', '434.78', '0.00', '15.00', '65.22', '434.78', 'reservation', '00000000-0000-7000-8000-000000000192', '2026-12-18', '2026-12-21 07:09:41.778555+03', '00000000-0000-7000-8000-000000000014', 'false', NULL, NULL, NULL, '2026-12-21 07:09:41.778555+03', '2026-12-21 07:09:41.778555+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');

-- folios (13 rows)
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001e0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-0000000000cd', NULL, 'settled', 'SAR', '780.00', '862.50', '0.00', '-82.50', '2026-12-18 11:30:00+03', '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001e2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '3', '00000000-0000-7000-8000-000000000190', '00000000-0000-7000-8000-0000000000c8', NULL, 'open', 'SAR', '365.00', '0.00', '0.00', '365.00', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001e3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '1', '00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-0000000000d3', NULL, 'settled', 'SAR', '415.00', '460.00', '0.00', '-45.00', '2026-12-18 11:30:00+03', '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001e4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '2', '00000000-0000-7000-8000-00000000019a', '00000000-0000-7000-8000-0000000000d2', NULL, 'open', 'SAR', '815.00', '0.00', '0.00', '815.00', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291b4-9dcf-76f5-bcac-abe3fd7fc253', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '5', '01a291b4-9db4-78d2-9a10-0323da8034a3', '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, 'open', 'SAR', '402.50', '0.00', '0.00', '402.50', NULL, NULL, '2026-12-20 07:27:42.674675+03', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001e1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '2', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-0000000000cb', NULL, 'closed', 'SAR', '1815.00', '500.00', '0.00', '1315.00', '2026-12-20 07:39:30.46397+03', '00000000-0000-7000-8000-000000000014', '2026-12-19 21:58:53.831324+03', '2026-12-20 07:39:30.46397+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f6-4188-7d06-b61d-92829a87cf8d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '6', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', NULL, NULL, 'closed', 'SAR', '0.00', '0.00', '0.00', '0.00', '2026-12-20 08:42:28.476606+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 08:39:24.505125+03', '2026-12-20 08:42:28.476606+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f7-f8f1-7a1e-aec6-d2ccccc50f59', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '7', '01a291f7-f8e2-7837-8ddf-0731b2986665', '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, 'closed', 'SAR', '0.00', '0.00', '0.00', '0.00', '2026-12-20 08:42:28.651543+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 08:41:17.080673+03', '2026-12-20 08:42:28.651543+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2920d-c8fe-702a-856a-dfd3db12339d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '8', '01a2920d-c8ef-76de-8426-3195ed5ab45c', '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, 'closed', 'SAR', '0.00', '0.00', '0.00', '0.00', '2026-12-20 09:05:31.93608+03', '00000000-0000-7000-8000-000000000014', '2026-12-20 09:05:06.553161+03', '2026-12-20 09:05:31.93608+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '4', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-0000000000d6', NULL, 'open', 'SAR', '915.00', '0.00', '0.00', '915.00', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 18:01:58.507973+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '3');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-625c-79bb-94ce-0372422bd0ce', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '10', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-0000000000d4', '00000000-0000-7000-8000-0000000000f0', 'open', 'SAR', '3105.00', '0.00', '0.00', '3105.00', NULL, NULL, '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.845115+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '4');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29418-6bd9-7b44-88e4-98026d4ed7a3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '9', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-0000000000cc', NULL, 'open', 'SAR', '1552.50', '0.00', '0.00', '1552.50', NULL, NULL, '2026-12-20 18:35:57.810128+03', '2026-12-20 23:23:12.442417+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '10');
INSERT INTO "folios" ("id", "tenant_id", "branch_id", "folio_number", "reservation_id", "guest_id", "company_id", "status", "currency", "total_charges", "total_payments", "total_discounts", "balance", "closed_at", "closed_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a296ca-7b27-7b50-8b61-235bf0694273', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '11', '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-0000000000ca', NULL, 'open', 'SAR', '500.00', '0.00', '0.00', '500.00', NULL, NULL, '2026-12-21 07:09:41.778555+03', '2026-12-21 07:09:41.778555+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');

-- guest_identities (20 rows)
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000dc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000c8', 'national_id', 'BeKdSY1S2s5XO9KF:a8aGE2iIIGnQS4zMUsczsQ==:bkBkJN9/4yhUtQ==', 'bc2928f2fa30dd410276fea869d50f73123382be2022042be67e0b30b87b8a31', '6789', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000dd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000c9', 'national_id', 'oly5k6e3c4k9x3kx:1Y2B9WfAwJI40iL+F4+8mw==:/KKvss3St6HcKQ==', '39dfd08b521e6c6e03d58c85aafbaa23f1b11bd29744f8ffe69f7d3ed0d3945c', '6826', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000de', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000ca', 'national_id', 'UYPgxzWrhWQ66Td2:2xkFe0Q5Rdar3ZPZizVDDw==:TEkpQAZvJTxhdQ==', 'eb7f3e300e5ef06e68af137609f904d9624b0db5675dd1d527708e46b91ae701', '6863', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000df', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000cb', 'national_id', 'BtfPNj5+kR2xOnSJ:Reay6BaCJGyPumUNJ1iLaQ==:prQj8YI/bHDiEw==', 'b2240e5ba68a55f0ccd98a4c893ed2738c2efa2cda0f056995b98af6c403eca8', '6900', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000cc', 'national_id', 'xXigDn/ku79Y+iGa:tWwmHa4PYswzsqSrgU7I2w==:YQykhDAYUYSseA==', 'ccbd1aa5d6a8439add5f101494d2b832e414bc3f41ff4dc819131c8ab341d627', '6937', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000cd', 'national_id', 'Dsyjq8kHN6nuQtgC:tsvCwlldG9pfTQP0icebiw==:3F4ra9CE2PL7zw==', '81b5659cc1bd792ba32df1c2f77abbf9693c3edfb8ccb76f2d1ed3edd443df59', '6974', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000ce', 'national_id', 'tLEP8RhoNorzGw4w:Qa7U8gemynb+5AMAxBwk9A==:Y2SgIf6E/wYsDw==', '1671d9dd0e49dff332371e1bead97f89de9266b2c6ce215cd8d1d7a69b6c3013', '7011', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000cf', 'national_id', 'bE7xWCjbQkQCV8L5:DvhGLLdJZxlsbmD1WRjnnA==:XdKtg3rnBahtGg==', 'dc5d331abfa659698396dad058f775b8aa009c0a78b6cbc886cf499ea3aa297d', '7048', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d0', 'national_id', 'iCSaM+lhIiyaFXk7:000XuXTP4m0yGZIwzUD4+Q==:V5NrNZ7tj9jTzQ==', '82e4a1c0ff292a5ee9f44660d9932e8707e8e6b4b67e4379830c9a9d55128450', '7085', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d1', 'national_id', 'iPQXADAHQp6xzVgp:wEjYVvLQDbmebhHcmvvFAg==:eK3jrV26GqjTvw==', '64fa4875fb24eab45e473fa3f0431ac73b301c717a345979c768706c98058e62', '7122', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d2', 'iqama', 'B+EgjK0Rb24IQkvo:R8gqBdx7S0jMOgT6OtkeSg==:Vuvu+z46B4r8fw==', '35c43e60b47a248c154c4bfc2ac5dc2db773053a90e724838c517b12b888da9a', '9911', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d3', 'gcc_id', '+I8tQoSpld9GxyUI:tBU/yNfMgtZFyFBOJXPUWA==:BK1gHjHs052GZhCE', '0fd8cf9c6136f7ada2a23464df288f474682d5fd2f6cf305db74beee5f4cb711', '2356', NULL, 'KW', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d4', 'iqama', 'g6bfifkhk+bflzwy:BgKdQ65Fg7FFl4OaDk6sag==:mbJ6F1AfaY+ttQ==', 'aa71abe83e9a2dfbfc8729bf2672a5d0c2b9b4153bc182bd922f0894474961bd', '0113', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000e9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d5', 'national_id', 'QppFIpsiXVh9M8hu:N2ZKRwebpDDDm4h7669ung==:INMDjgD10IdAIg==', '4dfa12305086961497176eea246ae71a2d04662f71cc920fdf9d9cf66f7f3bc6', '7270', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000ea', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d6', 'national_id', 'p9SvqwY7G3VPknkz:hdGwqZbDOvTL9XismtjEfw==:twC2fwFCyLvF1w==', '01f973e93bf4fd75e972040e18ef417d42c34317d8c61f89228bdb1ef1c40915', '7307', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000eb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d7', 'national_id', 'VkDAuUH+xrDdWfRJ:MfAk3bywQXiDWa5nGP3hLg==:+oyxUgLIikMOaQ==', '818d8101700f00d718734f82212d1aa61fc91480dffa04ef3ce09f9f8d797f96', '7344', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000ec', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d8', 'national_id', 'lTiY0kZrUgcEb4VG:7e/hkPfbIHqvlZHcIp4/pg==:XEZ6Sz7pSObbPQ==', '9c293b8cbeb8bbb5262e15efbc36f2809f3b338125cdd73f8386232179e75bfb', '7381', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000ed', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000d9', 'passport', '6wSNwA2epFH63Gm8:NB8fJ3jP5AANoAI1QkUYZw==:kYmNmD7DDLU=', '7994ee89af2c8c1ca00ba28b08b1831dc261cb8b9076219ed705cb4da2145e0b', '4584', NULL, 'JO', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000ee', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000da', 'national_id', '21hS+OqNooJi/yY0:OsKsJtzlDrqpJFs3noWdDg==:t/hjRjUOxlLKuA==', '2a132a6f5db350222e78e6e2dea3dc2e208684119ba3d3c33a77030a00595700', '7455', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "guest_identities" ("id", "tenant_id", "guest_id", "id_type", "id_number_encrypted", "id_number_hash", "id_number_last4", "id_version", "issuing_country", "issue_date", "issue_date_hijri", "expiry_date", "expiry_date_hijri", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-0000000000db', 'national_id', 'JgqlBLTi5sIxuzYa:IZUazNaCteYpaTLm60wYzQ==:ea3uko47Wqcm3Q==', 'fa82e537e0318fa9e80a9ad93719944534fa5845a6ddcd1100053ed5a84dd816', '7492', NULL, 'SA', NULL, NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- guests (21 rows)
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000c8', '00000000-0000-7000-8000-000000000001', 'محمد', 'عبدالله', 'عبدالرحمن', 'القحطاني', 'Mohammed', NULL, NULL, 'Alqahtani', 'male', '1980-01-01', '١٢ صفر ١٤٠٠ هـ', 'vip', 'SA', 'citizen', '+966', '966510000000', NULL, 'guest1@example.com', NULL, 'جدة', 'SA', 'ا ب ج 1000', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000c9', '00000000-0000-7000-8000-000000000001', 'فاطمة', 'سعد', 'محمد', 'الغامدي', 'Fatimah', NULL, NULL, 'Alghamdi', 'female', '1981-02-02', '٢٦ ربيع الأول ١٤٠١ هـ', 'vip', 'SA', 'citizen', '+966', '966510007919', NULL, 'guest2@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000ca', '00000000-0000-7000-8000-000000000001', 'عبدالعزيز', 'ناصر', 'إبراهيم', 'الدوسري', 'Abdulaziz', NULL, NULL, 'Aldosari', 'male', '1982-03-03', '٧ جمادى الأولى ١٤٠٢ هـ', 'vip', 'SA', 'citizen', '+966', '966510015838', NULL, 'guest3@example.com', NULL, 'جدة', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000cb', '00000000-0000-7000-8000-000000000001', 'نوف', 'خالد', 'سليمان', 'العتيبي', 'Nouf', NULL, NULL, 'Alotaibi', 'female', '1983-04-04', '٢٠ جمادى الآخرة ١٤٠٣ هـ', 'regular', 'SA', 'citizen', '+966', '966510023757', NULL, 'guest4@example.com', NULL, 'الرياض', 'SA', 'ا ب ج 1003', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000cc', '00000000-0000-7000-8000-000000000001', 'سلطان', 'فيصل', 'تركي', 'الشهري', 'Sultan', NULL, NULL, 'Alshehri', 'male', '1984-05-05', '٤ شعبان ١٤٠٤ هـ', 'regular', 'SA', 'citizen', '+966', '966510031676', NULL, 'guest5@example.com', NULL, 'جدة', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000cd', '00000000-0000-7000-8000-000000000001', 'ريم', 'صالح', 'حمد', 'الحربي', 'Reem', NULL, NULL, 'Alharbi', 'female', '1985-06-06', '١٧ رمضان ١٤٠٥ هـ', 'regular', 'SA', 'citizen', '+966', '966510039595', NULL, 'guest6@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000ce', '00000000-0000-7000-8000-000000000001', 'تركي', 'مشعل', 'عبدالعزيز', 'المطيري', 'Turki', NULL, NULL, 'Almutairi', 'male', '1986-07-07', '٢٩ شوال ١٤٠٦ هـ', 'regular', 'SA', 'citizen', '+966', '966510047514', NULL, 'guest7@example.com', NULL, 'جدة', 'SA', 'ا ب ج 1006', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000cf', '00000000-0000-7000-8000-000000000001', 'لمى', 'عمر', 'أحمد', 'الزهراني', 'Lama', NULL, NULL, 'Alzahrani', 'female', '1987-08-08', '١٣ ذو الحجة ١٤٠٧ هـ', 'regular', 'SA', 'citizen', '+966', '966510055433', NULL, 'guest8@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d0', '00000000-0000-7000-8000-000000000001', 'بندر', 'سعود', 'محمد', 'العنزي', 'Bandar', NULL, NULL, 'Alanazi', 'male', '1988-09-09', '٢٧ محرم ١٤٠٩ هـ', 'regular', 'SA', 'citizen', '+966', '966510063352', NULL, 'guest9@example.com', NULL, 'جدة', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-000000000001', 'شهد', 'يوسف', 'علي', 'السبيعي', 'Shahad', NULL, NULL, 'Alsubaie', 'female', '1989-10-10', '٩ ربيع الأول ١٤١٠ هـ', 'regular', 'SA', 'citizen', '+966', '966510071271', NULL, 'guest10@example.com', NULL, 'الرياض', 'SA', 'ا ب ج 1009', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d2', '00000000-0000-7000-8000-000000000001', 'يوسف', 'إبراهيم', 'خليل', 'الشمري', 'Yousef', NULL, NULL, 'Alshammari', 'male', '1990-11-11', '٢٣ ربيع الآخر ١٤١١ هـ', 'regular', 'IN', 'resident', '+966', '966510079190', NULL, 'guest11@example.com', NULL, 'جدة', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d3', '00000000-0000-7000-8000-000000000001', 'دانة', 'جاسم', 'محمد', 'الكواري', 'Dana', NULL, NULL, 'Alkuwari', 'female', '1991-12-12', '٥ جمادى الآخرة ١٤١٢ هـ', 'regular', 'KW', 'gcc_citizen', '+966', '966510087109', NULL, 'guest12@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d4', '00000000-0000-7000-8000-000000000001', 'عمر', 'حسن', 'محمود', 'العمري', 'Omar', NULL, NULL, 'Alomari', 'male', '1992-01-13', '٨ رجب ١٤١٢ هـ', 'regular', 'IN', 'resident', '+966', '966510095028', NULL, 'guest13@example.com', NULL, 'جدة', 'SA', 'ا ب ج 1012', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d5', '00000000-0000-7000-8000-000000000001', 'أمل', 'عبدالرحمن', 'سالم', 'البلوي', 'Amal', NULL, NULL, 'Albalawi', 'female', '1993-02-14', '٢٢ شعبان ١٤١٣ هـ', 'regular', 'SA', 'citizen', '+966', '966510102947', NULL, 'guest14@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d6', '00000000-0000-7000-8000-000000000001', 'راجح', 'مبارك', 'فهيد', 'العتيبي', 'Rajeh', NULL, NULL, 'Alotaibi', 'male', '1994-03-15', '٢ شوال ١٤١٤ هـ', 'regular', 'SA', 'citizen', '+966', '966510110866', NULL, 'guest15@example.com', NULL, 'جدة', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d7', '00000000-0000-7000-8000-000000000001', 'جواهر', 'مساعد', 'عبدالله', 'الرشيدي', 'Jawaher', NULL, NULL, 'Alrashidi', 'female', '1995-04-16', '١٦ ذو القعدة ١٤١٥ هـ', 'regular', 'SA', 'citizen', '+966', '966510118785', NULL, 'guest16@example.com', NULL, 'الرياض', 'SA', 'ا ب ج 1015', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d8', '00000000-0000-7000-8000-000000000001', 'خالد', 'سليمان', 'عبدالكريم', 'السديري', 'Khalid', NULL, NULL, 'Alsudairi', 'male', '1996-05-17', '٢٩ ذو الحجة ١٤١٦ هـ', 'regular', 'SA', 'citizen', '+966', '966510126704', NULL, 'guest17@example.com', NULL, 'جدة', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000d9', '00000000-0000-7000-8000-000000000001', 'سلمى', 'طارق', 'فريد', 'الحسن', 'Salma', NULL, NULL, 'Alhassan', 'female', '1997-06-18', '١٢ صفر ١٤١٨ هـ', 'regular', 'JO', 'visitor', '+966', '966510134623', NULL, 'guest18@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000da', '00000000-0000-7000-8000-000000000001', 'زياد', 'عبدالمجيد', 'سعد', 'الحقيل', 'Ziyad', NULL, NULL, 'Alhugail', 'male', '1980-07-19', '٦ رمضان ١٤٠٠ هـ', 'regular', 'SA', 'citizen', '+966', '966510142542', NULL, 'guest19@example.com', NULL, 'جدة', 'SA', 'ا ب ج 1018', NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('00000000-0000-7000-8000-0000000000db', '00000000-0000-7000-8000-000000000001', 'هند', 'سلطان', 'راشد', 'الخالدي', 'Hind', NULL, NULL, 'Alkhalidi', 'female', '1981-08-20', '٢٠ شوال ١٤٠١ هـ', 'regular', 'SA', 'citizen', '+966', '966510150461', NULL, 'guest20@example.com', NULL, 'الرياض', 'SA', NULL, NULL, NULL, '{}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL);
INSERT INTO "guests" ("id", "tenant_id", "first_name_ar", "father_name_ar", "grandfather_name_ar", "family_name_ar", "first_name_en", "father_name_en", "grandfather_name_en", "family_name_en", "gender", "birth_date", "birth_date_hijri", "guest_class", "nationality", "guest_type", "phone_country_code", "phone", "work_phone", "email", "address", "city", "country", "plate_number", "photo_url", "notes", "tags", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "company_id") VALUES ('01a291b4-9cef-7304-8430-4a2ac9f90183', '00000000-0000-7000-8000-000000000001', 'حسام', NULL, NULL, 'عمر', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'regular', 'SA', 'citizen', '+966', '563707568', NULL, NULL, NULL, NULL, 'SA', NULL, NULL, NULL, '{}', '2026-12-20 07:27:42.674675+03', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', NULL);

-- housekeeping_tasks (9 rows)
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002c6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000131', 'checkout_clean', 'pending', 'high', '00000000-0000-7000-8000-00000000001c', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-0000000001cf', 'تنظيف كامل بعد مغادرة النزيل', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002c7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000136', 'deep_clean', 'in_progress', 'medium', '00000000-0000-7000-8000-00000000001c', NULL, NULL, 'تنظيف عميق قبل الحجز الجماعي', NULL, '2026-12-19 09:30:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291bf-69d1-7ca3-a4e1-1f9ac1ff64d2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012f', 'checkout_clean', 'pending', 'high', NULL, '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-0000000001cd', 'تنظيف بعد مغادرة النزيل — الوحدة 104', '2026-12-20 09:39:30.471+03', NULL, NULL, '2026-12-20 07:39:30.46397+03', '2026-12-20 07:39:30.46397+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-62fb-712d-a5e0-a564b661e422', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000135', 'checkout_clean', 'cancelled', 'high', NULL, '00000000-0000-7000-8000-00000000019c', '01a294e5-61ca-7000-bcb7-6b13a22098dd', 'تنظيف بعد مغادرة النزيل — الوحدة 110', '2026-12-21 00:19:50.762+03', NULL, NULL, '2026-12-20 22:19:50.763357+03', '2026-12-20 22:19:50.845115+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-630f-756e-8ddc-3c80c6f256a5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000136', 'checkout_clean', 'cancelled', 'high', NULL, '00000000-0000-7000-8000-00000000019c', '01a294e5-61e8-711d-8d86-31f587b48fc1', 'تنظيف بعد مغادرة النزيل — الوحدة 111', '2026-12-21 00:19:50.762+03', NULL, NULL, '2026-12-20 22:19:50.763357+03', '2026-12-20 22:19:50.845115+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e9-09c8-7cb4-be57-9b296eaf216c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', 'checkout_clean', 'cancelled', 'high', NULL, '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-0000000001ce', 'تنظيف بعد مغادرة النزيل — الوحدة 105', '2026-12-21 00:23:49.958+03', NULL, NULL, '2026-12-20 22:23:49.944835+03', '2026-12-20 22:24:04.252556+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2951f-46bf-737a-a778-b4cea21c0c51', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', 'checkout_clean', 'cancelled', 'high', NULL, '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-0000000001ce', 'تنظيف بعد مغادرة النزيل — الوحدة 105', '2026-12-21 01:23:04.589+03', NULL, NULL, '2026-12-20 23:23:04.585619+03', '2026-12-20 23:23:12.442417+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a296c9-20e8-7b31-aacf-b15ab5941c04', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', 'checkout_clean', 'cancelled', 'high', NULL, '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-0000000001cc', 'تنظيف بعد مغادرة النزيل — الوحدة 103', '2026-12-21 09:08:13.22+03', NULL, NULL, '2026-12-21 07:08:13.185342+03', '2026-12-21 07:08:19.730313+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "housekeeping_tasks" ("id", "tenant_id", "branch_id", "unit_id", "task_type", "status", "priority", "assigned_to", "reservation_id", "stay_id", "notes", "due_at", "started_at", "completed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', 'checkout_clean', 'cancelled', 'urgent', '00000000-0000-7000-8000-00000000001c', '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-0000000001cc', 'خروج اليوم — جاهزية للوصول التالي', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-21 07:08:19.730313+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2');

-- integration_logs (2 rows)
INSERT INTO "integration_logs" ("id", "tenant_id", "branch_id", "integration_id", "direction", "action", "status", "request_payload", "response_payload", "http_status", "error_message", "correlation_id", "duration_ms", "created_at") VALUES ('00000000-0000-7000-8000-0000000002e4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000002dc', 'outbound', 'payment.capture', 'failed', NULL, NULL, '502', 'Upstream timeout after 30000ms', '00000000-0000-7000-8000-00000000031f', '30000', '2026-12-19 08:10:00+03');
INSERT INTO "integration_logs" ("id", "tenant_id", "branch_id", "integration_id", "direction", "action", "status", "request_payload", "response_payload", "http_status", "error_message", "correlation_id", "duration_ms", "created_at") VALUES ('00000000-0000-7000-8000-0000000002e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000002da', 'outbound', 'guest.verify', 'success', NULL, NULL, '200', NULL, '00000000-0000-7000-8000-00000000031e', '412', '2026-12-19 09:00:00+03');

-- integration_logs_2026_12 (2 rows)
INSERT INTO "integration_logs_2026_12" ("id", "tenant_id", "branch_id", "integration_id", "direction", "action", "status", "request_payload", "response_payload", "http_status", "error_message", "correlation_id", "duration_ms", "created_at") VALUES ('00000000-0000-7000-8000-0000000002e4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000002dc', 'outbound', 'payment.capture', 'failed', NULL, NULL, '502', 'Upstream timeout after 30000ms', '00000000-0000-7000-8000-00000000031f', '30000', '2026-12-19 08:10:00+03');
INSERT INTO "integration_logs_2026_12" ("id", "tenant_id", "branch_id", "integration_id", "direction", "action", "status", "request_payload", "response_payload", "http_status", "error_message", "correlation_id", "duration_ms", "created_at") VALUES ('00000000-0000-7000-8000-0000000002e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000002da', 'outbound', 'guest.verify', 'success', NULL, NULL, '200', NULL, '00000000-0000-7000-8000-00000000031e', '412', '2026-12-19 09:00:00+03');

-- integrations (4 rows)
INSERT INTO "integrations" ("id", "tenant_id", "branch_id", "provider", "category", "name_ar", "name_en", "status", "last_status", "last_sync_at", "config", "secrets_encrypted", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002da', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'security_platform', 'security', 'التكامل الأمني — الجهات الحكومية', 'Security Integration', 'connected', 'success', '2026-12-19 09:00:00+03', '{}', NULL, 'true', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "integrations" ("id", "tenant_id", "branch_id", "provider", "category", "name_ar", "name_en", "status", "last_status", "last_sync_at", "config", "secrets_encrypted", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002db', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'tourism_platform', 'tourism', 'التكامل مع المنصة السياحية', 'Tourism Platform', 'connected', 'success', '2026-12-18 18:00:00+03', '{}', NULL, 'true', '2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "integrations" ("id", "tenant_id", "branch_id", "provider", "category", "name_ar", "name_en", "status", "last_status", "last_sync_at", "config", "secrets_encrypted", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002dc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'payment_gateway', 'payment', 'بوابة الدفع الإلكتروني', 'Payment Gateway', 'error', 'failed', '2026-12-19 08:10:00+03', '{}', NULL, 'true', '3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "integrations" ("id", "tenant_id", "branch_id", "provider", "category", "name_ar", "name_en", "status", "last_status", "last_sync_at", "config", "secrets_encrypted", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002dd', '00000000-0000-7000-8000-000000000001', NULL, 'sms_gateway', 'messaging', 'بوابة الرسائل النصية', 'SMS Gateway', 'disabled', 'unknown', NULL, '{}', NULL, 'false', '4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- invoice_lines (4 rows)
INSERT INTO "invoice_lines" ("id", "tenant_id", "branch_id", "invoice_id", "line_number", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "line_total_with_tax", "source_folio_item_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000230', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000226', '1', 'إيجار الوحدة 106 — ليلتان', '2.00', '350.00', '0.00', '15.00', '105.00', '700.00', '805.00', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "invoice_lines" ("id", "tenant_id", "branch_id", "invoice_id", "line_number", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "line_total_with_tax", "source_folio_item_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000231', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000226', '2', 'خدمة غسيل ملابس', '1.00', '50.00', '0.00', '15.00', '7.50', '50.00', '57.50', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "invoice_lines" ("id", "tenant_id", "branch_id", "invoice_id", "line_number", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "line_total_with_tax", "source_folio_item_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000232', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000227', '1', 'إيجار الوحدة 103 — ليلة واحدة', '1.00', '400.00', '0.00', '15.00', '60.00', '400.00', '460.00', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "invoice_lines" ("id", "tenant_id", "branch_id", "invoice_id", "line_number", "description", "quantity", "unit_price", "discount_amount", "tax_rate", "tax_amount", "line_total", "line_total_with_tax", "source_folio_item_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000233', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000228', '1', 'إيجار الوحدة 104 — 4 ليالٍ', '4.00', '450.00', '0.00', '15.00', '270.00', '1800.00', '2070.00', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- invoices (3 rows)
INSERT INTO "invoices" ("id", "tenant_id", "branch_id", "invoice_number", "invoice_uuid", "invoice_type", "status", "einvoice_status", "folio_id", "reservation_id", "guest_id", "company_id", "issue_date", "supply_date", "due_date", "currency", "seller_name", "seller_vat_number", "seller_address", "buyer_name", "buyer_vat_number", "buyer_address", "buyer_id_type", "buyer_id_number", "subtotal", "discount_total", "tax_total", "total", "paid_amount", "qr_code", "xml_hash", "zatca_response", "notes", "issued_by", "issued_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000226', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', '01a28fab-e3e2-792b-9b18-8fd23c7ca220', 'standard', 'issued', 'not_submitted', '00000000-0000-7000-8000-0000000001e0', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-0000000000cd', NULL, '2026-12-18 11:40:00+03', '2026-12-16', NULL, 'SAR', 'ملاذ فاخر للضيافة — الرياض', '300000000000003', 'طريق الملك فهد، حي العليا، الرياض', 'ريم الحربي', NULL, NULL, 'national_id', '******6974', '750.00', '0.00', '112.50', '862.50', '862.50', 'ATHZhdmE2KfYsCDZgdin2K7YsSDZhNmE2LbZitin2YHYqSDigJQg2KfZhNix2YrYp9i2Ag8zMDAwMDAwMDAwMDAwMDMDGTIwMjYtMTItMThUMTE6NDA6MDArMDM6MDAEBjg2Mi41MAUGMTEyLjUw', NULL, NULL, NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-18 11:40:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '2', 'INV-RUH-2026-000001', '2026', '1');
INSERT INTO "invoices" ("id", "tenant_id", "branch_id", "invoice_number", "invoice_uuid", "invoice_type", "status", "einvoice_status", "folio_id", "reservation_id", "guest_id", "company_id", "issue_date", "supply_date", "due_date", "currency", "seller_name", "seller_vat_number", "seller_address", "buyer_name", "buyer_vat_number", "buyer_address", "buyer_id_type", "buyer_id_number", "subtotal", "discount_total", "tax_total", "total", "paid_amount", "qr_code", "xml_hash", "zatca_response", "notes", "issued_by", "issued_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000227', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '1', '01a28fab-e3f2-7148-ae89-35dd10faf67d', 'simplified', 'issued', 'not_submitted', '00000000-0000-7000-8000-0000000001e3', '00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-0000000000d3', NULL, '2026-12-18 11:50:00+03', '2026-12-17', NULL, 'SAR', 'ملاذ فاخر للضيافة — جدة', '300000000000004', 'شارع الأمير سلطان، حي الروضة، جدة', 'دانة الكواري', NULL, NULL, NULL, NULL, '400.00', '0.00', '60.00', '460.00', '460.00', 'ASvZhdmE2KfYsCDZgdin2K7YsSDZhNmE2LbZitin2YHYqSDigJQg2KzYr9ipAg8zMDAwMDAwMDAwMDAwMDQDGTIwMjYtMTItMThUMTE6NTA6MDArMDM6MDAEBjQ2MC4wMAUFNjAuMDA=', NULL, NULL, NULL, '00000000-0000-7000-8000-000000000019', '2026-12-18 11:50:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000019', NULL, NULL, '2', 'SIM-JED-2026-000001', '2026', '1');
INSERT INTO "invoices" ("id", "tenant_id", "branch_id", "invoice_number", "invoice_uuid", "invoice_type", "status", "einvoice_status", "folio_id", "reservation_id", "guest_id", "company_id", "issue_date", "supply_date", "due_date", "currency", "seller_name", "seller_vat_number", "seller_address", "buyer_name", "buyer_vat_number", "buyer_address", "buyer_id_type", "buyer_id_number", "subtotal", "discount_total", "tax_total", "total", "paid_amount", "qr_code", "xml_hash", "zatca_response", "notes", "issued_by", "issued_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000228', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', NULL, '01a28fab-e3f7-7e11-af92-e156a98528c2', 'standard', 'draft', 'not_submitted', '00000000-0000-7000-8000-0000000001e1', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-0000000000cb', NULL, NULL, '2026-12-17', '2026-12-21', 'SAR', 'ملاذ فاخر للضيافة — الرياض', '300000000000003', 'طريق الملك فهد، حي العليا، الرياض', 'نوف العتيبي', NULL, NULL, NULL, NULL, '1800.00', '0.00', '270.00', '2070.00', '0.00', NULL, NULL, NULL, 'مسودة — تتطلب اعتماد النزيل وأي دفعات إضافية قبل الإصدار', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-00000000001b', NULL, NULL, '1', NULL, NULL, NULL);

-- lookup_purposes (6 rows)
INSERT INTO "lookup_purposes" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000005a', '00000000-0000-7000-8000-000000000001', 'tourism', 'سياحة', 'Tourism', 'true', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_purposes" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000005b', '00000000-0000-7000-8000-000000000001', 'business', 'عمل', 'Business', 'true', '2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_purposes" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000005c', '00000000-0000-7000-8000-000000000001', 'treatment', 'علاج', 'Treatment', 'true', '3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_purposes" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000005d', '00000000-0000-7000-8000-000000000001', 'visiting', 'زيارة واستقبال', 'Visiting', 'true', '4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_purposes" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000005e', '00000000-0000-7000-8000-000000000001', 'event', 'مناسبة', 'Event', 'true', '5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_purposes" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000005f', '00000000-0000-7000-8000-000000000001', 'other', 'أخرى', 'Other', 'true', '6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- lookup_sources (8 rows)
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000052', '00000000-0000-7000-8000-000000000001', 'direct', 'مباشر (الاستقبال)', 'Direct', 'true', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000053', '00000000-0000-7000-8000-000000000001', 'website', 'الموقع الإلكتروني', 'Website', 'true', '2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000054', '00000000-0000-7000-8000-000000000001', 'booking_platform', 'منصة حجز إلكترونية', 'Booking platform', 'true', '3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000055', '00000000-0000-7000-8000-000000000001', 'agency', 'وكالة سفر', 'Travel agency', 'true', '4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000056', '00000000-0000-7000-8000-000000000001', 'company', 'شركة متعاقدة', 'Company', 'true', '5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000057', '00000000-0000-7000-8000-000000000001', 'phone', 'هاتف', 'Phone', 'true', '6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000058', '00000000-0000-7000-8000-000000000001', 'walk_in', 'زيارة مباشرة', 'Walk-in', 'true', '7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "lookup_sources" ("id", "tenant_id", "code", "name_ar", "name_en", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000059', '00000000-0000-7000-8000-000000000001', 'other', 'أخرى', 'Other', 'true', '8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- maintenance_tickets (2 rows)
INSERT INTO "maintenance_tickets" ("id", "tenant_id", "branch_id", "ticket_number", "unit_id", "title", "description", "category", "severity", "status", "reported_by", "assigned_to", "out_of_order", "started_at", "resolved_at", "closed_at", "resolution_notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002d0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', '00000000-0000-7000-8000-000000000139', 'تسرب مياه في الحمام', 'تسرب من مواسير المغسلة مع تلف جزء من الجبس', 'سباكة', 'high', 'open', '00000000-0000-7000-8000-00000000001c', '00000000-0000-7000-8000-00000000001d', 'true', NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-00000000001c', NULL, NULL, '1');
INSERT INTO "maintenance_tickets" ("id", "tenant_id", "branch_id", "ticket_number", "unit_id", "title", "description", "category", "severity", "status", "reported_by", "assigned_to", "out_of_order", "started_at", "resolved_at", "closed_at", "resolution_notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002d1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '2', '00000000-0000-7000-8000-00000000013a', 'مقبس كهرباء لا يعمل', 'المقبس المجاور للسرير لا يعمل', 'كهرباء', 'low', 'open', '00000000-0000-7000-8000-00000000001c', '00000000-0000-7000-8000-00000000001d', 'false', NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-00000000001c', NULL, NULL, '1');

-- message_templates (3 rows)
INSERT INTO "message_templates" ("id", "tenant_id", "code", "channel", "name", "subject", "body", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000067', '00000000-0000-7000-8000-000000000001', 'checkin_welcome', 'sms', 'ترحيب بعد التسكين', NULL, 'مرحباً {guest_name}، أهلاً بك في ملاذ فاخر. رقم وحدتك {unit_code} ومغادرتك {check_out}.', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "message_templates" ("id", "tenant_id", "code", "channel", "name", "subject", "body", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000068', '00000000-0000-7000-8000-000000000001', 'invoice_issued', 'email', 'إرسال الفاتورة', 'فاتورتك الضريبية {invoice_number}', 'مرفق فاتورتك الضريبية من ملاذ فاخر.', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "message_templates" ("id", "tenant_id", "code", "channel", "name", "subject", "body", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000069', '00000000-0000-7000-8000-000000000001', 'checkout_thanks', 'sms', 'شكر بعد المغادرة', NULL, 'شكراً لإقامتك يا {guest_name}، نتطلع لاستضافتك مجدداً.', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- notifications (2 rows)
INSERT INTO "notifications" ("id", "tenant_id", "branch_id", "user_id", "title", "body", "category", "channel", "status", "data", "sent_at", "read_at", "created_at") VALUES ('00000000-0000-7000-8000-0000000002ee', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000018', 'نزيل متأخر عن الخروج', 'الوحدة 201 — النزيل تجاوز وقت المغادرة المحدد', 'frontdesk', 'in_app', 'pending', '{"unit_code": "201", "reservation_id": "00000000-0000-7000-8000-00000000019f"}', NULL, NULL, '2026-12-19 12:05:00+03');
INSERT INTO "notifications" ("id", "tenant_id", "branch_id", "user_id", "title", "body", "category", "channel", "status", "data", "sent_at", "read_at", "created_at") VALUES ('00000000-0000-7000-8000-0000000002ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000001a', 'فشل تكامل بوابة الدفع', 'فشلت محاولة الاتصال ببوابة الدفع — راجع التكاملات', 'integrations', 'in_app', 'pending', '{"integration_id": "00000000-0000-7000-8000-0000000002dc"}', NULL, NULL, '2026-12-19 08:11:00+03');

-- notifications_2026_12 (2 rows)
INSERT INTO "notifications_2026_12" ("id", "tenant_id", "branch_id", "user_id", "title", "body", "category", "channel", "status", "data", "sent_at", "read_at", "created_at") VALUES ('00000000-0000-7000-8000-0000000002ee', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000018', 'نزيل متأخر عن الخروج', 'الوحدة 201 — النزيل تجاوز وقت المغادرة المحدد', 'frontdesk', 'in_app', 'pending', '{"unit_code": "201", "reservation_id": "00000000-0000-7000-8000-00000000019f"}', NULL, NULL, '2026-12-19 12:05:00+03');
INSERT INTO "notifications_2026_12" ("id", "tenant_id", "branch_id", "user_id", "title", "body", "category", "channel", "status", "data", "sent_at", "read_at", "created_at") VALUES ('00000000-0000-7000-8000-0000000002ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000001a', 'فشل تكامل بوابة الدفع', 'فشلت محاولة الاتصال ببوابة الدفع — راجع التكاملات', 'integrations', 'in_app', 'pending', '{"integration_id": "00000000-0000-7000-8000-0000000002dc"}', NULL, NULL, '2026-12-19 08:11:00+03');

-- order_vouchers (4 rows)
INSERT INTO "order_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "order_type", "cash_box_id", "shift_id", "beneficiary_name", "amount", "currency", "order_time", "reference_no", "notes", "issued_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000262', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', 'issued', 'bank_deposit', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'مصرف الراجحي — حساب المنشأة', '1000.00', 'SAR', '2026-12-19 11:00:00+03', 'DEP-2026-001', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'ORD-RUH-2026-000001', '2026', '1');
INSERT INTO "order_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "order_type", "cash_box_id", "shift_id", "beneficiary_name", "amount", "currency", "order_time", "reference_no", "notes", "issued_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('01a2993b-290c-72d4-acae-c9b250b76050', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '2', 'issued', 'other', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'تصفية عجز الوردية', '500.00', 'SAR', '2026-12-21 18:32:00.905+03', NULL, 'اختبار', '00000000-0000-7000-8000-000000000014', '2026-12-21 18:32:00.864037+03', '2026-12-21 18:32:00.864037+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', 'ORD-RUH-2026-000002', '2026', '2');
INSERT INTO "order_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "order_type", "cash_box_id", "shift_id", "beneficiary_name", "amount", "currency", "order_time", "reference_no", "notes", "issued_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('01a2993b-2955-7fd4-a299-5f3b1c031348', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '3', 'issued', 'other', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'سحب نقدي للتصفية', '200.00', 'SAR', '2026-12-21 18:32:00.978+03', NULL, NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 18:32:00.975439+03', '2026-12-21 18:32:00.975439+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', 'ORD-RUH-2026-000003', '2026', '3');
INSERT INTO "order_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "order_type", "cash_box_id", "shift_id", "beneficiary_name", "amount", "currency", "order_time", "reference_no", "notes", "issued_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('01a29945-a0fa-76a2-88f1-32daf44439c0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '4', 'issued', 'other', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', 'تصفية اختبارية من الواجهة', '300.00', 'SAR', '2026-12-21 18:43:26.967+03', NULL, NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 18:43:26.909437+03', '2026-12-21 18:43:26.909437+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', 'ORD-RUH-2026-000004', '2026', '4');

-- payment_methods (7 rows)
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-000000000001', 'cash', 'نقد', 'Cash', 'cash', 'false', 'false', 'true', '1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-000000000001', 'mada', 'شبكة — مدى', 'Mada', 'card', 'true', 'false', 'true', '2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000062', '00000000-0000-7000-8000-000000000001', 'visa', 'فيزا', 'Visa', 'card', 'true', 'false', 'true', '3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000063', '00000000-0000-7000-8000-000000000001', 'mastercard', 'ماستركارد', 'Mastercard', 'card', 'true', 'false', 'true', '4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000064', '00000000-0000-7000-8000-000000000001', 'bank_transfer', 'تحويل بنكي', 'Bank transfer', 'bank_transfer', 'true', 'false', 'true', '5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000065', '00000000-0000-7000-8000-000000000001', 'online', 'دفع إلكتروني', 'Online payment', 'online', 'true', 'false', 'true', '6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payment_methods" ("id", "tenant_id", "code", "name_ar", "name_en", "kind", "requires_reference", "is_credit", "is_active", "sort_order", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000066', '00000000-0000-7000-8000-000000000001', 'credit', 'آجل (على الحساب)', 'Credit', 'credit', 'false', 'true', 'true', '7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- payment_vouchers (1 rows)
INSERT INTO "payment_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "expense_id", "payee_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "paid_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000258', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', NULL, NULL, '00000000-0000-7000-8000-0000000002bc', 'مؤسسة النظافة الحديثة', 'مستلزمات نظافة', '150.00', 'SAR', '2026-12-19 10:15:00+03', NULL, NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'PV-RUH-2026-000001', '2026', '1');

-- payments (14 rows)
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000026c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', 'receipt', 'receipt', '00000000-0000-7000-8000-00000000024e', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-0000000001e0', '00000000-0000-7000-8000-000000000226', NULL, '00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a8', '862.50', 'SAR', 'completed', NULL, '2026-12-18 11:35:00+03', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000026d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '2', 'receipt', 'receipt', '00000000-0000-7000-8000-000000000251', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-0000000001e1', NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '500.00', 'SAR', 'completed', NULL, '2026-12-19 09:10:00+03', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000026e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '3', 'deposit_receipt', 'receipt', '00000000-0000-7000-8000-00000000024f', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-0000000001e5', NULL, '00000000-0000-7000-8000-00000000021c', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '500.00', 'SAR', 'completed', NULL, '2026-12-19 09:40:00+03', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000026f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '1', 'receipt', 'receipt', '00000000-0000-7000-8000-000000000250', '00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-0000000001e3', '00000000-0000-7000-8000-000000000227', NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006e', '00000000-0000-7000-8000-0000000002aa', '460.00', 'SAR', 'completed', NULL, '2026-12-18 11:45:00+03', NULL, '00000000-0000-7000-8000-000000000019', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000270', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '4', 'payment', 'payment', '00000000-0000-7000-8000-000000000258', NULL, NULL, NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '150.00', 'SAR', 'completed', NULL, '2026-12-19 10:15:00+03', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000271', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '5', 'order', 'order', '00000000-0000-7000-8000-000000000262', NULL, NULL, NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '1000.00', 'SAR', 'completed', 'DEP-2026-001', '2026-12-19 11:00:00+03', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a293f8-815f-7932-b69d-e778a64105b9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '6', 'receipt', 'receipt', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-0000000001e5', NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '100.00', 'SAR', 'completed', NULL, '2026-12-20 18:01:06.507+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-20 18:01:06.393051+03', '2026-12-20 18:01:06.393051+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a293f9-4c9b-7dd0-9fe4-0be0814c3290', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '7', 'refund', 'receipt', '01a293f8-8151-7eb8-9724-95b5b7cf1d8c', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-0000000001e5', NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '100.00', 'SAR', 'completed', 'استرداد RCV-RUH-2026-000004', '2026-12-20 18:01:58.517+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-20 18:01:58.507973+03', '2026-12-20 18:01:58.507973+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2948c-ecf7-78dc-9036-11b13b990c95', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '8', 'deposit_receipt', 'receipt', '01a2948c-ecdf-73cc-b9bf-3864396f81f4', '00000000-0000-7000-8000-000000000194', NULL, NULL, '01a2948c-ec48-7a98-898a-c1ca17e735cf', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '250.00', 'SAR', 'completed', NULL, '2026-12-20 20:43:13.2+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-20 20:43:13.107856+03', '2026-12-20 20:43:13.107856+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29493-c8de-7b14-af73-de96b0bb239e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '9', 'deposit_refund', 'payment', NULL, '00000000-0000-7000-8000-000000000194', NULL, NULL, '01a2948c-ec48-7a98-898a-c1ca17e735cf', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '250.00', 'SAR', 'completed', NULL, '2026-12-20 20:50:42.865+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-20 20:50:42.829003+03', '2026-12-20 20:50:42.829003+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29499-a2b9-7f4c-bf1a-c97117b6b492', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '10', 'deposit_receipt', 'receipt', '01a29499-a2b1-7d77-a727-75a34fab7623', '00000000-0000-7000-8000-000000000194', NULL, NULL, '01a29499-a284-7d3a-96f4-57479426742a', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '100.00', 'SAR', 'completed', NULL, '2026-12-20 20:57:06.281+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-20 20:57:06.242514+03', '2026-12-20 20:57:06.242514+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2993b-291e-7550-97bc-31386421039b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '11', 'order', 'order', '01a2993b-290c-72d4-acae-c9b250b76050', NULL, NULL, NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '500.00', 'SAR', 'completed', NULL, '2026-12-21 18:32:00.905+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 18:32:00.864037+03', '2026-12-21 18:32:00.864037+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2993b-2958-7767-899f-9f08c24dbc82', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '12', 'order', 'order', '01a2993b-2955-7fd4-a299-5f3b1c031348', NULL, NULL, NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '200.00', 'SAR', 'completed', NULL, '2026-12-21 18:32:00.978+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 18:32:00.975439+03', '2026-12-21 18:32:00.975439+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "payments" ("id", "tenant_id", "branch_id", "payment_number", "direction", "voucher_type", "voucher_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payment_method_id", "cash_box_id", "shift_id", "amount", "currency", "status", "reference_no", "paid_at", "notes", "received_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a29945-a102-72bd-931b-43a6510a360b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '13', 'order', 'order', '01a29945-a0fa-76a2-88f1-32daf44439c0', NULL, NULL, NULL, NULL, '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '300.00', 'SAR', 'completed', NULL, '2026-12-21 18:43:26.967+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 18:43:26.909437+03', '2026-12-21 18:43:26.909437+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');

-- permissions (65 rows)
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000384', 'dashboard.view', 'dashboard', 'dashboard', 'view', 'لوحة المعلومات', 'View dashboard', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000385', 'reservations.view', 'reservations', 'reservations', 'view', 'عرض الحجوزات', 'View reservations', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000386', 'reservations.create', 'reservations', 'reservations', 'create', 'إنشاء حجز', 'Create reservations', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000387', 'reservations.update', 'reservations', 'reservations', 'update', 'تعديل حجز', 'Update reservations', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000388', 'reservations.cancel', 'reservations', 'reservations', 'cancel', 'إلغاء حجز', 'Cancel reservations', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000389', 'reservations.checkin', 'reservations', 'reservations', 'checkin', 'تسجيل دخول', 'Check-in', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000038a', 'reservations.checkout', 'reservations', 'reservations', 'checkout', 'تسجيل خروج', 'Check-out', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000038b', 'units.view', 'units', 'units', 'view', 'عرض الوحدات', 'View units', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000038c', 'units.manage', 'units', 'units', 'manage', 'إدارة الوحدات', 'Manage units', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000038d', 'units.create', 'units', 'units', 'create', 'إنشاء وحدة', 'Create units', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000038e', 'units.update', 'units', 'units', 'update', 'تعديل وحدة', 'Update units', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000038f', 'units.delete', 'units', 'units', 'delete', 'حذف/تعطيل وحدة', 'Delete units', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000390', 'units.bulk', 'units', 'units', 'bulk', 'إضافة وتعديل جماعي للوحدات', 'Bulk add/edit units', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000391', 'units.status.update', 'units', 'units', 'status', 'تغيير حالة الوحدة', 'Change unit status', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000392', 'unit_status.change', 'unit_status', 'unit_status', 'change', 'تغيير الحالة التشغيلية للوحدة', 'Change unit operational status', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000393', 'unit_status.history.view', 'unit_status', 'unit_status', 'history', 'عرض سجل حالات الوحدات', 'View unit status history', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000394', 'unit_types.view', 'unit_types', 'unit_types', 'view', 'عرض أنواع الوحدات', 'View unit types', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000395', 'unit_types.create', 'unit_types', 'unit_types', 'create', 'إنشاء نوع وحدة', 'Create unit types', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000396', 'unit_types.update', 'unit_types', 'unit_types', 'update', 'تعديل نوع وحدة', 'Update unit types', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000397', 'unit_types.delete', 'unit_types', 'unit_types', 'delete', 'تعطيل/حذف نوع وحدة', 'Delete unit types', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000398', 'buildings.manage', 'buildings', 'buildings', 'manage', 'إدارة المباني والطوابق', 'Manage buildings & floors', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-000000000399', 'promotions.view', 'promotions', 'promotions', 'view', 'عرض العروض والخصومات', 'View promotions', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000039a', 'promotions.manage', 'promotions', 'promotions', 'manage', 'إدارة العروض والخصومات', 'Manage promotions', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000039b', 'promotions.create', 'promotions', 'promotions', 'create', 'إنشاء عرض', 'Create promotions', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000039c', 'promotions.update', 'promotions', 'promotions', 'update', 'تعديل عرض', 'Update promotions', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000039d', 'promotions.delete', 'promotions', 'promotions', 'delete', 'حذف/تعطيل عرض', 'Delete promotions', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000039e', 'tax_profiles.view', 'tax_profiles', 'tax_profiles', 'view', 'عرض الملفات الضريبية', 'View tax profiles', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-00000000039f', 'tax_profiles.manage', 'tax_profiles', 'tax_profiles', 'manage', 'إدارة الملفات الضريبية', 'Manage tax profiles', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a0', 'housekeeping.view', 'housekeeping', 'housekeeping', 'view', 'عرض مهام التنظيف', 'View housekeeping', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a1', 'housekeeping.manage', 'housekeeping', 'housekeeping', 'manage', 'إدارة مهام التنظيف', 'Manage housekeeping', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a2', 'maintenance.view', 'maintenance', 'maintenance', 'view', 'عرض بلاغات الصيانة', 'View maintenance', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a3', 'maintenance.manage', 'maintenance', 'maintenance', 'manage', 'إدارة بلاغات الصيانة', 'Manage maintenance', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a4', 'finance.view', 'finance', 'finance', 'view', 'عرض المالية', 'View finance', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a5', 'finance.vouchers.create', 'finance', 'finance', 'vouchers', 'إنشاء سندات', 'Create vouchers', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a6', 'finance.vouchers.cancel', 'finance', 'finance', 'vouchers', 'إلغاء سندات', 'Cancel vouchers', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a7', 'finance.invoices.create', 'finance', 'finance', 'invoices', 'إنشاء فواتير', 'Create invoices', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a8', 'finance.invoices.issue', 'finance', 'finance', 'invoices', 'إصدار فواتير', 'Issue invoices', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003a9', 'finance.invoices.credit_note', 'finance', 'finance', 'invoices', 'إصدار إشعار دائن', 'Issue credit notes', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003aa', 'finance.cashbox.manage', 'finance', 'finance', 'cashbox', 'إدارة الصناديق', 'Manage cash boxes', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003ab', 'finance.shifts.open', 'finance', 'finance', 'shifts', 'فتح وردية', 'Open shift', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003ac', 'finance.shifts.close', 'finance', 'finance', 'shifts', 'إقفال وردية', 'Close shift', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003ad', 'finance.expenses.create', 'finance', 'finance', 'expenses', 'تسجيل مصروف', 'Record expenses', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003ae', 'finance.deposits.manage', 'finance', 'finance', 'deposits', 'إدارة التأمينات', 'Manage deposits', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003af', 'crm.view', 'crm', 'crm', 'view', 'عرض العملاء', 'View guests', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b0', 'crm.manage', 'crm', 'crm', 'manage', 'إدارة العملاء', 'Manage guests', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b1', 'crm.merge', 'crm', 'crm', 'merge', 'دمج العملاء المكررين', 'Merge duplicate guests', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b2', 'crm.blacklist.manage', 'crm', 'crm', 'blacklist', 'إدارة القائمة السوداء', 'Manage blacklist', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b3', 'companies.view', 'companies', 'companies', 'view', 'عرض الشركات', 'View companies', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b4', 'companies.manage', 'companies', 'companies', 'manage', 'إدارة الشركات والعقود', 'Manage companies & contracts', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b5', 'reports.view', 'reports', 'reports', 'view', 'عرض التقارير', 'View reports', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b6', 'reports.export', 'reports', 'reports', 'export', 'تصدير التقارير', 'Export reports', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b7', 'audit.view', 'audit', 'audit', 'view', 'عرض سجل التدقيق', 'View audit log', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b8', 'integrations.view', 'integrations', 'integrations', 'view', 'عرض التكاملات', 'View integrations', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003b9', 'integrations.manage', 'integrations', 'integrations', 'manage', 'إدارة التكاملات', 'Manage integrations', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003ba', 'settings.view', 'settings', 'settings', 'view', 'عرض الإعدادات', 'View settings', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003bb', 'settings.manage', 'settings', 'settings', 'manage', 'إدارة الإعدادات', 'Manage settings', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003bc', 'users.view', 'users', 'users', 'view', 'عرض المستخدمين', 'View users', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003bd', 'users.manage', 'users', 'users', 'manage', 'إدارة المستخدمين والأدوار', 'Manage users & roles', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003be', 'rates.view', 'rates', 'rates', 'view', 'عرض الأسعار', 'View rates', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003bf', 'rates.manage', 'rates', 'rates', 'manage', 'إدارة الأسعار والعروض', 'Manage rates & promotions', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('00000000-0000-7000-8000-0000000003c0', 'lookups.manage', 'lookups', 'lookups', 'manage', 'إدارة القوائم المرجعية', 'Manage lookup lists', NULL, '2026-12-19 21:58:53.831324+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('01a2937f-db98-7f15-8d9a-a9d5efc3dadb', 'finance.vouchers.update', 'finance', 'finance', 'vouchers.update', 'تعديل السندات', 'Update vouchers', NULL, '2026-12-20 15:49:19.747567+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('01a2937f-dbaf-7bc6-b5a9-90b080da922f', 'finance.vouchers.refund', 'finance', 'finance', 'vouchers.refund', 'استرداد السندات', 'Refund vouchers', NULL, '2026-12-20 15:49:19.747567+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('01a2940b-52ab-762a-b744-3ae8e8c40c6a', 'reservations.dates.update', 'reservations', 'reservations', 'dates.update', 'تعديل تواريخ الحجز', 'Edit reservation dates', NULL, '2026-12-20 18:21:39.739753+03');
INSERT INTO "permissions" ("id", "code", "module", "resource", "action", "name_ar", "name_en", "description", "created_at") VALUES ('01a294e3-2141-7c59-87bf-72bd7771382e', 'reservations.revert_checkout', 'reservations', 'reservations', 'revert_checkout', 'استرجاع الحجز بعد المغادرة', 'Revert reservation after check-out', NULL, '2026-12-20 22:17:22.79342+03');

-- promotions (3 rows)
INSERT INTO "promotions" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "discount_type", "discount_value", "min_nights", "max_discount", "starts_at", "ends_at", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000050', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'WEEKEND10', 'خصم عطلة نهاية الأسبوع', 'Weekend 10%', 'percent', '10.00', '2', '200.00', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "promotions" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "discount_type", "discount_value", "min_nights", "max_discount", "starts_at", "ends_at", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000051', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'LONG200', 'خصم الإقامة الطويلة', 'Long stay', 'amount', '200.00', '7', NULL, NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "promotions" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "discount_type", "discount_value", "min_nights", "max_discount", "starts_at", "ends_at", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000039e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'SUMMER15', 'عرض الصيف 15%', 'Summer 15%', 'percent', '15.00', '3', '500.00', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- rate_plans (11 rows)
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-000000000048', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000032', 'RP-STD', 'السعر الأساسي — غرفة ستاندرد', 'Base rate — Standard Room', 'daily', '350.00', '50.00', '1', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, NULL, '402.50', '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-000000000049', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000033', 'RP-DLX', 'السعر الأساسي — غرفة ديلوكس', 'Base rate — Deluxe Room', 'daily', '450.00', '75.00', '1', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, NULL, '517.50', '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000004a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', 'RP-STE', 'السعر الأساسي — جناح ملكي', 'Base rate — Royal Suite', 'daily', '900.00', '120.00', '1', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, NULL, '1035.00', '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000004b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000035', 'RP-STU', 'السعر الأساسي — ستوديو', 'Base rate — Studio', 'daily', '400.00', '60.00', '1', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, NULL, '460.00', '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000004c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000036', 'RP-1BR', 'السعر الأساسي — شقة غرفة نوم', 'Base rate — One-Bedroom Apartment', 'daily', '600.00', '80.00', '1', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, NULL, '690.00', '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000004d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', 'RP-2BR', 'السعر الأساسي — شقة غرفتين', 'Base rate — Two-Bedroom Apartment', 'daily', '850.00', '110.00', '1', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, NULL, '977.50', '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-000000000398', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000032', 'RP-STD-M', 'شهري — غرفة ستاندرد', NULL, 'monthly', '8000.00', '0.00', '30', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, '8000.00', NULL, NULL, '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-000000000399', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000033', 'RP-DLX-M', 'شهري — غرفة ديلوكس', NULL, 'monthly', '10500.00', '0.00', '30', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, '10500.00', NULL, NULL, '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000039a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000035', 'RP-STU-M', 'شهري — ستوديو', NULL, 'monthly', '9000.00', '0.00', '30', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, '9000.00', NULL, NULL, '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000039b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', 'RP-STE-Y', 'سنوي — جناح ملكي', NULL, 'yearly', '0.00', '0.00', '365', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, NULL, '210000.00', NULL, '{4,5}', NULL, NULL);
INSERT INTO "rate_plans" ("id", "tenant_id", "branch_id", "unit_type_id", "code", "name_ar", "name_en", "rental_mode", "base_price", "extra_guest_price", "min_nights", "valid_from", "valid_to", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "weekly_price", "monthly_price", "yearly_price", "weekend_price", "weekend_days", "company_id", "company_contract_id") VALUES ('00000000-0000-7000-8000-00000000039c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', 'RP-2BR-M', 'شهري — شقة غرفتين', NULL, 'monthly', '19000.00', '0.00', '30', NULL, NULL, 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, '19000.00', NULL, NULL, '{4,5}', NULL, NULL);

-- receipt_vouchers (7 rows)
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-00000000024e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', 'issued', '00000000-0000-7000-8000-000000000061', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a8', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-0000000001e0', '00000000-0000-7000-8000-000000000226', NULL, 'ريم الحربي', 'سداد الفاتورة الضريبية', '862.50', 'SAR', '2026-12-18 11:35:00+03', 'MADA-77120', NULL, '00000000-0000-7000-8000-00000000001a', '0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'RCV-RUH-2026-000001', '2026', '1');
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000251', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '2', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-0000000001e1', NULL, NULL, 'نوف العتيبي', 'دفعة مقدمة على الإقامة', '500.00', 'SAR', '2026-12-19 09:10:00+03', NULL, NULL, '00000000-0000-7000-8000-00000000001a', '0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'RCV-RUH-2026-000002', '2026', '2');
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-00000000024f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '3', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-0000000001e5', NULL, '00000000-0000-7000-8000-00000000021c', 'راجح العتيبي', 'تأمين حجز (مسترد)', '500.00', 'SAR', '2026-12-19 09:40:00+03', NULL, NULL, '00000000-0000-7000-8000-00000000001a', '0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'RCV-RUH-2026-000003', '2026', '3');
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('00000000-0000-7000-8000-000000000250', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '1', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006e', '00000000-0000-7000-8000-0000000002aa', '00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-0000000001e3', '00000000-0000-7000-8000-000000000227', NULL, 'دانة الكواري', 'سداد الفاتورة', '460.00', 'SAR', '2026-12-18 11:45:00+03', NULL, NULL, '00000000-0000-7000-8000-000000000019', '0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'RCV-JED-2026-000001', '2026', '1');
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('01a293f8-8151-7eb8-9724-95b5b7cf1d8c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '4', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-0000000001e5', NULL, NULL, 'راجح العتيبي — معدّل', NULL, '100.00', 'SAR', '2026-12-20 18:01:06.507+03', NULL, NULL, '00000000-0000-7000-8000-000000000014', '0', '2026-12-20 18:01:06.393051+03', '2026-12-20 18:01:40.652893+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2', 'RCV-RUH-2026-000004', '2026', '4');
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('01a2948c-ecdf-73cc-b9bf-3864396f81f4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '5', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-000000000194', NULL, NULL, '01a2948c-ec48-7a98-898a-c1ca17e735cf', 'سلطان فيصل تركي الشهري', 'تأمين حجز', '250.00', 'SAR', '2026-12-20 20:43:13.2+03', 'TEST-REF-1', 'اختبار سند تأمين من الواجهة', '00000000-0000-7000-8000-000000000014', '0', '2026-12-20 20:43:13.107856+03', '2026-12-20 20:43:13.107856+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', 'RCV-RUH-2026-000005', '2026', '5');
INSERT INTO "receipt_vouchers" ("id", "tenant_id", "branch_id", "voucher_number", "status", "payment_method_id", "cash_box_id", "shift_id", "reservation_id", "folio_id", "invoice_id", "deposit_id", "payer_name", "purpose", "amount", "currency", "payment_time", "reference_no", "notes", "received_by", "printed_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "display_number", "doc_year", "doc_seq") VALUES ('01a29499-a2b1-7d77-a727-75a34fab7623', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '6', 'issued', '00000000-0000-7000-8000-000000000060', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-000000000194', NULL, NULL, '01a29499-a284-7d3a-96f4-57479426742a', 'ضامن من الواجهة', 'تأمين حجز', '100.00', 'SAR', '2026-12-20 20:57:06.281+03', 'FIN-REF-1', NULL, '00000000-0000-7000-8000-000000000014', '0', '2026-12-20 20:57:06.242514+03', '2026-12-20 20:57:06.242514+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', 'RCV-RUH-2026-000006', '2026', '6');

-- reservation_guests (21 rows)
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000190', NULL, '00000000-0000-7000-8000-0000000000c8', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000191', NULL, '00000000-0000-7000-8000-0000000000c9', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001ba', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000192', NULL, '00000000-0000-7000-8000-0000000000ca', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001bb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000193', NULL, '00000000-0000-7000-8000-0000000000cb', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001bc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000194', NULL, '00000000-0000-7000-8000-0000000000cc', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001bd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000195', NULL, '00000000-0000-7000-8000-0000000000cd', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001be', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000196', NULL, '00000000-0000-7000-8000-0000000000ce', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001bf', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000197', NULL, '00000000-0000-7000-8000-0000000000cf', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000198', NULL, '00000000-0000-7000-8000-0000000000d0', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000199', NULL, '00000000-0000-7000-8000-0000000000d1', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019a', NULL, '00000000-0000-7000-8000-0000000000d2', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019b', NULL, '00000000-0000-7000-8000-0000000000d3', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', NULL, '00000000-0000-7000-8000-0000000000d4', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', NULL, '00000000-0000-7000-8000-0000000000d8', 'companion', 'false', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', NULL, '00000000-0000-7000-8000-0000000000d9', 'companion', 'false', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019d', NULL, '00000000-0000-7000-8000-0000000000d5', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019e', NULL, '00000000-0000-7000-8000-0000000000d6', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001c9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019f', NULL, '00000000-0000-7000-8000-0000000000d7', 'primary', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291b4-9db9-7842-bea2-aa471026bab7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291b4-9db4-78d2-9a10-0323da8034a3', NULL, '01a291b4-9cef-7304-8430-4a2ac9f90183', 'primary', 'true', '2026-12-20 07:27:42.674675+03', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f7-f8e9-7fc1-900a-8f55ea32b440', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291f7-f8e2-7837-8ddf-0731b2986665', NULL, '01a291b4-9cef-7304-8430-4a2ac9f90183', 'primary', 'true', '2026-12-20 08:41:17.080673+03', '2026-12-20 08:41:17.080673+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "reservation_guests" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "guest_id", "guest_role", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2920d-c8f5-7239-a1dd-295c3b839cd9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a2920d-c8ef-76de-8426-3195ed5ab45c', NULL, '01a291b4-9cef-7304-8430-4a2ac9f90183', 'primary', 'true', '2026-12-20 09:05:06.553161+03', '2026-12-20 09:05:06.553161+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');

-- reservation_units (21 rows)
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001a4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000190', '00000000-0000-7000-8000-00000000012c', '00000000-0000-7000-8000-0000000000c8', 'reserved', 'daily', '2026-12-19 14:00:00+03', '2026-12-20 12:00:00+03', '1', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001a5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000191', '00000000-0000-7000-8000-00000000012d', '00000000-0000-7000-8000-0000000000c9', 'reserved', 'daily', '2026-12-19 15:00:00+03', '2026-12-21 12:00:00+03', '2', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001a9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-0000000000cd', 'checked_out', 'daily', '2026-12-16 14:00:00+03', '2026-12-18 12:00:00+03', '2', '350.00', '1', '0', '0.00', NULL, NULL, '2026-12-18 11:30:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001aa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000196', '00000000-0000-7000-8000-000000000132', '00000000-0000-7000-8000-0000000000ce', 'reserved', 'daily', '2026-12-24 14:00:00+03', '2026-12-26 12:00:00+03', '2', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001ab', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000197', '00000000-0000-7000-8000-000000000133', '00000000-0000-7000-8000-0000000000cf', 'cancelled', 'daily', '2026-12-23 14:00:00+03', '2026-12-25 12:00:00+03', '2', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001ac', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000198', '00000000-0000-7000-8000-000000000134', '00000000-0000-7000-8000-0000000000d0', 'no_show', 'daily', '2026-12-17 14:00:00+03', '2026-12-18 12:00:00+03', '1', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001ad', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000199', '00000000-0000-7000-8000-000000000150', '00000000-0000-7000-8000-0000000000d1', 'reserved', 'daily', '2026-12-19 14:00:00+03', '2026-12-20 12:00:00+03', '1', '400.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001ae', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019a', '00000000-0000-7000-8000-000000000151', '00000000-0000-7000-8000-0000000000d2', 'checked_in', 'daily', '2026-12-18 14:00:00+03', '2026-12-20 12:00:00+03', '2', '400.00', '1', '0', '0.00', NULL, '2026-12-18 14:00:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001af', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-000000000152', '00000000-0000-7000-8000-0000000000d3', 'checked_out', 'daily', '2026-12-17 14:00:00+03', '2026-12-18 12:00:00+03', '1', '400.00', '1', '0', '0.00', NULL, NULL, '2026-12-18 11:30:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019d', '00000000-0000-7000-8000-000000000153', '00000000-0000-7000-8000-0000000000d5', 'reserved', 'daily', '2026-12-19 16:00:00+03', '2026-12-20 12:00:00+03', '1', '400.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-000000000137', '00000000-0000-7000-8000-0000000000d6', 'reserved', 'daily', '2026-12-19 14:00:00+03', '2026-12-20 12:00:00+03', '1', '900.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019f', '00000000-0000-7000-8000-000000000138', '00000000-0000-7000-8000-0000000000d7', 'checked_in', 'daily', '2026-12-16 14:00:00+03', '2026-12-18 12:00:00+03', '2', '350.00', '1', '0', '0.00', NULL, '2026-12-16 14:00:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291b4-9db7-73d7-851a-865648d0d2a3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291b4-9db4-78d2-9a10-0323da8034a3', '00000000-0000-7000-8000-000000000131', '01a291b4-9cef-7304-8430-4a2ac9f90183', 'reserved', 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-20 07:27:42.674675+03', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001a7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-00000000012f', '00000000-0000-7000-8000-0000000000cb', 'checked_out', 'daily', '2026-12-17 14:10:00+03', '2026-12-21 12:00:00+03', '4', '450.00', '1', '0', '0.00', NULL, '2026-12-17 14:10:00+03', '2026-12-20 07:39:30.46397+03', '2026-12-19 21:58:53.831324+03', '2026-12-20 07:39:30.46397+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f6-417a-7afe-a3a3-39981cdf30ad', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291f6-4170-72a9-bb2e-f4faed3a9e7d', '00000000-0000-7000-8000-00000000012c', NULL, 'cancelled', 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-20 08:39:24.505125+03', '2026-12-20 08:42:28.476606+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291f7-f8e7-7838-97bc-7bc48fd9af5c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a291f7-f8e2-7837-8ddf-0731b2986665', '00000000-0000-7000-8000-000000000132', '01a291b4-9cef-7304-8430-4a2ac9f90183', 'cancelled', 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '350.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-20 08:41:17.080673+03', '2026-12-20 08:42:28.651543+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2920d-c8f3-7f54-8469-0356916983ce', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '01a2920d-c8ef-76de-8426-3195ed5ab45c', '00000000-0000-7000-8000-000000000132', '01a291b4-9cef-7304-8430-4a2ac9f90183', 'cancelled', 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '400.00', '1', '0', '0.00', NULL, NULL, NULL, '2026-12-20 09:05:06.553161+03', '2026-12-20 09:05:31.93608+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000136', '00000000-0000-7000-8000-0000000000d4', 'checked_in', 'daily', '2026-12-29 14:00:00+03', '2027-01-01 12:00:00+03', '3', '450.00', '1', '0', '0.00', NULL, '2026-12-20 22:19:50.403642+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:19:50.845115+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '4');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001b0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000135', '00000000-0000-7000-8000-0000000000d4', 'checked_in', 'daily', '2026-12-29 14:00:00+03', '2027-01-01 12:00:00+03', '3', '450.00', '1', '0', '0.00', NULL, '2026-12-20 22:19:50.403642+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:19:50.845115+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '4');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001a8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-000000000130', '00000000-0000-7000-8000-0000000000cc', 'checked_in', 'daily', '2026-12-19 13:00:00+03', '2026-12-22 12:00:00+03', '3', '450.00', '1', '0', '0.00', NULL, '2026-12-19 13:00:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 23:23:12.442417+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '9');
INSERT INTO "reservation_units" ("id", "tenant_id", "branch_id", "reservation_id", "unit_id", "guest_id", "status", "rental_mode", "check_in", "check_out", "nights", "rate", "adults", "children", "discount_amount", "notes", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001a6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-00000000012e', '00000000-0000-7000-8000-0000000000ca', 'checked_in', 'daily', '2026-12-18 14:00:00+03', '2026-12-19 12:00:00+03', '1', '434.78', '1', '0', '0.00', NULL, '2026-12-18 14:00:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-21 07:09:41.778555+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '4');

-- reservations (20 rows)
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000190', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '1', 'individual', 'confirmed', '00000000-0000-7000-8000-000000000052', NULL, '00000000-0000-7000-8000-00000000005b', 'daily', '2026-12-19 14:00:00+03', '2026-12-20 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000c8', NULL, NULL, 'SAR', '350.00', '0.00', NULL, NULL, '0.00', '0.00', '350.00', '52.50', '402.50', '0.00', '402.50', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000191', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '2', 'individual', 'confirmed', '00000000-0000-7000-8000-000000000053', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-19 15:00:00+03', '2026-12-21 12:00:00+03', '2', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000c9', NULL, NULL, 'SAR', '700.00', '0.00', NULL, NULL, '0.00', '0.00', '700.00', '105.00', '805.00', '0.00', '805.00', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '6', 'individual', 'checked_out', '00000000-0000-7000-8000-000000000055', 'AG-4471', '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-16 14:00:00+03', '2026-12-18 12:00:00+03', '2', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000cd', NULL, NULL, 'SAR', '700.00', '0.00', NULL, NULL, '0.00', '0.00', '700.00', '105.00', '805.00', '862.50', '-57.50', NULL, NULL, NULL, NULL, NULL, '2026-12-16 14:00:00+03', '2026-12-18 11:30:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000196', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '7', 'individual', 'confirmed', '00000000-0000-7000-8000-000000000053', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-24 14:00:00+03', '2026-12-26 12:00:00+03', '2', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000ce', NULL, NULL, 'SAR', '700.00', '0.00', NULL, NULL, '0.00', '0.00', '700.00', '105.00', '805.00', '0.00', '805.00', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000197', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '8', 'individual', 'cancelled', '00000000-0000-7000-8000-000000000057', NULL, '00000000-0000-7000-8000-00000000005d', 'daily', '2026-12-23 14:00:00+03', '2026-12-25 12:00:00+03', '2', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000cf', NULL, NULL, 'SAR', '700.00', '0.00', NULL, NULL, '0.00', '0.00', '700.00', '105.00', '805.00', '0.00', '805.00', NULL, NULL, 'تغيير خطة النزيل', '2026-12-18 10:00:00+03', NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000198', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '9', 'individual', 'no_show', '00000000-0000-7000-8000-000000000053', NULL, '00000000-0000-7000-8000-00000000005b', 'daily', '2026-12-17 14:00:00+03', '2026-12-18 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d0', NULL, NULL, 'SAR', '350.00', '0.00', NULL, NULL, '0.00', '0.00', '350.00', '52.50', '402.50', '0.00', '402.50', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000199', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '1', 'individual', 'confirmed', '00000000-0000-7000-8000-000000000052', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-19 14:00:00+03', '2026-12-20 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d1', NULL, NULL, 'SAR', '400.00', '0.00', NULL, NULL, '0.00', '0.00', '400.00', '60.00', '460.00', '0.00', '460.00', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-00000000019a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '2', 'individual', 'checked_in', '00000000-0000-7000-8000-000000000056', NULL, '00000000-0000-7000-8000-00000000005b', 'daily', '2026-12-18 14:00:00+03', '2026-12-20 12:00:00+03', '2', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d2', '00000000-0000-7000-8000-0000000000f1', NULL, 'SAR', '800.00', '0.00', NULL, NULL, '0.00', '0.00', '800.00', '120.00', '920.00', '0.00', '920.00', NULL, NULL, NULL, NULL, NULL, '2026-12-18 14:00:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '3', 'individual', 'checked_out', '00000000-0000-7000-8000-000000000054', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-17 14:00:00+03', '2026-12-18 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d3', NULL, NULL, 'SAR', '400.00', '0.00', NULL, NULL, '0.00', '0.00', '400.00', '60.00', '460.00', '460.00', '0.00', NULL, NULL, NULL, NULL, NULL, '2026-12-17 14:00:00+03', '2026-12-18 11:30:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-00000000019d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '4', 'individual', 'tentative', '00000000-0000-7000-8000-000000000057', NULL, '00000000-0000-7000-8000-00000000005d', 'daily', '2026-12-19 16:00:00+03', '2026-12-20 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d5', NULL, NULL, 'SAR', '400.00', '0.00', NULL, NULL, '0.00', '0.00', '400.00', '60.00', '460.00', '0.00', '460.00', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-00000000019f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '12', 'individual', 'checked_in', '00000000-0000-7000-8000-000000000058', NULL, '00000000-0000-7000-8000-00000000005b', 'daily', '2026-12-16 14:00:00+03', '2026-12-18 12:00:00+03', '2', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d7', NULL, NULL, 'SAR', '700.00', '0.00', NULL, NULL, '0.00', '0.00', '700.00', '105.00', '805.00', '0.00', '805.00', NULL, NULL, NULL, NULL, NULL, '2026-12-16 14:00:00+03', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000018', NULL, NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('01a291b4-9db4-78d2-9a10-0323da8034a3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '13', 'individual', 'confirmed', NULL, NULL, NULL, 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, NULL, 'SAR', '350.00', '0.00', NULL, NULL, '0.00', '0.00', '350.00', '52.50', '402.50', '0.00', '402.50', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-20 07:27:42.674675+03', '2026-12-20 07:27:42.674675+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '4', 'individual', 'checked_out', '00000000-0000-7000-8000-000000000057', 'PH-77821', '00000000-0000-7000-8000-00000000005d', 'daily', '2026-12-17 14:10:00+03', '2026-12-21 12:00:00+03', '4', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000cb', NULL, NULL, 'SAR', '1800.00', '0.00', NULL, NULL, '0.00', '0.00', '1800.00', '270.00', '2070.00', '500.00', '1570.00', NULL, NULL, NULL, NULL, NULL, '2026-12-17 14:10:00+03', '2026-12-20 07:39:30.471+03', '2026-12-19 21:58:53.831324+03', '2026-12-20 07:39:30.46397+03', '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000014', NULL, '2', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('01a291f6-4170-72a9-bb2e-f4faed3a9e7d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '14', 'individual', 'cancelled', NULL, NULL, NULL, 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, NULL, NULL, NULL, 'SAR', '350.00', '0.00', NULL, NULL, '0.00', '0.00', '350.00', '52.50', '402.50', '0.00', '402.50', NULL, NULL, 'اختبار واجهة الحجز الجديدة (تنظيف بيانات)', '2026-12-20 08:42:28.476606+03', '00000000-0000-7000-8000-000000000014', NULL, NULL, '2026-12-20 08:39:24.505125+03', '2026-12-20 08:42:28.476606+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('01a291f7-f8e2-7837-8ddf-0731b2986665', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '15', 'individual', 'cancelled', '00000000-0000-7000-8000-000000000052', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, NULL, 'SAR', '350.00', '0.00', NULL, NULL, '0.00', '0.00', '350.00', '52.50', '402.50', '0.00', '402.50', NULL, NULL, 'اختبار واجهة الحجز الجديدة (تنظيف بيانات)', '2026-12-20 08:42:28.651543+03', '00000000-0000-7000-8000-000000000014', NULL, NULL, '2026-12-20 08:41:17.080673+03', '2026-12-20 08:42:28.651543+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('01a2920d-c8ef-76de-8426-3195ed5ab45c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '16', 'individual', 'cancelled', '00000000-0000-7000-8000-000000000052', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-20 14:00:00+03', '2026-12-21 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '01a291b4-9cef-7304-8430-4a2ac9f90183', NULL, NULL, 'SAR', '400.00', '0.00', NULL, NULL, '0.00', '0.00', '400.00', '60.00', '460.00', '0.00', '460.00', '00000000-0000-7000-8000-000000000014', NULL, 'اختبار سعر شامل الضريبة (تنظيف بيانات)', '2026-12-20 09:05:31.93608+03', '00000000-0000-7000-8000-000000000014', NULL, NULL, '2026-12-20 09:05:06.553161+03', '2026-12-20 09:05:31.93608+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '2', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-00000000019e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '11', 'individual', 'confirmed', '00000000-0000-7000-8000-000000000052', NULL, '00000000-0000-7000-8000-00000000005e', 'daily', '2026-12-19 14:00:00+03', '2026-12-20 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d6', NULL, NULL, 'SAR', '900.00', '0.00', NULL, NULL, '0.00', '0.00', '900.00', '135.00', '1035.00', '0.00', '1035.00', NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 18:01:58.507973+03', '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000014', NULL, '3', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '10', 'group', 'checked_in', '00000000-0000-7000-8000-000000000056', 'ARK-2026-014', '00000000-0000-7000-8000-00000000005b', 'daily', '2026-12-29 14:00:00+03', '2027-01-01 12:00:00+03', '3', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000d4', '00000000-0000-7000-8000-0000000000f0', '00000000-0000-7000-8000-0000000000f2', 'SAR', '2700.00', '0.00', NULL, NULL, '0.00', '0.00', '2700.00', '405.00', '3105.00', '0.00', '3105.00', NULL, NULL, NULL, NULL, NULL, '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.762+03', '2026-12-19 21:58:53.831324+03', '2026-12-20 22:19:50.845115+03', '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000014', NULL, '4', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '5', 'individual', 'checked_in', '00000000-0000-7000-8000-000000000058', NULL, '00000000-0000-7000-8000-00000000005b', 'daily', '2026-12-19 13:00:00+03', '2026-12-22 12:00:00+03', '3', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000cc', NULL, NULL, 'SAR', '1350.00', '0.00', NULL, NULL, '0.00', '0.00', '1350.00', '202.50', '1552.50', '0.00', '1552.50', '00000000-0000-7000-8000-000000000014', NULL, NULL, NULL, NULL, '2026-12-19 13:00:00+03', '2026-12-20 23:23:04.589+03', '2026-12-19 21:58:53.831324+03', '2026-12-20 23:23:12.442417+03', '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000014', NULL, '10', NULL, NULL);
INSERT INTO "reservations" ("id", "tenant_id", "branch_id", "reservation_number", "booking_type", "status", "source_id", "external_source_ref", "purpose_id", "rental_mode", "check_in", "check_out", "nights", "adults", "children", "auto_extend", "end_date", "end_date_hijri", "guest_id", "company_id", "contract_id", "currency", "room_total", "services_total", "discount_type", "discount_value", "discount_amount", "penalty_total", "subtotal", "tax_amount", "total_amount", "paid_amount", "balance", "discount_approved_by", "notes", "cancellation_reason", "cancelled_at", "cancelled_by", "checked_in_at", "checked_out_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "self_checkin_requested_at", "self_checkout_requested_at") VALUES ('00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '3', 'individual', 'checked_in', '00000000-0000-7000-8000-000000000054', NULL, '00000000-0000-7000-8000-00000000005a', 'daily', '2026-12-18 14:00:00+03', '2026-12-19 12:00:00+03', '1', '1', '0', 'false', NULL, NULL, '00000000-0000-7000-8000-0000000000ca', NULL, NULL, 'SAR', '434.78', '0.00', NULL, NULL, '0.00', '0.00', '434.78', '65.22', '500.00', '0.00', '500.00', '00000000-0000-7000-8000-000000000014', NULL, NULL, NULL, NULL, '2026-12-18 14:00:00+03', '2026-12-21 07:08:13.22+03', '2026-12-19 21:58:53.831324+03', '2026-12-21 07:09:41.778555+03', '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000014', NULL, '4', NULL, NULL);

-- role_permissions (348 rows)
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000386', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000387', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000388', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000389', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000038a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003c9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000038c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ca', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000038d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003cb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000038e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003cc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000038f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003cd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000390', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ce', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003cf', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000395', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000396', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000397', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000398', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000399', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000039a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000039b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003d9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000039c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003da', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000039d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003db', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000039e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003dc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-00000000039f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003dd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003de', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003df', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003a9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003aa', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003ab', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003e9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003ac', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ea', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003ad', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003eb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ec', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ed', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ee', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003b9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003ba', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003bb', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003f9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003bc', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003fa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003bd', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003fb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003be', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003fc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003bf', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003fd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-0000000003c0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003fe', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000003ff', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000400', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000386', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000401', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000387', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000402', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000388', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000403', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000389', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000404', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000038a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000405', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000406', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000038c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000407', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000038d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000408', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000038e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000409', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000038f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000040a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000390', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000040b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000040c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000040d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000040e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000040f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000395', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000410', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000396', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000411', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000397', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000412', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000398', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000413', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000399', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000414', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000039a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000415', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000039b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000416', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000039c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000417', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000039d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000418', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000039e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000419', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-00000000039f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000041a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000041b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000041c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000041d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000041e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000041f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000420', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000421', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000422', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000423', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003a9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000424', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003aa', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000425', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003ab', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000426', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003ac', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000427', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003ad', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000428', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000429', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000042a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000042b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000042c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000042d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000042e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000042f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000430', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000431', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000432', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000433', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003b9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000434', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003ba', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000435', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003bb', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000436', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003bc', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000437', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003bd', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000438', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003be', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000439', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003bf', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000043a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-0000000003c0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000043b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000043c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000043d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000386', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000043e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000387', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000043f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000388', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000440', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000389', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000441', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000038a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000442', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000443', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000038c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000444', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000038d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000445', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000038e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000446', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000038f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000447', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000390', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000448', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000449', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000044a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000044b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000044c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000395', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000044d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000396', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000044e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000397', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000044f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000398', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000450', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000451', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000452', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000453', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000454', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000455', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000456', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000457', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000458', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000459', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003a9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000045a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003aa', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000045b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003ab', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000045c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003ac', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000045d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003ad', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000045e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000045f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000460', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000461', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000462', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000463', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000464', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000465', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000399', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000466', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000039a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000467', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000039b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000468', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000039c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000469', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000039d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000046a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000039e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000046b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-00000000039f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000046c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000046d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000046e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003b8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000046f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003ba', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000470', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003bc', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000471', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003be', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000472', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003bf', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000473', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-0000000003c0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000474', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000475', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000476', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000386', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000479', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000389', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000047a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-00000000038a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000047b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000047c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000047e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000047f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000480', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000481', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000482', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000483', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000484', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000485', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000487', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000489', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000048a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000048b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003b0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000048c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000048d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000048e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003be', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000490', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000491', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000492', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000493', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000494', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003a6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000495', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000496', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000497', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003a9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000498', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003aa', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000499', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003ab', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000049a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003ac', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000049b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003ad', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000049c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000049d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000049e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000049f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003a9', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003aa', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003ac', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003ad', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004a9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004aa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ab', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ac', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ad', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003b6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ae', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-0000000003b7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004af', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ba', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004bb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004bc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004bd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004be', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004bf', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004c9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ca', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004cb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004cc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000399', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004cd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-00000000039e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ce', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004cf', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003b6', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003b7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003b8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003ba', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003bc', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-0000000003be', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000385', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000386', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000387', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004d9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000388', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004da', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000389', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004db', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-00000000038a', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004dc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004dd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004de', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004df', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a4', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a7', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004e9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003ae', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ea', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003af', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004eb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003b0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ec', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003b1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ed', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003b3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ee', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003be', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000399', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-0000000003bc', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000394', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004f9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004fa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004fb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004fc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-0000000003b5', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004fd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004fe', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ff', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000500', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000501', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000502', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000503', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-0000000003a1', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000504', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000505', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000384', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000506', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-00000000038b', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000507', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000391', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000508', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000509', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000393', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000050a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-0000000003a2', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000050b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-0000000003a3', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000050c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-0000000003a0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbbe-7734-bd42-b13ce79f30ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '01a2937f-db98-7f15-8d9a-a9d5efc3dadb', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc1-7223-bc20-7ec3c67f4367', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '01a2937f-dbaf-7bc6-b5a9-90b080da922f', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc1-70d0-bb65-be58981f3bb6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '01a2937f-db98-7f15-8d9a-a9d5efc3dadb', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc1-7633-91fb-60b32ad3e435', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '01a2937f-dbaf-7bc6-b5a9-90b080da922f', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc2-7744-8c4e-0f8306f292cc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '01a2937f-db98-7f15-8d9a-a9d5efc3dadb', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc3-741a-88cb-a3d0d7ffe156', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '01a2937f-dbaf-7bc6-b5a9-90b080da922f', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc3-7f13-bd3d-8f990a22c33c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '01a2937f-db98-7f15-8d9a-a9d5efc3dadb', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc3-7fc8-bf0a-7974860f7f06', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000e', '01a2937f-dbaf-7bc6-b5a9-90b080da922f', '2026-12-20 15:49:19.747567+03', '2026-12-20 15:49:19.747567+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2940b-52bd-787a-9729-ce4ea763b909', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000c', '01a2940b-52ab-762a-b744-3ae8e8c40c6a', '2026-12-20 18:21:39.739753+03', '2026-12-20 18:21:39.739753+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2940b-52c4-76bf-b224-52f819550a33', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '01a2940b-52ab-762a-b744-3ae8e8c40c6a', '2026-12-20 18:21:39.739753+03', '2026-12-20 18:21:39.739753+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2940b-52c5-7eb9-b634-4deb5a39159f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '01a2940b-52ab-762a-b744-3ae8e8c40c6a', '2026-12-20 18:21:39.739753+03', '2026-12-20 18:21:39.739753+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2940b-52c5-71e1-9f34-0f09abce3c56', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000013', '01a2940b-52ab-762a-b744-3ae8e8c40c6a', '2026-12-20 18:21:39.739753+03', '2026-12-20 18:21:39.739753+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e3-216a-7287-bfcc-4ea4b8b98ce0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000a', '01a294e3-2141-7c59-87bf-72bd7771382e', '2026-12-20 22:17:22.919198+03', '2026-12-20 22:17:22.919198+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e3-217c-7c89-93c8-cd88fd085d8a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000b', '01a294e3-2141-7c59-87bf-72bd7771382e', '2026-12-20 22:17:22.940116+03', '2026-12-20 22:17:22.940116+03', NULL, NULL, NULL, '1');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000477', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000387', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:30:35.325305+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000478', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000388', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:30:35.325305+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000047d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000392', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:30:35.325305+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000048f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000399', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:30:35.325305+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000486', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a6', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:30:35.325305+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000488', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-0000000003a8', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:30:35.325305+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc3-7d1b-a66b-3479c275d72d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '01a2937f-db98-7f15-8d9a-a9d5efc3dadb', '2026-12-20 15:49:19.747567+03', '2026-12-21 08:30:35.325305+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');
INSERT INTO "role_permissions" ("id", "tenant_id", "role_id", "permission_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2937f-dbc3-7bd1-85c1-b660564a7da8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000000d', '01a2937f-dbaf-7bc6-b5a9-90b080da922f', '2026-12-20 15:49:19.747567+03', '2026-12-21 08:30:35.325305+03', NULL, '00000000-0000-7000-8000-000000000014', '2026-12-21 08:30:35.325305+03', '2');

-- roles (13 rows)
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000000a', '00000000-0000-7000-8000-000000000001', 'owner', 'المالك', 'Owner', NULL, 'true', '100.00', '100000.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000000b', '00000000-0000-7000-8000-000000000001', 'general_manager', 'المدير العام', 'General Manager', NULL, 'true', '50.00', '5000.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000000c', '00000000-0000-7000-8000-000000000001', 'branch_manager', 'مدير الفرع', 'Branch Manager', NULL, 'true', '30.00', '1000.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000000e', '00000000-0000-7000-8000-000000000001', 'cashier', 'أمين صندوق', 'Cashier', NULL, 'true', '5.00', '100.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000000f', '00000000-0000-7000-8000-000000000001', 'accountant', 'محاسب', 'Accountant', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000010', '00000000-0000-7000-8000-000000000001', 'housekeeping', 'العاملات / التدبير المنزلي', 'Housekeeping', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000011', '00000000-0000-7000-8000-000000000001', 'maintenance', 'الصيانة', 'Maintenance', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000012', '00000000-0000-7000-8000-000000000001', 'auditor', 'المراجع', 'Auditor', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000013', '00000000-0000-7000-8000-000000000001', 'reception_manager', 'مدير الاستقبال', 'Reception Manager', NULL, 'true', '20.00', '800.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000001', 'housekeeping_supervisor', 'مشرف التدبير المنزلي', 'Housekeeping Supervisor', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000001', 'cleaner', 'عامل تنظيف', 'Cleaner', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000001', 'maintenance_tech', 'فني صيانة', 'Maintenance Technician', NULL, 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "roles" ("id", "tenant_id", "code", "name_ar", "name_en", "description", "is_system", "max_discount_percent", "max_discount_amount", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000000d', '00000000-0000-7000-8000-000000000001', 'receptionist', 'موظف استقبال', 'Receptionist', '', 'true', '0.00', '0.00', '2026-12-19 21:58:53.831324+03', '2026-12-21 08:31:17.15812+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3');

-- seasons (3 rows)
INSERT INTO "seasons" ("id", "tenant_id", "branch_id", "name", "start_date", "end_date", "adjustment_type", "adjustment_value", "priority", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "adjustment_amount_type", "weekend_adjustment_value", "weekend_days", "unit_type_id") VALUES ('00000000-0000-7000-8000-00000000004e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'موسم رمضان', '2026-02-18', '2026-03-19', 'percent', '25.00', '10', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'false', '0.00', '{4,5}', NULL);
INSERT INTO "seasons" ("id", "tenant_id", "branch_id", "name", "start_date", "end_date", "adjustment_type", "adjustment_value", "priority", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "adjustment_amount_type", "weekend_adjustment_value", "weekend_days", "unit_type_id") VALUES ('00000000-0000-7000-8000-00000000004f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'إجازة العيد', '2026-03-20', '2026-03-28', 'percent', '20.00', '9', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'false', '0.00', '{4,5}', NULL);
INSERT INTO "seasons" ("id", "tenant_id", "branch_id", "name", "start_date", "end_date", "adjustment_type", "adjustment_value", "priority", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "adjustment_amount_type", "weekend_adjustment_value", "weekend_days", "unit_type_id") VALUES ('00000000-0000-7000-8000-00000000039d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'عطلة نهاية الأسبوع — الرياض', '2026-01-01', '2027-12-31', 'percent', '0.00', '5', 'false', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'false', '12.00', '{4,5}', NULL);

-- sessions (104 rows)
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fc6-6563-744d-8e8d-65b656de89f7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '8d08da5b15c8133bd9ea1e5f1a45c3d6b199822cefd846a7f233b79d95426b86', '52eceed0-f184-4e27-87c3-76f08eb41eeb', NULL, NULL, NULL, '2027-01-18 22:27:53.669+03', '2026-12-19 22:27:53.670728+03', NULL, NULL, '2026-12-19 22:27:53.670728+03', '2026-12-19 22:27:53.670728+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fc6-91f2-7732-b9da-3c3e2a475447', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '5cfe2ba6d026a7d3514491566069048dc4103159f133de2e735ccc00918faa7b', '5c007fd1-91c5-47b9-8fc0-3dcb205f4937', NULL, NULL, NULL, '2027-01-18 22:28:05.102+03', '2026-12-19 22:28:05.103328+03', NULL, NULL, '2026-12-19 22:28:05.103328+03', '2026-12-19 22:28:05.103328+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fba-b8e0-74a8-b255-ea2f253a2aa6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'ae092a9f4f6c8c3aa8a8b61f974011776a66e24a2f7c686025fba71692e7da57', '506c9948-7649-4eb1-a7fd-bc4c4045dcee', NULL, NULL, NULL, '2027-01-18 22:15:08.616+03', '2026-12-19 22:15:08.617452+03', '2026-12-19 22:36:47.204739+03', 'rotated', '2026-12-19 22:15:08.617452+03', '2026-12-19 22:36:47.204739+03', NULL, NULL, NULL, '2', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fce-897a-7a11-bbd9-d4cdba37e5b8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'bbe34a11ad7bea78b0d9bb0d2059deeb8f5712dbeb7bc0c792729f0810165f66', '506c9948-7649-4eb1-a7fd-bc4c4045dcee', NULL, NULL, NULL, '2027-01-18 22:36:47.203+03', '2026-12-19 22:36:47.204739+03', NULL, NULL, '2026-12-19 22:36:47.204739+03', '2026-12-19 22:36:47.204739+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fce-b561-77c8-be07-ce38030820d1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '99b96839f1d9b22e618f912b13264dd6104674b728f2a28bb6a8f469d2821a58', '6676439e-f1e5-477f-aac2-ce3cedb9cc9d', NULL, NULL, NULL, '2027-01-18 22:36:58.458+03', '2026-12-19 22:36:58.460085+03', NULL, NULL, '2026-12-19 22:36:58.460085+03', '2026-12-19 22:36:58.460085+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fcf-192c-7d2d-b885-a34101089ade', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '4d65ae3e29fce49a0d93320a40d271d2fba07ad97fe15c5d244934555d0c9530', 'b9b6b669-2342-4884-a01a-57087e9f84e8', NULL, NULL, NULL, '2027-01-18 22:37:24.006+03', '2026-12-19 22:37:24.008007+03', NULL, NULL, '2026-12-19 22:37:24.008007+03', '2026-12-19 22:37:24.008007+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fd0-d857-7064-8ae8-f5a7329d769b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'ea9605fcaf2ccf84340e99eaa2adf162e1d85513eff78f05d43fc6d8deffcc2d', '4a70dbdc-3e6a-49db-b52b-80c0b88e725e', NULL, NULL, NULL, '2027-01-18 22:39:18.473+03', '2026-12-19 22:39:18.473683+03', NULL, NULL, '2026-12-19 22:39:18.473683+03', '2026-12-19 22:39:18.473683+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fd1-2743-75e6-bca0-2ec007d3c0a4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'd77c29bad3fed4afa45e122bf71680379ae7677f468a0c9f4f8c20b75fc5ab76', '793a227e-84db-4cf3-91a5-d0ef4f5c49c8', NULL, NULL, NULL, '2027-01-18 22:39:38.688+03', '2026-12-19 22:39:38.688927+03', NULL, NULL, '2026-12-19 22:39:38.688927+03', '2026-12-19 22:39:38.688927+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a28fd1-5caf-7a45-95aa-10ce38bda59a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '877654d0c9a8b1a38923a90752cf312f6c96522d929ef72ec12c7142a2a1fa59', '75e45dee-62a6-4ab4-89f8-58e5bd9c9e76', NULL, NULL, NULL, '2027-01-18 22:39:52.364+03', '2026-12-19 22:39:52.364543+03', NULL, NULL, '2026-12-19 22:39:52.364543+03', '2026-12-19 22:39:52.364543+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2918d-b839-7fff-ad10-3a2f89c1e5db', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '979b45c1a11e152a83c64bd593f2ccf679ebfdb6151a88c42d7b70fa8796b821', 'a38791e4-f437-4285-b9c0-c273235cb600', NULL, NULL, NULL, '2027-01-19 06:45:13.683+03', '2026-12-20 06:45:13.686464+03', NULL, NULL, '2026-12-20 06:45:13.686464+03', '2026-12-20 06:45:13.686464+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29190-ef48-71b0-b917-16abe1301ea0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '41e02d345c8bed30accbea56a4798c2383b08bbd789923f5e1e7ecff042bbbb6', 'ad7196d9-10e5-401b-83a7-a5cd8686705b', NULL, NULL, NULL, '2027-01-19 06:48:44.46+03', '2026-12-20 06:48:44.460904+03', NULL, NULL, '2026-12-20 06:48:44.460904+03', '2026-12-20 06:48:44.460904+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29193-518e-7557-88f0-a9d9370d7561', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '408ca1f80f6539e4be179ff1164ca53d586f986a96e009eab66a286a56ff2189', '65f1f732-311c-40c2-b917-3ce365e961bc', NULL, NULL, NULL, '2027-01-19 06:51:20.662+03', '2026-12-20 06:51:20.664321+03', NULL, NULL, '2026-12-20 06:51:20.664321+03', '2026-12-20 06:51:20.664321+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29199-030b-7b7a-8618-998595e97757', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'ba9c0eac04e61df472f56bcfde146005e83a58b02343b2680c516ba793e3bf2b', '3c5e9c8a-e691-43c3-806a-c46f53c097f2', NULL, NULL, NULL, '2027-01-19 06:57:33.798+03', '2026-12-20 06:57:33.800195+03', NULL, NULL, '2026-12-20 06:57:33.800195+03', '2026-12-20 06:57:33.800195+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29199-e128-7761-bcd6-65c83adf3931', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'de01c25e9895572d35861bd84ee20466e3a12f5c56f4dd50e2f459ae3d610beb', '595728a8-0957-4c33-9de7-2639df8f1bd5', NULL, NULL, NULL, '2027-01-19 06:58:30.672+03', '2026-12-20 06:58:30.67399+03', NULL, NULL, '2026-12-20 06:58:30.67399+03', '2026-12-20 06:58:30.67399+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291a3-3486-771a-88a9-11523c20929f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '98f11f4cca58f1706963970fc8e5d02fc05a48499f249f6752dfe02b2c480f8b', 'd9c56d37-e7a1-4ba5-b0fe-e9395e2d508a', NULL, NULL, NULL, '2027-01-19 07:08:41.848+03', '2026-12-20 07:08:41.849425+03', NULL, NULL, '2026-12-20 07:08:41.849425+03', '2026-12-20 07:08:41.849425+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291a7-9341-7f7f-81a7-b754df9640d7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '07d833014fb24cbfd8639e23f27ff60ac087c74dda987d17da1b6d01763c9cef', '58b45767-02a1-4dd6-9ac8-b2e5d1019d51', NULL, NULL, NULL, '2027-01-19 07:13:28.237+03', '2026-12-20 07:13:28.231073+03', NULL, NULL, '2026-12-20 07:13:28.231073+03', '2026-12-20 07:13:28.231073+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291ab-fc46-7181-a691-cc7c08fd1d30', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'faa8d942dfbf7e1ecc6f2ee88ea30764a3da8c2ccf32f7bf980fb33de987e5d5', 'f682d052-348b-42bc-87a3-df9f628ee445', NULL, NULL, NULL, '2027-01-19 07:18:17.26+03', '2026-12-20 07:18:17.256331+03', NULL, NULL, '2026-12-20 07:18:17.256331+03', '2026-12-20 07:18:17.256331+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291b7-e81b-78dd-9a64-281b24ec3ad6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '448a95ee6b751188f4cf8a4a8e6e4c245e1b18c71b770ff3fc21d1b89a071932', '8dc2b825-58e2-48f3-9a6b-3d8c6e72cd7c', NULL, NULL, NULL, '2027-01-19 07:31:18.526+03', '2026-12-20 07:31:18.528232+03', NULL, NULL, '2026-12-20 07:31:18.528232+03', '2026-12-20 07:31:18.528232+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291b8-4290-794a-8375-4b898473ddfa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'fa2e9569965344efd133835a991dfda2ec9dc41f82e23dbafd1af23c61e3b6a6', '462946e9-e748-4ed8-bdd8-3d6e52ab4212', NULL, NULL, NULL, '2027-01-19 07:31:41.7+03', '2026-12-20 07:31:41.698998+03', NULL, NULL, '2026-12-20 07:31:41.698998+03', '2026-12-20 07:31:41.698998+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291b8-7686-707d-997d-6cf4682a8b65', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '6157243db505465ce60f49c26756a3b94faa9114b375013fffc3c189143d7c66', 'b76350c9-53f7-44ec-9234-ce49b77c1c30', NULL, NULL, NULL, '2027-01-19 07:31:55.012+03', '2026-12-20 07:31:55.009025+03', NULL, NULL, '2026-12-20 07:31:55.009025+03', '2026-12-20 07:31:55.009025+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291bb-1200-791b-8ea8-b1a3b0ed3b1d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '258bc62b6b71728a503a2e7e3e423bc897ca6e1412c15bad4e6ca06fd5cb7b70', 'd98a1102-efc5-4c19-b272-e4532e291a20', NULL, NULL, NULL, '2027-01-19 07:34:45.847+03', '2026-12-20 07:34:45.848926+03', NULL, NULL, '2026-12-20 07:34:45.848926+03', '2026-12-20 07:34:45.848926+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291bd-c4c2-7980-8fa6-e8c66ae73301', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '3c8eb1812b582cd855f08eb770bfbc6396bba24c9fc526787086ec18d24d76b9', '46193b0b-ba06-4fc6-9b16-733e8bc8f48f', NULL, NULL, NULL, '2027-01-19 07:37:42.697+03', '2026-12-20 07:37:42.695408+03', NULL, NULL, '2026-12-20 07:37:42.695408+03', '2026-12-20 07:37:42.695408+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291be-7df7-7287-8394-b001c5971ec7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a1245ab3f40cde75ba843bc5959f3a843cb1114e230a79e49cedf79406dc0acf', 'fb821048-3c22-4c4d-858a-3c0e21dd4ede', NULL, NULL, NULL, '2027-01-19 07:38:30.123+03', '2026-12-20 07:38:30.125831+03', NULL, NULL, '2026-12-20 07:38:30.125831+03', '2026-12-20 07:38:30.125831+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291be-aa68-708e-b3d1-0fc8621e2248', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '154ac7e3321b9061a572e640de854fec88693a480498f1d26b1223ec03515a82', 'f3663cb8-0737-422e-8c7f-c5c036d68f35', NULL, NULL, NULL, '2027-01-19 07:38:41.508+03', '2026-12-20 07:38:41.510262+03', NULL, NULL, '2026-12-20 07:38:41.510262+03', '2026-12-20 07:38:41.510262+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291c0-bd80-7603-9a36-6a725c9ee5b0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '2c3eb501eb06b6a096edf00c57130ff26f75cc14297b5ff26de7f33036054532', 'ec0c36d9-26fd-490e-b792-df8506e6f511', NULL, NULL, NULL, '2027-01-19 07:40:57.466+03', '2026-12-20 07:40:57.46491+03', NULL, NULL, '2026-12-20 07:40:57.46491+03', '2026-12-20 07:40:57.46491+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291c1-55d0-7d7b-a966-818c8bd6fc10', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '95179cdb3eade9565f9edd8a05bd2ddee5353fc78f5002ad835b46bc712c2344', '4117317d-d855-4290-8268-4b213f23c97c', NULL, NULL, NULL, '2027-01-19 07:41:36.461+03', '2026-12-20 07:41:36.461655+03', NULL, NULL, '2026-12-20 07:41:36.461655+03', '2026-12-20 07:41:36.461655+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291c1-8a9e-717d-b562-501902978236', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'c1357e14878dd4b55ea25b6b8a4373fd1f0414f50910484607ccf3b20ffe1151', 'f991958f-3756-4086-b3af-6f67bd7351f8', NULL, NULL, NULL, '2027-01-19 07:41:49.979+03', '2026-12-20 07:41:49.978403+03', NULL, NULL, '2026-12-20 07:41:49.978403+03', '2026-12-20 07:41:49.978403+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291d3-aec9-7475-b917-546f408f3b70', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '4b4ebe0e35b91acb2c3be18ee622e232f6108a47376d8ba41c6d0dcb7b637e70', '5405d7fe-d5eb-4f1f-8060-e415a11c56dd', NULL, NULL, NULL, '2027-01-19 08:01:38.85+03', '2026-12-20 08:01:38.852379+03', NULL, NULL, '2026-12-20 08:01:38.852379+03', '2026-12-20 08:01:38.852379+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291d8-43f0-756e-b12a-08689f3cba16', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '9e95a5f6c9b40590fa2289be5eca6605678a5c7422344581c52743c670c7d272', 'c55f6b74-943e-4a19-8712-acd5d996f924', NULL, NULL, NULL, '2027-01-19 08:06:39.187+03', '2026-12-20 08:06:39.188005+03', NULL, NULL, '2026-12-20 08:06:39.188005+03', '2026-12-20 08:06:39.188005+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291df-face-74f8-aaf0-921c06c2f8bb', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'f04fa8c12726527399e9ce5ad876b8c2ce81b8d88f57b24a2dd0f1028856d240', '1076745d-ecf3-4a3a-bfe8-2af39bbe74fa', NULL, NULL, NULL, '2027-01-19 08:15:04.753+03', '2026-12-20 08:15:04.758775+03', NULL, NULL, '2026-12-20 08:15:04.758775+03', '2026-12-20 08:15:04.758775+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291c0-6378-7740-be07-af286939646c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'cbc7e045d4f2ad4d81e9fde0b736c7ec4ccf6b328270c2baf7e54eb0a0594c0d', 'e8abe903-ac25-439a-ad47-598535c22cd7', NULL, NULL, NULL, '2027-01-19 07:40:34.405+03', '2026-12-20 07:40:34.406179+03', '2026-12-20 08:20:51.012104+03', 'rotated', '2026-12-20 07:40:34.406179+03', '2026-12-20 08:20:51.012104+03', NULL, NULL, NULL, '2', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291e5-4362-7fcd-a5f3-ab3dbd6b9be9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '2308cce3bbb57f4bde2c5accb6fc04ea8d7d7a4cd89d3fc388d36459f395d57d', 'e8abe903-ac25-439a-ad47-598535c22cd7', NULL, NULL, NULL, '2027-01-19 08:20:51.01+03', '2026-12-20 08:20:51.012104+03', NULL, NULL, '2026-12-20 08:20:51.012104+03', '2026-12-20 08:20:51.012104+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291f2-7952-7c5c-81fe-38dfd9551be5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'b792133555ff9b226272c180ce21998702ad8e124589716bb7debcb611523a99', 'df76c19e-0c29-4ffd-ac19-75c9127fc341', NULL, NULL, NULL, '2027-01-19 08:35:16.79+03', '2026-12-20 08:35:16.791721+03', NULL, NULL, '2026-12-20 08:35:16.791721+03', '2026-12-20 08:35:16.791721+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291f4-7042-7691-aca0-624028a3294d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '9b2f664c95e80c3d5870cefaf1030041c925853badbd460706ba8ff094d29ef9', '3b864a16-57a8-4696-89c5-0007b0626677', NULL, NULL, NULL, '2027-01-19 08:37:25.545+03', '2026-12-20 08:37:25.545928+03', NULL, NULL, '2026-12-20 08:37:25.545928+03', '2026-12-20 08:37:25.545928+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291f6-79ba-711b-a45d-11bde4d273fa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '0ed428bc4e7d9eb3a7e2025f37e02edebc8078e01fd9163164e40f8279a748b9', '4e1e7d24-69cd-44f7-9b08-441e4326cd4f', NULL, NULL, NULL, '2027-01-19 08:39:39.058+03', '2026-12-20 08:39:39.062369+03', NULL, NULL, '2026-12-20 08:39:39.062369+03', '2026-12-20 08:39:39.062369+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291f8-9104-73db-a46e-690c01470dd5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'f374d0d0d07c6e69d1bd137e016615357eee3f8dbdd9e2944064366c24eef1a7', '9bd74974-fd3d-4989-aa2d-cc148c6910e5', NULL, NULL, NULL, '2027-01-19 08:41:56.091+03', '2026-12-20 08:41:56.091648+03', NULL, NULL, '2026-12-20 08:41:56.091648+03', '2026-12-20 08:41:56.091648+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291f9-0e75-7bb4-b526-57e346fc2a72', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '34b7aa763df7f6d884a53d1197ce080af4ebac095f084c7a9090d45880bce5bf', '3e107841-bfed-48c2-949d-0488cbedbc09', NULL, NULL, NULL, '2027-01-19 08:42:28.178+03', '2026-12-20 08:42:28.178198+03', NULL, NULL, '2026-12-20 08:42:28.178198+03', '2026-12-20 08:42:28.178198+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291fa-dfce-718f-b871-35e4965685a3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'b2184268dc7a609ab30b2ae6ff998cfd3301d446f081c48f57b43a48eaf0e60c', '431a7585-1d1b-49ce-b09b-4d2de85d3e80', NULL, NULL, NULL, '2027-01-19 08:44:27.315+03', '2026-12-20 08:44:27.315986+03', NULL, NULL, '2026-12-20 08:44:27.315986+03', '2026-12-20 08:44:27.315986+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a291fe-b296-7bb6-abab-ef3c28398b33', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '7db3488abb5d72bcdfda7e1285c2161f570c8a8ab0235137cd0c93e5e6003504', 'e1ec2c96-1eca-4e20-b5d2-791ae2e9d548', NULL, NULL, NULL, '2027-01-19 08:48:37.877+03', '2026-12-20 08:48:37.878309+03', NULL, NULL, '2026-12-20 08:48:37.878309+03', '2026-12-20 08:48:37.878309+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2920c-df02-74ef-8d89-43a884722208', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '79cd9b1b1f85fc678341fda81630234e239166d4a99c6c33600ef3eafe354036', '8eaa2015-2bb4-47be-a2f9-5981a9255889', NULL, NULL, NULL, '2027-01-19 09:04:06.754+03', '2026-12-20 09:04:06.754393+03', NULL, NULL, '2026-12-20 09:04:06.754393+03', '2026-12-20 09:04:06.754393+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2920e-2b56-7076-bdd4-eadbbfd73d63', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'dfff41c662d3db899c0e2d80e6e5ae61ecee1940d4cfe05f66bfcb354aff4c41', '9d70fe86-f3cd-4d7e-9713-a876926c262d', NULL, NULL, NULL, '2027-01-19 09:05:31.857+03', '2026-12-20 09:05:31.857797+03', NULL, NULL, '2026-12-20 09:05:31.857797+03', '2026-12-20 09:05:31.857797+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2920e-89a1-739a-b132-c3b42a56b019', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'f08c8a8a45d487b15b46bde25b7e0ece8a84315cdd8d76809ab1f1d47599264d', 'f500c4e5-3f96-471b-a19f-07904c7e4f82', NULL, NULL, NULL, '2027-01-19 09:05:55.986+03', '2026-12-20 09:05:55.985716+03', NULL, NULL, '2026-12-20 09:05:55.985716+03', '2026-12-20 09:05:55.985716+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29339-2ab7-7755-b20d-d9e326198e7f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '3c3b453004e07ff1b94ae82394715822548b9efc770b23783f80861a7f5caa2e', 'f9fcc6aa-58ab-48b9-85ea-57d0f63114d7', NULL, NULL, NULL, '2027-01-19 14:32:06.91+03', '2026-12-20 14:32:06.91358+03', NULL, NULL, '2026-12-20 14:32:06.91358+03', '2026-12-20 14:32:06.91358+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2933a-09e8-71c6-9394-f335388641cc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '479d034d1b2ec4c32da2feb58783cb1d83be2e1a5dc4c44ef1959d3303fa87b8', '1b12dfef-b43d-408a-b469-50a03b99eeff', NULL, NULL, NULL, '2027-01-19 14:33:04.081+03', '2026-12-20 14:33:04.084383+03', NULL, NULL, '2026-12-20 14:33:04.084383+03', '2026-12-20 14:33:04.084383+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2933a-990a-706e-b7d0-c5c2022cbcb3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '67a3c9869c8dedda42699e3a64d07881fd66cd866e05e2e882e3a6aca024a327', 'a1a7d4c7-9f4c-4495-b83a-1bb8bcc7e0f2', NULL, NULL, NULL, '2027-01-19 14:33:40.718+03', '2026-12-20 14:33:40.720883+03', NULL, NULL, '2026-12-20 14:33:40.720883+03', '2026-12-20 14:33:40.720883+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a293f7-b035-727c-aa0e-1a2d06decdd0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '93dbd919b9b8d6c168155cf067ae56ba4cff04b73180bf5f27793163ae2adee0', '532cf430-b0e8-4392-b3ea-85b0b788404c', NULL, NULL, NULL, '2027-01-19 18:00:12.931+03', '2026-12-20 18:00:12.934057+03', NULL, NULL, '2026-12-20 18:00:12.934057+03', '2026-12-20 18:00:12.934057+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a293fc-3525-780b-8191-ce6e56de1aca', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '31539ad03e3eaa504826cdab2b7fd4091252287c54763e76a78b8d77ec4bb445', '29d29183-68d4-4410-a858-7db23f7c91fc', NULL, NULL, NULL, '2027-01-19 18:05:09.126+03', '2026-12-20 18:05:09.13197+03', NULL, NULL, '2026-12-20 18:05:09.13197+03', '2026-12-20 18:05:09.13197+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29412-f8d2-71f9-bbb4-ea9fdc1cc4d8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '9f386c16ce2f192a11b63c48c8c958c98bb9b2b7a89f9150fce4c34c679c85ad', '1b52bac9-4842-47ae-a433-ea0083b20606', NULL, NULL, NULL, '2027-01-19 18:30:01.023+03', '2026-12-20 18:30:01.024391+03', NULL, NULL, '2026-12-20 18:30:01.024391+03', '2026-12-20 18:30:01.024391+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29413-1d34-7779-8c21-0e4cc8cf9980', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '22359ba33cc4c095fcbdf34506b64564ea60460b894de44f2e4c4e57800ce970', '50d3d07d-3f9f-4549-9a03-9437d004971f', NULL, NULL, NULL, '2027-01-19 18:30:10.353+03', '2026-12-20 18:30:10.354579+03', NULL, NULL, '2026-12-20 18:30:10.354579+03', '2026-12-20 18:30:10.354579+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29418-fc80-7a38-b07e-ae9e30d674fc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000018', '4047c12f8b4b63663877e5e06d7ab72962c30f56c858724f02ed6ed1cc3ffe0e', '32d435ca-c8f5-440b-90f5-83bc44e4b6c9', NULL, NULL, NULL, '2027-01-19 18:36:35.196+03', '2026-12-20 18:36:35.196935+03', NULL, NULL, '2026-12-20 18:36:35.196935+03', '2026-12-20 18:36:35.196935+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29419-7cda-7691-ab79-61df766518f2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '65b18cc1835ba3c9858995174529220135c2b9625b854cb77f1fd4feb5a6e449', 'e1f56566-8952-4218-bde8-3d40efdeb501', NULL, NULL, NULL, '2027-01-19 18:37:08.054+03', '2026-12-20 18:37:08.054689+03', NULL, NULL, '2026-12-20 18:37:08.054689+03', '2026-12-20 18:37:08.054689+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2941b-7b8d-76d5-9c4b-f35eb84c0c8f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a3941aa594d14db959ff838d5dd2569f3d937ed96ef7a6af1941990851605076', '2f5155ab-0138-4949-ae4a-84e1f851e111', NULL, NULL, NULL, '2027-01-19 18:39:18.768+03', '2026-12-20 18:39:18.770435+03', NULL, NULL, '2026-12-20 18:39:18.770435+03', '2026-12-20 18:39:18.770435+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29420-079c-7251-b279-5d1ac047d424', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000018', '3fb4cf490dc8454eda1da5f492972d973147b498a59cdaa55a010f6bd01f5c4e', 'e58b4839-8312-4723-a44b-776628c600a3', NULL, NULL, NULL, '2027-01-19 18:44:16.791+03', '2026-12-20 18:44:16.791842+03', NULL, NULL, '2026-12-20 18:44:16.791842+03', '2026-12-20 18:44:16.791842+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29424-1f54-762c-af9c-31fb31ae4ec3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '95a2217c8a629390f414f9cf68cdc346d1ed2ed824de2e975a567ba4df5959fd', 'a613fe5e-e5fe-4b6f-a6c4-6641d3c40ca4', NULL, NULL, NULL, '2027-01-19 18:48:44.995+03', '2026-12-20 18:48:44.995653+03', NULL, NULL, '2026-12-20 18:48:44.995653+03', '2026-12-20 18:48:44.995653+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29486-8e78-7e6e-9543-b848f67d9a62', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '6e591c98bc7c3aa2b15e2944c1e5310f114b89cd54f8b6d44746cc39c9a36199', 'a2491426-8d00-4239-bfc7-311e5349e90e', NULL, NULL, NULL, '2027-01-19 20:36:15.939+03', '2026-12-20 20:36:15.942884+03', NULL, NULL, '2026-12-20 20:36:15.942884+03', '2026-12-20 20:36:15.942884+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29495-ed64-7a66-ab40-71905a118c20', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'c9de317456b0cd330d3fbe0ec56046731e25965747933505930e877e268e4de8', '7f53087b-8b9d-4968-ae42-5a14db7642ae', NULL, NULL, NULL, '2027-01-19 20:53:03.297+03', '2026-12-20 20:53:03.304099+03', NULL, NULL, '2026-12-20 20:53:03.304099+03', '2026-12-20 20:53:03.304099+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294a9-f2dd-71cb-abce-b2a817ee5923', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '7190977cf2dc6f36a2647766b1eb21f599b115e51f2ce32bbc30b455f657c416', '46650892-a41d-40b4-b64f-5adc9a9db848', NULL, NULL, NULL, '2027-01-19 21:14:55.421+03', '2026-12-20 21:14:55.422311+03', NULL, NULL, '2026-12-20 21:14:55.422311+03', '2026-12-20 21:14:55.422311+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294e4-1cf4-7638-804d-ee11ba6d5563', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'b286fdc9ca4b82052124d13e08a8f60f040490dbe3f8f8a590e55c2e4061ac31', '08426d14-a184-47ad-b2c8-3c689d0bf301', NULL, NULL, NULL, '2027-01-19 22:18:27.284+03', '2026-12-20 22:18:27.2869+03', NULL, NULL, '2026-12-20 22:18:27.2869+03', '2026-12-20 22:18:27.2869+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294e5-8f1c-7f0b-84ca-be1165a67fd9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '34f43d1fae8b3c12cfda48520b26a5aff116f6f94ef1e2e1cb375a63feea7b20', '2c45a2e4-8fc2-48f0-99dc-b97829702b6a', NULL, NULL, NULL, '2027-01-19 22:20:02.066+03', '2026-12-20 22:20:02.07254+03', NULL, NULL, '2026-12-20 22:20:02.07254+03', '2026-12-20 22:20:02.07254+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294e5-c420-7041-b1de-d088da96220f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '3f237607875e1c33034651389545287af01320bf4409f3f53f417a964bd58908', 'c8fafc7e-5eba-427f-a4bc-e1474d72369e', NULL, NULL, NULL, '2027-01-19 22:20:15.642+03', '2026-12-20 22:20:15.645985+03', NULL, NULL, '2026-12-20 22:20:15.645985+03', '2026-12-20 22:20:15.645985+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294e6-f262-75b2-a326-ae633126e629', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '6476c5bf93594264556348fac45b51fec3a47358b2239df399fd618cd28a56ac', '8910dfe4-45d8-497e-a0ba-a9900cc11859', NULL, NULL, NULL, '2027-01-19 22:21:32.997+03', '2026-12-20 22:21:33.004501+03', NULL, NULL, '2026-12-20 22:21:33.004501+03', '2026-12-20 22:21:33.004501+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294ef-a636-760c-89e4-cf2e5cd25c67', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000018', '276bd8059dc54c28528b9ec762cb9e5634e57a7e674f94073281d186d42354cc', '7ceab9f3-6ae0-4ea4-84cc-5d6791c21d93', NULL, NULL, NULL, '2027-01-19 22:31:03.343+03', '2026-12-20 22:31:03.345948+03', NULL, NULL, '2026-12-20 22:31:03.345948+03', '2026-12-20 22:31:03.345948+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294fa-aa57-7a9f-9f72-e73a9d352792', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '8c6f3c47361873a25603dad5271ebb2fc94823188baf0fba9d588345b94da220', '7685bd9a-68ce-43f9-bc0a-5ca746f755be', NULL, NULL, NULL, '2027-01-19 22:43:05.283+03', '2026-12-20 22:43:05.28594+03', NULL, NULL, '2026-12-20 22:43:05.28594+03', '2026-12-20 22:43:05.28594+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a294fd-5495-7f79-9727-9cdaa080cd52', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'da728212d8763ef7d982bcfa22509d4a57211f466c244d18efbfdfbf71bc0262', '9ec08cc4-a4d3-4b70-ae9b-0eaae6cf46b4', NULL, NULL, NULL, '2027-01-19 22:45:59.943+03', '2026-12-20 22:45:59.949353+03', NULL, NULL, '2026-12-20 22:45:59.949353+03', '2026-12-20 22:45:59.949353+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29501-e00d-7e09-8a81-dadb31cbeb0c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'fcb4e6132e92dd6bba8c2f1dc05ff60006d93169bac9cefd317e16c3a70645b4', '06843b69-c281-4481-bf0f-0fdfd52a17b4', NULL, NULL, NULL, '2027-01-19 22:50:57.766+03', '2026-12-20 22:50:57.76958+03', NULL, NULL, '2026-12-20 22:50:57.76958+03', '2026-12-20 22:50:57.76958+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2951d-4db8-70ab-8a5c-f7f6781c4fa7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'ba0b7dd4b7f7867ba56db9cfb56634d1dc63e7d19f3885e136752fd2ab787915', '421fe5ca-b2d5-4884-9ec2-2978c182dee8', NULL, NULL, NULL, '2027-01-19 23:20:55.322+03', '2026-12-20 23:20:55.323648+03', '2026-12-21 07:01:15.850815+03', 'rotated', '2026-12-20 23:20:55.323648+03', '2026-12-21 07:01:15.850815+03', NULL, NULL, NULL, '2', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a296c2-c262-7163-834c-7d32f0f0c16b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a6c0c6631a2a097c177a733ba7bc9e980d441fbb8943a13a59fb6b69b36988db', '421fe5ca-b2d5-4884-9ec2-2978c182dee8', NULL, NULL, NULL, '2027-01-20 07:01:15.849+03', '2026-12-21 07:01:15.850815+03', '2026-12-21 07:35:07.730693+03', 'rotated', '2026-12-21 07:01:15.850815+03', '2026-12-21 07:35:07.730693+03', NULL, NULL, NULL, '2', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a296e1-c370-79cc-97a8-ca8f786f245e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'b7060ebc92eb7792d5b7d2b9b4fd84e10fba62cf6f3a0b8db042c09f98db2ec3', '421fe5ca-b2d5-4884-9ec2-2978c182dee8', NULL, NULL, NULL, '2027-01-20 07:35:07.729+03', '2026-12-21 07:35:07.730693+03', NULL, NULL, '2026-12-21 07:35:07.730693+03', '2026-12-21 07:35:07.730693+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a296e4-6a20-79b2-ae27-4b8516ee23ef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '843757a5f19eff0d675a06cb43170f13c8989d4d0274fe5cc311d9cadb0ae204', '5edf93ba-5f66-4e06-ae67-e92884228072', NULL, NULL, NULL, '2027-01-20 07:38:01.476+03', '2026-12-21 07:38:01.479135+03', NULL, NULL, '2026-12-21 07:38:01.479135+03', '2026-12-21 07:38:01.479135+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29705-af76-7e3e-9a84-70ea58e1a114', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'c81960875d44172acc64110c8e9c98a730d0a2e087f75ca0b22c74d8397c9f44', '9ef80b94-da8c-4e7f-89d4-f68f316bb4a0', NULL, NULL, NULL, '2027-01-20 08:14:21.923+03', '2026-12-21 08:14:21.923521+03', NULL, NULL, '2026-12-21 08:14:21.923521+03', '2026-12-21 08:14:21.923521+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29706-1467-7dc1-b8e2-4b954e4911b6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '3741ad2366b0252ecb2c6e6439f26f5dfca83eebb836ea9d660aa1e865714d70', '34f80799-d94f-4b98-95e5-726dbfac7ada', NULL, NULL, NULL, '2027-01-20 08:14:47.782+03', '2026-12-21 08:14:47.781571+03', NULL, NULL, '2026-12-21 08:14:47.781571+03', '2026-12-21 08:14:47.781571+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29706-2fa2-7654-9246-d3f368b18e0b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '0b3b6430999cdfc59a571122a9c8b8da650f0a240b7a8afc0a08443fdc5babf0', '3eda0925-0dcb-460f-ae7a-8c5918f39b56', NULL, NULL, NULL, '2027-01-20 08:14:54.754+03', '2026-12-21 08:14:54.752553+03', NULL, NULL, '2026-12-21 08:14:54.752553+03', '2026-12-21 08:14:54.752553+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29707-3907-79bb-9246-f81a5f4c91c5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'cab47e74d170d981d1058c23f9674ccfd6c984880f906e37e6e79c699fd0e166', '48238f35-50cc-4645-a031-ecb33ac8261d', NULL, NULL, NULL, '2027-01-20 08:16:02.689+03', '2026-12-21 08:16:02.690914+03', NULL, NULL, '2026-12-21 08:16:02.690914+03', '2026-12-21 08:16:02.690914+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2970d-398a-7596-a35f-3b7d0d570687', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'f5fad068ec022e4d76f8891f334eeac46cd9c1e10da596e13bcb095e700c8049', 'd85703f5-d820-4a93-aa46-955832fe636a', NULL, NULL, NULL, '2027-01-20 08:22:36.024+03', '2026-12-21 08:22:36.031479+03', '2026-12-21 08:43:50.999276+03', 'rotated', '2026-12-21 08:22:36.031479+03', '2026-12-21 08:43:50.999276+03', NULL, NULL, NULL, '2', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29720-adf1-7d91-a11f-4f541ded0655', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '86e67df2c6703074900a9068f12848230c98c93002f8f1a32dca76c665492332', 'd85703f5-d820-4a93-aa46-955832fe636a', NULL, NULL, NULL, '2027-01-20 08:43:50.998+03', '2026-12-21 08:43:50.999276+03', NULL, NULL, '2026-12-21 08:43:50.999276+03', '2026-12-21 08:43:50.999276+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a298ac-5fc7-7496-af41-0b219531f381', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'fe6648c74228308eba00920448cbb894122dffaa2631c4b13b9c22285f79f89c', '6931c378-719d-4ec0-842a-d3493b9bd0b2', NULL, NULL, NULL, '2027-01-20 15:56:03.24+03', '2026-12-21 15:56:03.241344+03', NULL, NULL, '2026-12-21 15:56:03.241344+03', '2026-12-21 15:56:03.241344+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2993b-2857-7210-a3dd-d7cc669463c3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'c4aac466c31267776c6061a1fa199806f2bb1e04017648805037d0c665fbb41f', '2c351b30-677c-4238-97f8-829e9b14bf39', NULL, NULL, NULL, '2027-01-20 18:32:00.695+03', '2026-12-21 18:32:00.697625+03', NULL, NULL, '2026-12-21 18:32:00.697625+03', '2026-12-21 18:32:00.697625+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2993b-9fa7-7e53-a6e3-418dc12bb692', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a8b432011a60b42fa44b79f9e63fdd2afefafc0af4fb2365c699980541a21525', '200d14d7-082e-4ef6-a11b-f3b2c2a3312a', NULL, NULL, NULL, '2027-01-20 18:32:31.263+03', '2026-12-21 18:32:31.265981+03', NULL, NULL, '2026-12-21 18:32:31.265981+03', '2026-12-21 18:32:31.265981+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a2993d-ca02-74bd-a56c-574af0709a98', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'c41034c847b6ddf894fa3acaa6f50a8af9a7c662e45189dcf89f672a38ad21c5', 'a6bea0d7-5710-4ad1-8e24-71c6ed2d9d58', NULL, NULL, NULL, '2027-01-20 18:34:53.159+03', '2026-12-21 18:34:53.161667+03', NULL, NULL, '2026-12-21 18:34:53.161667+03', '2026-12-21 18:34:53.161667+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29940-0132-7993-a9d5-533f027bf43f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'd27ec8fe4d5e9ccc1c35f262f3c6c630f345135a87bfe3e9538a7aacd08667f8', '33f0f3a9-417a-4fbf-b49e-9f414b9723d7', NULL, NULL, NULL, '2027-01-20 18:37:18.371+03', '2026-12-21 18:37:18.37311+03', NULL, NULL, '2026-12-21 18:37:18.37311+03', '2026-12-21 18:37:18.37311+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29943-88c6-729d-8785-5cbfe6c06eef', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'de5c27563c7f9edd36e5734bf8b85c669c465994efe3be66dd0b96b278202b65', 'ae9e0f74-10f5-402e-a9df-8ea7dd1bace5', NULL, NULL, NULL, '2027-01-20 18:41:09.692+03', '2026-12-21 18:41:09.69372+03', NULL, NULL, '2026-12-21 18:41:09.69372+03', '2026-12-21 18:41:09.69372+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29946-59f5-703c-bd5e-236e3c6aafd1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'ab86f8b6dc40c7dc762dd3e8bda343362d23fdeefca0c482993b36701ec076f7', '29e6a2cd-edca-4b19-a345-04e0da327bc2', NULL, NULL, NULL, '2027-01-20 18:44:14.316+03', '2026-12-21 18:44:14.319669+03', NULL, NULL, '2026-12-21 18:44:14.319669+03', '2026-12-21 18:44:14.319669+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29947-0d7f-748f-b7c8-8f3df371c026', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'b5695b337fda40610b9a54bba0da4b261f7b18f0ff12ae1f769023ce211196f6', '6dffa894-19ee-492f-9f76-2905089f52a9', NULL, NULL, NULL, '2027-01-20 18:45:00.271+03', '2026-12-21 18:45:00.280496+03', NULL, NULL, '2026-12-21 18:45:00.280496+03', '2026-12-21 18:45:00.280496+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a299c1-01e2-7fb7-9b29-67590a0aef36', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '7b96ef1f00f15795be216f67e28e6e1bb78b9c57ef582cbdf4473b400b5ad947', '7472b7fe-213c-4759-9e71-5cd9c59ee049', NULL, NULL, NULL, '2027-01-20 20:58:12.679+03', '2026-12-21 20:58:12.679606+03', NULL, NULL, '2026-12-21 20:58:12.679606+03', '2026-12-21 20:58:12.679606+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a60-0283-7456-b34b-7059f6f3f97d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '0a1d740f9f0506b1729c4b4a3244922e350283e655903a29c820e61ca34ffe24', '2755232b-c9a4-47ba-bfdd-e553ec3129cc', NULL, NULL, NULL, '2027-01-20 23:51:53.086+03', '2026-12-21 23:51:53.087182+03', NULL, NULL, '2026-12-21 23:51:53.087182+03', '2026-12-21 23:51:53.087182+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a60-644a-7b17-8a8a-8e96cf29d6a1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'd0bada99f73a02f14ebb4e09158b9d875cd435d9a1e0af3de6eccc61a385e3ea', '67ed4d49-ab61-42b8-98e8-f707e1241299', NULL, NULL, NULL, '2027-01-20 23:52:18.118+03', '2026-12-21 23:52:18.119838+03', NULL, NULL, '2026-12-21 23:52:18.119838+03', '2026-12-21 23:52:18.119838+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a61-0bc9-7867-9e57-d9575a89fc6f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '8e26353cd3ada40a8c0337e009118f0ab36d29a8100124ec0e2ad9e796ec807d', 'af5706c8-54b9-49a4-a326-9a1a036e3267', NULL, NULL, NULL, '2027-01-20 23:53:00.992+03', '2026-12-21 23:53:00.993782+03', NULL, NULL, '2026-12-21 23:53:00.993782+03', '2026-12-21 23:53:00.993782+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a62-578d-7c78-af7c-ad22cfcc1bc3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a4b158c170a368e52d747e39068be15f9efded1eb3a39529688b6b9954e0c1e2', '6e7ae96e-fab0-4607-85c4-2e32bc1a3376', NULL, NULL, NULL, '2027-01-20 23:54:25.928+03', '2026-12-21 23:54:25.92896+03', NULL, NULL, '2026-12-21 23:54:25.92896+03', '2026-12-21 23:54:25.92896+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a62-96bc-775f-81f4-99bb16a18e14', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'dfe880312577da939ac32f2b7de34b946afc63a0bb08e913f4dd08ef2cf0717b', '03c9a804-0141-4337-ab78-36b4e226b0c8', NULL, NULL, NULL, '2027-01-20 23:54:42.105+03', '2026-12-21 23:54:42.106039+03', NULL, NULL, '2026-12-21 23:54:42.106039+03', '2026-12-21 23:54:42.106039+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a63-40f6-730a-b16e-a4a52bac9e7f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '11899ca6296ddbcd24bf4cd6c0f6e495415628436eb2eff4c3a6885126ffead0', 'b46b4035-a76f-4005-8ee2-76880015edcd', NULL, NULL, NULL, '2027-01-20 23:55:25.68+03', '2026-12-21 23:55:25.680857+03', NULL, NULL, '2026-12-21 23:55:25.680857+03', '2026-12-21 23:55:25.680857+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a64-6a40-7ec5-b50c-e03c5e789805', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'efb9b2d190544af0fc758fec8a53e0fc7c8afa0c26aa69ad17312bcf7ca1a6a4', '1a664927-9c9f-49c2-9d2c-468a1cc62ac0', NULL, NULL, NULL, '2027-01-20 23:56:41.779+03', '2026-12-21 23:56:41.785646+03', NULL, NULL, '2026-12-21 23:56:41.785646+03', '2026-12-21 23:56:41.785646+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a64-ab5c-7a65-a52c-a953529bc9c2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '02924532c3a05b0fc362ee48a6c0dd260ef60c9e6b8134e5d5721b39c1c6645e', '54674543-dc39-44ab-9a86-58faf03d231d', NULL, NULL, NULL, '2027-01-20 23:56:58.451+03', '2026-12-21 23:56:58.457626+03', NULL, NULL, '2026-12-21 23:56:58.457626+03', '2026-12-21 23:56:58.457626+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a65-6dfb-7c51-88d9-75e0a9d44069', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000019', 'abaaa4e327714bbeca02a1224ca6fa4900419177fcc1558cb25451710e772fef', '10c9ce4a-1b7f-4bff-821a-34e39bcc4953', NULL, NULL, NULL, '2027-01-20 23:57:48.278+03', '2026-12-21 23:57:48.278579+03', NULL, NULL, '2026-12-21 23:57:48.278579+03', '2026-12-21 23:57:48.278579+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a70-2ff2-7035-a4c6-3e880f783490', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '8272fb4743de99c5a78c447fe9bdc046cb9fccb8707d44109ac6d7a64e73bac5', 'f447421f-6b69-4e7e-8dc2-7b7ee674cce2', NULL, NULL, NULL, '2027-01-21 00:09:33.283+03', '2026-12-22 00:09:33.287032+03', NULL, NULL, '2026-12-22 00:09:33.287032+03', '2026-12-22 00:09:33.287032+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a70-6bc6-7985-beac-9322ae367192', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'bd6974e2b2ffe2527d88a5bd691bd3db6ed7517efd2f7f06739143065f47592b', 'c9bcabd3-7d98-421c-a67a-0d97aea6c674', NULL, NULL, NULL, '2027-01-21 00:09:48.608+03', '2026-12-22 00:09:48.611554+03', NULL, NULL, '2026-12-22 00:09:48.611554+03', '2026-12-22 00:09:48.611554+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a71-68db-7e4a-9cdd-9b6b5a612926', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '90238ff09ff8483b9212ab31b6eb8640649f42aa2733afd844f99b90db6e18e5', 'faa2b86f-5bed-436d-928c-1ae76a599907', NULL, NULL, NULL, '2027-01-21 00:10:53.396+03', '2026-12-22 00:10:53.398528+03', NULL, NULL, '2026-12-22 00:10:53.398528+03', '2026-12-22 00:10:53.398528+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a71-b956-711a-91c1-8e2c7814860b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '9b754ce5105052347828717ba5237bef4ab8e44060de138a236d6e15fd02fd8d', '830d594d-53ff-468d-9042-0fd207c04bbd', NULL, NULL, NULL, '2027-01-21 00:11:14.001+03', '2026-12-22 00:11:14.003505+03', NULL, NULL, '2026-12-22 00:11:14.003505+03', '2026-12-22 00:11:14.003505+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29a76-4121-74f3-9b0b-ad18cfe0ee0e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '7868aec57b89bfeb6a03cb9653af86552f5f2ecf0a62c4f05ae288eee8a18bd9', 'd33699d2-7563-4c38-928d-06fef2e3370a', NULL, NULL, NULL, '2027-01-21 00:16:10.885+03', '2026-12-22 00:16:10.887033+03', NULL, NULL, '2026-12-22 00:16:10.887033+03', '2026-12-22 00:16:10.887033+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29bb9-933c-77a5-a545-467a5bb73387', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a2bd7eea84950ce8f612504186990e9a2db2664250af5ec15acaa1e771d3b771', '5e35ac6b-1e83-4365-92ac-82c019892689', NULL, NULL, NULL, '2027-01-21 06:09:20.003+03', '2026-12-22 06:09:20.007097+03', NULL, NULL, '2026-12-22 06:09:20.007097+03', '2026-12-22 06:09:20.007097+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29bbc-3b4e-7f32-af87-8a38afd49e21', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a8f3b520068e541f480463b5b9d92ce6d0ddf6ccc89e44f30b8b6052d88f861a', '32273e28-6d8b-4d9c-a9c2-8ea07aac9ab2', NULL, NULL, NULL, '2027-01-21 06:12:14.151+03', '2026-12-22 06:12:14.151889+03', NULL, NULL, '2026-12-22 06:12:14.151889+03', '2026-12-22 06:12:14.151889+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29bbe-5aeb-7430-b118-23da02048520', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'f98e4f58fecc391ce71293e48ac6ee9b8deec7fa483a9d364eaa21806d37b3d6', 'ec8e837f-2cd4-4fd4-ae55-d295e39669b4', NULL, NULL, NULL, '2027-01-21 06:14:33.317+03', '2026-12-22 06:14:33.318031+03', NULL, NULL, '2026-12-22 06:14:33.318031+03', '2026-12-22 06:14:33.318031+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29bc0-05f4-7475-bfc8-e68b3270ada3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'e8fe3a520752bae8c971adfcf963c26dcd302db433681aef0e4564ee43cc5125', 'c85d2a65-3dc7-4fa7-a028-794c911c54d5', NULL, NULL, NULL, '2027-01-21 06:16:22.638+03', '2026-12-22 06:16:22.638708+03', NULL, NULL, '2026-12-22 06:16:22.638708+03', '2026-12-22 06:16:22.638708+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29bc7-b8ab-7cf4-86fb-d5cfcbf444fe', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '689edb72b0354b9bc451bab5b77d0f86cae286617dd9e8c0f20b7a1a211d964e', '21f30234-e000-479b-b83b-b6299e304ef6', NULL, NULL, NULL, '2027-01-21 06:24:47.11+03', '2026-12-22 06:24:47.111427+03', NULL, NULL, '2026-12-22 06:24:47.111427+03', '2026-12-22 06:24:47.111427+03', NULL, NULL, NULL, '1', 'active', NULL);
INSERT INTO "sessions" ("id", "tenant_id", "user_id", "refresh_token_hash", "family_id", "user_agent", "ip", "device_name", "expires_at", "last_used_at", "revoked_at", "revoked_reason", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "stage", "revoked_by") VALUES ('01a29d2b-c4db-7d2b-acbb-1a1d7b6a7a61', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', 'a0b8064138aba8736e3f8313f6f5099c8ea350cb99530a6f4125cda8f5af2189', '7607e91a-fe53-4ea4-b1fd-2df87da99383', NULL, NULL, NULL, '2027-01-21 12:53:41.029+03', '2026-12-22 12:53:41.030238+03', NULL, NULL, '2026-12-22 12:53:41.030238+03', '2026-12-22 12:53:41.030238+03', NULL, NULL, NULL, '1', 'active', NULL);

-- settings (3 rows)
INSERT INTO "settings" ("id", "tenant_id", "branch_id", "key", "value", "description", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000006a', '00000000-0000-7000-8000-000000000001', NULL, 'locale.default', '"ar"', 'اللغة الافتراضية للمستأجر', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "settings" ("id", "tenant_id", "branch_id", "key", "value", "description", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000006b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'checkin.default_time', '"14:00"', 'وقت الدخول الافتراضي — الرياض', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "settings" ("id", "tenant_id", "branch_id", "key", "value", "description", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000006c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'invoice.footer', '"شكراً لاختياركم ملاذ فاخر"', 'تذييل الفاتورة', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- shift_closings (1 rows)
INSERT INTO "shift_closings" ("id", "tenant_id", "branch_id", "shift_id", "cash_box_id", "opening_balance", "receipts_total", "payments_total", "deposit_receipts_total", "deposit_refunds_total", "orders_total", "settlement_amount", "expected_cash", "counted_cash", "difference", "denominations", "notes", "closed_by", "closed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002b2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000002a8', '00000000-0000-7000-8000-00000000006d', '1000.00', '862.50', '0.00', '0.00', '0.00', '0.00', '0.00', '1862.50', '1862.50', '0.00', '{}', NULL, '00000000-0000-7000-8000-00000000001a', '2026-12-18 20:00:00+03', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- shifts (3 rows)
INSERT INTO "shifts" ("id", "tenant_id", "branch_id", "cash_box_id", "user_id", "shift_number", "status", "opened_at", "opening_balance", "closed_at", "closing_expected", "closing_actual", "difference", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002a8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-00000000001a', '1', 'closed', '2026-12-18 08:00:00+03', '1000.00', '2026-12-18 20:00:00+03', '1862.50', '1862.50', '0.00', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "shifts" ("id", "tenant_id", "branch_id", "cash_box_id", "user_id", "shift_number", "status", "opened_at", "opening_balance", "closed_at", "closing_expected", "closing_actual", "difference", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002a9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000006d', '00000000-0000-7000-8000-00000000001a', '2', 'open', '2026-12-19 08:00:00+03', '1862.50', NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "shifts" ("id", "tenant_id", "branch_id", "cash_box_id", "user_id", "shift_number", "status", "opened_at", "opening_balance", "closed_at", "closing_expected", "closing_actual", "difference", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000002aa', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000006e', '00000000-0000-7000-8000-000000000019', '1', 'open', '2026-12-17 08:00:00+03', '1000.00', NULL, NULL, NULL, NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- stay_extensions (1 rows)
INSERT INTO "stay_extensions" ("id", "tenant_id", "branch_id", "stay_id", "old_check_out", "new_check_out", "extra_amount", "reason", "approved_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001d1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-0000000001cd', '2026-12-20 12:00:00+03', '2026-12-21 12:00:00+03', '450.00', 'تمديد ليلة واحدة بطلب النزيل', '00000000-0000-7000-8000-000000000016', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- stays (9 rows)
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001cf', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000195', '00000000-0000-7000-8000-0000000001a9', '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-0000000000cd', 'checked_out', '2026-12-16 14:00:00+03', '2026-12-18 12:00:00+03', '2026-12-18 11:30:00+03', '1', '0', NULL, '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000018', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001d0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019a', '00000000-0000-7000-8000-0000000001ae', '00000000-0000-7000-8000-000000000151', '00000000-0000-7000-8000-0000000000d2', 'in_house', '2026-12-18 14:00:00+03', '2026-12-20 12:00:00+03', NULL, '1', '0', NULL, '00000000-0000-7000-8000-000000000019', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001d1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000019b', '00000000-0000-7000-8000-0000000001af', '00000000-0000-7000-8000-000000000152', '00000000-0000-7000-8000-0000000000d3', 'checked_out', '2026-12-17 14:00:00+03', '2026-12-18 12:00:00+03', '2026-12-18 11:45:00+03', '1', '0', NULL, '00000000-0000-7000-8000-000000000019', '00000000-0000-7000-8000-000000000019', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001d2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019f', '00000000-0000-7000-8000-0000000001b4', '00000000-0000-7000-8000-000000000138', '00000000-0000-7000-8000-0000000000d7', 'in_house', '2026-12-16 14:00:00+03', '2026-12-18 12:00:00+03', NULL, '1', '0', NULL, '00000000-0000-7000-8000-000000000018', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001cd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-0000000001a7', '00000000-0000-7000-8000-00000000012f', '00000000-0000-7000-8000-0000000000cb', 'checked_out', '2026-12-17 14:10:00+03', '2026-12-21 12:00:00+03', '2026-12-20 07:39:30.471+03', '1', '0', NULL, '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000014', '2026-12-19 21:58:53.831324+03', '2026-12-20 07:39:30.46397+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-61ca-7000-bcb7-6b13a22098dd', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-0000000001b0', '00000000-0000-7000-8000-000000000135', '00000000-0000-7000-8000-0000000000d4', 'in_house', '2026-12-20 22:19:50.417+03', '2027-01-01 12:00:00+03', NULL, '1', '0', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.845115+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-61e8-711d-8d86-31f587b48fc1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-0000000001b1', '00000000-0000-7000-8000-000000000136', '00000000-0000-7000-8000-0000000000d4', 'in_house', '2026-12-20 22:19:50.417+03', '2027-01-01 12:00:00+03', NULL, '1', '0', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.845115+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001ce', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-0000000001a8', '00000000-0000-7000-8000-000000000130', '00000000-0000-7000-8000-0000000000cc', 'in_house', '2026-12-19 13:00:00+03', '2026-12-22 12:00:00+03', NULL, '1', '0', NULL, '00000000-0000-7000-8000-000000000018', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 23:23:12.442417+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '9');
INSERT INTO "stays" ("id", "tenant_id", "branch_id", "reservation_id", "reservation_unit_id", "unit_id", "guest_id", "status", "actual_check_in", "expected_check_out", "actual_check_out", "adults", "children", "notes", "checked_in_by", "checked_out_by", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000001cc', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-0000000001a6', '00000000-0000-7000-8000-00000000012e', '00000000-0000-7000-8000-0000000000ca', 'in_house', '2026-12-18 14:05:00+03', '2026-12-19 12:00:00+03', NULL, '1', '0', NULL, '00000000-0000-7000-8000-000000000018', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-21 07:09:41.778555+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '4');

-- suppliers (3 rows)
INSERT INTO "suppliers" ("id", "tenant_id", "code", "name_ar", "name_en", "category", "contact_person", "phone", "email", "address", "vat_number", "cr_number", "payment_terms_days", "status", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f6', '00000000-0000-7000-8000-000000000001', 'SUP-CLEAN', 'مؤسسة النظافة الحديثة', 'Modern Cleaning Est.', 'خدمات نظافة', 'أحمد الزهراني', '+966501112233', 'clean@suppliers.example', 'الرياض — الصناعية', NULL, NULL, '30', 'active', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "suppliers" ("id", "tenant_id", "code", "name_ar", "name_en", "category", "contact_person", "phone", "email", "address", "vat_number", "cr_number", "payment_terms_days", "status", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f7', '00000000-0000-7000-8000-000000000001', 'SUP-HOSP', 'شركة الضيافة الفاخرة للتجهيزات', 'Luxury Hospitality Supplies', 'مستلزمات ضيافة', 'نورة القحطاني', '+966502223344', 'hosp@suppliers.example', 'جدة — حي الروضة', NULL, NULL, '15', 'active', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "suppliers" ("id", "tenant_id", "code", "name_ar", "name_en", "category", "contact_person", "phone", "email", "address", "vat_number", "cr_number", "payment_terms_days", "status", "notes", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000000f8', '00000000-0000-7000-8000-000000000001', 'SUP-MAINT', 'ورشة الإتقان للصيانة', 'Itqan Maintenance Workshop', 'صيانة عامة', 'خالد العتيبي', '+966503334455', 'maint@suppliers.example', 'الرياض — حي الملقا', NULL, NULL, '0', 'active', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- tax_profiles (2 rows)
INSERT INTO "tax_profiles" ("id", "tenant_id", "branch_id", "name", "vat_number", "vat_rate", "prices_include_vat", "rounding_mode", "is_default", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "extra_fee_name", "extra_fee_type", "extra_fee_value", "extra_fee_taxable", "extra_fee_min_nights") VALUES ('00000000-0000-7000-8000-000000000046', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'ضريبة القيمة المضافة — الرياض', '300000000000003', '15.00', 'false', 'half_up', 'true', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, 'none', '0.00', 'true', '1');
INSERT INTO "tax_profiles" ("id", "tenant_id", "branch_id", "name", "vat_number", "vat_rate", "prices_include_vat", "rounding_mode", "is_default", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "extra_fee_name", "extra_fee_type", "extra_fee_value", "extra_fee_taxable", "extra_fee_min_nights") VALUES ('00000000-0000-7000-8000-000000000047', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'ضريبة القيمة المضافة — جدة', '300000000000004', '15.00', 'false', 'half_up', 'true', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', NULL, 'none', '0.00', 'true', '1');

-- tenants (1 rows)
INSERT INTO "tenants" ("id", "name_ar", "name_en", "slug", "email", "phone", "vat_number", "cr_number", "logo_url", "status", "default_currency", "default_locale", "timezone", "hijri_enabled", "enforce_2fa", "subscription_plan", "trial_ends_at", "settings", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000001', 'ملاذ فاخر للضيافة', 'Malaz Fakher Hospitality', 'malaz-fakher-demo', 'info@malaz.local', '+966112345678', '300000000000003', '1010123456', NULL, 'active', 'SAR', 'ar', 'Asia/Riyadh', 'true', 'false', 'enterprise', NULL, '{"brand": {"accent": "coral", "primary": "midnight_indigo"}}', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- unit_amenities (24 rows)
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000514', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012c', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000515', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012c', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000516', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012c', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000517', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012d', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000518', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012d', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000519', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012d', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000051a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000051b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000051c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000051d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012f', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000051e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012f', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000051f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012f', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000520', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000521', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000522', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000523', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000524', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000525', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000526', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000132', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000527', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000132', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000528', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000132', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000529', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000133', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000052a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000133', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_amenities" ("id", "tenant_id", "branch_id", "unit_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000052b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000133', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- unit_status_history (14 rows)
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291b1-b0b7-7103-810d-fab13e8d9254', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000131', 'vacant_dirty', 'vacant_clean', NULL, NULL, NULL, '00000000-0000-7000-8000-000000000014', '2026-12-20 07:24:31.149322+03', '2026-12-20 07:24:31.149322+03', '2026-12-20 07:24:31.149322+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a291bf-69c7-7fb6-848d-5835dd060e2d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012f', 'occupied', 'vacant_dirty', NULL, 'reservation', '00000000-0000-7000-8000-000000000193', '00000000-0000-7000-8000-000000000014', '2026-12-20 07:39:30.46397+03', '2026-12-20 07:39:30.46397+03', '2026-12-20 07:39:30.46397+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-61b8-7ed1-9b74-41b1b5e23062', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000135', 'vacant_clean', 'occupied', NULL, 'reservation', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.403642+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-61e7-7f28-91fb-a928fae659df', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000136', 'vacant_dirty', 'occupied', NULL, 'reservation', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.403642+03', '2026-12-20 22:19:50.403642+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-62f8-7bd0-bd3e-74e0218c24f8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000135', 'occupied', 'vacant_dirty', NULL, 'reservation', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:19:50.763357+03', '2026-12-20 22:19:50.763357+03', '2026-12-20 22:19:50.763357+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-630e-7664-8682-458bcc54a36c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000136', 'occupied', 'vacant_dirty', NULL, 'reservation', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:19:50.763357+03', '2026-12-20 22:19:50.763357+03', '2026-12-20 22:19:50.763357+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-634c-72a2-9032-6b9cff49f233', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000135', 'vacant_dirty', 'occupied', 'اختبار الاسترجاع', 'reservation', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:19:50.845115+03', '2026-12-20 22:19:50.845115+03', '2026-12-20 22:19:50.845115+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e5-6373-729a-bbd7-705d5acc7498', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000136', 'vacant_dirty', 'occupied', 'اختبار الاسترجاع', 'reservation', '00000000-0000-7000-8000-00000000019c', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:19:50.845115+03', '2026-12-20 22:19:50.845115+03', '2026-12-20 22:19:50.845115+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e9-09a3-729f-8b80-e07633a8e067', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', 'occupied', 'vacant_dirty', NULL, 'reservation', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:23:49.944835+03', '2026-12-20 22:23:49.944835+03', '2026-12-20 22:23:49.944835+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294e9-413c-79c3-89fb-a43c40f5b299', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', 'vacant_dirty', 'occupied', 'استرجاع حجز بعد المغادرة', 'reservation', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:24:04.252556+03', '2026-12-20 22:24:04.252556+03', '2026-12-20 22:24:04.252556+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2951f-46b3-77dd-8b1c-40f30f3367fe', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', 'occupied', 'vacant_dirty', NULL, 'reservation', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-000000000014', '2026-12-20 23:23:04.585619+03', '2026-12-20 23:23:04.585619+03', '2026-12-20 23:23:04.585619+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a2951f-6552-7e7e-9fe4-a1170f5cca4c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000130', 'vacant_dirty', 'occupied', 'استرجاع حجز بعد المغادرة', 'reservation', '00000000-0000-7000-8000-000000000194', '00000000-0000-7000-8000-000000000014', '2026-12-20 23:23:12.442417+03', '2026-12-20 23:23:12.442417+03', '2026-12-20 23:23:12.442417+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a296c9-20da-7793-a0a8-d6c1262c827c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', 'occupied', 'vacant_dirty', NULL, 'reservation', '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-000000000014', '2026-12-21 07:08:13.185342+03', '2026-12-21 07:08:13.185342+03', '2026-12-21 07:08:13.185342+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_status_history" ("id", "tenant_id", "branch_id", "unit_id", "from_status", "to_status", "reason", "reference_type", "reference_id", "changed_by", "changed_at", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a296c9-3a2a-75c5-bd85-ef6fb85eeb6a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000012e', 'vacant_dirty', 'occupied', 'استرجاع حجز بعد المغادرة', 'reservation', '00000000-0000-7000-8000-000000000192', '00000000-0000-7000-8000-000000000014', '2026-12-21 07:08:19.730313+03', '2026-12-21 07:08:19.730313+03', '2026-12-21 07:08:19.730313+03', NULL, NULL, NULL, '1');

-- unit_type_amenities (28 rows)
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000578', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000032', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000579', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000032', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000057a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000032', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000057b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000033', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000057c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000033', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000057d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000033', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000057e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000033', '00000000-0000-7000-8000-000000000043', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000057f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000580', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000581', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000582', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-00000000003f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000583', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-000000000040', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000584', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-000000000041', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000585', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000035', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000586', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000035', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000587', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000035', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000588', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000035', '00000000-0000-7000-8000-00000000003f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000589', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000036', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000058a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000036', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000058b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000036', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000058c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000036', '00000000-0000-7000-8000-00000000003f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000058d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000036', '00000000-0000-7000-8000-000000000042', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000058e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-00000000003c', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-00000000058f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-00000000003d', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000590', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-00000000003e', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000591', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-00000000003f', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000592', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-000000000042', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');
INSERT INTO "unit_type_amenities" ("id", "tenant_id", "branch_id", "unit_type_id", "amenity_id", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000593', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-000000000040', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- unit_types (6 rows)
INSERT INTO "unit_types" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "description", "area_sqm", "bedrooms", "bathrooms", "max_guests", "base_guests", "base_price_daily", "base_price_monthly", "base_price_yearly", "extra_guest_price", "sort_order", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "beds", "images") VALUES ('00000000-0000-7000-8000-000000000032', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'STD', 'غرفة ستاندرد', 'Standard Room', NULL, '28.00', '0', '1', '2', '1', '350.00', '8000.00', '80000.00', '50.00', '0', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', '1', '{}');
INSERT INTO "unit_types" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "description", "area_sqm", "bedrooms", "bathrooms", "max_guests", "base_guests", "base_price_daily", "base_price_monthly", "base_price_yearly", "extra_guest_price", "sort_order", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "beds", "images") VALUES ('00000000-0000-7000-8000-000000000033', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'DLX', 'غرفة ديلوكس', 'Deluxe Room', NULL, '40.00', '1', '1', '3', '2', '450.00', '10500.00', '105000.00', '75.00', '0', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', '2', '{}');
INSERT INTO "unit_types" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "description", "area_sqm", "bedrooms", "bathrooms", "max_guests", "base_guests", "base_price_daily", "base_price_monthly", "base_price_yearly", "extra_guest_price", "sort_order", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "beds", "images") VALUES ('00000000-0000-7000-8000-000000000034', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'STE', 'جناح ملكي', 'Royal Suite', NULL, '85.00', '2', '2', '5', '3', '900.00', '21000.00', '210000.00', '120.00', '0', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', '3', '{}');
INSERT INTO "unit_types" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "description", "area_sqm", "bedrooms", "bathrooms", "max_guests", "base_guests", "base_price_daily", "base_price_monthly", "base_price_yearly", "extra_guest_price", "sort_order", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "beds", "images") VALUES ('00000000-0000-7000-8000-000000000035', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'STU', 'ستوديو', 'Studio', NULL, '35.00', '1', '1', '2', '1', '400.00', '9000.00', '90000.00', '60.00', '0', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', '2', '{}');
INSERT INTO "unit_types" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "description", "area_sqm", "bedrooms", "bathrooms", "max_guests", "base_guests", "base_price_daily", "base_price_monthly", "base_price_yearly", "extra_guest_price", "sort_order", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "beds", "images") VALUES ('00000000-0000-7000-8000-000000000036', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '1BR', 'شقة غرفة نوم', 'One-Bedroom Apartment', NULL, '55.00', '1', '1', '3', '2', '600.00', '13500.00', '135000.00', '80.00', '0', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', '2', '{}');
INSERT INTO "unit_types" ("id", "tenant_id", "branch_id", "code", "name_ar", "name_en", "description", "area_sqm", "bedrooms", "bathrooms", "max_guests", "base_guests", "base_price_daily", "base_price_monthly", "base_price_yearly", "extra_guest_price", "sort_order", "is_active", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "beds", "images") VALUES ('00000000-0000-7000-8000-000000000037', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '2BR', 'شقة غرفتين', 'Two-Bedroom Apartment', NULL, '90.00', '2', '2', '5', '3', '850.00', '19000.00', '190000.00', '110.00', '0', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', '3', '{}');

-- units (61 rows)
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000012c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '101', 'وحدة 101', 'vacant_clean', 'true', 'false', NULL, NULL, '1', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{"vip": true}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000012d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '102', 'وحدة 102', 'vacant_clean', 'true', 'false', NULL, NULL, '2', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000132', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '107', 'وحدة 107', 'vacant_clean', 'true', 'false', NULL, NULL, '7', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000133', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000033', '108', 'وحدة 108', 'vacant_clean', 'true', 'false', NULL, NULL, '8', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000134', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000033', '109', 'وحدة 109', 'vacant_clean', 'true', 'false', NULL, NULL, '9', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000137', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000034', '112', 'وحدة 112', 'vacant_clean', 'true', 'false', NULL, NULL, '12', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000138', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '201', 'وحدة 201', 'occupied', 'true', 'false', NULL, NULL, '101', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{"locked": true}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000139', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '202', 'وحدة 202', 'out_of_order', 'true', 'false', NULL, NULL, '102', 'تسرب مياه — بانتظار إصلاح', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{"needsMaintenance": true}', 'true');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000013a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '203', 'وحدة 203', 'vacant_clean', 'true', 'false', NULL, NULL, '103', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000013b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '204', 'وحدة 204', 'vacant_clean', 'true', 'false', NULL, NULL, '104', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'inspected', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000013c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '205', 'وحدة 205', 'vacant_clean', 'true', 'false', NULL, NULL, '105', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000013d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '206', 'وحدة 206', 'vacant_clean', 'true', 'false', NULL, NULL, '106', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000013e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000032', '207', 'وحدة 207', 'vacant_clean', 'true', 'false', NULL, NULL, '107', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000013f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000033', '208', 'وحدة 208', 'vacant_clean', 'true', 'false', NULL, NULL, '108', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000140', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000033', '209', 'وحدة 209', 'vacant_clean', 'true', 'false', NULL, NULL, '109', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000141', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000033', '210', 'وحدة 210', 'vacant_clean', 'true', 'false', NULL, NULL, '110', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000142', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000033', '211', 'وحدة 211', 'vacant_clean', 'true', 'false', NULL, NULL, '111', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000143', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002b', '00000000-0000-7000-8000-000000000034', '212', 'وحدة 212', 'vacant_clean', 'true', 'false', NULL, NULL, '112', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000144', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '301', 'وحدة 301', 'vacant_clean', 'true', 'false', NULL, NULL, '201', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{"vip": true}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000145', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '302', 'وحدة 302', 'vacant_clean', 'true', 'false', NULL, NULL, '202', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000146', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '303', 'وحدة 303', 'vacant_clean', 'true', 'false', NULL, NULL, '203', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000147', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '304', 'وحدة 304', 'vacant_clean', 'true', 'false', NULL, NULL, '204', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000148', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '305', 'وحدة 305', 'vacant_clean', 'true', 'false', NULL, NULL, '205', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000149', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '306', 'وحدة 306', 'vacant_clean', 'true', 'false', NULL, NULL, '206', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000014a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000032', '307', 'وحدة 307', 'vacant_clean', 'true', 'false', NULL, NULL, '207', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000014b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000033', '308', 'وحدة 308', 'vacant_clean', 'true', 'false', NULL, NULL, '208', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000014c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000033', '309', 'وحدة 309', 'vacant_clean', 'true', 'false', NULL, NULL, '209', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000014d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000033', '310', 'وحدة 310', 'vacant_clean', 'true', 'false', NULL, NULL, '210', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000014e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000033', '311', 'وحدة 311', 'vacant_clean', 'true', 'false', NULL, NULL, '211', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000014f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002c', '00000000-0000-7000-8000-000000000034', '312', 'وحدة 312', 'vacant_clean', 'true', 'false', NULL, NULL, '212', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000150', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000035', '101', 'شقة 101', 'vacant_clean', 'true', 'false', NULL, NULL, '1', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{"vip": true}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000151', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000035', '102', 'شقة 102', 'occupied', 'true', 'false', NULL, NULL, '2', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000152', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000035', '103', 'شقة 103', 'vacant_dirty', 'true', 'false', NULL, NULL, '3', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'dirty', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000153', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000035', '104', 'شقة 104', 'vacant_clean', 'true', 'false', NULL, NULL, '4', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000012f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '104', 'وحدة 104', 'vacant_dirty', 'true', 'false', NULL, NULL, '4', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 07:39:30.46397+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '2', 'dirty', '2026-12-20 07:39:30.46397+03', '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000135', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000033', '110', 'وحدة 110', 'occupied', 'true', 'false', NULL, NULL, '10', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:19:50.845115+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '4', 'dirty', '2026-12-20 22:19:50.763357+03', '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000130', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '105', 'وحدة 105', 'occupied', 'true', 'false', NULL, NULL, '5', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 23:23:12.442417+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '5', 'dirty', '2026-12-20 23:23:04.585619+03', '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000012e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '103', 'وحدة 103', 'occupied', 'true', 'false', NULL, NULL, '3', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-21 07:08:19.730313+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '3', 'dirty', '2026-12-21 07:08:13.185342+03', '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000154', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000035', '105', 'شقة 105', 'vacant_clean', 'true', 'false', NULL, NULL, '5', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000155', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000035', '106', 'شقة 106', 'vacant_clean', 'true', 'false', NULL, NULL, '6', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000156', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000036', '107', 'شقة 107', 'vacant_clean', 'true', 'false', NULL, NULL, '7', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000157', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000036', '108', 'شقة 108', 'vacant_clean', 'true', 'false', NULL, NULL, '8', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000158', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000036', '109', 'شقة 109', 'vacant_clean', 'true', 'false', NULL, NULL, '9', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000159', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000036', '110', 'شقة 110', 'vacant_clean', 'true', 'false', NULL, NULL, '10', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'inspected', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000015a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000037', '111', 'شقة 111', 'vacant_clean', 'true', 'false', NULL, NULL, '11', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000015b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002d', '00000000-0000-7000-8000-000000000037', '112', 'شقة 112', 'vacant_clean', 'true', 'false', NULL, NULL, '12', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000015c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000035', '201', 'شقة 201', 'vacant_clean', 'true', 'false', NULL, NULL, '101', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{"locked": true}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000015d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000035', '202', 'شقة 202', 'vacant_clean', 'true', 'false', NULL, NULL, '102', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000015e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000035', '203', 'شقة 203', 'vacant_clean', 'true', 'false', NULL, NULL, '103', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-00000000015f', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000035', '204', 'شقة 204', 'vacant_clean', 'true', 'false', NULL, NULL, '104', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'inspected', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000160', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000035', '205', 'شقة 205', 'vacant_clean', 'true', 'false', NULL, NULL, '105', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000161', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000035', '206', 'شقة 206', 'vacant_clean', 'true', 'false', NULL, NULL, '106', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000162', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000036', '207', 'شقة 207', 'vacant_clean', 'true', 'false', NULL, NULL, '107', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000163', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000036', '208', 'شقة 208', 'vacant_clean', 'true', 'false', NULL, NULL, '108', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000164', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000036', '209', 'شقة 209', 'vacant_clean', 'true', 'false', NULL, NULL, '109', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000165', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000036', '210', 'شقة 210', 'vacant_clean', 'true', 'false', NULL, NULL, '110', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000166', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000037', '211', 'شقة 211', 'vacant_clean', 'true', 'false', NULL, NULL, '111', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000167', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-000000000029', '00000000-0000-7000-8000-00000000002e', '00000000-0000-7000-8000-000000000037', '212', 'شقة 212', 'vacant_clean', 'true', 'false', NULL, NULL, '112', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1', 'clean', NULL, '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000131', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000032', '106', 'وحدة 106', 'vacant_clean', 'true', 'false', NULL, NULL, '6', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 07:24:31.149322+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '3', 'clean', '2026-12-20 07:24:31.149322+03', '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('00000000-0000-7000-8000-000000000136', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000033', '111', 'وحدة 111', 'occupied', 'true', 'false', NULL, NULL, '11', NULL, NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:19:50.845115+03', NULL, '00000000-0000-7000-8000-000000000014', NULL, '4', 'dirty', '2026-12-20 22:19:50.763357+03', '{}', 'false');
INSERT INTO "units" ("id", "tenant_id", "branch_id", "building_id", "floor_id", "unit_type_id", "code", "name", "status", "is_active", "is_smoking", "max_guests", "notes", "sort_order", "out_of_order_reason", "out_of_order_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "cleaning_status", "cleaning_updated_at", "flags", "needs_maintenance") VALUES ('01a294ef-3fc6-725c-8c14-40f1e1a23bea', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000028', '00000000-0000-7000-8000-00000000002a', '00000000-0000-7000-8000-000000000033', 'TEST-99', 'وحدة اختبار', 'vacant_clean', 'true', 'false', NULL, NULL, '0', NULL, NULL, '2026-12-20 22:30:37.096997+03', '2026-12-20 22:30:37.168027+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', '2026-12-20 22:30:37.168027+03', '2', 'clean', NULL, '{}', 'false');

-- user_branch_roles (12 rows)
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b0', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000a', 'true', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b1', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000b', 'true', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b2', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000c', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b3', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000017', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000000c', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b4', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000d', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b5', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000019', '00000000-0000-7000-8000-000000000003', '00000000-0000-7000-8000-00000000000d', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b6', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000001a', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000e', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b7', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000001b', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000f', 'true', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b8', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000001c', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000010', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004b9', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000001d', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000011', 'false', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-0000000004ba', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-00000000001e', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-000000000012', 'true', 'true', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('01a294b3-e31d-7ad1-8614-30f1211a9e4a', '00000000-0000-7000-8000-000000000001', '01a294b3-e2f7-7d61-8881-4aafbe867b54', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000a', 'true', 'true', '2026-12-20 21:25:46.430686+03', '2026-12-20 21:25:46.430686+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1');

-- users (12 rows)
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-000000000017', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'manager.jed@malaz.local', '+966500000000', 'منى جدة', 'Mona Jeddah', 'scrypt$32768$8$1$ItebZX/pya+apJR75PRKIA==$DIuxzEG04CbtxqmthG5I/2Xk1q1ar5Aa6lso7iJsYC5rqmm8/l2K6ZX8pXUlyAhlmVtSV9KxPGxzwILeYZjvsQ==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-00000000001a', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'cashier@malaz.local', '+966500000000', 'فهد الصندوق', 'Fahad Cashier', 'scrypt$32768$8$1$hEFjo1X3YdFWtBjAeyE55w==$Dz03BpY/9P0CYMWZ3Zu8oOeBI4VeXTf3FJCg50ZParrfSXJBVgBIqwIPFqRdzjIfi6ozolV/J/8uaWZgzzsCbQ==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-00000000001b', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'accountant@malaz.local', '+966500000000', 'أحمد المحاسب', 'Ahmed Accountant', 'scrypt$32768$8$1$zD3wB9Q/Lqsi6yoHi6cWBQ==$LRGHRPn9U53RyM68aRC2XF8NNNYhO2PLZnHuN6kFkLPlhERyiz9pPNMWPKWRAgUTlHmADfNvZ+IT+2DlVoDl3Q==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-00000000001c', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'housekeeping@malaz.local', '+966500000000', 'هدى التدبير', 'Huda Housekeeping', 'scrypt$32768$8$1$wdrzkiKXsTyTQyH+UEOv7A==$9z3KVakkuog1i/1v9DOT3UEN1zKFOgMJdyIOCzKCLldWYDIxrlw6Q2LTLMpK7tnJSbWdp7tKfSWQLDbRdM1q0Q==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-00000000001d', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'maintenance@malaz.local', '+966500000000', 'ماجد الصيانة', 'Majed Maintenance', 'scrypt$32768$8$1$dRui2NcGon/yY5FmVnamyg==$AoX7ZYEcr/SSkH6eY8GJu/UtR7SEH5RrAy1RM3rdpNBK79ZlGOxL9KVTsu6xm3wBJPJRzzHYLyRiQ8Dvlc4Y1g==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-00000000001e', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'auditor@malaz.local', '+966500000000', 'ليلى المراجع', 'Layla Auditor', 'scrypt$32768$8$1$LyHuO9OBZQNkbuJJYIuBUQ==$VWu/7wlielk2GPWcPOhRrvbTm88cljL/QdHgmyMTK1fpZ0AmMZ+fAh2rzG4V+WEOPhazzCjMN7N+rqmBCrEZxw==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-000000000016', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'manager.ruh@malaz.local', '+966500000000', 'عبدالله الرياض', 'Abdullah Alriyadh', 'scrypt$32768$8$1$gR1AHXRj+ZJqyKkA7PPCag==$BUCqJIjG8vO/IORVxgRkvDIq67cA4H12UOyih0D9EDgCbVv1luO7E9H6XwZelT80aERgRMPdlySgMBBCBhA6wg==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', '2026-12-20 22:20:02.08009+03', '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:20:02.08009+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'owner@malaz.local', '+966500000000', 'خالد الملاذ', 'Khalid Almalaz', 'scrypt$32768$8$1$oEzhmsbI1dUiV7knVJI9/A==$EqNbuNHMmJ8LLtAUixqVBycEy23WwKodgz2MlQ9Hxd2uuUlk7XC05ZWjtzI8hGNa4Pl1x284RVwE/ZSaoAzhiA==', 'active', 'true', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', '2026-12-22 12:53:41.111836+03', '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-22 12:53:41.111836+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '188', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-000000000015', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'gm@malaz.local', '+966500000000', 'سارة الفاخر', 'Sarah Alfakher', 'scrypt$32768$8$1$FP4s1JL2mRQQPeFF/c1Xhw==$+LEoLHPi1+qlEzDCsfb6CEpcaZQT0N2Edw88kqbTTIO6uuMWYFyMwcZXmxuA4XxdPTlhwzZt6hnNDAKvKdV3gQ==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', '2026-12-20 22:20:15.649256+03', '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:20:15.649256+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-000000000018', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'reception.ruh@malaz.local', '+966500000000', 'نورة الاستقبال', 'Noura Alreception', 'scrypt$32768$8$1$jFSlW+djy0f/S0P68XSRyw==$Yubvwt9jPwo5KAGc9dwpg9bXQTgYaibCw+zJ8x96v1EQm4QBk45V1dOu/Do+Ik9QRkmySYciuOO367rPErfGYQ==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', '2026-12-20 22:31:03.351408+03', '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-20 22:31:03.351408+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '7', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('01a294b3-e2f7-7d61-8881-4aafbe867b54', '00000000-0000-7000-8000-000000000001', NULL, 'malathfakher@gmail.com', NULL, 'المعز فاروق', NULL, '$argon2id$v=19$m=19456,t=2,p=1$nXWtpKSLT0uFabZGI3c9aQ$NL4IUceVoCc0PzPoCU3n6Zcc3wLDL2kaAho/gAag6G4', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, '2026-12-20 21:25:46.430686+03', '2026-12-20 21:25:46.430686+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}');
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips") VALUES ('00000000-0000-7000-8000-000000000019', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000003', 'reception.jed@malaz.local', '+966500000000', 'ريم الاستقبال', 'Reem Alreception', 'scrypt$32768$8$1$6dLsUoFAfSZ1rZbX4U4BBA==$mPOXyfqg3QPeiJ8VQM4sT8hIHsX5dVAABM+mMzsjimO0DC/8xsz0oWiW9lX18ons1nq5gyV+Y8CduZ9Y6k6WCA==', 'active', 'false', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', '2026-12-21 23:57:48.292858+03', '0', NULL, '2026-12-19 21:58:53.831324+03', '2026-12-21 23:57:48.292858+03', '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '3', '{}');

-- webhooks (1 rows)
INSERT INTO "webhooks" ("id", "tenant_id", "url", "description", "secret_encrypted", "events", "is_active", "last_triggered_at", "last_status_code", "failure_count", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version") VALUES ('00000000-0000-7000-8000-000000000302', '00000000-0000-7000-8000-000000000001', 'https://example.com/hooks/malaz', 'Webhook تجريبي لأحداث الفوترة والحجوزات', NULL, '{invoice.issued,reservation.created,stay.checked_in}', 'true', NULL, NULL, '0', '2026-12-19 21:58:53.831324+03', '2026-12-19 21:58:53.831324+03', NULL, NULL, NULL, '1');

-- ============================================================
-- حساب المالك: omerh7259@gmail.com (كلمة مرور افتراضية Hh1234@ — تُغيّر من داخل النظام)
-- ============================================================
INSERT INTO "users" ("id", "tenant_id", "branch_id", "email", "phone", "full_name_ar", "full_name_en", "password_hash", "status", "is_owner", "must_change_password", "preferred_locale", "preferred_theme", "avatar_url", "two_factor_enabled", "two_factor_secret_encrypted", "two_factor_recovery_hashes", "last_login_at", "failed_login_attempts", "locked_until", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version", "allowed_ips")
VALUES ('00000000-0000-7000-8000-000000000a01', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002', 'omerh7259@gmail.com', '+966500000000', 'عمر الملاذ', 'Omer Almalaz', 'scrypt$32768$8$1$sSrgPiXfMhy7DMgv+VjjQw==$KUL0014MPwcMus2JVT8BylMtY2USF5SdQ34KXVkoRJGHAExOlriLuJGC29jbwKu1oW0ayd4VQJwo3z+7f6trSw==', 'active', 'true', 'false', 'ar', 'system', NULL, 'false', NULL, '[]', NULL, '0', NULL, now(), now(), '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1', '{}')
ON CONFLICT DO NOTHING;
INSERT INTO "user_branch_roles" ("id", "tenant_id", "user_id", "branch_id", "role_id", "all_branches", "is_primary", "created_at", "updated_at", "created_by", "updated_by", "deleted_at", "version")
VALUES ('00000000-0000-7000-8000-000000000b01', '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000a01', '00000000-0000-7000-8000-000000000002', '00000000-0000-7000-8000-00000000000a', 'true', 'true', now(), now(), '00000000-0000-7000-8000-000000000014', '00000000-0000-7000-8000-000000000014', NULL, '1')
ON CONFLICT DO NOTHING;
