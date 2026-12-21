// PostgreSQL مضمّن (بدون Docker) — يستخدم بويناري @embedded-postgres الرسمي عبر pg-process.mjs
// الاستخدام:
//   node scripts/embedded-pg.mjs start   → يشغّل العنقود في المقدمة (أوقفه بـ Ctrl+C)
//   node scripts/embedded-pg.mjs stop    → إيقاف العنقود (pg_ctl stop)
// يُستورد أيضاً من bootstrap.mjs عبر startEmbedded()
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { env, repoRoot } from './env.mjs';
import { startPostgresProcess } from './pg-process.mjs';

const PORT = Number(env.EMBEDDED_PG_PORT ?? 54329);
const SUPERUSER = 'postgres';
const SUPERPASSWORD = env.POSTGRES_SUPERUSER_PASSWORD ?? 'postgres-dev';
const DATA_DIR = path.join(repoRoot, '.pgdata');

/** يبدأ PostgreSQL المضمّن ويعيد كائن الحالة (له stop()) */
export async function startEmbedded() {
  const proc = await startPostgresProcess();
  console.log(`   PostgreSQL المضمّن يعمل على localhost:${PORT}`);
  return proc;
}

export const embeddedUrls = () => {
  const mk = (user, pw, db) => `postgresql://${user}:${encodeURIComponent(pw)}@localhost:${PORT}/${db}`;
  return {
    superUrl: mk(SUPERUSER, SUPERPASSWORD, 'postgres'),
    MIGRATOR_DATABASE_URL: mk('migrator', env.POSTGRES_PASSWORD ?? 'change-me-migrator', env.POSTGRES_DB ?? 'malaz_fakher'),
    APP_DATABASE_URL: mk('app_rw', env.APP_RW_PASSWORD ?? 'change-me-app-rw', env.POSTGRES_DB ?? 'malaz_fakher'),
    APP_RO_DATABASE_URL: mk('app_ro', env.APP_RO_PASSWORD ?? 'change-me-app-ro', env.POSTGRES_DB ?? 'malaz_fakher'),
    TEST_MIGRATOR_DATABASE_URL: mk('migrator', env.POSTGRES_PASSWORD ?? 'change-me-migrator', env.POSTGRES_TEST_DB ?? 'malaz_fakher_test'),
    TEST_APP_DATABASE_URL: mk('app_rw', env.APP_RW_PASSWORD ?? 'change-me-app-rw', env.POSTGRES_TEST_DB ?? 'malaz_fakher_test'),
  };
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cmd = process.argv[2] ?? 'start';
  if (cmd === 'start') {
    const pg = await startEmbedded();
    console.log('   اضغط Ctrl+C للإيقاف.');
    const shutdown = async () => {
      try {
        await pg.stop();
      } catch {
        /* ignore */
      }
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    setInterval(() => {}, 1 << 30);
  } else if (cmd === 'stop') {
    try {
      const rel = { win32: 'windows-x64', linux: 'linux-x64', darwin: process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64' }[process.platform] ?? 'linux-x64';
      const binDir = path.join(repoRoot, 'node_modules', '@embedded-postgres', rel, 'native', 'bin');
      const exe = path.join(binDir, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl');
      const r = spawn(exe, ['-D', DATA_DIR, '-m', 'fast', 'stop'], { stdio: 'inherit' });
      r.on('exit', (code) => process.exit(code ?? 0));
    } catch (err) {
      console.error('تعذر الإيقاف (قد لا يكون مشغّلاً):', err.message ?? err);
      process.exitCode = 1;
    }
  } else {
    console.log('الاستخدام: node scripts/embedded-pg.mjs [start|stop]');
  }
}
