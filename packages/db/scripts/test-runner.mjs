// اختيار مشغّل الاختبارات تلقائياً:
//  - vitest في البيئات العادية
//  - minitest + شيم 'vitest' إن كانت البيئة تحجب child_process (EPERM) أو فشل تحميل إعداد vite
import { spawnSync } from 'node:child_process';
import { dbRoot } from './env.mjs';

function runVitest() {
  const r = spawnSync('npx', ['vitest', 'run', '--config', 'vitest.config.ts'], {
    cwd: dbRoot,
    stdio: 'pipe',
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, CI: '1' },
  });
  if (r.error?.code === 'EPERM') return { ok: false, reason: 'EPERM' };
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  if (r.status === 0) {
    process.stdout.write(out);
    return { ok: true, status: 0 };
  }
  if (/EPERM|esbuild/i.test(out) && /failed to load config|Startup Error|ensureServiceIsRunning/i.test(out)) {
    return { ok: false, reason: 'vite-config-esbuild' };
  }
  process.stdout.write(out);
  return { ok: true, status: r.status ?? 1 };
}

const vitest = runVitest();
if (vitest.ok) process.exit(vitest.status ?? 0);

console.warn(`⚠ تعذر تشغيل vitest (${vitest.reason}) — التحويل إلى المشغّل الخفيف minitest.`);
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['rls', 'constraints', 'concurrency', 'invoices', 'numbering', 'views', 'phase3'].map((n) => `tests/${n}.test.ts`);
const r = spawnSync(
  process.execPath,
  ['--no-warnings', '--experimental-loader', './scripts/vitest-shim-loader.mjs', './scripts/minitest.mjs', ...files],
  { cwd: dbRoot, stdio: 'inherit', env: { ...process.env, NODE_NO_WARNINGS: '1' } },
);
if (r.error) {
  console.error(r.error.message);
  process.exit(1);
}
// minitest يضبط process.exitCode (0 نجاح / 1 فشل) — تحذير الـ loader لا يغيّر رمز الخروج
process.exit(r.status === 0 ? 0 : 1);
