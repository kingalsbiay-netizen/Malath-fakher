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
