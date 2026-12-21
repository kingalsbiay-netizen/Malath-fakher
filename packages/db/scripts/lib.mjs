import { spawnSync } from 'node:child_process';
import { dbRoot } from './env.mjs';

/** تشغيل أمر مع وراثة المخرجات وإيقاف السلسلة عند الفشل */
export function run(cmd, args, opts = {}) {
  // ملاحظة: مع shell:true على Windows تُقتبس الوسائط تلقائياً؛ اتركها كما هي
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    cwd: opts.cwd ?? dbRoot,
    env: { ...process.env, ...(opts.env ?? {}) },
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`فشل الأمر (رمز ${result.status}): ${cmd} ${args.join(' ')}`);
  }
  return result;
}

/** تشغيل node مباشرةً (بدون shell) — يتفادى مشاكل المسارات ذات المسافات */
export function runNode(scriptPath, opts = {}) {
  const result = spawnSync(process.execPath, [scriptPath], {
    stdio: 'inherit',
    cwd: opts.cwd ?? dbRoot,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`فشل الأمر (رمز ${result.status}): ${scriptPath}`);
  }
  return result;
}

/** مثل runNode لكن مع تمرير وسائط إضافية للنص (بدون shell) */
export function runNodeArgs(scriptPath, args, opts = {}) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    stdio: 'inherit',
    cwd: opts.cwd ?? dbRoot,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`فشل الأمر (رمز ${result.status}): ${scriptPath} ${args.join(' ')}`);
  }
  return result;
}

/** انتظار جاهزية PostgreSQL (لـ Docker/embedded) */
export async function waitForPg(ClientCtor, url, { attempts = 45, delayMs = 1000 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const client = new ClientCtor({ connectionString: url, connectionTimeoutMillis: 2000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      await new Promise((r) => setTimeout(r, 1500)); // مهلة قصيرة لاستقرار بدء التشغيل
      return;
    } catch (err) {
      lastErr = err;
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`تعذر الاتصال بـ PostgreSQL: ${lastErr?.message ?? lastErr}`);
}
