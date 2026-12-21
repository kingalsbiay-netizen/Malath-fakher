// تشغيل/إيقاف PostgreSQL المحلي (المضمّن) عبر بويناري @embedded-postgres مع stdio: 'inherit'
// السبب: في بعض بيئات Windows تُرفض عمليات spawn التي تلتقط المخرجات (EPERM)، بينما stdio:'inherit' يعمل.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { env, repoRoot } from './env.mjs';

export const PG_PORT = Number(env.EMBEDDED_PG_PORT ?? 54329);
export const PG_DATA_DIR = path.join(repoRoot, '.pgdata');
const PG_SUPERUSER = 'postgres';
const PG_PASSWORD = env.POSTGRES_SUPERUSER_PASSWORD ?? 'postgres-dev';

const PLATFORM_PKG = { win32: 'windows-x64', linux: 'linux-x64', darwin: process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64' };
const PG_EXE = process.platform === 'win32' ? 'postgres.exe' : 'postgres';
const INITDB_EXE = process.platform === 'win32' ? 'initdb.exe' : 'initdb';

function findBinDir() {
  const dir = path.join(repoRoot, 'node_modules', '@embedded-postgres', PLATFORM_PKG[process.platform] ?? 'linux-x64', 'native', 'bin');
  if (!fs.existsSync(path.join(dir, PG_EXE))) {
    throw new Error('لم يُعثر على بويناري PostgreSQL المضمّن — ثبّت الحزم بـ npm install أو استخدم Docker (DB_MODE=docker)');
  }
  return dir;
}

function isClusterInitialized() {
  return fs.existsSync(path.join(PG_DATA_DIR, 'PG_VERSION'));
}

function waitForPort(port, timeoutMs = 60_000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.end();
        resolve();
      });
      socket.on('error', () => {
        if (Date.now() - start > timeoutMs) reject(new Error(`انتهت مهلة انتظار PostgreSQL على المنفذ ${port}`));
        else setTimeout(attempt, 400);
      });
    };
    attempt();
  });
}

/** تهيئة العنقود (initdb) بمخرجات موروثة */
function runInitdb(binDir) {
  fs.mkdirSync(PG_DATA_DIR, { recursive: true });
  const pwFile = path.join(repoRoot, '.pgdata-pw.tmp');
  fs.writeFileSync(pwFile, `${PG_PASSWORD}\n`);
  try {
    const r = spawnSync(
      path.join(binDir, INITDB_EXE),
      [`--pgdata=${PG_DATA_DIR}`, '--auth=scram-sha-256', `--username=${PG_SUPERUSER}`, `--pwfile=${pwFile}`, '--lc-messages=C', '--encoding=UTF8'],
      { stdio: 'inherit', env: { ...process.env, LC_MESSAGES: 'C' } },
    );
    if (r.status !== 0 && !isClusterInitialized()) throw new Error(`فشل initdb (رمز ${r.status})`);
  } finally {
    fs.rmSync(pwFile, { force: true });
  }
}

/** يشغّل postgres -D .pgdata -p <port> بمخرجات موروثة ويعيد handle فيه stop() */
export async function startPostgresProcess() {
  const binDir = findBinDir();
  if (!isClusterInitialized()) runInitdb(binDir);
  const child = spawn(path.join(binDir, PG_EXE), ['-D', PG_DATA_DIR, '-p', String(PG_PORT), '-k', PG_DATA_DIR], {
    stdio: 'inherit',
    env: { ...process.env },
  });
  child.on('error', (err) => {
    console.error('❌ تعذر تشغيل PostgreSQL المضمّن:', err.message);
  });
  await waitForPort(PG_PORT);
  // التحقق من جاهزية القاعدة (قد تكون في مرحلة استرجاع WAL)
  const { Client } = (await import('pg')).default;
  const superUrl = `postgresql://${PG_SUPERUSER}:${encodeURIComponent(PG_PASSWORD)}@127.0.0.1:${PG_PORT}/postgres`;
  for (let i = 0; i < 60; i++) {
    const c = new Client({ connectionString: superUrl, connectionTimeoutMillis: 1500 });
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      break;
    } catch {
      await c.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
      if (i === 59) throw new Error('PostgreSQL لم يصبح جاهزاً للاتصال');
    }
  }
  return {
    child,
    stop: async () => {
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill(process.platform === 'win32' ? undefined : 'SIGINT');
        } catch {
          /* ignore */
        }
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
            resolve(undefined);
          }, 5000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve(undefined);
          });
        });
      }
    },
  };
}
