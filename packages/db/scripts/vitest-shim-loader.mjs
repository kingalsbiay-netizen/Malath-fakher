// شيم لودر: يحوّل استيراد 'vitest' إلى scripts/minitest.mjs ويحل المسارات النسبية بلا امتداد (.ts)
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const shimUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'minitest.mjs')).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vitest') return { url: shimUrl, shortCircuit: true };
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && (specifier.startsWith('./') || specifier.startsWith('../'))) {
      const base = context.parentURL ? path.dirname(fileURLToPath(context.parentURL)) : process.cwd();
      const candidate = path.resolve(base, specifier);
      for (const ext of ['.ts', '/index.ts']) {
        if (fs.existsSync(candidate + ext)) return { url: pathToFileURL(candidate + ext).href, shortCircuit: true };
      }
    }
    throw err;
  }
}
