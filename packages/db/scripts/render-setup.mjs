// إعداد قاعدة البيانات للنشر السحابي (Render Blueprint أو Vercel + Supabase)
// يُنفَّذ تلقائياً عبر preDeployCommand على Render، أو يدوياً من جهازك عبر: npm run db:setup
// يستخدم رابط اتصال واحد (DATABASE_URL) ثم:
//   1) ينشئ أدوار app_rw / app_ro (إن لم توجد) بكلمات مرور من متغيرات البيئة
//   2) يطبّق كل الترحيلات SQL بالترتيب (idempotent)
//   3) يزرع البيانات التجريبية مرة واحدة فقط (يتخطاها إذا كانت البيانات موجودة)
//   4) يكتب ملف .env بجوار جذر المستودع ليقرأه الخادم (APP_DATABASE_URL / MIGRATOR_DATABASE_URL)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { fileURLToPath } from 'node:url';

const { Client } = pg;
const here = path.dirname(fileURLToPath(import.meta.url));
const dbRoot = path.resolve(here, '..');
const repoRoot = path.resolve(dbRoot, '..', '..');

const adminUrl =
  process.env.DATABASE_URL ??
  process.env.POSTGRES_SUPERUSER_URL ??
  process.env.MIGRATOR_DATABASE_URL;
if (!adminUrl) {
  console.error('❌ render-setup: لم يُوجد DATABASE_URL — أوقف النشر وتأكد من ربط قاعدة البيانات.');
  process.exit(1);
}

const APP_RW_PASSWORD = process.env.APP_RW_PASSWORD ?? 'malaz-app-rw-change-me';
const APP_RO_PASSWORD = process.env.APP_RO_PASSWORD ?? 'malaz-app-ro-change-me';

const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;
const lit = (value) => `'${String(value).replace(/'/g, "''")}'`;

function replaceCredentials(url, user, password) {
  const u = new URL(url);
  const adminUser = decodeURIComponent(u.username);
  const projectSuffix = adminUser.includes('.') ? adminUser.slice(adminUser.indexOf('.')) : '';
  u.username = `${user}${projectSuffix}`;
  u.password = password;
  return u.toString();
}

async function ensureRole(admin, name, password) {
  const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
  if (exists.rowCount > 0) {
    // تحديث كلمة المرور إذا مُررت صراحة (مفيد عند إعادة النشر بكلمة جديدة)
    if (password) {
      await admin.query(`ALTER ROLE ${q(name)} WITH LOGIN PASSWORD ${lit(password)}`);
      console.log(`  = الدور ${name} موجود — حُدّثت كلمة المرور`);
    } else {
      console.log(`  = الدور ${name} موجود مسبقاً`);
    }
    return;
  }
  await admin.query(
    `CREATE ROLE ${q(name)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD ${lit(password)}`,
  );
  console.log(`  ✅ أُنشئ الدور ${name}`);
}

async function main() {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  console.log('▶ render-setup: تهيئة الأدوار…');
  try {
    await ensureRole(admin, 'app_rw', APP_RW_PASSWORD);
    await ensureRole(admin, 'app_ro', APP_RO_PASSWORD);
    // صلاحيات المخطط (الترحيلات مانحة الصلاحيات التفصيلية لاحقاً)
    await admin.query('GRANT USAGE ON SCHEMA public TO app_rw, app_ro').catch(() => {});
    // توافق Supabase: الإضافات (pgcrypto, citext, pg_trgm, btree_gist...) تُثبَّت غالباً في مخطط extensions،
    // فأضفه إلى search_path لأدوار التطبيق حتى تعمل الدوال الافتراضية مثل uuid_generate_v7() وقت التشغيل.
    const hasExtensionsSchema = await admin.query(
      `SELECT 1 FROM pg_namespace WHERE nspname = 'extensions'`,
    );
    if (hasExtensionsSchema.rowCount && hasExtensionsSchema.rowCount > 0) {
      await admin.query('GRANT USAGE ON SCHEMA extensions TO app_rw, app_ro').catch(() => {});
      await admin.query(`ALTER ROLE app_rw SET search_path = "$user", public, extensions`);
      await admin.query(`ALTER ROLE app_ro SET search_path = "$user", public, extensions`);
      console.log('  ✅ أُضيف مخطط extensions إلى search_path لأدوار التطبيق');
    }
  } finally {
    await admin.end();
  }

  console.log('▶ render-setup: تطبيق الترحيلات…');
  const mig = spawnSync('node', ['scripts/migrate-sql.mjs'], {
    cwd: dbRoot,
    stdio: 'inherit',
    env: { ...process.env, MIGRATOR_DATABASE_URL: adminUrl },
  });
  if (mig.status !== 0) process.exit(mig.status ?? 1);

  console.log('▶ render-setup: فحص البيانات التجريبية…');
  const probe = new Client({ connectionString: adminUrl });
  await probe.connect();
  let seeded = false;
  try {
    const has = await probe.query(`SELECT to_regclass('public.tenants') AS t`).catch(() => ({ rows: [{ t: null }] }));
    if (has.rows[0]?.t) {
      const count = await probe.query('SELECT count(*)::int AS n FROM tenants').catch(() => ({ rows: [{ n: 0 }] }));
      if ((count.rows[0]?.n ?? 0) === 0) {
        console.log('▶ render-setup: زرع البيانات التجريبية…');
        const seed = spawnSync('node', ['prisma/seed.ts'], {
          cwd: dbRoot,
          stdio: 'inherit',
          env: { ...process.env, MIGRATOR_DATABASE_URL: adminUrl },
        });
        if (seed.status !== 0) process.exit(seed.status ?? 1);
        seeded = true;
      } else {
        console.log('  = البيانات موجودة مسبقاً — تخطي الزرع.');
      }
    }
  } finally {
    await probe.end();
  }

  // كتابة .env ليقرأه الخادم عند الإقلاع
  const appUrl = replaceCredentials(adminUrl, 'app_rw', APP_RW_PASSWORD);
  const envLines = [
    `APP_DATABASE_URL=${appUrl}`,
    `MIGRATOR_DATABASE_URL=${adminUrl}`,
    `FIELD_ENCRYPTION_KEY=${process.env.FIELD_ENCRYPTION_KEY ?? ''}`,
    `BLIND_INDEX_KEY=${process.env.BLIND_INDEX_KEY ?? ''}`,
  ].filter((l) => !l.endsWith('='));
  const envPath = path.join(repoRoot, '.env');
  if (!fs.existsSync(envPath)) {
    fs.writeFileSync(envPath, envLines.join('\n') + '\n', 'utf8');
    console.log('  ✅ كُتب .env بمفاتيح الاتصال');
  } else {
    console.log('  = ملف .env موجود مسبقاً — لم يُستبدل');
  }
  console.log(seeded ? '✅ render-setup اكتمل (مع الزرع)' : '✅ render-setup اكتمل');
}

main().catch((err) => {
  console.error('❌ render-setup فشل:', err.message ?? err);
  process.exit(1);
});