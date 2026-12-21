// Rollback: ينفّذ down.sql للترحيلات المطبقة (الأحدث أولاً) ويحذف سجلها من _prisma_migrations
// الاستخدام: node scripts/rollback.mjs [عدد الخطوات=1]
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { env, dbRoot } from './env.mjs';

const { Client } = pg;
const steps = Number(process.argv[2] ?? 1);
const url = process.env.MIGRATOR_DATABASE_URL ?? env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';
const migrationsDir = path.join(dbRoot, 'prisma', 'migrations');

async function main() {
  if (!Number.isInteger(steps) || steps < 1) throw new Error('عدد الخطوات يجب أن يكون رقماً صحيحاً ≥ 1');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const exists = await client.query("SELECT to_regclass('public._prisma_migrations') AS t");
    if (!exists.rows[0]?.t) throw new Error('لا يوجد سجل ترحيلات (_prisma_migrations) في قاعدة البيانات الهدف');

    const applied = await client.query(
      `SELECT migration_name FROM _prisma_migrations
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
        ORDER BY finished_at DESC, migration_name DESC LIMIT $1`,
      [steps],
    );
    if (applied.rowCount === 0) {
      console.log('لا توجد ترحيلات مطبقة للرجوع عنها.');
      return;
    }
    for (const row of applied.rows) {
      const name = row.migration_name;
      const downFile = path.join(migrationsDir, name, 'down.sql');
      if (!fs.existsSync(downFile)) throw new Error(`ملف الرجوع غير موجود: ${downFile}`);
      const sql = fs.readFileSync(downFile, 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('DELETE FROM _prisma_migrations WHERE migration_name = $1', [name]);
        await client.query('COMMIT');
        console.log(`↩ تم الرجوع عن الترحيل: ${name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`فشل الرجوع عن ${name}: ${err.message}`);
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ rollback فشل:', err.message ?? err);
  process.exit(1);
});
