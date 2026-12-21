// فحص ملفات down.sql لكل الترحيلات (ترتيب الرجوع من الأحدث للأقدم):
// يطبّق كل الترحيلات ثم يرجع عنها واحداً واحداً بـ down.sql دون أخطاء، ثم يعيد تطبيقها.
// الاستخدام: MIGRATOR_DATABASE_URL=... node scripts/verify-down.mjs
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { env, dbRoot } from './env.mjs';

const { Client } = pg;
const url = process.env.MIGRATOR_DATABASE_URL ?? env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';
const migrationsDir = path.join(dbRoot, 'prisma', 'migrations');

async function main() {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const names = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(migrationsDir, d.name, 'migration.sql')))
      .map((d) => d.name)
      .sort();
    for (const name of names) {
      const down = path.join(migrationsDir, name, 'down.sql');
      if (!fs.existsSync(down)) throw new Error(`down.sql مفقود: ${name}`);
    }
    for (const name of [...names].reverse()) {
      const sql = fs.readFileSync(path.join(migrationsDir, name, 'down.sql'), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('DELETE FROM _prisma_migrations WHERE migration_name = $1', [name]);
        await client.query('COMMIT');
        console.log(`↩ ${name}: down.sql نجح`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`فشل down.sql للترحيل ${name}: ${err.message}`);
      }
    }
    // إعادة التطبيق للتأكد من دورية الترحيلات
    for (const name of names) {
      const sql = fs.readFileSync(path.join(migrationsDir, name, 'migration.sql'), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, started_at, applied_steps_count)
           VALUES (gen_random_uuid()::text, md5($1), now(), $2, now(), 1)`,
          [sql, name],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`فشل إعادة تطبيق ${name}: ${err.message}`);
      }
    }
    console.log(`✅ down.sql لكل الترحيلات (${names.length}) يعمل، وأُعيد تطبيقها بنجاح`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ verify-down فشل:', err.message ?? err);
  process.exit(1);
});
