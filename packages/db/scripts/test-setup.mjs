// تهيئة قاعدة الاختبارات: حذف المخطط ← الترحيلات ← seed (نفس الترحيلات والبيانات التجريبية)
import path from 'node:path';
import pg from 'pg';
import { env, withDatabase, repoRoot } from './env.mjs';
import { run, runNode } from './lib.mjs';

const { Client } = pg;
const baseMigratorUrl = env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';
const baseAppUrl = env.APP_DATABASE_URL ?? 'postgresql://app_rw:change-me-app-rw@localhost:5432/malaz_fakher';
const testDb = env.POSTGRES_TEST_DB ?? 'malaz_fakher_test';

const testMigratorUrl = process.env.TEST_MIGRATOR_DATABASE_URL ?? env.TEST_MIGRATOR_DATABASE_URL ?? withDatabase(baseMigratorUrl, testDb);
const testAppUrl = process.env.TEST_APP_DATABASE_URL ?? env.TEST_APP_DATABASE_URL ?? withDatabase(baseAppUrl, testDb);

async function resetSchema() {
  const client = new Client({ connectionString: testMigratorUrl });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
    await client.query('GRANT USAGE ON SCHEMA public TO app_rw, app_ro');
    console.log(`↺ أُعيد إنشاء مخطط قاعدة الاختبارات (${testDb})`);
  } finally {
    await client.end();
  }
}

function tryPrismaMigrate(childEnv) {
  try {
    run('npx', ['prisma', 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'], { env: childEnv });
    return true;
  } catch (err) {
    console.warn(`⚠ تعذر prisma migrate deploy (${String(err.message ?? err).split('\n')[0]}) — سأستخدم منفّذ SQL الأول.`);
    return false;
  }
}

async function main() {
  await resetSchema();
  const childEnv = { MIGRATOR_DATABASE_URL: testMigratorUrl, APP_DATABASE_URL: testAppUrl };
  if (!tryPrismaMigrate(childEnv)) {
    run('node', ['scripts/migrate-sql.mjs'], { env: childEnv });
  }
  runNode(path.join(repoRoot, 'packages', 'db', 'prisma', 'seed.ts'), { env: childEnv });
  console.log('✅ قاعدة الاختبارات جاهزة (migrate + seed)');
}

main().catch((err) => {
  console.error('❌ test-setup فشل:', err.message ?? err);
  process.exit(1);
});
