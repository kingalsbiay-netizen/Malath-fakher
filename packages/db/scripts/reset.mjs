// إعادة تهيئة قاعدة البيانات: حذف المخطط العام بالكامل ← migrate ← seed
import pg from 'pg';
import { env } from './env.mjs';
import { run } from './lib.mjs';

const { Client } = pg;
const target = process.env.MIGRATOR_DATABASE_URL ?? env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';

async function main() {
  const client = new Client({ connectionString: target });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
    await client.query('GRANT USAGE ON SCHEMA public TO app_rw, app_ro');
    console.log('↺ أُعيد إنشاء المخطط public');
  } finally {
    await client.end();
  }
  run('node', ['scripts/migrate.mjs'], { env: { MIGRATOR_DATABASE_URL: target } });
  run('node', ['prisma/seed.ts'], { env: { MIGRATOR_DATABASE_URL: target } });
}

main().catch((err) => {
  console.error('❌ reset فشل:', err.message ?? err);
  process.exit(1);
});
