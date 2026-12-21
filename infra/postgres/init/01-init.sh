#!/usr/bin/env bash
# ============================================================
#  ملاذ فاخر — تهيئة PostgreSQL تلقائياً عند أول تشغيل للحاوية
#  - الأدوار: migrator / app_rw / app_ro / backup
#  - القواعد: malaz_fakher + malaz_fakher_test (المالك migrator)
#  ملاحظة: كلمات المرور هنا للتطوير المحلي فقط — غيّرها في .env
# ============================================================
set -euo pipefail

MIGRATOR_PASSWORD="${MIGRATOR_PASSWORD:-change-me-migrator}"
APP_RW_PASSWORD="${APP_RW_PASSWORD:-change-me-app-rw}"
APP_RO_PASSWORD="${APP_RO_PASSWORD:-change-me-app-ro}"
BACKUP_PASSWORD="${BACKUP_PASSWORD:-change-me-backup}"
APP_DB="${APP_DB:-malaz_fakher}"
APP_TEST_DB="${APP_TEST_DB:-malaz_fakher_test}"
export PGPASSWORD="${POSTGRES_PASSWORD}"

echo "[init] إنشاء الأدوار..."
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migrator') THEN
    CREATE ROLE migrator WITH LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${MIGRATOR_PASSWORD}';
  ELSE
    ALTER ROLE migrator WITH LOGIN CREATEDB NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${MIGRATOR_PASSWORD}';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    CREATE ROLE app_rw WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${APP_RW_PASSWORD}';
  ELSE
    ALTER ROLE app_rw WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${APP_RW_PASSWORD}';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_ro') THEN
    CREATE ROLE app_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${APP_RO_PASSWORD}';
  ELSE
    ALTER ROLE app_ro WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${APP_RO_PASSWORD}';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'backup') THEN
    CREATE ROLE backup WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${BACKUP_PASSWORD}';
  ELSE
    ALTER ROLE backup WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${BACKUP_PASSWORD}';
  END IF;
END
\$\$;

-- دور النسخ الاحتياطي: قراءة كل البيانات والإحصاءات (أدوار معرفة مسبقاً منذ PostgreSQL 14)
GRANT pg_read_all_data TO backup;
GRANT pg_read_all_stats TO backup;
SQL

for db in "$APP_DB" "$APP_TEST_DB"; do
  echo "[init] تهيئة القاعدة ${db}..."
  exists=$(psql -tAc "SELECT 1 FROM pg_database WHERE datname = '${db}'" --username "$POSTGRES_USER" --dbname postgres)
  if [ "$exists" != "1" ]; then
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
      -c "CREATE DATABASE \"${db}\" OWNER migrator ENCODING 'UTF8' TEMPLATE template0"
  else
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
      -c "ALTER DATABASE \"${db}\" OWNER TO migrator"
  fi
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
REVOKE ALL ON DATABASE "${db}" FROM PUBLIC;
GRANT ALL ON DATABASE "${db}" TO migrator;
GRANT CONNECT ON DATABASE "${db}" TO app_rw, app_ro, backup;
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${db}" <<SQL
GRANT USAGE ON SCHEMA public TO app_rw, app_ro;
GRANT ALL ON SCHEMA public TO migrator;
SQL
done

echo "[init] اكتملت تهيئة PostgreSQL (migrator / app_rw / app_ro / backup)."
