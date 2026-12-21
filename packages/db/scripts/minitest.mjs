// مشغّل اختبارات بديل خفيف (بدون vite/esbuild) — يُستخدم فقط عندما تُحجب عمليات child_process في البيئة.
// يوفّر subset من واجهة vitest: describe, it, beforeAll, afterAll, expect.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const suites = [];
let currentSuite = null;

export function describe(name, fn) {
  currentSuite = { name, tests: [], beforeAll: [], afterAll: [] };
  suites.push(currentSuite);
  fn();
  currentSuite = null;
}
export function it(name, fn) {
  currentSuite?.tests.push({ name, fn });
}
export function beforeAll(fn) {
  currentSuite?.beforeAll.push(fn);
}
export function afterAll(fn) {
  currentSuite?.afterAll.push(fn);
}

const matchers = (actual, negated = false) => {
  const check = (cond, msg) => {
    if (negated ? cond : !cond) throw new assert.AssertionError({ message: msg, actual });
  };
  const api = {
    toBe(expected) {
      check(Object.is(actual, expected), `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to be ${JSON.stringify(expected)}`);
      return api;
    },
    toEqual(expected) {
      let equal;
      try {
        assert.deepStrictEqual(actual, expected);
        equal = true;
      } catch {
        equal = false;
      }
      check(equal, `Expected ${JSON.stringify(actual)} ${negated ? 'not ' : ''}to equal ${JSON.stringify(expected)}`);
      return api;
    },
    toBeTruthy() {
      check(!!actual, `Expected ${JSON.stringify(actual)} to be truthy`);
      return api;
    },
    toBeDefined() {
      check(actual !== undefined, 'Expected value to be defined');
      return api;
    },
    toBeGreaterThan(n) {
      check(actual > n, `Expected ${actual} to be > ${n}`);
      return api;
    },
    toBeGreaterThanOrEqual(n) {
      check(actual >= n, `Expected ${actual} to be >= ${n}`);
      return api;
    },
    toHaveLength(n) {
      check(actual?.length === n, `Expected length ${actual?.length} to be ${n}`);
      return api;
    },
    toContain(part) {
      const ok = typeof actual === 'string' ? actual.includes(part) : Array.isArray(actual) && actual.includes(part);
      check(ok, `Expected to contain ${JSON.stringify(part)}`);
      return api;
    },
    toMatchObject(obj) {
      const ok = Object.entries(obj).every(([k, v]) => {
        const a = actual?.[k];
        return v && typeof v === 'object' ? JSON.stringify(a) === JSON.stringify(v) : a === v;
      });
      check(ok, `Expected object to match ${JSON.stringify(obj)}, got ${JSON.stringify(actual)}`);
      return api;
    },
  };
  return api;
};

export function expect(actual) {
  const api = matchers(actual, false);
  api.not = matchers(actual, true);
  api.rejects = {
    toMatchObject: async (obj) => {
      let err;
      try {
        await actual;
      } catch (e) {
        err = e;
      }
      if (!err) throw new Error('Expected promise to reject');
      for (const [k, v] of Object.entries(obj)) {
        if (err[k] !== v) throw new Error(`Expected rejection ${k}=${JSON.stringify(v)}, got ${JSON.stringify(err[k])} (${err.message})`);
      }
    },
    toBeDefined: async () => {
      let rejected = false;
      try {
        await actual;
      } catch {
        rejected = true;
      }
      if (!rejected) throw new Error('Expected promise to reject');
    },
  };
  return api;
}

async function runFiles(files) {
  let passed = 0;
  let failed = 0;
  for (const file of files) {
    suites.length = 0; // every file imports "vitest" alias → see below
    await import(pathToFileURL(file).href);
    console.log(`\n▶ ${file}`);
    for (const s of suites) {
      console.log(`  ${s.name}`);
      for (const fn of s.beforeAll) await fn();
      for (const t of s.tests) {
        try {
          await t.fn();
          passed++;
          console.log(`    ✅ ${t.name}`);
        } catch (err) {
          failed++;
          console.log(`    ❌ ${t.name}\n       ${err?.message ?? err}`);
        }
      }
      for (const fn of s.afterAll) await fn();
    }
  }
  console.log(`\nنتيجة: ${passed} ناجح، ${failed} فاشل`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const files = process.argv.slice(2).map((f) => path.resolve(process.cwd(), f));
runFiles(files).catch((err) => {
  console.error('فشل المشغّل:', err);
  process.exit(1);
});
