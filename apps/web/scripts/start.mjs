// تشغيل الواجهة على المنفذ المحدد في متغير البيئة PORT (كما يفرض Render)، أو 3000 افتراضياً — يعمل على Windows وLinux
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = process.env.PORT || 3000;
// نقطة دخول next (تُحل من حزمة next مباشرة — تعمل بدون shell على كل المنصات)
const requireFromWeb = createRequire(path.join(here, '..', 'package.json'));
const nextBin = requireFromWeb.resolve('next/dist/bin/next');

const child = spawn(process.execPath, [nextBin, 'start', '-p', String(port), '-H', '0.0.0.0'], {
  stdio: 'inherit',
  cwd: path.join(here, '..'),
});
child.on('exit', (code) => process.exit(code ?? 0));