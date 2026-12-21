// تهيئة أدوار قاعدة البيانات والقواعد (idempotent) — يُنفَّذ بحساب Superuser
// الأدوار: migrator (مالك المخطط، CREATEDB)، app_rw (التطبيق، RLS مفعّل، بلا BYPASSRLS)،
//         app_ro (قراءة فقط للتقارير)، backup (pg_read_all_data + pg_read_all_stats)
import pg from 'pg';
import { env, buildUrl, withDatabase } from './env.mjs';

const { Client } = pg;

const host = env.POSTGRES_HOST ?? 'localhost';
const port = env.POSTGRES_PORT ?? '5432';
const superPassword = env.POSTGRES_SUPERUSER_PASSWORD ?? 'postgres-dev';
const superUrl = env.POSTGRES_SUPERUSER_URL ?? buildUrl({ user: env.POSTGRES_SUPERUSER ?? 'postgres', password: superPassword, host, port, database: 'postgres' });

const roles = [
  { name: 'migrator', password: env.POSTGRES_PASSWORD ?? 'change-me-migrator', createDb: true },
  { name: 'app_rw', password: env.APP_RW_PASSWORD ?? 'change-me-app-rw', createDb: false },
  { name: 'app_ro', password: env.APP_RO_PASSWORD ?? 'change-me-app-ro', createDb: false },
  { name: 'backup', password: env.BACKUP_PASSWORD ?? 'change-me-backup', createDb: false },
];

const databases = [env.POSTGRES_DB ?? 'malaz_fakher', env.POSTGRES_TEST_DB ?? 'malaz_fakher_test'];

const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;
const lit = (value) => `'${String(value).replace(/'/g, "''")}'`;

async function main() {
  const admin = new Client({ connectionString: superUrl });
  await admin.connect();
  try {
    for (const role of roles) {
      const createDb = role.createDb ? 'CREATEDB' : 'NOCREATEDB';
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role.name]);
      const verb = exists.rowCount === 0 ? 'CREATE' : 'ALTER';
      await admin.query(
        `${verb} ROLE ${q(role.name)} WITH LOGIN ${createDb} NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${lit(role.password)}`,
      );
    }
    // دور النسخ الاحتياطي: قراءة كل البيانات والإحصاءات (أدوار معرفة مسبقاً منذ PG14)
    await admin.query('GRANT pg_read_all_data TO backup').catch((e) => console.warn('  تنبيه: تعذر منح pg_read_all_data:', e.message));
    await admin.query('GRANT pg_read_all_stats TO backup').catch(() => {});

    for (const dbName of databases) {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
      if (exists.rowCount === 0) {
        await admin.query(`CREATE DATABASE ${q(dbName)} OWNER migrator ENCODING 'UTF8' TEMPLATE template0`);
        console.log(`  أُنشئت القاعدة ${dbName}`);
      } else {
        await admin.query(`ALTER DATABASE ${q(dbName)} OWNER TO migrator`);
      }
      await admin.query(`REVOKE ALL ON DATABASE ${q(dbName)} FROM PUBLIC`);
      await admin.query(`GRANT ALL ON DATABASE ${q(dbName)} TO migrator`);
      await admin.query(`GRANT CONNECT ON DATABASE ${q(dbName)} TO app_rw, app_ro, backup`);
    }
  } finally {
    await admin.end();
  }

  // صلاحيات المخطط داخل كل قاعدة
  for (const dbName of databases) {
    const c = new Client({ connectionString: withDatabase(superUrl, dbName) });
    await c.connect();
    try {
      await c.query('GRANT USAGE ON SCHEMA public TO app_rw, app_ro');
      await c.query('GRANT ALL ON SCHEMA public TO migrator');
    } finally {
      await c.end();
    }
  }
  console.log('✅ تهيئة الأدوار والقواعد اكتملت');
}

main().catch((err) => {
  console.error('❌ init-roles فشل:', err.message ?? err);
  process.exit(1);
});
