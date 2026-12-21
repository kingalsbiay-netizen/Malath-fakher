// أمر القبول الواحد: npm run db:bootstrap
// يكتشف البيئة (Docker إن وُجد وإلا PostgreSQL المضمّن) ثم:
//   تهيئة الأدوار/القواعد → migrate → seed → إعادة تهيئة قاعدة الاختبارات (migrate + seed) → الاختبارات
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { env, repoRoot } from './env.mjs';
import { run, runNode, runNodeArgs, waitForPg } from './lib.mjs';

const { Client } = pg;
const dbRoot = path.join(repoRoot, 'packages', 'db');
const mode = env.DB_MODE ?? 'auto'; // auto | docker | embedded

function dockerAvailable() {
  const r = spawnSync('docker', ['info'], { stdio: 'ignore', shell: process.platform === 'win32' });
  return r.status === 0;
}

async function tryPrismaMigrate(childEnv) {
  // نلتقط المخرجات ونطبعها بأنفسنا (تشغيل Schema Engine يتطلب التقاط المخرجات أصلاً)
  const r = spawnSync('npx', ['prisma', 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'], {
    cwd: dbRoot,
    encoding: 'utf8',
    shell: true,
    env: { ...process.env, ...childEnv },
  });
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  if (r.status === 0) {
    const lines = out.trim().split(/\r?\n/).filter((l) => /migration|applied|No pending/i.test(l));
    if (lines.length) console.log(lines.join('\n'));
    return true;
  }
  // أي فشل من Prisma (EPERM/تحقق الاتصال/رمز خروج) → اترك المنفّذ البديل يتولى المهمة
  const hint = (out.match(/EPERM|Schema engine exited|P1001|Can't reach database/i) ?? [out.slice(0, 160).replace(/\s+/g, ' ')])[0];
  console.warn(`⚠ تعذر prisma migrate deploy (${hint}) — سأستخدم منفّذ SQL الأول (migrate-sql).`);
  return false;
}

async function main() {
  let useDocker = false;
  if (mode === 'docker') useDocker = true;
  else if (mode === 'embedded') useDocker = false;
  else useDocker = dockerAvailable();

  let embedded = null;
  let childEnv = {};

  if (useDocker) {
    console.log('▶ الوضع: Docker Compose');
    run('docker', ['compose', 'up', '-d', 'postgres'], { cwd: repoRoot });
    const host = env.POSTGRES_HOST ?? 'localhost';
    const port = env.POSTGRES_PORT ?? '5432';
    const superPw = env.POSTGRES_SUPERUSER_PASSWORD ?? 'postgres-dev';
    const superUrl = env.POSTGRES_SUPERUSER_URL ?? `postgresql://postgres:${encodeURIComponent(superPw)}@${host}:${port}/postgres`;
    await waitForPg(Client, superUrl);
    childEnv = { POSTGRES_SUPERUSER_URL: superUrl };
  } else {
    console.log('▶ الوضع: PostgreSQL المضمّن (بدون Docker)');
    const mod = await import('./embedded-pg.mjs');
    embedded = await mod.startEmbedded();
    const { superUrl, ...rest } = mod.embeddedUrls();
    childEnv = { POSTGRES_SUPERUSER_URL: superUrl, ...rest };
  }

  try {
    console.log('▶ 1/5 تهيئة الأدوار والقواعد');
    await waitForPg(Client, childEnv.POSTGRES_SUPERUSER_URL);
    run('node', ['scripts/init-roles.mjs'], { env: childEnv });

    console.log('▶ 2/5 ترحيل قاعدة التطوير');
    const devUrls = {
      MIGRATOR_DATABASE_URL: childEnv.MIGRATOR_DATABASE_URL ?? env.MIGRATOR_DATABASE_URL,
      APP_DATABASE_URL: childEnv.APP_DATABASE_URL ?? env.APP_DATABASE_URL,
    };
    if (!(await tryPrismaMigrate(devUrls))) {
      run('node', ['scripts/migrate-sql.mjs'], { env: devUrls });
    }

    console.log('▶ 3/5 تعبئة البيانات التجريبية');
    runNode(path.join(dbRoot, 'prisma', 'seed.ts'), { env: devUrls });

    console.log('▶ 4/5 تهيئة قاعدة الاختبارات');
    runNode(path.join(dbRoot, 'scripts', 'test-setup.mjs'), { env: childEnv });

    console.log('▶ 5/5 تشغيل اختبارات قاعدة البيانات');
    runNode(path.join(dbRoot, 'scripts', 'test-runner.mjs'), { env: childEnv });

    // اختبارات الـ API (وحدة + تكامل) إن كانت الحزم مثبّتة
    const apiTests = path.join(repoRoot, 'apps', 'api', 'scripts', 'test-runner.mjs');
    if (fs.existsSync(apiTests)) {
      console.log('▶ 6/6 تشغيل اختبارات واجهة البرمجة (API)');
      // نمرّر متغيرات TEST_* صراحةً لأن runner الـ API يزيل $-strings عند الحاجة
      runNodeArgs(apiTests, [], {
        env: {
          ...childEnv,
          API_TEST_MODE: '1',
          // في matched embedded URLs نستخدم قاعدة الاختبارات من نفس العنقود
          TEST_APP_DATABASE_URL: childEnv.APP_DATABASE_URL
            ? childEnv.APP_DATABASE_URL.replace(/\/[^/]+$/, `/${env.POSTGRES_TEST_DB ?? 'malaz_fakher_test'}`)
            : undefined,
          TEST_MIGRATOR_DATABASE_URL: childEnv.MIGRATOR_DATABASE_URL
            ? childEnv.MIGRATOR_DATABASE_URL.replace(/\/[^/]+$/, `/${env.POSTGRES_TEST_DB ?? 'malaz_fakher_test'}`)
            : undefined,
        },
      });
    }

    console.log('\n✅ اكتمل bootstrap: القاعدة أُنشئت، البيانات التجريبية جاهزة، وكل الاختبارات ناجحة.');
  } finally {
    if (embedded) {
      try {
        await embedded.stop();
      } catch {
        /* ignore */
      }
    }
  }
}

main().catch((err) => {
  console.error('\n❌ bootstrap فشل:', err.message ?? err);
  process.exitCode = 1;
});
