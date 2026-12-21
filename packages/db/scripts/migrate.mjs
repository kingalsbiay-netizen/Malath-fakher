// تنفيذ الترحيلات: Prisma Migrate (prisma migrate deploy) ثم منفّذ SQL الأول تلقائياً
// إذا تعذر تشغيل Prisma Schema Engine (مثلاً EPERM في بيئة مقيّدة) — نفس الملفات ونفس جدول _prisma_migrations.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { env, dbRoot } from './env.mjs';
import { runNode } from './lib.mjs';

const target = process.env.MIGRATOR_DATABASE_URL ?? env.MIGRATOR_DATABASE_URL ?? 'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';
const masked = target.replace(/:\/\/[^@]+@/, '://***@');
console.log(`▶ migrate deploy → ${masked}`);

const r = spawnSync('npx', ['prisma', 'migrate', 'deploy', '--schema', 'prisma/schema.prisma'], {
  cwd: dbRoot,
  encoding: 'utf8',
  shell: true,
  env: { ...process.env, MIGRATOR_DATABASE_URL: target },
});
const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
if (r.status === 0) {
  const lines = out.trim().split(/\r?\n/).filter((l) => /migration|applied|No pending/i.test(l));
  if (lines.length) console.log(lines.join('\n'));
} else {
  // أي فشل من Prisma (بما فيه error:{code:'EPERM'} أو رمز خروج غير صفري) → منفّذ SQL الأول
  const hint = (out.match(/EPERM|Schema engine exited|P1001|Can't reach database/i) ?? [out.slice(0, 160).replace(/\s+/g, ' ')])[0];
  console.warn(`⚠ تعذر prisma migrate deploy (${hint}) — التنفيذ عبر منفّذ SQL الأول (migrate-sql).`);
  runNode(path.join(dbRoot, 'scripts', 'migrate-sql.mjs'), { env: { MIGRATOR_DATABASE_URL: target } });
}
