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
