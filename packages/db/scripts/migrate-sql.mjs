// منفّذ الترحيلات SQL الأول (بدون Prisma engine): يطبّق migration.sql لكل ترحيل بالترتيب
// ويسجّلها في _prisma_migrations بنفس صيغة Prisma Migrate (بحيث يراها prisma migrate deploy لاحقاً).
// يُستخدم عندما يتعذر تشغيل Prisma Schema Engine (EPERM في بعض البيئات المقيّدة).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { dbRoot, env } from './env.mjs';

const { Client } = pg;
const url = process.env.MIGRATOR_DATABASE_URL ?? env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';
const migrationsDir = path.join(dbRoot, 'prisma', 'migrations');

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public._prisma_migrations (
      id                      VARCHAR(36) PRIMARY KEY NOT NULL,
      checksum                VARCHAR(64) NOT NULL,
      finished_at             TIMESTAMPTZ,
      migration_name          VARCHAR(255) NOT NULL,
      logs                    TEXT,
      rolled_back_at          TIMESTAMPTZ,
      started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
      applied_steps_count     INTEGER NOT NULL DEFAULT 0
    )`);
}

async function applyOne(client, name) {
  const dir = path.join(migrationsDir, name);
  const sql = fs.readFileSync(path.join(dir, 'migration.sql'), 'utf8');
  const checksum = sha256(sql);
  const existing = await client.query(
    `SELECT id, checksum, finished_at, rolled_back_at FROM public._prisma_migrations WHERE migration_name = $1`,
    [name],
  );
  if (existing.rowCount > 0) {
    const row = existing.rows[0];
    if (row.finished_at && !row.rolled_back_at) {
      console.log(`  = ${name} (مطبّق مسبقاً)`);
      return;
    }
    if (row.rolled_back_at) {
      await client.query(`DELETE FROM public._prisma_migrations WHERE migration_name = $1`, [name]);
    }
  }
  const id = crypto.randomUUID();
  const startedAt = new Date();
  console.log(`  ▶ ${name}`);
  await client.query('BEGIN');
  try {
    await client.query(sql);
    const finishedAt = new Date();
    await client.query(
      `INSERT INTO public._prisma_migrations (id, checksum, finished_at, migration_name, started_at, applied_steps_count)
       VALUES ($1, $2, $3, $4, $5, 1)`,
      [id, checksum, finishedAt, name, startedAt],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw new Error(`فشل الترحيل ${name}: ${err.message}`);
  }
}

async function main() {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await ensureMigrationsTable(client);
    const dirs = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(migrationsDir, d.name, 'migration.sql')))
      .map((d) => d.name)
      .sort();
    for (const name of dirs) await applyOne(client, name);
    console.log(`✅ نُفّذت الترحيلات (${dirs.length}) بنجاح`);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ migrate-sql فشل:', err.message ?? err);
  process.exit(1);
});
