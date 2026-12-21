// مشغّل اختبارات واجهة البرمجة:
//  - يحاول vitest (إن وُجدت حزمته وجرى تحميلها بلا EPERM)
//  - وإلا يستخدم مشغّل minitest المشترك في packages/db/scripts مع شيم vitest-loader
// التشغيل: node scripts/test-runner.mjs [ملفات...]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';


const here = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(here, '..');
const repoRoot = path.resolve(apiRoot, '..', '..');
const dbScripts = path.join(repoRoot, 'packages', 'db', 'scripts');

function envWithDefaults() {
  const env = { ...process.env };
  env.NODE_ENV = 'test';
  env.API_TEST_MODE = '1';
  env.NODE_NO_WARNINGS = '1';
  if (!env.TEST_APP_DATABASE_URL) {
    env.TEST_APP_DATABASE_URL =
      env.APP_DATABASE_URL && /_test\b/.test(env.APP_DATABASE_URL)
        ? env.APP_DATABASE_URL
        : 'postgresql://app_rw:change-me-app-rw@localhost:5432/malaz_fakher_test';
  }
  if (!env.TEST_MIGRATOR_DATABASE_URL) {
    env.TEST_MIGRATOR_DATABASE_URL =
      env.MIGRATOR_DATABASE_URL && /_test\b/.test(env.MIGRATOR_DATABASE_URL)
        ? env.MIGRATOR_DATABASE_URL
        : 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher_test';
  }
  env.APP_DATABASE_URL = env.TEST_APP_DATABASE_URL;
  env.MIGRATOR_DATABASE_URL = env.TEST_MIGRATOR_DATABASE_URL;
  return env;
}

function tryVitest(files, env) {
  const vitestMain = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
  if (!fs.existsSync(vitestMain)) return { ok: false, reason: 'not-installed' };
  // فحص الـ esbuild أولاً (فشل تهيئة esbuild = فشل تحميل الإعداد); إن فشل → التحويل لـ minitest
  try {
    const probe = spawnSync(process.execPath, ['-e', "require('esbuild').transformSync('1+1')"], { cwd: apiRoot, encoding: 'utf8', env });
    if (probe.status !== 0 || /EPERM/i.test(`${probe.stdout ?? ''}${probe.stderr ?? ''}`)) {
      return { ok: false, reason: 'esbuild-unavailable' };
    }
  } catch {
    return { ok: false, reason: 'esbuild-unavailable' };
  }
  const r = spawnSync(
    process.execPath,
    [
      vitestMain,
      'run',
      '--root',
      apiRoot,
      '--config',
      path.join(apiRoot, 'vitest.config.mts'),
      '--pool',
      'forks',
      ...files,
    ],
    { cwd: apiRoot, stdio: 'inherit', env },
  );
  if (r.error?.code === 'EPERM') return { ok: false, reason: 'EPERM' };
  return { ok: true, status: r.status ?? 1 };
}

function runMinitest(files, env) {
  const loader = pathToFileURL(path.join(dbScripts, 'vitest-shim-loader.mjs')).href;
  const minitest = path.join(dbScripts, 'minitest.mjs');
  const args = ['--no-warnings', '--experimental-loader', loader, minitest, ...files];
  const r = spawnSync(process.execPath, args, { cwd: apiRoot, stdio: 'inherit', env });
  if (r.error) {
    console.error(r.error.message);
    return 1;
  }
  return r.status === 0 ? 0 : 1;
}

const env = envWithDefaults();
const explicit = process.argv.slice(2);
const files = explicit.length
  ? explicit
  : fs
      .readdirSync(path.join(apiRoot, 'tests'))
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => path.join('tests', f));

const v = tryVitest(files, env);
if (v.ok) process.exit(v.status ?? 0);
console.warn(`⚠ vitest غير متاح (${v.reason}) — استخدام منفّذ التدفق (dist) أو minitest.`);
// عند عدم توفر vitest/esbuild (بيئة تحجب child_process) نستخدم منفّذ التدفق فوق dist المترجم:
// يبني tsc مرة واحدة ثم يشغّل التطبيق كاملاً مع جرّب حقيقية للـ HTTP + قاعدة الاختبارات.
if (!explicit.length) {
  process.exit(runFlow(env));
}
// ملفات محددة: جرّب minitest + شيم vitest (يتطلب TS)
process.exit(runMinitest(files, env));

function runFlow(env) {
  const flow = path.join(here, 'run-flow.mjs');
  const r = spawnSync(process.execPath, ['--no-warnings', flow], { cwd: apiRoot, stdio: 'inherit', env });
  if (r.error) {
    console.error(r.error.message);
    return 1;
  }
  return r.status === 0 ? 0 : 1;
}
