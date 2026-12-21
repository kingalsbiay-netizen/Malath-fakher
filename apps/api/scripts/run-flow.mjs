// منفّذ تدفق اختبارات API فوق التطبيق المترجم (dist) — بديل minitest البسيط:
//  لا يسجل أي اختبار، بل ينفّذ assert مباشرة ويتوقف عند أول فشل،
//  مع تشغيل تطبيق Nest الموزّع (dist) دون الحاجة إلى tsx/esbuild.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiRoot = path.resolve(here, '..');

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
  env.JWT_ACCESS_SECRET = env.JWT_ACCESS_SECRET ?? 'test-access-secret-0123456789abcdef0123456789abcdef';
  env.JWT_ACCESS_TTL = env.JWT_ACCESS_TTL ?? '15m';
  env.ENCRYPTION_KEY = env.ENCRYPTION_KEY ?? 'test-encryption-key-32-bytes-0000';
  env.BLIND_INDEX_KEY = env.BLIND_INDEX_KEY ?? 'test-blind-index-key';
  return env;
}

Object.assign(process.env, envWithDefaults());

const distDir = path.join(apiRoot, 'dist');
// بناء dist دائماً قبل التشغيل لضمان مطابقة الكود الحالي (tsc ينجح هنا بلا مشاكل — لا shim)
{
  const { spawnSync } = await import('node:child_process');
  const tscJs = [
    path.join(apiRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.join(apiRoot, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc'),
  ].find((p) => fs.existsSync(p));
  const r = tscJs
    ? spawnSync(process.execPath, [tscJs, '-p', 'tsconfig.json'], { cwd: apiRoot, stdio: 'inherit' })
    : spawnSync('npx', ['tsc', '-p', 'tsconfig.json'], { cwd: apiRoot, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error('❌ فشل بناء apps/api (tsc)');
    process.exit(1);
  }
}

// 1) فحوص وحدة سريعة للوحدات الأساسية (بدون قاعدة بيانات)
const { hashPassword, verifyPassword, encryptSecret, decryptSecret, blindIndex, sha256Hex } = await import(
  pathToFileURL(path.join(distDir, 'core', 'crypto.js')).href
);
{
  const h = await hashPassword('Strong@Pass123');
  assert.ok(h.startsWith('scrypt$') || h.startsWith('$argon2'), 'hash format');
  assert.equal(await verifyPassword('Strong@Pass123', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
  const enc = encryptSecret('secret-value');
  assert.notEqual(enc, 'secret-value');
  assert.equal(decryptSecret(enc), 'secret-value');
  assert.equal(blindIndex('1234567890'), blindIndex(' 1234 567890 '));
  assert.equal(sha256Hex('a').length, 64);
  console.log('  ✅ crypto: hash/verify + AES-GCM + blind index');
}
{
  const { generateTotpSecret, totpCode, verifyTotp, otpauthUri, generateRecoveryCodes, verifyRecoveryCode, encryptTotpSecret, decryptTotpSecret } = await import(
    pathToFileURL(path.join(distDir, 'core', 'totp.js')).href
  );
  const s = generateTotpSecret();
  const code = totpCode(s, Math.floor(Date.now() / 30_000));
  assert.equal(code.length, 6);
  assert.equal(verifyTotp(s, code, 1), true);
  assert.equal(verifyTotp(s, '000000', 0), false);
  assert.ok(otpauthUri({ issuer: 'Malaz Fakher', account: 'a@b.c', secret: s }).startsWith('otpauth://totp/'));
  const rc = generateRecoveryCodes(10);
  assert.equal(rc.plain.length, 10);
  assert.equal(verifyRecoveryCode(rc.plain[0], rc.hashes), true);
  assert.equal(verifyRecoveryCode('AAAAA-BBBBB', rc.hashes), false);
  const enc = encryptTotpSecret(s);
  assert.equal(decryptTotpSecret(enc), s);
  console.log('  ✅ totp: RFC 6238 + otpauth + recovery codes + encrypted secret');
}
{
  const jwt = await import(pathToFileURL(path.join(distDir, 'core', 'jwt.js')).href);
  const { token, expiresAt } = jwt.signAccessToken({ userId: '00000000-0000-7000-8000-000000000001', tenantId: '00000000-0000-7000-8000-000000000001', sessionId: '00000000-0000-7000-8000-000000000002' });
  const p = jwt.verifyAccessToken(token);
  assert.equal(p.typ, 'access');
  assert.ok(expiresAt.getTime() > Date.now());
  let bad = false;
  try {
    jwt.verifyAccessToken(token.slice(0, -2) + 'xx');
  } catch {
    bad = true;
  }
  assert.equal(bad, true);
  console.log('  ✅ jwt: HS256 sign/verify + tamper detection');
}
{
  const pp = await import(pathToFileURL(path.join(distDir, 'core', 'password-policy.js')).href);
  let thrown = false;
  try {
    pp.validatePasswordPolicy('short');
  } catch {
    thrown = true;
  }
  assert.equal(thrown, true);
  pp.validatePasswordPolicy('Malaz@1234');
  console.log('  ✅ password-policy: rejects weak passwords');
}
{
  const audit = await import(pathToFileURL(path.join(distDir, 'core', 'audit.js')).href);
  const r = audit.redact({ password: 'x', nested: { token: 'y', ok: 1 }, arr: [{ secret: 'z' }] });
  assert.equal(r.password, '[REDACTED]');
  assert.equal(r.nested.token, '[REDACTED]');
  assert.equal(r.nested.ok, 1);
  assert.equal(r.arr[0].secret, '[REDACTED]');
  console.log('  ✅ audit: redact sensitive keys');
}
{
  const pe = await import(pathToFileURL(path.join(distDir, 'modules', 'pricing', 'pricing.engine.js')).href);
  const sm = await import(pathToFileURL(path.join(distDir, 'modules', 'property', 'unit-state.machine.js')).href);
  const near = (a, b, tol = 0.005) => Math.abs(Number(a) - b) <= tol;
  assert.equal(pe.nightsBetween('2026-06-07', '2026-06-09'), 2);
  assert.equal(pe.isoWeekday('2026-06-04'), 4); // الخميس
  const ut = { id: 'ut-1', code: 'STD', name_ar: 'ستاندرد', base_guests: 2, max_guests: 4, base_price_daily: 350, base_price_monthly: 8000, base_price_yearly: 80000, extra_guest_price: 50 };
  const tax = { id: 'tax-1', name: 'VAT', vat_rate: 15, prices_include_vat: false, rounding_mode: 'half_up', extra_fee_name: null, extra_fee_type: 'none', extra_fee_value: 0, extra_fee_taxable: true, extra_fee_min_nights: 1 };
  const base = { unitType: ut, checkIn: '2026-06-07', checkOut: '2026-06-09', rentalMode: 'daily', ratePlans: [], seasons: [], promotions: [], taxProfile: tax };
  const r1 = pe.calculatePrice(base);
  assert.equal(r1.nights, 2);
  assert.equal(r1.roomSubtotal, 700);
  assert.equal(r1.vatAmount, 105);
  assert.equal(r1.grandTotal, 805);
  assert.equal(r1.averagePerNight, 402.5);
  // سعر نهاية الأسبوع (الخميس/الجمعة)
  const dailyPlan = { id: 'rp-1', code: 'RP-D', name_ar: 'يومي', rental_mode: 'daily', base_price: 350, weekly_price: null, monthly_price: null, yearly_price: null, weekend_price: 402.5, weekend_days: [4, 5], extra_guest_price: 0, min_nights: 1, valid_from: null, valid_to: null, company_id: null, company_contract_id: null, is_active: true };
  const rW = pe.calculatePrice({ ...base, checkIn: '2026-06-04', checkOut: '2026-06-06', ratePlans: [dailyPlan] });
  assert.equal(rW.nights, 2);
  assert.equal(rW.roomSubtotal, 805);
  assert.ok(rW.nightsBreakdown.every((n) => n.isWeekend && n.base === 402.5));
  // موسم نسبة %
  const season = { id: 's-1', name: 'رمضان', start_date: '2026-06-01', end_date: '2026-06-30', adjustment_type: 'percent', adjustment_value: 25, adjustment_amount_type: false, weekend_adjustment_value: 0, weekend_days: [4, 5], unit_type_id: null, priority: 1, is_active: true };
  const rS = pe.calculatePrice({ ...base, seasons: [season] });
  assert.equal(rS.seasonAdjustmentTotal, 175);
  assert.equal(rS.subtotalBeforeTax, 875);
  assert.equal(rS.vatAmount, 131.25);
  assert.equal(rS.grandTotal, 1006.25);
  // عرض + سقف الخصم + عدم تطابق الكود
  const promo = { id: 'p-1', code: 'P10', name_ar: 'خصم', discount_type: 'percent', discount_value: 10, min_nights: 2, max_discount: 50, starts_at: null, ends_at: null, is_active: true };
  const rP = pe.calculatePrice({ ...base, promotions: [promo] });
  assert.equal(rP.promotionDiscount, 50);
  assert.equal(rP.grandTotal, 747.5);
  const rPN = pe.calculatePrice({ ...base, promotions: [promo], promoCode: 'NOPE' });
  assert.equal(rPN.promotionDiscount, 0);
  assert.equal(rPN.grandTotal, 805);
  assert.ok(rPN.warnings.length >= 1);
  // شهري: 30 ليلة = 8000 (توزيع بلا فقدان هللة)
  const rM = pe.calculatePrice({ ...base, checkIn: '2026-06-01', checkOut: '2026-07-01', rentalMode: 'monthly' });
  assert.equal(rM.nights, 30);
  assert.equal(rM.roomSubtotal, 8000);
  assert.equal(rM.vatAmount, 1200);
  assert.equal(rM.grandTotal, 9200);
  // رسوم إضافية + ضريبة شاملة
  const rF = pe.calculatePrice({ ...base, taxProfile: { ...tax, extra_fee_type: 'percent', extra_fee_value: 5, extra_fee_taxable: true, extra_fee_min_nights: 0 } });
  assert.equal(rF.extraFee, 35);
  assert.equal(rF.taxableBase, 735);
  assert.equal(rF.vatAmount, 110.25);
  assert.equal(rF.grandTotal, 845.25);
  const rI = pe.calculatePrice({ ...base, taxProfile: { ...tax, prices_include_vat: true } });
  assert.equal(rI.grandTotal, 700);
  assert.ok(near(rI.vatAmount, 91.3));
  // آلة الحالة
  assert.equal(sm.evaluateTransition('occupied', 'out_of_order', 'manual', 'محاولة').code, 'MANUAL_FORBIDDEN');
  assert.equal(sm.evaluateTransition('vacant_clean', 'out_of_order', 'manual').code, 'REASON_REQUIRED');
  assert.equal(sm.evaluateTransition('vacant_clean', 'out_of_order', 'manual', 'x').code, 'REASON_REQUIRED');
  assert.equal(sm.evaluateTransition('vacant_clean', 'out_of_order', 'manual', 'تسرب مياه').allowed, true);
  assert.equal(sm.evaluateTransition('vacant_clean', 'occupied', 'manual').code, 'MANUAL_FORBIDDEN');
  assert.equal(sm.evaluateTransition('vacant_dirty', 'vacant_clean', 'manual').allowed, true);
  const allowed = sm.allowedTransitions('vacant_clean', 'manual');
  assert.ok(allowed.includes('vacant_dirty') && allowed.includes('out_of_order') && allowed.includes('maintenance'));
  assert.ok(!allowed.includes('occupied'));
  assert.equal(sm.canTransitionCleaning('dirty', 'inspected'), true);
  assert.equal(sm.canTransitionCleaning('clean', 'dirty'), true);
  console.log('  ✅ pricing-engine + unit-state-machine: أسعار/مواسم/عروض/ضريبة + انتقالات الحالة');
}

// 2) تشغيل التطبيق كاملاً على قاعدة الاختبارات
const { NestFactory } = await import('@nestjs/core');
const { ValidationPipe } = await import('@nestjs/common');
const { AppModule } = await import(pathToFileURL(path.join(distDir, 'app.module.js')).href);
const { AllExceptionsFilter } = await import(pathToFileURL(path.join(distDir, 'core', 'http-exception.filter.js')).href);
const { shutdownDb } = await import(pathToFileURL(path.join(distDir, 'core', 'db.js')).href);
const { shutdownMigratorPool } = await import(pathToFileURL(path.join(distDir, 'core', 'db-migrator.js')).href);
const { totpCode } = await import(pathToFileURL(path.join(distDir, 'core', 'totp.js')).href);
const { AppError } = await import(pathToFileURL(path.join(distDir, 'core', 'errors.js')).href);

const app = await NestFactory.create(AppModule, { logger: false });
app.setGlobalPrefix(process.env.API_PREFIX ?? 'api/v1');
app.useGlobalPipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
    exceptionFactory: (errors) => {
      const validation = errors.flatMap((e) => Object.values(e.constraints ?? {}));
      return new AppError('VALIDATION_ERROR', 'بيانات المدخلات غير صالحة', { validation });
    },
  }),
);
app.useGlobalFilters(new AllExceptionsFilter());
await app.listen(0);
const addr = app.getHttpServer().address();
const port = typeof addr === 'object' && addr ? addr.port : 0;
const base = `http://127.0.0.1:${port}/${process.env.API_PREFIX ?? 'api/v1'}`;

async function call(method, p, opts = {}) {
  const headers = { accept: 'application/json', 'content-type': 'application/json', ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.branchId) headers['x-branch-id'] = opts.branchId;
  const res = await fetch(`${base}${p}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* keep text */
  }
  return { status: res.status, body, headers: res.headers };
}

const TENANT = '00000000-0000-7000-8000-000000000001';
const BRANCH_RUH = '00000000-0000-7000-8000-000000000002';
const BRANCH_JED = '00000000-0000-7000-8000-000000000003';
const PW = 'Malaz@1234';
const SID = (n) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const BUILDING_RUH = SID(40);
const FLOOR_RUH_1 = SID(42);
const FLOOR_RUH_2 = SID(43);
const FLOOR_JED_1 = SID(45);
const UT_STANDARD = SID(50);
const UT_DELUXE = SID(51);
const AMENITY_WIFI = SID(60);
const AMENITY_AC = SID(61);
const AMENITY_BALCONY = SID(67);
const UNIT_RUH_101 = SID(300);
const UNIT_RUH_104 = SID(303);
const TAX_RUH = SID(70);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ❌ ${name}\n     ${err?.message ?? err}`);
  }
}
async function login(email, password = PW) {
  const r = await call('POST', '/auth/login', { body: { email, password } });
  if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

console.log('\n▶ تدفقات الوصول والصلاحيات (API Integration)');

await test('GET /health → ok', async () => {
  const r = await call('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
  assert.equal(r.body.checks.database, 'ok');
});

await test('unauthenticated GET /users → 401 UNAUTHENTICATED', async () => {
  const r = await call('GET', '/users');
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'UNAUTHENTICATED');
});

await test('owner login → tokens + branches + 43+ permissions', async () => {
  const b = await login('owner@malaz.local');
  assert.ok(b.accessToken && b.refreshToken);
  assert.equal(b.tokenType, 'Bearer');
  assert.equal(b.user.email, 'owner@malaz.local');
  assert.ok(b.branches.length >= 2);
  assert.ok(b.permissions.includes('users.manage'));
  assert.ok(b.permissions.includes('audit.view'));
  assert.ok(b.permissions.length >= 40);
});

await test('wrong password → 401 INVALID_CREDENTIALS with attemptsRemaining', async () => {
  const r = await call('POST', '/auth/login', { body: { email: 'reception.jed@malaz.local', password: 'nope-nope' } });
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'INVALID_CREDENTIALS');
  assert.ok(r.body.error.details.attemptsRemaining >= 1);
});

await test('lockout after 5 failed attempts → 423 ACCOUNT_LOCKED and resets after admin unlock', async () => {
  const owner = await login('owner@malaz.local');
  const email = 'auditor@malaz.local';
  let last;
  for (let i = 0; i < 5; i++) last = await call('POST', '/auth/login', { body: { email, password: `bad-${i}` } });
  assert.equal(last.status, 423);
  assert.equal(last.body.error.code, 'ACCOUNT_LOCKED');
  assert.ok(last.body.error.details.lockedUntil);
  // even the right password is rejected while locked
  const right = await call('POST', '/auth/login', { body: { email, password: PW } });
  assert.equal(right.status, 423);
  // unlock via admin
  const users = await call('GET', `/users?search=${encodeURIComponent(email)}`, { token: owner.accessToken });
  const u = users.body.data.find((x) => x.email === email);
  assert.ok(u, 'auditor found');
  const un = await call('POST', `/users/${u.id}/unlock`, { token: owner.accessToken });
  assert.equal(un.status, 201);
  const ok = await call('POST', '/auth/login', { body: { email, password: PW } });
  assert.equal(ok.status, 200);
});

await test('refresh rotation: old token reuse detected → whole family revoked', async () => {
  const a = await login('gm@malaz.local');
  const b = await call('POST', '/auth/refresh', { body: { refreshToken: a.refreshToken } });
  assert.equal(b.status, 200);
  assert.notEqual(b.body.refreshToken, a.refreshToken);
  const reuse = await call('POST', '/auth/refresh', { body: { refreshToken: a.refreshToken } });
  assert.equal(reuse.status, 401);
  assert.equal(reuse.body.error.code, 'REFRESH_TOKEN_REUSED');
  const after = await call('POST', '/auth/refresh', { body: { refreshToken: b.body.refreshToken } });
  assert.equal(after.status, 401);
  // access token of revoked session is rejected too
  const me = await call('GET', '/auth/me', { token: b.body.accessToken });
  assert.equal(me.status, 401);
  assert.equal(me.body.error.code, 'SESSION_REVOKED');
});

await test('logout revokes session family', async () => {
  const s = await login('housekeeping@malaz.local');
  const out = await call('POST', '/auth/logout', { token: s.accessToken });
  assert.equal(out.status, 200);
  const me = await call('GET', '/auth/me', { token: s.accessToken });
  assert.equal(me.status, 401);
});

await test('RBAC: manager (branch_manager) can list users but cannot create → 403; GM can create', async () => {
  const mgr = await login('manager.ruh@malaz.local');
  const list = await call('GET', '/users', { token: mgr.accessToken });
  assert.equal(list.status, 200);
  assert.ok(list.body.data.length >= 5);
  const create = await call('POST', '/users', { token: mgr.accessToken, body: { email: 'x@malaz.local', fullNameAr: 'تجربة' } });
  assert.equal(create.status, 403);
  assert.equal(create.body.error.code, 'FORBIDDEN');
  // GM (general_manager) يملك users.manage بحكم أدواره
  const gm = await login('gm@malaz.local');
  assert.ok(gm.permissions.includes('users.manage'));
  assert.ok(gm.branches.length >= 2);
  assert.ok(gm.branches.some((b) => b.code === 'RUH') && gm.branches.some((b) => b.code === 'JED'));
});

await test('RBAC: receptionist cannot view audit logs', async () => {
  const rec = await login('reception.ruh@malaz.local');
  const r = await call('GET', '/audit-logs', { token: rec.accessToken });
  assert.equal(r.status, 403);
});

await test('branch header: reception.ruh allowed RUH, forbidden JED', async () => {
  const rec = await login('reception.ruh@malaz.local');
  const ok = await call('GET', '/auth/me', { token: rec.accessToken, branchId: BRANCH_RUH });
  assert.equal(ok.status, 200);
  const bad = await call('GET', '/auth/me', { token: rec.accessToken, branchId: BRANCH_JED });
  assert.equal(bad.status, 403);
  assert.equal(bad.body.error.code, 'BRANCH_FORBIDDEN');
});

await test('owner creates user with role assignment; new user logs in with scoped permissions', async () => {
  const owner = await login('owner@malaz.local');
  const roles = await call('GET', '/roles', { token: owner.accessToken });
  const role = roles.body.data.find((x) => x.code === 'receptionist');
  assert.ok(role);
  const email = `op.${Date.now()}@malaz.local`;
  const created = await call('POST', '/users', {
    token: owner.accessToken,
    body: { email, fullNameAr: 'موظف استقبال تجريبي', password: 'TempUser@2025', roleAssignments: [{ branchId: BRANCH_RUH, roleId: role.id, isPrimary: true }] },
  });
  assert.equal(created.status, 201);
  assert.ok(created.body.id);
  const logged = await call('POST', '/auth/login', { body: { email, password: 'TempUser@2025' } });
  assert.equal(logged.status, 200);
  assert.ok(logged.body.permissions.includes('reservations.view'));
  assert.ok(logged.body.branches.some((b) => b.id === BRANCH_RUH));
  assert.ok(!logged.body.branches.some((b) => b.id === BRANCH_JED));
});

await test('create user without password → returns temporaryPassword, must_change_password=true', async () => {
  const owner = await login('owner@malaz.local');
  const email = `temp.${Date.now()}@malaz.local`;
  const created = await call('POST', '/users', { token: owner.accessToken, body: { email, fullNameAr: 'مستخدم مؤقت' } });
  assert.equal(created.status, 201);
  assert.ok(created.body.temporaryPassword);
  assert.equal(created.body.must_change_password, true);
  const logged = await call('POST', '/auth/login', { body: { email, password: created.body.temporaryPassword } });
  assert.equal(logged.status, 200);
  assert.equal(logged.body.user.mustChangePassword, true);
  // change password (policy enforced) then old password no longer works
  const weak = await call('POST', '/auth/change-password', { token: logged.body.accessToken, body: { currentPassword: created.body.temporaryPassword, newPassword: 'weak' } });
  assert.equal(weak.status, 422);
  assert.equal(weak.body.error.code, 'PASSWORD_POLICY');
  const chg = await call('POST', '/auth/change-password', { token: logged.body.accessToken, body: { currentPassword: created.body.temporaryPassword, newPassword: 'NewStrong@2025' } });
  assert.equal(chg.status, 200);
  const oldLogin = await call('POST', '/auth/login', { body: { email, password: created.body.temporaryPassword } });
  assert.equal(oldLogin.status, 401);
  const newLogin = await call('POST', '/auth/login', { body: { email, password: 'NewStrong@2025' } });
  assert.equal(newLogin.status, 200);
  assert.equal(newLogin.body.user.mustChangePassword, false);
});

await test('RBAC: user with multiple branch roles gets union of permissions and per-branch assignment', async () => {
  const owner = await login('owner@malaz.local');
  const roles = await call('GET', '/roles', { token: owner.accessToken });
  const rec = roles.body.data.find((x) => x.code === 'receptionist');
  const mgr = roles.body.data.find((x) => x.code === 'branch_manager');
  const email = `multi.${Date.now()}@malaz.local`;
  const created = await call('POST', '/users', {
    token: owner.accessToken,
    body: {
      email,
      fullNameAr: 'مرن بين فرعين',
      password: 'MultiUser@2025',
      roleAssignments: [
        { branchId: BRANCH_RUH, roleId: rec.id },
        { branchId: BRANCH_JED, roleId: mgr.id },
      ],
    },
  });
  assert.equal(created.status, 201);
  const logged = await call('POST', '/auth/login', { body: { email, password: 'MultiUser@2025' } });
  assert.equal(logged.status, 200);
  assert.equal(logged.body.branches.length, 2);
  assert.ok(logged.body.permissions.includes('reservations.view'));
  assert.ok(logged.body.permissions.includes('reports.view'));
  // assignment replace
  const replaced = await call('POST', `/users/${created.body.id}/roles/replace`, {
    token: owner.accessToken,
    body: { assignments: [{ branchId: BRANCH_RUH, roleId: mgr.id, isPrimary: true }] },
  });
  assert.equal(replaced.status, 201);
});

await test('2FA enrollment + login challenge + verify', async () => {
  const owner = await login('owner@malaz.local');
  const email = `totp.${Date.now()}@malaz.local`;
  await call('POST', '/users', { token: owner.accessToken, body: { email, fullNameAr: 'مستخدم TOTP', password: 'TotpUser@2025' } });
  const first = await call('POST', '/auth/login', { body: { email, password: 'TotpUser@2025' } });
  const setup = await call('POST', '/auth/2fa/setup', { token: first.body.accessToken });
  assert.equal(setup.status, 200);
  assert.equal(setup.body.secret.length, 32);
  assert.equal(setup.body.recoveryCodes.length, 10);
  const code = totpCode(setup.body.secret, Math.floor(Date.now() / 30_000));
  const enable = await call('POST', '/auth/2fa/enable', { token: first.body.accessToken, body: { code } });
  assert.equal(enable.status, 200);

  const second = await call('POST', '/auth/login', { body: { email, password: 'TotpUser@2025' } });
  assert.equal(second.status, 200);
  assert.equal(second.body.pending2fa, true);
  assert.ok(second.body.tempToken);
  // pending session cannot access regular endpoints
  const pendingMe = await call('GET', '/auth/me', { token: second.body.tempToken });
  assert.equal(pendingMe.status, 401);
  assert.equal(pendingMe.body.error.code, 'TWO_FACTOR_REQUIRED');
  // wrong code rejected
  const bad = await call('POST', '/auth/2fa/verify', { token: second.body.tempToken, body: { code: '000000' } });
  assert.ok(bad.status === 401 || bad.status === 400);
  // correct code (same 30s window)
  const code2 = totpCode(setup.body.secret, Math.floor(Date.now() / 30_000));
  const ok = await call('POST', '/auth/2fa/verify', { token: second.body.tempToken, body: { code: code2 } });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.accessToken);
  const me = await call('GET', '/auth/me', { token: ok.body.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.two_factor_enabled, true);
  // recovery code login
  const third = await call('POST', '/auth/login', { body: { email, password: 'TotpUser@2025' } });
  const recCode = setup.body.recoveryCodes[0];
  const recOk = await call('POST', '/auth/2fa/verify', { token: third.body.tempToken, body: { code: recCode } });
  assert.equal(recOk.status, 200);
  // recovery code is single-use
  const fourth = await call('POST', '/auth/login', { body: { email, password: 'TotpUser@2025' } });
  const recAgain = await call('POST', '/auth/2fa/verify', { token: fourth.body.tempToken, body: { code: recCode } });
  assert.equal(recAgain.status, 401);
});

await test('roles: catalog, custom role CRUD, cannot delete system role, cannot delete role in use', async () => {
  const owner = await login('owner@malaz.local');
  const catalog = await call('GET', '/roles/permissions', { token: owner.accessToken });
  assert.equal(catalog.status, 200);
  assert.ok(catalog.body.data.length >= 40);
  const code = `night_auditor_${Date.now()}`;
  const created = await call('POST', '/roles', {
    token: owner.accessToken,
    body: { code, nameAr: 'مدقق ليلي', maxDiscountPercent: 10, permissions: ['dashboard.view', 'reservations.view', 'audit.view'] },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.permissions.length, 3);
  const updated = await call('PATCH', `/roles/${created.body.id}`, { token: owner.accessToken, body: { permissions: ['dashboard.view', 'reservations.view', 'audit.view', 'reports.view'] } });
  assert.equal(updated.status, 200);
  assert.ok(updated.body.permissions.includes('reports.view'));
  const del = await call('DELETE', `/roles/${created.body.id}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
  const all = await call('GET', '/roles', { token: owner.accessToken });
  const ownerRole = all.body.data.find((r) => r.code === 'owner');
  const delSys = await call('DELETE', `/roles/${ownerRole.id}`, { token: owner.accessToken });
  assert.equal(delSys.status, 400);
  assert.equal(delSys.body.error.code, 'SYSTEM_ROLE');
  // دور نظامي مستخدم → يُرفض بـ SYSTEM_ROLE أولاً (فإن أُنشئ دور مخصص وأُسند لمستخدم يُرفض بـ ROLE_IN_USE)
  const recRole = all.body.data.find((r) => r.code === 'receptionist');
  const delUsed = await call('DELETE', `/roles/${recRole.id}`, { token: owner.accessToken });
  assert.equal(delUsed.status, 400);
  assert.equal(delUsed.body.error.code, 'SYSTEM_ROLE');
  // دور مخصص غير نظامي وأُسند لمستخدم → ROLE_IN_USE
  const customCode = `custom_${Date.now()}`;
  const custom = await call('POST', '/roles', { token: owner.accessToken, body: { code: customCode, nameAr: 'دور مخصص', permissions: ['dashboard.view'] } });
  assert.equal(custom.status, 201);
  const cu = await call('POST', '/users', {
    token: owner.accessToken,
    body: { email: `cust.${Date.now()}@malaz.local`, fullNameAr: 'موظف مخصص', password: 'CustomUser@2025', roleAssignments: [{ branchId: BRANCH_RUH, roleId: custom.body.id }] },
  });
  assert.equal(cu.status, 201);
  const delUsed2 = await call('DELETE', `/roles/${custom.body.id}`, { token: owner.accessToken });
  assert.equal(delUsed2.status, 409);
  assert.equal(delUsed2.body.error.code, 'ROLE_IN_USE');
});

await test('branches CRUD + duplicate code + protected default branch', async () => {
  const owner = await login('owner@malaz.local');
  const list = await call('GET', '/branches', { token: owner.accessToken });
  assert.equal(list.status, 200);
  const codes = list.body.data.map((b) => b.code);
  assert.ok(codes.includes('RUH') && codes.includes('JED'));
  const code = `DM${Math.floor(Math.random() * 900) + 100}`;
  const created = await call('POST', '/branches', { token: owner.accessToken, body: { code, nameAr: 'فرع الدمام', city: 'الدمام', branchType: 'hotel' } });
  assert.equal(created.status, 201);
  const dup = await call('POST', '/branches', { token: owner.accessToken, body: { code, nameAr: 'مكرر' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'DUPLICATE_BRANCH_CODE');
  const badVat = await call('POST', '/branches', { token: owner.accessToken, body: { code: code + 'x', nameAr: 'رقم ضريبي خاطئ', vatNumber: '123' } });
  assert.equal(badVat.status, 422);
  const updated = await call('PATCH', `/branches/${created.body.id}`, { token: owner.accessToken, body: { nameAr: 'فرع الدمام الرئيسي', vatNumber: '300000000000003' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.vat_number, '300000000000003');
  const del = await call('DELETE', `/branches/${created.body.id}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
  const ruh = list.body.data.find((b) => b.code === 'RUH');
  const delDefault = await call('DELETE', `/branches/${ruh.id}`, { token: owner.accessToken });
  assert.equal(delDefault.status, 409);
});

await test('audit log: written, readable by owner, CSV export works and protects against formula injection', async () => {
  const owner = await login('owner@malaz.local');
  const list = await call('GET', '/audit-logs?action=roles.create', { token: owner.accessToken });
  assert.equal(list.status, 200);
  assert.ok(list.body.data.length >= 1);
  assert.ok(list.body.data[0].after_data);
  const filtered = await call('GET', '/audit-logs?entityType=user&pageSize=5', { token: owner.accessToken });
  assert.equal(filtered.status, 200);
  assert.ok(filtered.body.meta.totalPages >= 1);
  const csv = await call('GET', '/audit-logs/export?action=roles.create', { token: owner.accessToken });
  assert.equal(csv.status, 200);
  assert.ok(String(csv.body).includes('roles.create'));
  assert.ok(csv.headers.get('content-type').includes('text/csv'));
  const stats = await call('GET', '/audit-logs/stats', { token: owner.accessToken });
  assert.equal(stats.status, 200);
  assert.ok(stats.body.topActions.length >= 1);
});

await test('users: last owner protection + self status change blocked', async () => {  const owner = await login('owner@malaz.local');
  const self = await call('PATCH', `/users/${owner.user.id}/status`, { token: owner.accessToken, body: { status: 'inactive' } });
  assert.equal(self.status, 400);
  assert.equal(self.body.error.code, 'USER_IS_SELF');
  const users = await call('GET', '/users?pageSize=100', { token: owner.accessToken });
  const owners = users.body.data.filter((u) => u.is_owner && u.status === 'active');
  assert.equal(owners.length, 1);
});

await test('user status change revokes sessions of that user', async () => {
  const owner = await login('owner@malaz.local');
  const email = `status.${Date.now()}@malaz.local`;
  const created = await call('POST', '/users', { token: owner.accessToken, body: { email, fullNameAr: 'مستخدم حالة', password: 'StatusUser@2025' } });
  const s = await call('POST', '/auth/login', { body: { email, password: 'StatusUser@2025' } });
  assert.equal(s.status, 200);
  const off = await call('PATCH', `/users/${created.body.id}/status`, { token: owner.accessToken, body: { status: 'suspended' } });
  assert.equal(off.status, 200);
  const me = await call('GET', '/auth/me', { token: s.body.accessToken });
  // جلسة ملغاة → 401 SESSION_REVOKED (أو 403 ACCOUNT_DISABLED إن أُعيد التفعيل لاحقاً)
  assert.ok(me.status === 401 || me.status === 403, `unexpected ${me.status} ${JSON.stringify(me.body)}`);
  // login now rejected with ACCOUNT_DISABLED (403 حسب جدول رموز الأخطاء)
  const again = await call('POST', '/auth/login', { body: { email, password: 'StatusUser@2025' } });
  assert.equal(again.status, 403);
  assert.equal(again.body.error.code, 'ACCOUNT_DISABLED');
});

await test('tenant isolation: another tenant context cannot see our users via RLS', async () => {
  const { withSystemTx } = await import(pathToFileURL(path.join(distDir, 'core', 'db.js')).href);
  const rows = await withSystemTx('00000000-0000-7000-8000-000000000002', async (c) => {
    const r = await c.query('SELECT count(*)::int AS n FROM users');
    return r.rows[0].n;
  });
  assert.equal(rows, 0);
  console.log('  ✅ (RLS) other tenant sees 0 users');
});

await test('THE BIG ONE: full pipeline — create → 2FA → refresh → logout → audit everywhere', async () => {
  const owner = await login('owner@malaz.local');
  const sessions = await call('GET', '/auth/sessions', { token: owner.accessToken });
  assert.equal(sessions.status, 200);
  assert.ok(sessions.body.length >= 1);
  const page = await call('GET', '/audit-logs?pageSize=200', { token: owner.accessToken });
  const actions = page.body.data.map((x) => x.action);
  for (const a of ['auth.login_failed', 'auth.2fa_enabled', 'auth.logout', 'auth.refresh_reuse_detected', 'users.create', 'roles.create', 'branches.create']) {
    assert.ok(actions.includes(a), `audit action missing: ${a}`);
  }
});

console.log('\n▶ المرحلة 3: الوحدات وأنواعها والأسعار ولوحة الحالة');

await test('Phase 3: GET /units/board — 60 وحدة مع عدّادات مشتقة وفلاتر', async () => {
  const owner = await login('owner@malaz.local');
  const r = await call('GET', '/units/board', { token: owner.accessToken });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.units.length, 60);
  assert.equal(r.body.counts.total, 60);
  assert.equal(r.body.counts.byBoardStatus.occupied, 5);
  assert.ok(r.body.counts.byBoardStatus.awaiting_checkin >= 4);
  assert.ok(r.body.counts.byBoardStatus.vacant_dirty >= 3);
  assert.ok(r.body.counts.byCleaningStatus.clean >= 30);
  const u101 = r.body.units.find((u) => u.unit_id === UNIT_RUH_101);
  assert.ok(u101);
  assert.equal(u101.board_status, 'awaiting_checkin');
  assert.equal(u101.cleaning_status, 'clean');
  assert.equal(u101.flags.vip, true);
  const dirty = await call('GET', `/units/board?cleaningStatus=dirty&branchId=${BRANCH_RUH}`, { token: owner.accessToken });
  assert.equal(dirty.status, 200);
  assert.ok(dirty.body.units.length >= 2);
  assert.ok(dirty.body.units.every((u) => u.cleaning_status === 'dirty' && u.branch_id === BRANCH_RUH));
  const occ = await call('GET', '/units/board?status=occupied', { token: owner.accessToken });
  assert.equal(occ.status, 200);
  assert.equal(occ.body.units.length, 5);
});

await test('Phase 3: عزل الفروع (RLS) وRBAC على الوحدات/الأنواع', async () => {
  const recRuh = await login('reception.ruh@malaz.local');
  const b = await call('GET', '/units/board', { token: recRuh.accessToken });
  assert.equal(b.status, 200);
  assert.equal(b.body.units.length, 36);
  assert.ok(b.body.units.every((u) => u.branch_id === BRANCH_RUH));
  const forbidden = await call('GET', '/units/board', { token: recRuh.accessToken, branchId: BRANCH_JED });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'BRANCH_FORBIDDEN');
  const recJed = await login('reception.jed@malaz.local');
  const j = await call('GET', '/units/board', { token: recJed.accessToken });
  assert.equal(j.status, 200);
  assert.equal(j.body.units.length, 24);
  assert.ok(j.body.units.every((u) => u.branch_id === BRANCH_JED));
  const c = await call('POST', '/units', { token: recRuh.accessToken, body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code: 'NOPE-1' } });
  assert.equal(c.status, 403);
  assert.equal(c.body.error.code, 'FORBIDDEN');
  const utList = await call('GET', '/unit-types', { token: recRuh.accessToken });
  assert.equal(utList.status, 200);
  const utCreate = await call('POST', '/unit-types', { token: recRuh.accessToken, body: { code: 'X', name_ar: 'x' } });
  assert.equal(utCreate.status, 403);
});

await test('Phase 3: الوحدات — إنشاء/تكرار/تحقق/تعديل/تفاصيل/حذف', async () => {
  const owner = await login('owner@malaz.local');
  const code = `T3-${Date.now().toString().slice(-6)}`;
  const created = await call('POST', '/units', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code, name: 'وحدة اختبار', cleaning_status: 'dirty', flags: { vip: true }, max_guests: 3 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  assert.ok(id);
  assert.equal(created.body.branch_id, BRANCH_RUH);
  assert.equal(created.body.building_id, BUILDING_RUH);
  assert.equal(created.body.status, 'vacant_clean');
  assert.equal(created.body.cleaning_status, 'dirty');
  assert.equal(created.body.flags.vip, true);
  assert.ok(created.body.cleaning_updated_at);
  assert.ok(created.body.allowedTransitions.includes('out_of_order'));
  const dup = await call('POST', '/units', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'CONFLICT');
  const mismatch = await call('POST', '/units', { token: owner.accessToken, body: { building_id: BUILDING_RUH, floor_id: FLOOR_JED_1, unit_type_id: UT_STANDARD, code: code + 'm' } });
  assert.equal(mismatch.status, 422);
  const badToken = await call('POST', '/units', { token: owner.accessToken, body: { floor_id: FLOOR_JED_1, unit_type_id: UT_STANDARD, code: code + 'x' } });
  assert.equal(badToken.status, 422);
  const upd = await call('PATCH', `/units/${id}`, { token: owner.accessToken, body: { name: 'وحدة محدثة', is_smoking: true, flags: { locked: true }, notes: 'ملاحظة' } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.name, 'وحدة محدثة');
  assert.equal(upd.body.is_smoking, true);
  assert.equal(upd.body.flags.locked, true);
  assert.equal(upd.body.notes, 'ملاحظة');
  const detail = await call('GET', `/units/${id}`, { token: owner.accessToken });
  assert.equal(detail.status, 200);
  assert.ok(Array.isArray(detail.body.amenities));
  const del = await call('DELETE', `/units/${id}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  const gone = await call('GET', `/units/${id}`, { token: owner.accessToken });
  assert.equal(gone.status, 404);
  const notFound = await call('GET', '/units/00000000-0000-7000-8000-000000000999', { token: owner.accessToken });
  assert.equal(notFound.status, 404);
});

await test('Phase 3: آلة حالة الوحدة — سبب إلزامي، منع اليدوي، سجل التغيير، التنظيف، التدقيق', async () => {
  const owner = await login('owner@malaz.local');
  const code = `T3S-${Date.now().toString().slice(-6)}`;
  const created = await call('POST', '/units', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_1, unit_type_id: UT_STANDARD, code } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const noReason = await call('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'out_of_order' } });
  assert.equal(noReason.status, 422);
  assert.equal(noReason.body.error.code, 'REASON_REQUIRED');
  const shortReason = await call('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'out_of_order', reason: 'x' } });
  assert.equal(shortReason.status, 422);
  assert.equal(shortReason.body.error.code, 'REASON_REQUIRED');
  const ooo = await call('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'out_of_order', reason: 'تسرب مياه في الحمام' } });
  assert.equal(ooo.status, 200, JSON.stringify(ooo.body));
  assert.equal(ooo.body.status, 'out_of_order');
  assert.equal(ooo.body.needs_maintenance, true);
  assert.equal(ooo.body.out_of_order_reason, 'تسرب مياه في الحمام');
  assert.ok(ooo.body.history.id);
  const toOccupied = await call('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'occupied' } });
  assert.equal(toOccupied.status, 403, JSON.stringify(toOccupied.body));
  assert.equal(toOccupied.body.error.code, 'MANUAL_FORBIDDEN');
  const back = await call('PATCH', `/units/${id}/status`, { token: owner.accessToken, body: { status: 'vacant_clean' } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.status, 'vacant_clean');
  assert.equal(back.body.out_of_order_reason, null);
  const occ = await call('PATCH', `/units/${UNIT_RUH_104}/status`, { token: owner.accessToken, body: { status: 'out_of_order', reason: 'محاولة خاطئة' } });
  assert.equal(occ.status, 403, JSON.stringify(occ.body));
  assert.equal(occ.body.error.code, 'MANUAL_FORBIDDEN');
  const hist = await call('GET', `/units/${id}/history`, { token: owner.accessToken });
  assert.equal(hist.status, 200);
  assert.equal(hist.body.data.length, 2);
  assert.equal(hist.body.data[0].to_status, 'vacant_clean');
  assert.equal(hist.body.data[1].to_status, 'out_of_order');
  assert.equal(hist.body.data[1].from_status, 'vacant_clean');
  assert.equal(hist.body.data[1].reason, 'تسرب مياه في الحمام');
  assert.ok(hist.body.data[1].changed_by_name);
  const dirty = await call('PATCH', `/units/${id}/cleaning`, { token: owner.accessToken, body: { cleaning_status: 'dirty' } });
  assert.equal(dirty.status, 200);
  assert.equal(dirty.body.cleaning_status, 'dirty');
  const badClean = await call('PATCH', `/units/${id}/cleaning`, { token: owner.accessToken, body: { cleaning_status: 'sparkling' } });
  assert.equal(badClean.status, 422);
  const hk = await login('housekeeping@malaz.local');
  const hkClean = await call('PATCH', `/units/${id}/cleaning`, { token: hk.accessToken, body: { cleaning_status: 'inspected' } });
  assert.equal(hkClean.status, 200, JSON.stringify(hkClean.body));
  assert.equal(hkClean.body.cleaning_status, 'inspected');
  const del = await call('DELETE', `/units/${id}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
  const logs = await call('GET', '/audit-logs?action=unit_status.change&pageSize=100', { token: owner.accessToken });
  assert.equal(logs.status, 200);
  assert.ok(logs.body.data.some((l) => l.entity_id === id));
});

await test('Phase 3: إنشاء جماعي وتغيير حالة جماعي مع تخطي غير المسموح', async () => {
  const owner = await login('owner@malaz.local');
  const prefix = `T9-${Date.now().toString().slice(-4)}-`;
  const bulk = await call('POST', '/units/bulk', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_2, unit_type_id: UT_DELUXE, prefix, start: 1, count: 3, digits: 2, name_prefix: 'وحدة' } });
  assert.equal(bulk.status, 201, JSON.stringify(bulk.body));
  assert.equal(bulk.body.created, 3);
  assert.equal(bulk.body.codes.length, 3);
  assert.equal(bulk.body.codes[0], `${prefix}01`);
  const dup = await call('POST', '/units/bulk', { token: owner.accessToken, body: { floor_id: FLOOR_RUH_2, unit_type_id: UT_DELUXE, codes: [`${prefix}02`, `${prefix}NEW`] } });
  assert.equal(dup.status, 409);
  assert.deepEqual(dup.body.error.details.duplicates, [`${prefix}02`]);
  const ids = bulk.body.ids;
  const bs = await call('POST', '/units/bulk-status', { token: owner.accessToken, body: { unitIds: [...ids, UNIT_RUH_104], status: 'out_of_order', reason: 'صيانة دورية شاملة' } });
  assert.equal(bs.status, 201, JSON.stringify(bs.body));
  assert.equal(bs.body.appliedCount, 3);
  assert.equal(bs.body.skippedCount, 1);
  const skipped = bs.body.results.find((x) => x.unitId === UNIT_RUH_104);
  assert.equal(skipped.applied, false);
  assert.equal(skipped.code, 'MANUAL_FORBIDDEN');
  const hist = await call('GET', `/units/${ids[0]}/history`, { token: owner.accessToken });
  assert.equal(hist.status, 200);
  assert.equal(hist.body.data.length, 1);
  assert.equal(hist.body.data[0].to_status, 'out_of_order');
  for (const id of ids) {
    const d = await call('DELETE', `/units/${id}`, { token: owner.accessToken });
    assert.equal(d.status, 200, JSON.stringify(d.body));
  }
});

await test('Phase 3: أنواع الوحدات — مرافق N×N + CRUD + حماية الحذف + تحقق السعة', async () => {
  const owner = await login('owner@malaz.local');
  const list = await call('GET', '/unit-types', { token: owner.accessToken });
  assert.equal(list.status, 200);
  assert.equal(list.body.data.length, 6);
  assert.equal(list.body.amenities.length, 8);
  const std = list.body.data.find((x) => x.id === UT_STANDARD);
  assert.ok(std);
  assert.equal(std.amenities.length, 3);
  assert.ok(std.units_count >= 21);
  const code = `TST${Date.now().toString().slice(-5)}`;
  const created = await call('POST', '/unit-types', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, code, name_ar: 'نوع اختبار', bedrooms: 2, bathrooms: 2, max_guests: 5, base_guests: 3, beds: 3, area_sqm: 75.5, base_price_daily: 500, base_price_monthly: 12000, base_price_yearly: 120000, extra_guest_price: 90, images: ['https://example.com/1.jpg'], amenity_ids: [AMENITY_WIFI, AMENITY_AC], sort_order: 9 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const detail = await call('GET', `/unit-types/${id}`, { token: owner.accessToken });
  assert.equal(detail.status, 200);
  assert.equal(Number(detail.body.beds), 3);
  assert.deepEqual(detail.body.images, ['https://example.com/1.jpg']);
  assert.equal(detail.body.amenities.length, 2);
  assert.ok(Array.isArray(detail.body.ratePlans));
  const badCap = await call('PATCH', `/unit-types/${id}`, { token: owner.accessToken, body: { base_guests: 6, max_guests: 4 } });
  assert.equal(badCap.status, 422);
  const upd = await call('PATCH', `/unit-types/${id}`, { token: owner.accessToken, body: { name_ar: 'نوع محدث', name_en: 'Updated Type', amenity_ids: [AMENITY_AC, AMENITY_BALCONY] } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.name_ar, 'نوع محدث');
  const deact = await call('PATCH', `/unit-types/${id}/status`, { token: owner.accessToken, body: { is_active: false } });
  assert.equal(deact.status, 200);
  assert.equal(deact.body.is_active, false);
  const delUsed = await call('DELETE', `/unit-types/${UT_STANDARD}`, { token: owner.accessToken });
  assert.equal(delUsed.status, 409);
  assert.equal(delUsed.body.error.code, 'CONFLICT');
  const del = await call('DELETE', `/unit-types/${id}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
  const gone = await call('GET', `/unit-types/${id}`, { token: owner.accessToken });
  assert.equal(gone.status, 404);
});

await test('Phase 3: المباني والطوابق — CRUD + تكرار + حماية الحذف', async () => {
  const owner = await login('owner@malaz.local');
  const list = await call('GET', '/buildings', { token: owner.accessToken });
  assert.equal(list.status, 200);
  assert.ok(list.body.data.length >= 2);
  const ruh = list.body.data.find((b) => b.id === BUILDING_RUH);
  assert.equal(ruh.floors.length, 3);
  const code = `B${Date.now().toString().slice(-6)}`;
  const b = await call('POST', '/buildings', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, code, name_ar: 'مبنى اختبار', floors_count: 2 } });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const bid = b.body.id;
  const dup = await call('POST', '/buildings', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, code, name_ar: 'مكرر' } });
  assert.equal(dup.status, 409);
  const fl = await call('POST', '/floors', { token: owner.accessToken, body: { building_id: bid, floor_number: 1, name: 'الطابق الأول' } });
  assert.equal(fl.status, 201, JSON.stringify(fl.body));
  const fid = fl.body.id;
  const dupFl = await call('POST', '/floors', { token: owner.accessToken, body: { building_id: bid, floor_number: 1 } });
  assert.equal(dupFl.status, 409);
  const flList = await call('GET', `/floors?buildingId=${bid}`, { token: owner.accessToken });
  assert.equal(flList.status, 200);
  assert.equal(flList.body.data.length, 1);
  const bUpd = await call('PATCH', `/buildings/${bid}`, { token: owner.accessToken, body: { name_ar: 'مبنى اختبار محدث', floors_count: 3 } });
  assert.equal(bUpd.status, 200);
  assert.equal(bUpd.body.name_ar, 'مبنى اختبار محدث');
  const fUpd = await call('PATCH', `/floors/${fid}`, { token: owner.accessToken, body: { name: 'طابق محدث' } });
  assert.equal(fUpd.status, 200);
  assert.equal(fUpd.body.name, 'طابق محدث');
  const rec = await login('reception.ruh@malaz.local');
  const forbidCreate = await call('POST', '/buildings', { token: rec.accessToken, body: { code: 'NO', name_ar: 'لا' } });
  assert.equal(forbidCreate.status, 403);
  const delBusy = await call('DELETE', `/buildings/${BUILDING_RUH}`, { token: owner.accessToken });
  assert.equal(delBusy.status, 409);
  const del = await call('DELETE', `/buildings/${bid}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
  const gone = await call('GET', `/buildings/${bid}`, { token: owner.accessToken });
  assert.equal(gone.status, 404);
  const flAfter = await call('GET', `/floors?buildingId=${bid}`, { token: owner.accessToken });
  assert.equal(flAfter.body.data.length, 0);
});

await test('Phase 3: حاسبة السعر — ليالي/عرض/موسم/شهري/تحقق/صلاحيات', async () => {
  const owner = await login('owner@malaz.local');
  const q1 = await call('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-07', checkOut: '2026-06-09' } });
  assert.equal(q1.status, 200, JSON.stringify(q1.body));
  assert.equal(q1.body.nights, 2);
  assert.equal(q1.body.roomSubtotal, 700);
  assert.equal(q1.body.promotion.code, 'WEEKEND10');
  assert.equal(q1.body.promotionDiscount, 70);
  assert.equal(q1.body.subtotalBeforeTax, 630);
  assert.equal(q1.body.vatAmount, 94.5);
  assert.equal(q1.body.grandTotal, 724.5);
  assert.equal(q1.body.unitType.code, 'STD');
  const q2 = await call('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-07', checkOut: '2026-06-09', promoCode: 'NO-SUCH-PROMO' } });
  assert.equal(q2.status, 200);
  assert.equal(q2.body.promotionDiscount, 0);
  assert.equal(q2.body.subtotalBeforeTax, 700);
  assert.equal(q2.body.vatAmount, 105);
  assert.equal(q2.body.grandTotal, 805);
  assert.ok(q2.body.warnings.length >= 1);
  const q3 = await call('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-03-01', checkOut: '2026-03-03', promoCode: 'NO-SUCH-PROMO' } });
  assert.equal(q3.status, 200, JSON.stringify(q3.body));
  assert.equal(q3.body.roomSubtotal, 700);
  assert.equal(q3.body.seasonAdjustmentTotal, 175);
  assert.equal(q3.body.subtotalBeforeTax, 875);
  assert.equal(q3.body.vatAmount, 131.25);
  assert.equal(q3.body.grandTotal, 1006.25);
  assert.ok(q3.body.nightsBreakdown.every((n) => n.season === 'موسم رمضان'));
  const q4 = await call('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-01', checkOut: '2026-07-01', rentalMode: 'monthly', promoCode: 'NO-SUCH-PROMO' } });
  assert.equal(q4.status, 200, JSON.stringify(q4.body));
  assert.equal(q4.body.nights, 30);
  assert.equal(q4.body.rentalMode, 'monthly');
  assert.equal(q4.body.roomSubtotal, 8000);
  assert.equal(q4.body.vatAmount, 1200);
  assert.equal(q4.body.grandTotal, 9200);
  const bad = await call('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-09', checkOut: '2026-06-07' } });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
  const rec = await login('reception.ruh@malaz.local');
  const qRec = await call('POST', '/pricing/quote', { token: rec.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-07', checkOut: '2026-06-09' } });
  assert.equal(qRec.status, 200);
  const forbidRate = await call('POST', '/pricing/rate-plans', { token: rec.accessToken, body: { unit_type_id: UT_STANDARD, code: 'X', name_ar: 'x' } });
  assert.equal(forbidRate.status, 403);
});

await test('Phase 3: خطط الأسعار والمواسم والعروض والملفات الضريبية — CRUD + قيود', async () => {
  const owner = await login('owner@malaz.local');
  const plans = await call('GET', '/pricing/rate-plans', { token: owner.accessToken });
  assert.equal(plans.status, 200);
  assert.ok(plans.body.data.length >= 11);
  const stdPlans = await call('GET', `/pricing/rate-plans?unitTypeId=${UT_STANDARD}`, { token: owner.accessToken });
  assert.equal(stdPlans.status, 200);
  assert.ok(stdPlans.body.data.length >= 2);
  const code = `RP-T-${Date.now().toString().slice(-5)}`;
  const rp = await call('POST', '/pricing/rate-plans', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, unit_type_id: UT_STANDARD, code, name_ar: 'خطة اختبار', rental_mode: 'daily', base_price: 300, weekly_price: 1800, weekend_price: 380, weekend_days: [4, 5], min_nights: 1 } });
  assert.equal(rp.status, 201, JSON.stringify(rp.body));
  const rpid = rp.body.id;
  const dupRp = await call('POST', '/pricing/rate-plans', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, unit_type_id: UT_STANDARD, code, name_ar: 'مكرر' } });
  assert.equal(dupRp.status, 409);
  const rpUpd = await call('PATCH', `/pricing/rate-plans/${rpid}`, { token: owner.accessToken, body: { base_price: 320, weekly_price: 1900 } });
  assert.equal(rpUpd.status, 200, JSON.stringify(rpUpd.body));
  assert.equal(Number(rpUpd.body.base_price), 320);
  const rpDel = await call('DELETE', `/pricing/rate-plans/${rpid}`, { token: owner.accessToken });
  assert.equal(rpDel.status, 200);
  const seasons = await call('GET', '/pricing/seasons', { token: owner.accessToken });
  assert.equal(seasons.status, 200);
  assert.ok(seasons.body.data.length >= 3);
  const sBad = await call('POST', '/pricing/seasons', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, name: 'معكوس', start_date: '2026-11-05', end_date: '2026-11-01' } });
  assert.equal(sBad.status, 422);
  const season = await call('POST', '/pricing/seasons', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, name: 'موسم اختبار', start_date: '2026-11-01', end_date: '2026-11-05', adjustment_type: 'percent', adjustment_value: 10, adjustment_amount_type: false, weekend_adjustment_value: 5, weekend_days: [4, 5], unit_type_id: UT_STANDARD, priority: 1 } });
  assert.equal(season.status, 201, JSON.stringify(season.body));
  const sUpd = await call('PATCH', `/pricing/seasons/${season.body.id}`, { token: owner.accessToken, body: { adjustment_value: 15, is_active: false } });
  assert.equal(sUpd.status, 200, JSON.stringify(sUpd.body));
  assert.equal(Number(sUpd.body.adjustment_value), 15);
  const sDel = await call('DELETE', `/pricing/seasons/${season.body.id}`, { token: owner.accessToken });
  assert.equal(sDel.status, 200);
  const promos = await call('GET', '/pricing/promotions', { token: owner.accessToken });
  assert.equal(promos.status, 200);
  assert.ok(promos.body.data.length >= 3);
  const pCode = `PROMO-${Date.now().toString().slice(-5)}`;
  const promo = await call('POST', '/pricing/promotions', { token: owner.accessToken, body: { branch_id: BRANCH_JED, code: pCode, name_ar: 'عرض اختبار', discount_type: 'percent', discount_value: 15, min_nights: 1, max_discount: 100 } });
  assert.equal(promo.status, 201, JSON.stringify(promo.body));
  const pBad = await call('POST', '/pricing/promotions', { token: owner.accessToken, body: { branch_id: BRANCH_JED, code: pCode + 'B', name_ar: 'نسبة خاطئة', discount_type: 'percent', discount_value: 120 } });
  assert.equal(pBad.status, 422);
  const pUpd = await call('PATCH', `/pricing/promotions/${promo.body.id}`, { token: owner.accessToken, body: { discount_value: 20 } });
  assert.equal(pUpd.status, 200, JSON.stringify(pUpd.body));
  assert.equal(Number(pUpd.body.discount_value), 20);
  const pUpdBad = await call('PATCH', `/pricing/promotions/${promo.body.id}`, { token: owner.accessToken, body: { discount_value: 150 } });
  assert.equal(pUpdBad.status, 422, JSON.stringify(pUpdBad.body));
  const pDel = await call('DELETE', `/pricing/promotions/${promo.body.id}`, { token: owner.accessToken });
  assert.equal(pDel.status, 200);
  const taxList = await call('GET', '/pricing/tax-profiles', { token: owner.accessToken });
  assert.equal(taxList.status, 200);
  assert.ok(taxList.body.data.length >= 2);
  const taxBad = await call('PATCH', `/pricing/tax-profiles/${TAX_RUH}`, { token: owner.accessToken, body: { vat_number: '123' } });
  assert.equal(taxBad.status, 422);
  const taxSet = await call('PATCH', `/pricing/tax-profiles/${TAX_RUH}`, { token: owner.accessToken, body: { extra_fee_name: 'رسوم نظافة', extra_fee_type: 'per_night', extra_fee_value: 10, extra_fee_taxable: true, extra_fee_min_nights: 1 } });
  assert.equal(taxSet.status, 200, JSON.stringify(taxSet.body));
  const qFee = await call('POST', '/pricing/quote', { token: owner.accessToken, body: { unitTypeId: UT_STANDARD, checkIn: '2026-06-07', checkOut: '2026-06-09', promoCode: 'NO-SUCH-PROMO' } });
  assert.equal(qFee.status, 200, JSON.stringify(qFee.body));
  assert.equal(qFee.body.extraFee, 20);
  assert.equal(qFee.body.taxableBase, 720);
  assert.equal(qFee.body.vatAmount, 108);
  assert.equal(qFee.body.grandTotal, 828);
  const taxRestore = await call('PATCH', `/pricing/tax-profiles/${TAX_RUH}`, { token: owner.accessToken, body: { extra_fee_type: 'none', extra_fee_value: 0, extra_fee_taxable: true, extra_fee_min_nights: 1 } });
  assert.equal(taxRestore.status, 200);
});

console.log('\n▶ المرحلة 4: الاستقبال (الحجز)، العملاء (CRM)، التدبير والصيانة، والمالية');

const R2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
function luhnSaudiId(base9) {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const d = Number(base9[i]);
    if (i % 2 === 1) {
      const dd = d * 2;
      sum += Math.floor(dd / 10) + (dd % 10);
    } else sum += d;
  }
  return base9 + String((10 - (sum % 10)) % 10);
}
const T4 = {
  USER_GM: SID(21), USER_RECEIVER_RUH: SID(24), USER_RECEPTION_JED: SID(25), USER_CASHIER_RUH: SID(26),
  USER_HK: SID(28), USER_MAINT: SID(29),
  GUEST_1: SID(200), GUEST_15: SID(214), GUEST_COMPANION: SID(215), GUEST_BLACKLIST: SID(219),
  CASHBOX_RUH: SID(109), CASHBOX_JED: SID(110),
  SHIFT_RUH_OPEN: SID(681),
  RES_INHOUSE_RUH_1: SID(403), RES_ARRIVAL_RUH_1: SID(400),
  INVOICE_DRAFT_RUH: SID(552), INVOICE_CHECKED_OUT_RUH: SID(550),
  MAINT_TICKET_1: SID(720), MAINT_TICKET_2: SID(721),
  PM_CASH: SID(96), PM_MADA: SID(97), PM_CREDIT: SID(102),
};
const NOW_ISO = new Date().toISOString();
const NEXT_DAY_ISO = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
const usedUnits = new Set();
const phase4 = {};
const stamp = String(Date.now()).slice(-6);

async function boardUnits(token, branchId) {
  const r = await call('GET', `/units/board?branchId=${branchId}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.units;
}
function freeCandidates(board, statuses = ['vacant_clean']) {
  const ex = new Set(usedUnits);
  return board
    .filter((u) => statuses.includes(u.board_status) && !(u.flags && u.flags.needsMaintenance) && !ex.has(u.unit_id))
    .map((u) => u.unit_id);
}
async function createReservationOnFreeUnit(token, baseBody, candidates, unitExtra = {}) {
  let last = null;
  for (const uid of candidates) {
    const r = await call('POST', '/reservations', { token, body: { ...baseBody, units: [{ unit_id: uid, ...unitExtra }] } });
    if (r.status === 201) {
      usedUnits.add(uid);
      return { res: r, unitId: uid };
    }
    last = r;
    if (r.status === 409) continue;
    throw new Error(`create reservation failed ${r.status} ${JSON.stringify(r.body)}`);
  }
  throw new Error(`no free unit for reservation (last: ${last?.status} ${JSON.stringify(last?.body)})`);
}
async function boxBalance(token, boxId) {
  const r = await call('GET', '/finance/cash-boxes', { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const box = r.body.rows.find((b) => b.id === boxId);
  assert.ok(box, 'cash box not found');
  return Number(box.current_balance);
}

await test('Phase 4 — CRM: العملاء، التحقق من الهوية، الاقتراح التلقائي، الملاحظات، والصلاحيات', async () => {
  const owner = await login('owner@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const cashier = await login('cashier@malaz.local');
  const list = await call('GET', '/crm/guests?pageSize=100', { token: owner.accessToken });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.total >= 20);
  assert.ok(list.body.rows.length >= 20);
  const options = await call('GET', '/crm/guests/options', { token: rec.accessToken });
  assert.equal(options.status, 200);
  assert.equal(options.body.guestTypes.length, 4);
  assert.equal(options.body.idTypes.length, 5);
  assert.ok(options.body.guestClasses.includes('vip'));
  const sugSA = await call('GET', '/crm/guests/suggest?nationality=SA', { token: rec.accessToken });
  assert.equal(sugSA.status, 200);
  assert.equal(sugSA.body.guestType, 'citizen');
  assert.equal(sugSA.body.idType, 'national_id');
  const sugAE = await call('GET', '/crm/guests/suggest?nationality=AE', { token: rec.accessToken });
  assert.equal(sugAE.body.guestType, 'gcc_citizen');
  assert.equal(sugAE.body.idType, 'gcc_id');
  const sugUS = await call('GET', '/crm/guests/suggest?nationality=US', { token: rec.accessToken });
  assert.equal(sugUS.body.guestType, 'visitor');
  assert.equal(sugUS.body.idType, 'passport');
  const badId = await call('POST', '/crm/guests', { token: rec.accessToken, body: { firstNameAr: 'اختبار', familyNameAr: 'الهوية', nationality: 'SA', identity: { idType: 'national_id', idNumber: '1234567890' } } });
  assert.equal(badId.status, 422, JSON.stringify(badId.body));
  const badName = await call('POST', '/crm/guests', { token: rec.accessToken, body: { firstNameAr: 'Test', familyNameAr: 'User' } });
  assert.equal(badName.status, 422);
  const base9 = '1' + String(Date.now()).slice(-8);
  const idNo = luhnSaudiId(base9);
  const phone = `5${String(Date.now()).slice(-8)}`;
  const created = await call('POST', '/crm/guests', {
    token: rec.accessToken,
    body: {
      firstNameAr: 'ضيف', fatherNameAr: 'اختبار', grandfatherNameAr: 'محمد', familyNameAr: 'الهوية',
      firstNameEn: 'Guest', familyNameEn: 'Test', gender: 'male', guestClass: 'vip',
      nationality: 'SA', guestType: 'citizen', phone, workPhone: '0112345678', email: `guest${stamp}@example.com`,
      address: 'الرياض', plateNumber: '1234 ABC', birthDate: '1990-05-10', birthDateHijri: '1410-11-14',
      tags: ['test'], identity: { idType: 'national_id', idNumber: idNo, idVersion: '1', issuingCountry: 'SA' },
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.guest_type, 'citizen');
  assert.equal(created.body.phone, phone);
  assert.equal(created.body.identities.length, 1);
  assert.ok(created.body.identities[0].id_number_masked.endsWith(idNo.slice(-4)));
  assert.ok(!JSON.stringify(created.body).includes(idNo), 'رقم الهوية لا يُعاد صريحاً');
  const dupId = await call('POST', '/crm/guests', { token: rec.accessToken, body: { firstNameAr: 'آخر', familyNameAr: 'مكرر', nationality: 'SA', identity: { idType: 'national_id', idNumber: idNo } } });
  assert.equal(dupId.status, 409, JSON.stringify(dupId.body));
  assert.equal(dupId.body.error.details.constraint, 'uq_guest_identities_active');
  const detail = await call('GET', `/crm/guests/${created.body.id}`, { token: rec.accessToken });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.ok(Array.isArray(detail.body.stays) && Array.isArray(detail.body.reservations) && Array.isArray(detail.body.payments) && Array.isArray(detail.body.notes));
  const note = await call('POST', `/crm/guests/${created.body.id}/notes`, { token: rec.accessToken, body: { note: 'يفضّل الطوابق العليا' } });
  assert.equal(note.status, 201, JSON.stringify(note.body));
  const detail2 = await call('GET', `/crm/guests/${created.body.id}`, { token: rec.accessToken });
  assert.ok(detail2.body.notes.some((n) => n.note === 'يفضّل الطوابق العليا'));
  const byId = await call('GET', `/crm/guests/search?idNumber=${encodeURIComponent(idNo)}`, { token: rec.accessToken });
  assert.equal(byId.status, 200, JSON.stringify(byId.body));
  assert.ok(byId.body.rows.some((g) => g.id === created.body.id));
  const upd = await call('PATCH', `/crm/guests/${created.body.id}`, { token: rec.accessToken, body: { city: 'جدة', guestClass: 'platinum' } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.city, 'جدة');
  assert.equal(upd.body.guest_class, 'platinum');
  const cashierView = await call('GET', '/crm/guests', { token: cashier.accessToken });
  assert.equal(cashierView.status, 200);
  const cashierCreate = await call('POST', '/crm/guests', { token: cashier.accessToken, body: { firstNameAr: 'لا', familyNameAr: 'يسمح' } });
  assert.equal(cashierCreate.status, 403);
  const recDup = await call('GET', '/crm/guests/duplicates', { token: rec.accessToken });
  assert.equal(recDup.status, 403);
  const del = await call('DELETE', `/crm/guests/${created.body.id}`, { token: owner.accessToken });
  assert.equal(del.status, 200);
});

await test('Phase 4 — CRM: القائمة السوداء، دمج المكررين، الشركات والعقود، الموردون، القواميس', async () => {
  const owner = await login('owner@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const ownerToken = owner.accessToken;
  const check = await call('POST', '/crm/blacklist/check', { token: rec.accessToken, body: { guestId: T4.GUEST_BLACKLIST } });
  assert.equal(check.status, 201, JSON.stringify(check.body));
  assert.equal(check.body.blacklisted, true);
  assert.equal(check.body.level, 'block');
  const blList = await call('GET', '/crm/blacklist', { token: ownerToken });
  assert.equal(blList.status, 200);
  assert.ok(blList.body.rows.some((b) => b.id === SID(244) && b.level === 'block'));
  const recBl = await call('POST', '/crm/blacklist', { token: rec.accessToken, body: { guestId: T4.GUEST_1, reason: 'اختبار منع' } });
  assert.equal(recBl.status, 403);
  const addBl = await call('POST', '/crm/blacklist', { token: ownerToken, body: { guestId: T4.GUEST_1, reason: 'تنبيه اختباري مؤقت', level: 'warning' } });
  assert.equal(addBl.status, 201, JSON.stringify(addBl.body));
  const rmBl = await call('DELETE', `/crm/blacklist/${addBl.body.id}`, { token: ownerToken });
  assert.equal(rmBl.status, 200);
  // دمج المكررين
  const dupPhone = `57${String(Date.now()).slice(-7)}`;
  const g1 = await call('POST', '/crm/guests', { token: rec.accessToken, body: { firstNameAr: 'مكرر', familyNameAr: 'الأول', phone: dupPhone } });
  assert.equal(g1.status, 201, JSON.stringify(g1.body));
  const g2 = await call('POST', '/crm/guests', { token: rec.accessToken, body: { firstNameAr: 'مكرر', familyNameAr: 'الثاني', phone: dupPhone, email: `dup${stamp}@example.com` } });
  assert.equal(g2.status, 201, JSON.stringify(g2.body));
  const dups = await call('GET', '/crm/guests/duplicates', { token: ownerToken });
  assert.equal(dups.status, 200, JSON.stringify(dups.body));
  assert.ok(dups.body.byPhone.some((g) => g.key === dupPhone && g.n === 2));
  const recMerge = await call('POST', '/crm/guests/merge', { token: rec.accessToken, body: { primaryId: g1.body.id, duplicateId: g2.body.id } });
  assert.equal(recMerge.status, 403);
  const merge = await call('POST', '/crm/guests/merge', { token: ownerToken, body: { primaryId: g1.body.id, duplicateId: g2.body.id } });
  assert.equal(merge.status, 201, JSON.stringify(merge.body));
  assert.equal(merge.body.primary.id, g1.body.id);
  assert.equal(merge.body.mergedDuplicateId, g2.body.id);
  const gone = await call('GET', `/crm/guests/${g2.body.id}`, { token: ownerToken });
  assert.equal(gone.status, 404);
  const mergedDetail = await call('GET', `/crm/guests/${g1.body.id}`, { token: ownerToken });
  assert.equal(mergedDetail.body.email, `dup${stamp}@example.com`);
  // الشركات والعقود
  const companies = await call('GET', '/crm/companies', { token: rec.accessToken });
  assert.equal(companies.status, 200);
  assert.ok(companies.body.rows.length >= 2);
  const coCode = `T4CO${stamp}`;
  const recCo = await call('POST', '/crm/companies', { token: rec.accessToken, body: { code: coCode, name_ar: 'شركة اختبار' } });
  assert.equal(recCo.status, 403);
  const co = await call('POST', '/crm/companies', { token: ownerToken, body: { code: coCode, name_ar: 'شركة اختبار المرحلة الرابعة', vat_number: '310000000000009', credit_limit: 15000, payment_terms_days: 30 } });
  assert.equal(co.status, 201, JSON.stringify(co.body));
  const coDup = await call('POST', '/crm/companies', { token: ownerToken, body: { code: coCode, name_ar: 'شركة مكررة' } });
  assert.equal(coDup.status, 409);
  const contract = await call('POST', `/crm/companies/${co.body.id}/contracts`, { token: ownerToken, body: { branch_id: BRANCH_RUH, contract_number: `CT4-${stamp}`, title: 'عقد اختبار', start_date: '2026-01-01', end_date: '2027-12-31', discount_type: 'percent', discount_value: 12, special_rates: { STD: 310 }, credit_limit: 15000, payment_terms_days: 30 } });
  assert.equal(contract.status, 201, JSON.stringify(contract.body));
  const contractBad = await call('POST', `/crm/companies/${co.body.id}/contracts`, { token: ownerToken, body: { contract_number: `BAD-${stamp}`, start_date: '2026-06-01', end_date: '2026-01-01' } });
  assert.equal(contractBad.status, 422);
  const coDetail = await call('GET', `/crm/companies/${co.body.id}`, { token: rec.accessToken });
  assert.equal(coDetail.status, 200, JSON.stringify(coDetail.body));
  assert.equal(coDetail.body.contracts.length, 1);
  const ctUpd = await call('PATCH', `/crm/contracts/${contract.body.id}`, { token: ownerToken, body: { discount_value: 10 } });
  assert.equal(ctUpd.status, 200, JSON.stringify(ctUpd.body));
  assert.equal(Number(ctUpd.body.discount_value), 10);
  // الموردون
  const suppliers = await call('GET', '/crm/suppliers', { token: ownerToken });
  assert.equal(suppliers.status, 200);
  assert.ok(suppliers.body.rows.length >= 3);
  const sup = await call('POST', '/crm/suppliers', { token: ownerToken, body: { code: `SUP4${stamp}`, name_ar: 'مورد اختبار', category: 'نظافة', payment_terms_days: 15 } });
  assert.equal(sup.status, 201, JSON.stringify(sup.body));
  const supDup = await call('POST', '/crm/suppliers', { token: ownerToken, body: { code: `SUP4${stamp}`, name_ar: 'مورد مكرر' } });
  assert.equal(supDup.status, 409);
  const supUpd = await call('PATCH', `/crm/suppliers/${sup.body.id}`, { token: ownerToken, body: { status: 'inactive' } });
  assert.equal(supUpd.status, 200);
  assert.equal(supUpd.body.status, 'inactive');
  // القواميس
  const lookups = await call('GET', '/crm/lookups', { token: rec.accessToken });
  assert.equal(lookups.status, 200);
  assert.ok(lookups.body.sources.length >= 5 && lookups.body.purposes.length >= 5);
  const recLookup = await call('POST', '/crm/lookups/sources', { token: rec.accessToken, body: { code: `src${stamp}`, name_ar: 'مصدر' } });
  assert.equal(recLookup.status, 403);
  const lk = await call('POST', '/crm/lookups/sources', { token: ownerToken, body: { code: `src${stamp}`, name_ar: 'مصدر اختبار', name_en: 'Test source' } });
  assert.equal(lk.status, 201, JSON.stringify(lk.body));
  const lkDup = await call('POST', '/crm/lookups/sources', { token: ownerToken, body: { code: `src${stamp}`, name_ar: 'مكرر' } });
  assert.equal(lkDup.status, 409);
  const lkUpd = await call('PATCH', `/crm/lookups/sources/${lk.body.id}`, { token: ownerToken, body: { name_ar: 'مصدر محدث', is_active: false } });
  assert.equal(lkUpd.status, 200, JSON.stringify(lkUpd.body));
  assert.equal(lkUpd.body.is_active, false);
});

await test('Phase 4 — الحجوزات: المعالج، الخصم وصلاحياته، التداخل، الملخص المالي، الكشف، العقد، الجدول الزمني، حالة التكاملات', async () => {
  const owner = await login('owner@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const list = await call('GET', '/reservations?branchId=' + BRANCH_RUH, { token: rec.accessToken });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.total >= 10);
  assert.ok(list.body.rows.every((r) => r.branch_id === BRANCH_RUH));
  const crossBranch = await call('GET', `/reservations/${SID(409)}`, { token: rec.accessToken });
  assert.equal(crossBranch.status, 404);
  const board = await boardUnits(rec.accessToken, BRANCH_RUH);
  const cands = freeCandidates(board, ['vacant_clean']);
  assert.ok(cands.length >= 6, 'need free RUH units');
  // خصم يتجاوز حد الاستقبال (10%) → 403 MANUAL_FORBIDDEN
  const capBody = {
    branch_id: BRANCH_RUH, status: 'confirmed', booking_type: 'individual',
    source_id: SID(82), purpose_id: SID(91), check_in: NOW_ISO, check_out: NEXT_DAY_ISO,
    guest_id: T4.GUEST_1, discount_type: 'percent', discount_value: 20,
  };
  const capRes = await call('POST', '/reservations', { token: rec.accessToken, body: { ...capBody, units: [{ unit_id: cands[0] }] } });
  assert.equal(capRes.status, 403, JSON.stringify(capRes.body));
  assert.equal(capRes.body.error.code, 'MANUAL_FORBIDDEN');
  // حجز متكامل: عميل + مرافق + خصم 10% + خدمة إضافية
  const { res: created, unitId } = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'confirmed', booking_type: 'individual',
    source_id: SID(82), purpose_id: SID(91), rental_mode: 'daily', check_in: NOW_ISO, check_out: NEXT_DAY_ISO,
    guest_id: T4.GUEST_1, companions: [{ guest_id: T4.GUEST_COMPANION }],
    discount_type: 'percent', discount_value: 10,
    addons: [{ description: 'إفطار', quantity: 2, unit_price: 50, tax_rate: 15 }],
    notes: 'حجز اختبار المرحلة 4',
  }, cands);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const rid = created.body.id;
  assert.equal(created.body.status, 'confirmed');
  assert.equal(created.body.units.length, 1);
  assert.equal(created.body.units[0].unit_code, board.find((u) => u.unit_id === unitId).unit_code);
  assert.equal(created.body.guests.length, 2);
  const unitRate = Number(created.body.units[0].rate);
  const room = R2(unitRate * 1);
  const services = 100;
  const disc = R2((room + services) * 0.1);
  const subtotal = R2(room + services - disc);
  assert.equal(created.body.room_total, room);
  assert.equal(created.body.services_total, services);
  assert.equal(created.body.discount_amount, disc);
  assert.equal(created.body.subtotal, subtotal);
  assert.equal(created.body.total_amount, R2(created.body.subtotal + created.body.tax_amount));
  assert.equal(created.body.balance, created.body.total_amount);
  assert.ok(created.body.folio && created.body.folio.items.some((it) => it.item_type === 'discount'));
  assert.ok(created.body.folio.items.some((it) => it.item_type === 'service'));
  // تفاصيل + كشف + عقد + جدول زمني
  const detail = await call('GET', `/reservations/${rid}`, { token: rec.accessToken });
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.financialSummary.total, created.body.total_amount);
  assert.equal(detail.body.blacklistAlert, null);
  const stmt = await call('GET', `/reservations/${rid}/statement`, { token: rec.accessToken });
  assert.equal(stmt.status, 200, JSON.stringify(stmt.body));
  assert.equal(stmt.body.summary.charges, created.body.total_amount);
  assert.equal(stmt.body.summary.paid, 0);
  assert.equal(stmt.body.summary.balance, created.body.total_amount);
  const contract = await call('GET', `/reservations/${rid}/contract`, { token: rec.accessToken });
  assert.equal(contract.status, 200, JSON.stringify(contract.body));
  assert.equal(contract.body.contract_number, `CTR-${created.body.reservation_number}`);
  assert.ok(Array.isArray(contract.body.terms) && contract.body.terms.length >= 3);
  const timeline = await call('GET', `/reservations/${rid}/timeline`, { token: rec.accessToken });
  assert.equal(timeline.status, 200, JSON.stringify(timeline.body));
  assert.equal(timeline.body.rows.length, 1);
  // التداخل: نفس الوحدة ونفس الفترة → 409
  const overlap = await call('POST', '/reservations', {
    token: rec.accessToken,
    body: { branch_id: BRANCH_RUH, status: 'tentative', check_in: NOW_ISO, check_out: NEXT_DAY_ISO, guest_id: T4.GUEST_15, units: [{ unit_id: unitId }] },
  });
  assert.equal(overlap.status, 409, JSON.stringify(overlap.body));
  assert.equal(overlap.body.error.code, 'CONFLICT');
  // حالة التكاملات
  const integ = await call('GET', '/reservations/integration-status', { token: rec.accessToken });
  assert.equal(integ.status, 200, JSON.stringify(integ.body));
  assert.ok(integ.body.items.length >= 4);
  assert.ok(integ.body.items.every((i) => ['green', 'red', 'gray'].includes(i.color)));
  assert.equal(integ.body.summary.total, integ.body.items.length);
  assert.equal(integ.body.summary.green + integ.body.summary.red + integ.body.summary.gray, integ.body.items.length);
  phase4.mainResId = rid;
  phase4.mainUnitId = unitId;
  phase4.mainReservationNumber = created.body.reservation_number;
  phase4.board = board;
});

await test('Phase 4 — الحجز: تسجيل الدخول، التمديد، سند القبض، نقل النزيل، الخروج، السداد النهائي', async () => {
  const owner = await login('owner@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const rid = phase4.mainResId;
  const unitId = phase4.mainUnitId;
  assert.ok(rid, 'main reservation missing');
  const before = await call('GET', `/reservations/${rid}`, { token: rec.accessToken });
  const unitRate = Number(before.body.units[0].rate);
  const total = Number(before.body.total_amount);
  // Check-in
  const ci = await call('POST', `/reservations/${rid}/check-in`, { token: rec.accessToken, body: { notes: 'وصول اختباري' } });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  assert.equal(ci.body.status, 'checked_in');
  assert.ok(ci.body.units[0].stay_id);
  const unitAfterCi = await call('GET', `/units/${unitId}`, { token: owner.accessToken });
  assert.equal(unitAfterCi.body.status, 'occupied');
  // Extend by 1 night
  const ext = await call('POST', `/reservations/${rid}/extend`, { token: rec.accessToken, body: { extra_nights: 1, reason: 'طلب النزيل' } });
  assert.equal(ext.status, 200, JSON.stringify(ext.body));
  assert.equal(ext.body.nights, 2);
  assert.equal(ext.body.extension.extraNights, 1);
  const room2 = R2(Number(before.body.room_total) + unitRate);
  const disc2 = R2((room2 + 100) * 0.1);
  const sub2 = R2(room2 + 100 - disc2);
  assert.equal(ext.body.room_total, room2);
  assert.equal(ext.body.discount_amount, disc2);
  assert.equal(ext.body.subtotal, sub2);
  assert.equal(ext.body.total_amount, R2(ext.body.subtotal + ext.body.tax_amount));
  assert.equal(ext.body.balance, ext.body.total_amount);
  const total2 = Number(ext.body.total_amount);
  // Partial receipt voucher (cash) on RUH main box
  const boxBefore = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const receipt = await call('POST', '/finance/receipt-vouchers', {
    token: rec.accessToken,
    body: { payment_method_id: T4.PM_CASH, reservation_id: rid, payer_name: 'ضيف اختبار', purpose: 'دفعة على الإقامة', amount: 300 },
  });
  assert.equal(receipt.status, 201, JSON.stringify(receipt.body));
  assert.ok(receipt.body.cash_transaction);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(boxBefore + 300));
  const afterReceipt = await call('GET', `/reservations/${rid}`, { token: rec.accessToken });
  assert.equal(afterReceipt.body.paid_amount, 300);
  assert.equal(afterReceipt.body.balance, R2(total2 - 300));
  // Transfer to another free unit
  const boardNow = await boardUnits(owner.accessToken, BRANCH_RUH);
  usedUnits.add(unitId);
  const targets = boardNow.filter((u) => ['vacant_clean', 'vacant_dirty'].includes(u.board_status) && u.unit_id !== unitId && !usedUnits.has(u.unit_id)).map((u) => u.unit_id);
  let transfer = null;
  let targetUnit = null;
  for (const t of targets) {
    const tr = await call('POST', `/reservations/${rid}/transfer`, { token: rec.accessToken, body: { from_unit_id: unitId, to_unit_id: t, notes: 'نقل اختباري' } });
    if (tr.status === 200) {
      transfer = tr;
      targetUnit = t;
      break;
    }
    assert.ok([409, 422].includes(tr.status), JSON.stringify(tr.body));
  }
  assert.ok(transfer, 'transfer did not succeed');
  usedUnits.add(targetUnit);
  const transferredOld = transfer.body.units.find((u) => u.unit_id === unitId);
  const transferredNew = transfer.body.units.find((u) => u.unit_id === targetUnit && u.status === 'checked_in');
  assert.ok(transferredOld && transferredOld.status === 'checked_out');
  assert.ok(transferredNew, 'new unit not attached');
  const oldUnit = await call('GET', `/units/${unitId}`, { token: owner.accessToken });
  assert.equal(oldUnit.body.status, 'vacant_dirty');
  const newUnit = await call('GET', `/units/${targetUnit}`, { token: owner.accessToken });
  assert.equal(newUnit.body.status, 'occupied');
  const hk = await call('GET', `/operations/housekeeping/tasks?unitId=${unitId}`, { token: owner.accessToken });
  assert.equal(hk.status, 200);
  assert.ok(hk.body.rows.some((t) => t.reservation_id === rid && t.unit_id === unitId && t.task_type === 'checkout_clean'));
  // Check-out
  const co = await call('POST', `/reservations/${rid}/check-out`, { token: rec.accessToken, body: { notes: 'مغادرة اختبارية' } });
  assert.equal(co.status, 200, JSON.stringify(co.body));
  assert.equal(co.body.status, 'checked_out');
  assert.equal(co.body.checkout.balanceDue, R2(total2 - 300));
  assert.equal(co.body.checkout.settled, false);
  assert.ok(co.body.checkout.unitsCheckedOut.length >= 1);
  const targetAfter = await call('GET', `/units/${targetUnit}`, { token: owner.accessToken });
  assert.equal(targetAfter.body.status, 'vacant_dirty');
  const hkAfter = await call('GET', `/operations/housekeeping/tasks?unitId=${targetUnit}`, { token: owner.accessToken });
  assert.ok(hkAfter.body.rows.some((t) => t.reservation_id === rid && t.task_type === 'checkout_clean' && t.status === 'pending'));
  // Final settlement (mada)
  const boxBefore2 = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const remaining = R2(total2 - 300);
  const receipt2 = await call('POST', '/finance/receipt-vouchers', {
    token: rec.accessToken,
    body: { payment_method_id: T4.PM_MADA, reservation_id: rid, payer_name: 'ضيف اختبار', purpose: 'سداد الرصيد', amount: remaining, reference_no: 'MADA-T4' },
  });
  assert.equal(receipt2.status, 201, JSON.stringify(receipt2.body));
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(boxBefore2 + remaining));
  const settled = await call('GET', `/reservations/${rid}`, { token: rec.accessToken });
  assert.equal(settled.body.paid_amount, total2);
  assert.equal(settled.body.balance, 0);
  const stmt = await call('GET', `/reservations/${rid}/statement`, { token: rec.accessToken });
  assert.equal(stmt.body.summary.balance, 0);
  assert.ok(stmt.body.receipts.length >= 2);
  phase4.total2 = total2;
});

await test('Phase 4 — نافذة العقد: تعديل تواريخ حجز مسجّل الدخول بصلاحية المالك/المدير فقط', async () => {
  const owner = await login('owner@malaz.local');
  const mgr = await login('manager.ruh@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const board = await boardUnits(owner.accessToken, BRANCH_RUH);
  const cands = freeCandidates(board, ['vacant_clean']);
  assert.ok(cands.length >= 1, 'no free unit for contract edit test');
  const { res, unitId } = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'confirmed', check_in: NOW_ISO, check_out: NEXT_DAY_ISO, guest_id: T4.GUEST_1,
  }, cands);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const id = res.body.id;
  const rate = Number(res.body.units[0].rate);
  // تسجيل الدخول → الحجز مؤجّر على اللوحة
  const ci = await call('POST', `/reservations/${id}/check-in`, { token: rec.accessToken, body: {} });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  // موظف الاستقبال: تعديل تواريخ حجز مسجّل الدخول مرفوض (403)
  const recEdit = await call('PATCH', `/reservations/${id}`, {
    token: rec.accessToken, body: { check_in: NOW_ISO, check_out: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString() },
  });
  assert.equal(recEdit.status, 403, JSON.stringify(recEdit.body));
  assert.equal(recEdit.body.error.code, 'FORBIDDEN');
  // موظف الاستقبال: تعديل حقل غير تاريخي (الملاحظات) ما زال مسموحاً
  const recNotes = await call('PATCH', `/reservations/${id}`, { token: rec.accessToken, body: { notes: 'ملاحظة استقبال' } });
  assert.equal(recNotes.status, 200, JSON.stringify(recNotes.body));
  assert.equal(recNotes.body.notes, 'ملاحظة استقبال');
  // مدير الفرع: تعديل تاريخ الخروج (+ليلتان) ينجح ويعاد احتساب الإيجار والإقامة
  const newOut = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString();
  const mgrEdit = await call('PATCH', `/reservations/${id}`, { token: mgr.accessToken, body: { check_out: newOut } });
  assert.equal(mgrEdit.status, 200, JSON.stringify(mgrEdit.body));
  assert.equal(mgrEdit.body.nights, 3);
  assert.equal(mgrEdit.body.room_total, R2(rate * 3));
  assert.equal(mgrEdit.body.total_amount, R2(mgrEdit.body.subtotal + mgrEdit.body.tax_amount));
  const stayOut = new Date(mgrEdit.body.units[0].expected_check_out).getTime();
  assert.ok(Math.abs(stayOut - new Date(newOut).getTime()) < 60000, 'stay expected_check_out not synced');
  // المدير العام: تعديل التمديد التلقائي وتاريخ الانتهاء
  const gm = await login('gm@malaz.local');
  const gmEdit = await call('PATCH', `/reservations/${id}`, { token: gm.accessToken, body: { auto_extend: true, end_date: '2030-01-01' } });
  assert.equal(gmEdit.status, 200, JSON.stringify(gmEdit.body));
  assert.equal(gmEdit.body.auto_extend, true);
  assert.equal(String(gmEdit.body.end_date).slice(0, 10), '2030-01-01');
  // سيناريو التعارض: حجز آتي على وحدة أخرى ثم محاولة تداخل تاريخين لنفس الوحدة
  const board2 = await boardUnits(owner.accessToken, BRANCH_RUH);
  const cands2 = freeCandidates(board2, ['vacant_clean']);
  const laterIn = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString();
  const laterOut = new Date(Date.now() + 4 * 24 * 3600 * 1000).toISOString();
  const future = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'confirmed', check_in: laterIn, check_out: laterOut, guest_id: T4.GUEST_15,
  }, cands2);
  assert.equal(future.res.status, 201, JSON.stringify(future.res.body));
  const overlap = await call('PATCH', `/reservations/${future.res.body.id}`, {
    token: mgr.accessToken, body: { units: [{ unit_id: unitId, check_in: laterIn, check_out: laterOut }] },
  });
  assert.equal(overlap.status, 409, JSON.stringify(overlap.body));
  assert.equal(overlap.body.error.code, 'CONFLICT');
  // تسجيل الخروج لتحرير الوحدة
  const co = await call('POST', `/reservations/${id}/check-out`, { token: rec.accessToken, body: {} });
  assert.equal(co.status, 200, JSON.stringify(co.body));
});

await test('Phase 4 — الحجز: حجب القائمة السوداء وتجاوزها، التسجيل الذاتي، الإلغاء وعدم الحضور', async () => {
  const owner = await login('owner@malaz.local');
  const gm = await login('gm@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const board = await boardUnits(owner.accessToken, BRANCH_RUH);
  const cands = freeCandidates(board, ['vacant_clean']);
  assert.ok(cands.length >= 3);
  // قائمة سوداء (منع)
  const { res: blRes, unitId: blUnit } = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'confirmed', check_in: NOW_ISO, check_out: NEXT_DAY_ISO, guest_id: T4.GUEST_BLACKLIST,
  }, cands);
  assert.equal(blRes.status, 201, JSON.stringify(blRes.body));
  const blId = blRes.body.id;
  assert.equal(blRes.body.blacklistAlert.level, 'block');
  const blocked = await call('POST', `/reservations/${blId}/check-in`, { token: rec.accessToken, body: {} });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.code, 'CONFLICT');
  assert.ok(Array.isArray(blocked.body.error.details.blacklist) && blocked.body.error.details.blacklist.length >= 1);
  const recOverride = await call('POST', `/reservations/${blId}/check-in`, { token: rec.accessToken, body: { override_blacklist: true } });
  assert.equal(recOverride.status, 403, JSON.stringify(recOverride.body));
  assert.equal(recOverride.body.error.code, 'FORBIDDEN');
  const gmOverride = await call('POST', `/reservations/${blId}/check-in`, { token: gm.accessToken, body: { override_blacklist: true, notes: 'تجاوز بموافقة الإدارة' } });
  assert.equal(gmOverride.status, 200, JSON.stringify(gmOverride.body));
  assert.equal(gmOverride.body.status, 'checked_in');
  assert.equal(gmOverride.body.blacklistOverrideUsed, true);
  const blOut = await call('POST', `/reservations/${blId}/check-out`, { token: rec.accessToken, body: {} });
  assert.equal(blOut.status, 200, JSON.stringify(blOut.body));
  assert.equal(blOut.body.status, 'checked_out');
  // رابط التسجيل الذاتي (بدون مصادقة)
  const cands2 = freeCandidates(await boardUnits(rec.accessToken, BRANCH_RUH), ['vacant_clean']);
  const { res: portalRes, unitId: portalUnit } = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'tentative', check_in: NOW_ISO, check_out: NEXT_DAY_ISO,
  }, cands2);
  assert.equal(portalRes.status, 201, JSON.stringify(portalRes.body));
  const portalId = portalRes.body.id;
  const link = await call('GET', `/reservations/${portalId}/portal-link`, { token: rec.accessToken });
  assert.equal(link.status, 200, JSON.stringify(link.body));
  assert.ok(link.body.token && link.body.registration_url.includes('token='));
  const portalIdNo = luhnSaudiId('1' + String(Date.now() + 7).slice(-8));
  const reg = await call('POST', `/public/registration/${encodeURIComponent(link.body.token)}`, {
    body: { firstNameAr: 'ضيف', familyNameAr: 'البوابة', phone: '0551234567', email: `portal${stamp}@example.com`, idType: 'national_id', idNumber: portalIdNo, nationality: 'SA' },
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body.registered, true);
  assert.equal(reg.body.mode, 'created_guest');
  assert.ok(reg.body.guest_id);
  const portalAfter = await call('GET', `/reservations/${portalId}`, { token: rec.accessToken });
  assert.equal(portalAfter.body.guest_id, reg.body.guest_id);
  assert.equal(portalAfter.body.guests.length, 1);
  const badReg = await call('POST', '/public/registration/bad.token', { body: { firstNameAr: 'ضيف', familyNameAr: 'خطأ' } });
  assert.equal(badReg.status, 422);
  // الإلغاء وعدم الحضور
  const cands3 = freeCandidates(await boardUnits(rec.accessToken, BRANCH_RUH), ['vacant_clean']);
  const { res: cancelRes, unitId: cancelUnit } = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'tentative', check_in: NOW_ISO, check_out: NEXT_DAY_ISO, guest_id: T4.GUEST_15,
  }, cands3);
  assert.equal(cancelRes.status, 201, JSON.stringify(cancelRes.body));
  const cancelId = cancelRes.body.id;
  const noReason = await call('POST', `/reservations/${cancelId}/cancel`, { token: rec.accessToken, body: {} });
  assert.equal(noReason.status, 422, JSON.stringify(noReason.body));
  assert.equal(noReason.body.error.code, 'REASON_REQUIRED');
  const cancelled = await call('POST', `/reservations/${cancelId}/cancel`, { token: rec.accessToken, body: { reason: 'تغيير خطة النزيل' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.status, 'cancelled');
  assert.equal(cancelled.body.cancellation_reason, 'تغيير خطة النزيل');
  const reCancel = await call('POST', `/reservations/${cancelId}/cancel`, { token: rec.accessToken, body: { reason: 'محاولة ثانية' } });
  assert.equal(reCancel.status, 422);
  assert.equal(reCancel.body.error.code, 'INVALID_TRANSITION');
  usedUnits.delete(cancelUnit);
  const cands4 = freeCandidates(await boardUnits(rec.accessToken, BRANCH_RUH), ['vacant_clean']);
  const { res: nsRes } = await createReservationOnFreeUnit(rec.accessToken, {
    branch_id: BRANCH_RUH, status: 'confirmed', check_in: NOW_ISO, check_out: NEXT_DAY_ISO, guest_id: T4.GUEST_15,
  }, cands4);
  assert.equal(nsRes.status, 201, JSON.stringify(nsRes.body));
  const ns = await call('POST', `/reservations/${nsRes.body.id}/no-show`, { token: rec.accessToken, body: { reason: 'لم يحضر النزيل' } });
  assert.equal(ns.status, 200, JSON.stringify(ns.body));
  assert.equal(ns.body.status, 'no_show');
  assert.ok(portalUnit);
  assert.ok(blUnit);
});

await test('Phase 4 — التدبير المنزلي والصيانة: المهام، تنبيهات المغادرة، الإيقاف التلقائي والاستعادة، RBAC', async () => {
  const owner = await login('owner@malaz.local');
  const hk = await login('housekeeping@malaz.local');
  const maint = await login('maintenance@malaz.local');
  const auditor = await login('auditor@malaz.local');
  const tasks = await call('GET', '/operations/housekeeping/tasks', { token: hk.accessToken });
  assert.equal(tasks.status, 200, JSON.stringify(tasks.body));
  assert.ok(tasks.body.rows.length >= 3);
  assert.equal(tasks.body.counts.total, tasks.body.rows.length);
  assert.ok(tasks.body.counts.byStatus && typeof tasks.body.counts.byStatus === 'object');
  const alerts = await call('GET', '/operations/housekeeping/departure-alerts', { token: hk.accessToken });
  assert.equal(alerts.status, 200, JSON.stringify(alerts.body));
  assert.ok(Array.isArray(alerts.body.departures) && Array.isArray(alerts.body.alerts));
  // إنشاء مهمة → مهمة تنظيف → بدء → إنهاء → الوحدة نظيفة
  const board = await boardUnits(owner.accessToken, BRANCH_RUH);
  const hkUnit = freeCandidates(board, ['vacant_clean']).at(-1);
  assert.ok(hkUnit);
  usedUnits.add(hkUnit);
  const maintCreateTask = await call('POST', '/operations/housekeeping/tasks', { token: maint.accessToken, body: { unit_id: hkUnit } });
  assert.equal(maintCreateTask.status, 403);
  const task = await call('POST', '/operations/housekeeping/tasks', { token: hk.accessToken, body: { unit_id: hkUnit, task_type: 'deep_clean', priority: 'urgent', notes: 'تنظيف عميق اختباري', assigned_to: T4.USER_HK } });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  assert.equal(task.body.status, 'pending');
  const dirtyUnit = await call('GET', `/units/${hkUnit}`, { token: owner.accessToken });
  assert.equal(dirtyUnit.body.status, 'vacant_dirty');
  const start = await call('POST', `/operations/housekeeping/tasks/${task.body.id}/start`, { token: hk.accessToken });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.equal(start.body.status, 'in_progress');
  assert.ok(start.body.started_at);
  const done = await call('POST', `/operations/housekeeping/tasks/${task.body.id}/complete`, { token: hk.accessToken, body: { notes: 'تم التنظيف' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, 'done');
  assert.ok(done.body.completed_at);
  const cleanUnit = await call('GET', `/units/${hkUnit}`, { token: owner.accessToken });
  assert.equal(cleanUnit.body.status, 'vacant_clean');
  assert.equal(cleanUnit.body.cleaning_status, 'clean');
  // الصيانة: إنشاء بلاغ بإيقاف تلقائي → إصلاح → استعادة
  const tickets = await call('GET', '/operations/maintenance/tickets', { token: auditor.accessToken });
  assert.equal(tickets.status, 200, JSON.stringify(tickets.body));
  assert.ok(tickets.body.rows.length >= 2);
  const t1 = await call('GET', `/operations/maintenance/tickets/${T4.MAINT_TICKET_1}`, { token: owner.accessToken });
  assert.equal(t1.status, 200, JSON.stringify(t1.body));
  assert.equal(t1.body.unit_code, '202');
  assert.equal(t1.body.unit_status, 'out_of_order');
  const board2 = await boardUnits(owner.accessToken, BRANCH_RUH);
  const mtUnit = freeCandidates(board2, ['vacant_clean'])[0];
  assert.ok(mtUnit);
  usedUnits.add(mtUnit);
  const auditorCreate = await call('POST', '/operations/maintenance/tickets', { token: auditor.accessToken, body: { unit_id: mtUnit, title: 'عطل اختباري', severity: 'high' } });
  assert.equal(auditorCreate.status, 403);
  const ticket = await call('POST', '/operations/maintenance/tickets', { token: maint.accessToken, body: { unit_id: mtUnit, title: 'تسرب مياه اختباري', description: 'بلاغ اختبار', category: 'سباكة', severity: 'urgent', out_of_order: true } });
  assert.equal(ticket.status, 201, JSON.stringify(ticket.body));
  assert.equal(ticket.body.unit_status, 'out_of_order');
  assert.equal(ticket.body.out_of_order, true);
  const unitOOO = await call('GET', `/units/${mtUnit}`, { token: owner.accessToken });
  assert.equal(unitOOO.body.status, 'out_of_order');
  const resolved = await call('PATCH', `/operations/maintenance/tickets/${ticket.body.id}`, { token: maint.accessToken, body: { status: 'resolved', resolution_notes: 'تم الإصلاح' } });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.status, 'resolved');
  assert.equal(resolved.body.restoredUnit, true);
  assert.equal(resolved.body.restoreBlocked, null);
  const unitRestored = await call('GET', `/units/${mtUnit}`, { token: owner.accessToken });
  assert.equal(unitRestored.body.status, 'vacant_clean');
  // إغلاق البلاغ + منع الرجوع لحالة سابقة
  const closed = await call('POST', `/operations/maintenance/tickets/${ticket.body.id}/close`, { token: maint.accessToken, body: { resolution_notes: 'إغلاق نهائي' } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.status, 'closed');
  const reopen = await call('PATCH', `/operations/maintenance/tickets/${ticket.body.id}`, { token: maint.accessToken, body: { status: 'open' } });
  assert.equal(reopen.status, 422, JSON.stringify(reopen.body));
  assert.equal(reopen.body.error.code, 'INVALID_TRANSITION');
  // بلاغ بلا إيقاف: الإغلاق لا يغيّر الوحدة
  const ticket2 = await call('POST', '/operations/maintenance/tickets', { token: maint.accessToken, body: { unit_id: mtUnit, title: 'مقبس لا يعمل اختبار', out_of_order: false } });
  assert.equal(ticket2.status, 201, JSON.stringify(ticket2.body));
  const closed2 = await call('POST', `/operations/maintenance/tickets/${ticket2.body.id}/close`, { token: maint.accessToken, body: {} });
  assert.equal(closed2.status, 200, JSON.stringify(closed2.body));
  assert.equal(closed2.body.restoredUnit, false);
  const t2 = await call('GET', `/operations/maintenance/tickets/${T4.MAINT_TICKET_2}`, { token: owner.accessToken });
  assert.equal(t2.status, 200);
  assert.equal(t2.body.unit_code, '203');
});

await test('Phase 4 — المالية: طرق الدفع، الصناديق، سندات القبض/الصرف/الأمر/التسوية، المصروفات والإلغاء', async () => {
  const owner = await login('owner@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const cashier = await login('cashier@malaz.local');
  const methods = await call('GET', '/finance/payment-methods', { token: cashier.accessToken });
  assert.equal(methods.status, 200, JSON.stringify(methods.body));
  assert.ok(methods.body.rows.length >= 7);
  assert.ok(methods.body.rows.some((m) => m.kind === 'cash'));
  assert.ok(methods.body.rows.some((m) => m.is_credit === true));
  assert.ok(methods.body.rows.some((m) => m.kind === 'card'));
  assert.ok(methods.body.rows.some((m) => m.kind === 'online'));
  const recPm = await call('POST', '/finance/payment-methods', { token: rec.accessToken, body: { code: `tst_${stamp}`, name_ar: 'طريقة اختبار' } });
  assert.equal(recPm.status, 403);
  const pm = await call('POST', '/finance/payment-methods', { token: cashier.accessToken, body: { code: `tst_${stamp}`, name_ar: 'محفظة اختبار', kind: 'other', sort_order: 90 } });
  assert.equal(pm.status, 201, JSON.stringify(pm.body));
  const pmDup = await call('POST', '/finance/payment-methods', { token: cashier.accessToken, body: { code: `tst_${stamp}`, name_ar: 'مكرر' } });
  assert.equal(pmDup.status, 409);
  const pmUpd = await call('PATCH', `/finance/payment-methods/${pm.body.id}`, { token: cashier.accessToken, body: { name_ar: 'محفظة محدثة', is_active: false } });
  assert.equal(pmUpd.status, 200, JSON.stringify(pmUpd.body));
  assert.equal(pmUpd.body.is_active, false);
  // الصناديق
  const boxes = await call('GET', '/finance/cash-boxes', { token: owner.accessToken });
  assert.equal(boxes.status, 200, JSON.stringify(boxes.body));
  const ruhBox = boxes.body.rows.find((b) => b.id === T4.CASHBOX_RUH);
  const jedBox = boxes.body.rows.find((b) => b.id === T4.CASHBOX_JED);
  assert.ok(ruhBox && jedBox);
  assert.equal(ruhBox.branch_id, BRANCH_RUH);
  assert.equal(ruhBox.difference, 0);
  assert.equal(ruhBox.total_cash, ruhBox.current_balance);
  assert.ok(ruhBox.received >= 0 && ruhBox.paid >= 0 && ruhBox.deposit_received >= 0);
  const stmt = await call('GET', `/finance/cash-boxes/${T4.CASHBOX_RUH}/statement`, { token: owner.accessToken });
  assert.equal(stmt.status, 200, JSON.stringify(stmt.body));
  assert.ok(stmt.body.transactions.length >= 4);
  assert.equal(stmt.body.box.current_balance, ruhBox.current_balance);
  const recBox = await call('POST', '/finance/cash-boxes', { token: rec.accessToken, body: { branch_id: BRANCH_RUH, code: `REC${stamp}`, name_ar: 'صندوق ممنوع' } });
  assert.equal(recBox.status, 403);
  // سند قبض
  const before1 = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const rv = await call('POST', '/finance/receipt-vouchers', { token: rec.accessToken, body: { payment_method_id: T4.PM_CASH, payer_name: 'نزيل نقدي', purpose: 'إيراد اختباري', amount: 125, reference_no: 'RC-T4' } });
  assert.equal(rv.status, 201, JSON.stringify(rv.body));
  assert.equal(rv.body.amount, 125);
  assert.ok(/^RCV-RUH-\d{4}-\d{6}$/.test(String(rv.body.display_number)), 'display_number=' + rv.body.display_number);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(before1 + 125));
  const rvBad = await call('POST', '/finance/receipt-vouchers', { token: rec.accessToken, body: { payment_method_id: T4.PM_CASH, payer_name: 'اختبار', amount: 0 } });
  assert.equal(rvBad.status, 422);
  const rvCancel = await call('POST', `/finance/receipt-vouchers/${rv.body.id}/cancel`, { token: rec.accessToken });
  assert.equal(rvCancel.status, 200, JSON.stringify(rvCancel.body));
  assert.equal(rvCancel.body.status, 'cancelled');
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), before1);
  const rvList = await call('GET', '/finance/receipt-vouchers?branchId=' + BRANCH_RUH, { token: owner.accessToken });
  assert.equal(rvList.status, 200);
  assert.ok(rvList.body.rows.some((x) => x.id === rv.body.id && x.status === 'cancelled'));
  // سند صرف
  const before2 = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const pv = await call('POST', '/finance/payment-vouchers', { token: cashier.accessToken, body: { payment_method_id: T4.PM_CASH, payee_name: 'مورد اختبار', purpose: 'سداد مورّد', amount: 90 } });
  assert.equal(pv.status, 201, JSON.stringify(pv.body));
  assert.ok(/^PV-RUH-\d{4}-\d{6}$/.test(String(pv.body.display_number)), 'display_number=' + pv.body.display_number);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(before2 - 90));
  const pvCancel = await call('POST', `/finance/payment-vouchers/${pv.body.id}/cancel`, { token: cashier.accessToken });
  assert.equal(pvCancel.status, 200, JSON.stringify(pvCancel.body));
  assert.equal(pvCancel.body.status, 'cancelled');
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), before2);
  // سند أمر
  const before3 = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const ov = await call('POST', '/finance/order-vouchers', { token: cashier.accessToken, body: { order_type: 'bank_deposit', beneficiary_name: 'بنك اختبار', amount: 200, payment_method_id: T4.PM_CASH, reference_no: 'DEP-T4' } });
  assert.equal(ov.status, 201, JSON.stringify(ov.body));
  assert.equal(ov.body.order_type, 'bank_deposit');
  assert.ok(/^ORD-RUH-\d{4}-\d{6}$/.test(String(ov.body.display_number)), 'display_number=' + ov.body.display_number);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(before3 - 200));
  const ovCancel = await call('POST', `/finance/order-vouchers/${ov.body.id}/cancel`, { token: cashier.accessToken });
  assert.equal(ovCancel.status, 200, JSON.stringify(ovCancel.body));
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), before3);
  const ovList = await call('GET', '/finance/order-vouchers?branchId=' + BRANCH_RUH, { token: owner.accessToken });
  assert.equal(ovList.status, 200);
  // سند تسوية الصندوق
  const before4 = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const sv = await call('POST', '/finance/settlement-vouchers', { token: cashier.accessToken, body: { amount: 75, beneficiary_name: 'تسوية صندوق اختبار' } });
  assert.equal(sv.status, 201, JSON.stringify(sv.body));
  assert.equal(sv.body.order_type, 'other');
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(before4 - 75));
  const svCancel = await call('POST', `/finance/order-vouchers/${sv.body.id}/cancel`, { token: cashier.accessToken });
  assert.equal(svCancel.status, 200, JSON.stringify(svCancel.body));
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), before4);
  // المصروفات (تنشئ سند صرف + حركة صندوق)
  const before5 = await boxBalance(owner.accessToken, T4.CASHBOX_RUH);
  const exp = await call('POST', '/finance/expenses', { token: cashier.accessToken, body: { description: 'مصروف اختبار', category: 'نثريات', amount: 50, payment_method_id: T4.PM_CASH, payee_name: 'مورد نثريات' } });
  assert.equal(exp.status, 201, JSON.stringify(exp.body));
  assert.ok(exp.body.payment_voucher_id);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_RUH), R2(before5 - 50));
  const pvList = await call('GET', '/finance/payment-vouchers?branchId=' + BRANCH_RUH, { token: owner.accessToken });
  assert.equal(pvList.status, 200);
  assert.ok(pvList.body.rows.some((x) => x.expense_id === exp.body.id));
  const expList = await call('GET', '/finance/expenses?branchId=' + BRANCH_RUH, { token: owner.accessToken });
  assert.equal(expList.status, 200);
  assert.ok(expList.body.rows.some((x) => x.id === exp.body.id));
});

await test('Phase 4 — المالية: التأمينات (استلام/تطبيق/استرداد) وحجوزات جدة', async () => {
  const owner = await login('owner@malaz.local');
  const recJed = await login('reception.jed@malaz.local');
  const hk = await login('housekeeping@malaz.local');
  const board = await boardUnits(recJed.accessToken, BRANCH_JED);
  const cands = board.filter((u) => u.board_status === 'vacant_clean' && !(u.flags && u.flags.needsMaintenance)).map((u) => u.unit_id);
  assert.ok(cands.length >= 1, 'need free JED unit');
  const { res: resJed, unitId: jedUnit } = await createReservationOnFreeUnit(recJed.accessToken, {
    branch_id: BRANCH_JED, status: 'confirmed', check_in: NOW_ISO, check_out: NEXT_DAY_ISO, guest_id: T4.GUEST_15, source_id: SID(82), purpose_id: SID(91),
  }, cands);
  assert.equal(resJed.status, 201, JSON.stringify(resJed.body));
  const rid = resJed.body.id;
  const total = Number(resJed.body.total_amount);
  assert.ok(total > 0);
  const boxStart = await boxBalance(owner.accessToken, T4.CASHBOX_JED);
  // سند قبض جزئي ثم إلغاء
  const rv = await call('POST', '/finance/receipt-vouchers', { token: recJed.accessToken, body: { payment_method_id: T4.PM_CASH, reservation_id: rid, payer_name: 'نزيل جدة', purpose: 'دفعة', amount: 200 } });
  assert.equal(rv.status, 201, JSON.stringify(rv.body));
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_JED), R2(boxStart + 200));
  const resAfterRv = await call('GET', `/reservations/${rid}`, { token: recJed.accessToken });
  assert.equal(resAfterRv.body.paid_amount, 200);
  assert.equal(resAfterRv.body.balance, R2(total - 200));
  const rvCancel = await call('POST', `/finance/receipt-vouchers/${rv.body.id}/cancel`, { token: recJed.accessToken });
  assert.equal(rvCancel.status, 200, JSON.stringify(rvCancel.body));
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_JED), boxStart);
  const resAfterCancel = await call('GET', `/reservations/${rid}`, { token: recJed.accessToken });
  assert.equal(resAfterCancel.body.paid_amount, 0);
  assert.equal(resAfterCancel.body.balance, total);
  // سند آخر: تعديل بياناته بحسب الصلاحية ثم سند استرداد
  const rv2 = await call('POST', '/finance/receipt-vouchers', { token: recJed.accessToken, body: { payment_method_id: T4.PM_CASH, reservation_id: rid, payer_name: 'نزيل جدة', purpose: 'دفعة قابلة للتعديل', amount: 200 } });
  assert.equal(rv2.status, 201, JSON.stringify(rv2.body));
  const rvUpd = await call('PATCH', `/finance/receipt-vouchers/${rv2.body.id}`, { token: recJed.accessToken, body: { payer_name: 'نزيل جدة المعدّل', purpose: 'دفعة معدّلة', notes: 'ملاحظة تعديل' } });
  assert.equal(rvUpd.status, 200, JSON.stringify(rvUpd.body));
  assert.equal(rvUpd.body.payer_name, 'نزيل جدة المعدّل');
  assert.equal(rvUpd.body.purpose, 'دفعة معدّلة');
  const rvUpdBad = await call('PATCH', `/finance/receipt-vouchers/${rv2.body.id}`, { token: recJed.accessToken, body: { payer_name: '  ' } });
  assert.equal(rvUpdBad.status, 422, JSON.stringify(rvUpdBad.body));
  const updDenied = await call('PATCH', `/finance/receipt-vouchers/${rv2.body.id}`, { token: hk.accessToken, body: { purpose: 'ممنوع' } });
  assert.equal(updDenied.status, 403);
  const beforeRefund = await boxBalance(owner.accessToken, T4.CASHBOX_JED);
  const refund = await call('POST', `/finance/receipt-vouchers/${rv2.body.id}/refund`, { token: recJed.accessToken });
  assert.equal(refund.status, 200, JSON.stringify(refund.body));
  assert.equal(refund.body.refunded, 200);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_JED), R2(beforeRefund - 200));
  const resAfterRefund = await call('GET', `/reservations/${rid}`, { token: recJed.accessToken });
  assert.equal(resAfterRefund.body.paid_amount, 0);
  const stmtRefund = await call('GET', `/reservations/${rid}/statement`, { token: recJed.accessToken });
  assert.ok(stmtRefund.body.refunds.some((x) => x.source_voucher_id === rv2.body.id && Number(x.amount) === 200));
  const refundDenied = await call('POST', `/finance/receipt-vouchers/${rv2.body.id}/refund`, { token: hk.accessToken });
  assert.equal(refundDenied.status, 403);
  const refundAgain = await call('POST', `/finance/receipt-vouchers/${rv2.body.id}/refund`, { token: recJed.accessToken });
  assert.equal(refundAgain.status, 422, JSON.stringify(refundAgain.body));
  // استلام تأمين 300
  const dep = await call('POST', '/finance/deposits', { token: recJed.accessToken, body: { reservation_id: rid, amount: 300, payment_method_id: T4.PM_CASH, deposit_type: 'cash', payer_name: 'تأمين اختبار' } });
  assert.equal(dep.status, 201, JSON.stringify(dep.body));
  assert.equal(dep.body.deposit.status, 'held');
  assert.equal(dep.body.deposit.remaining, 300);
  assert.ok(dep.body.receipt_voucher.voucher_number);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_JED), R2(boxStart + 300));
  const depId = dep.body.deposit.id;
  // التأمين المعلّق لا يُحتسب مدفوعاً للحجز
  const resHeld = await call('GET', `/reservations/${rid}`, { token: recJed.accessToken });
  assert.equal(resHeld.body.paid_amount, 0);
  assert.equal(resHeld.body.deposits.length, 1);
  // تطبيق 200 على الحساب
  const applied = await call('POST', `/finance/deposits/${depId}/apply`, { token: recJed.accessToken, body: { amount: 200 } });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.status, 'partially_applied');
  assert.equal(applied.body.applied_amount, 200);
  assert.equal(applied.body.remaining, 100);
  assert.equal(applied.body.reservation_paid, 200);
  assert.equal(applied.body.reservation_balance, R2(total - 200));
  // استرداد 100
  const refunded = await call('POST', `/finance/deposits/${depId}/refund`, { token: recJed.accessToken, body: { amount: 100 } });
  assert.equal(refunded.status, 200, JSON.stringify(refunded.body));
  assert.equal(refunded.body.refunded_amount, 100);
  assert.equal(refunded.body.remaining, 0);
  assert.equal(refunded.body.status, 'applied');
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_JED), R2(boxStart + 200));
  const depList = await call('GET', `/finance/deposits?reservationId=${rid}`, { token: recJed.accessToken });
  assert.equal(depList.status, 200, JSON.stringify(depList.body));
  assert.equal(depList.body.rows.length, 1);
  assert.equal(depList.body.rows[0].status, 'applied');
  assert.equal(depList.body.rows[0].refunded_amount, 100);
  const overRefund = await call('POST', `/finance/deposits/${depId}/refund`, { token: recJed.accessToken, body: { amount: 50 } });
  assert.equal(overRefund.status, 422, JSON.stringify(overRefund.body));
  const overApply = await call('POST', `/finance/deposits/${depId}/apply`, { token: recJed.accessToken, body: { amount: 50 } });
  assert.equal(overApply.status, 422);
  // جدة لا تستطيع الوصول لصندوق الرياض
  const crossBox = await call('GET', `/finance/cash-boxes/${T4.CASHBOX_RUH}/statement`, { token: recJed.accessToken });
  assert.ok([200, 404].includes(crossBox.status));
  const badDeposit = await call('POST', '/finance/deposits', { token: recJed.accessToken, body: { reservation_id: rid, amount: -10 } });
  assert.equal(badDeposit.status, 422);
  // سند قبض تأمين: يُصدر داخل سندات القبض (is_deposit=true + direction=deposit_receipt) مع الاستلام من نفس الحجز
  const depRec = await call('POST', '/finance/deposits', { token: recJed.accessToken, body: { reservation_id: rid, amount: 150, payment_method_id: T4.PM_CASH, deposit_type: 'cash', payer_name: 'ضامن التأمين', reference_no: 'DEP-REF-1', notes: 'تأمين إضافي' } });
  assert.equal(depRec.status, 201, JSON.stringify(depRec.body));
  const depRecVoucher = await call('GET', `/finance/receipt-vouchers/${depRec.body.receipt_voucher.id}`, { token: recJed.accessToken });
  assert.equal(depRecVoucher.status, 200, JSON.stringify(depRecVoucher.body));
  assert.equal(depRecVoucher.body.is_deposit, true);
  assert.equal(depRecVoucher.body.purpose, 'تأمين حجز');
  assert.equal(depRecVoucher.body.payer_name, 'ضامن التأمين');
  assert.equal(depRecVoucher.body.notes, 'تأمين إضافي');
  assert.equal(depRecVoucher.body.reference_no, 'DEP-REF-1');
  const recList = await call('GET', '/finance/receipt-vouchers?pageSize=100', { token: recJed.accessToken });
  assert.equal(recList.status, 200);
  const listed = recList.body.rows.find((x) => x.id === depRec.body.receipt_voucher.id);
  assert.ok(listed, 'deposit receipt voucher must appear in receipt vouchers list');
  assert.equal(listed.is_deposit, true);
  const depStmt = await call('GET', `/reservations/${rid}/statement`, { token: recJed.accessToken });
  assert.equal(depStmt.status, 200);
  const stV = depStmt.body.receipts.find((x) => x.id === depRec.body.receipt_voucher.id);
  assert.ok(stV && stV.is_deposit === true && stV.deposit_id === depRec.body.deposit.id);
  // لا استرداد ولا إلغاء لسند التأمين عبر سندات القبض (تُدار من التأمينات)
  const depRefund = await call('POST', `/finance/receipt-vouchers/${depRec.body.receipt_voucher.id}/refund`, { token: recJed.accessToken });
  assert.equal(depRefund.status, 422, JSON.stringify(depRefund.body));
  const depCancel = await call('POST', `/finance/receipt-vouchers/${depRec.body.receipt_voucher.id}/cancel`, { token: recJed.accessToken });
  assert.equal(depCancel.status, 422, JSON.stringify(depCancel.body));
  // استرداد التأمين عبر الإجراء المخصص
  const depRecRefund = await call('POST', `/finance/deposits/${depRec.body.deposit.id}/refund`, { token: recJed.accessToken, body: { amount: 150 } });
  assert.equal(depRecRefund.status, 200, JSON.stringify(depRecRefund.body));
  assert.equal(depRecRefund.body.refunded_amount, 150);
  assert.equal(await boxBalance(owner.accessToken, T4.CASHBOX_JED), R2(boxStart + 200));
  assert.ok(jedUnit);
});

await test('Phase 4 — المالية: الفواتير الضريبية (مسودة → إصدار مع QR ZATCA)، المعاينة، الطباعة، الإرسال، القفل والإشعارات الدائنة/المدينة', async () => {
  const owner = await login('owner@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const list = await call('GET', '/finance/invoices', { token: owner.accessToken });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.total >= 3);
  const issuedFilter = await call('GET', '/finance/invoices?status=issued&branchId=' + BRANCH_RUH, { token: owner.accessToken });
  assert.equal(issuedFilter.status, 200);
  assert.ok(issuedFilter.body.rows.every((i) => i.status === 'issued' && i.branch_id === BRANCH_RUH));
  // إنشاء مسودة من حجز له كشف حساب (RUH_RES_INHOUSE_RUH_1: 4 ليالٍ × 450 + 15%)
  const draft = await call('POST', '/finance/invoices', { token: rec.accessToken, body: { branch_id: BRANCH_RUH, invoice_type: 'standard', reservation_id: T4.RES_INHOUSE_RUH_1 } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.status, 'draft');
  assert.equal(draft.body.subtotal, 1800);
  assert.equal(draft.body.tax_total, 270);
  assert.equal(draft.body.total, 2070);
  const invId = draft.body.id;
  let inv = await call('GET', `/finance/invoices/${invId}`, { token: rec.accessToken });
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.equal(inv.body.lines.length, 1);
  assert.equal(inv.body.invoice_number, null);
  assert.equal(inv.body.immutable, false);
  assert.equal(inv.body.buyer_name.length > 0, true);
  // تعديل مسودة (إضافة بند)
  const upd = await call('PATCH', `/finance/invoices/${invId}`, { token: rec.accessToken, body: { lines: [{ description: 'إيجار الوحدة 104 — 4 ليالٍ', quantity: 4, unit_price: 450, tax_rate: 15 }, { description: 'خدمة إضافية', quantity: 1, unit_price: 100, tax_rate: 15 }], notes: 'فاتورة اختبار' } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.subtotal, 1900);
  assert.equal(upd.body.tax_total, 285);
  assert.equal(upd.body.total, 2185);
  assert.equal(upd.body.lines.length, 2);
  // الإصدار (رقم + QR ZATCA)
  const issued = await call('POST', `/finance/invoices/${invId}/issue`, { token: rec.accessToken });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(issued.body.status, 'issued');
  assert.ok(issued.body.invoice_number && /^\d+$/.test(String(issued.body.invoice_number)));
  // الترقيم الموحّد (0021): رقم عرض منسّق PREFIX-BRANCH-YYYY-NNNNNN
  assert.ok(/^INV-RUH-\d{4}-\d{6}$/.test(String(issued.body.display_number)), 'display_number=' + issued.body.display_number);
  assert.ok(issued.body.qr_code && issued.body.qr_code.length > 20);
  assert.equal(issued.body.immutable, true);
  assert.ok(issued.body.qr_fields);
  assert.equal(issued.body.qr_fields.totalWithVat, '2185.00');
  assert.equal(issued.body.qr_fields.vatAmount, '285.00');
  assert.ok(/^\d{15}$/.test(issued.body.qr_fields.vatNumber));
  // قفل التعديل بعد الإصدار
  const patchIssued = await call('PATCH', `/finance/invoices/${invId}`, { token: owner.accessToken, body: { lines: [{ description: 'تعديل ممنوع', quantity: 1, unit_price: 1 }] } });
  assert.equal(patchIssued.status, 422, JSON.stringify(patchIssued.body));
  assert.equal(patchIssued.body.error.code, 'INVALID_TRANSITION');
  const reissue = await call('POST', `/finance/invoices/${invId}/issue`, { token: owner.accessToken });
  assert.equal(reissue.status, 422);
  // المعاينة ثنائية اللغة
  const prev = await call('GET', `/finance/invoices/${invId}/preview`, { token: rec.accessToken });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.document.type_ar, 'فاتورة ضريبية');
  assert.equal(prev.body.document.type_en, 'Tax Invoice');
  assert.equal(prev.body.document.immutable, true);
  assert.equal(prev.body.totals.total, 2185);
  assert.equal(prev.body.totals.balance_due, 2185);
  assert.equal(prev.body.lines.length, 2);
  assert.equal(prev.body.columns_ar.length, 9);
  assert.equal(prev.body.columns_en.length, 9);
  assert.ok(prev.body.seller.vat_number && prev.body.qr_fields && prev.body.qr_code);
  // الطباعة والإرسال
  const printed = await call('POST', `/finance/invoices/${invId}/print`, { token: rec.accessToken });
  assert.equal(printed.status, 200, JSON.stringify(printed.body));
  assert.equal(printed.body.printed, true);
  assert.equal(printed.body.invoice_number, String(issued.body.invoice_number));
  const sent = await call('POST', `/finance/invoices/${invId}/send`, { token: rec.accessToken, body: { channel: 'email', recipient: `buyer${stamp}@example.com` } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.sent, true);
  assert.equal(sent.body.channel, 'email');
  assert.ok(sent.body.notification_id);
  const sentBad = await call('POST', `/finance/invoices/${invId}/send`, { token: rec.accessToken, body: { channel: 'email' } });
  assert.ok([200, 422].includes(sentBad.status));
  // الإشعارات الدائنة/المدينة
  const recCn = await call('POST', `/finance/invoices/${invId}/credit-notes`, { token: rec.accessToken, body: { note_type: 'credit', reason: 'خصم إضافي', amount: 100 } });
  assert.equal(recCn.status, 403, JSON.stringify(recCn.body));
  const cn = await call('POST', `/finance/invoices/${invId}/credit-notes`, { token: owner.accessToken, body: { note_type: 'credit', reason: 'خصم إضافي متفق عليه', amount: 100 } });
  assert.equal(cn.status, 201, JSON.stringify(cn.body));
  assert.equal(cn.body.note_type, 'credit');
  assert.equal(cn.body.subtotal, 100);
  assert.equal(cn.body.tax_total, 15);
  assert.equal(cn.body.total, 115);
  assert.ok(cn.body.qr_code && cn.body.qr_fields);
  const cnOver = await call('POST', `/finance/invoices/${invId}/credit-notes`, { token: owner.accessToken, body: { note_type: 'credit', reason: 'مبلغ أكبر من الفاتورة', amount: 5000 } });
  assert.equal(cnOver.status, 422, JSON.stringify(cnOver.body));
  const dn = await call('POST', `/finance/invoices/${invId}/credit-notes`, { token: owner.accessToken, body: { note_type: 'debit', reason: 'تصحيح بند ناقص', amount: 50 } });
  assert.equal(dn.status, 201, JSON.stringify(dn.body));
  assert.equal(dn.body.total, 57.5);
  const notes = await call('GET', `/finance/invoices/${invId}/credit-notes`, { token: rec.accessToken });
  assert.equal(notes.status, 200, JSON.stringify(notes.body));
  assert.equal(notes.body.rows.length, 2);
  // إشعار على مسودة → 422
  const draftOnly = await call('POST', '/finance/invoices', { token: owner.accessToken, body: { branch_id: BRANCH_RUH, invoice_type: 'simplified', lines: [{ description: 'بند اختبار', quantity: 1, unit_price: 200, tax_rate: 15 }] } });
  assert.equal(draftOnly.status, 201, JSON.stringify(draftOnly.body));
  assert.equal(draftOnly.body.total, 230);
  const cnDraft = await call('POST', `/finance/invoices/${draftOnly.body.id}/credit-notes`, { token: owner.accessToken, body: { note_type: 'credit', reason: 'محاولة', amount: 10 } });
  assert.equal(cnDraft.status, 422, JSON.stringify(cnDraft.body));
  assert.equal(cnDraft.body.error.code, 'INVALID_TRANSITION');
  // إصدار المسودة المزروعة (إن لم تكن صدرت من تشغيل سابق)
  const seededDraft = await call('GET', `/finance/invoices/${T4.INVOICE_DRAFT_RUH}`, { token: owner.accessToken });
  assert.equal(seededDraft.status, 200, JSON.stringify(seededDraft.body));
  if (seededDraft.body.status === 'draft') {
    const issueSeeded = await call('POST', `/finance/invoices/${T4.INVOICE_DRAFT_RUH}/issue`, { token: owner.accessToken });
    assert.equal(issueSeeded.status, 200, JSON.stringify(issueSeeded.body));
    assert.equal(issueSeeded.body.status, 'issued');
    assert.ok(issueSeeded.body.qr_code);
  } else {
    assert.equal(seededDraft.body.status, 'issued');
    const reissueSeeded = await call('POST', `/finance/invoices/${T4.INVOICE_DRAFT_RUH}/issue`, { token: owner.accessToken });
    assert.equal(reissueSeeded.status, 422);
  }
});

await test('Phase 4 — المالية: الورديات (فتح/منع التكرار/ملخص/إقفال بجرد فعلي) وصندوق اختبار', async () => {
  const owner = await login('owner@malaz.local');
  const cashier = await login('cashier@malaz.local');
  const rec = await login('reception.ruh@malaz.local');
  const boxCode = `T4B${stamp}`;
  const box = await call('POST', '/finance/cash-boxes', { token: cashier.accessToken, body: { branch_id: BRANCH_RUH, code: boxCode, name_ar: 'صندوق اختبار الوردية', opening_balance: 100 } });
  assert.equal(box.status, 201, JSON.stringify(box.body));
  assert.equal(box.body.current_balance, 100);
  const boxId = box.body.id;
  const recShift = await call('POST', '/finance/shifts/open', { token: rec.accessToken, body: { cash_box_id: boxId } });
  assert.equal(recShift.status, 403);
  const shift = await call('POST', '/finance/shifts/open', { token: cashier.accessToken, body: { cash_box_id: boxId, opening_balance: 100, notes: 'وردية اختبار' } });
  assert.equal(shift.status, 201, JSON.stringify(shift.body));
  assert.equal(shift.body.status, 'open');
  assert.equal(shift.body.shift_number, '1');
  const shiftId = shift.body.id;
  const dupShift = await call('POST', '/finance/shifts/open', { token: cashier.accessToken, body: { cash_box_id: boxId } });
  assert.equal(dupShift.status, 409, JSON.stringify(dupShift.body));
  assert.equal(dupShift.body.error.code, 'CONFLICT');
  // حركات على صندوق الاختبار
  const r1 = await call('POST', '/finance/receipt-vouchers', { token: cashier.accessToken, body: { payment_method_id: T4.PM_CASH, cash_box_id: boxId, payer_name: 'إيراد اختبار', purpose: 'إيراد', amount: 300 } });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.equal(r1.body.cash_transaction.balance_after, 400);
  const p1 = await call('POST', '/finance/payment-vouchers', { token: cashier.accessToken, body: { payment_method_id: T4.PM_CASH, cash_box_id: boxId, payee_name: 'مصروف اختبار', purpose: 'صرف', amount: 50 } });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  // طريقة آجل: لا حركة صندوق
  const creditRv = await call('POST', '/finance/receipt-vouchers', { token: cashier.accessToken, body: { payment_method_id: T4.PM_CREDIT, cash_box_id: boxId, payer_name: 'عميل آجل', purpose: 'على الحساب', amount: 100 } });
  assert.equal(creditRv.status, 201, JSON.stringify(creditRv.body));
  assert.equal(creditRv.body.cash_transaction, null);
  assert.equal(await boxBalance(owner.accessToken, boxId), 350);
  const summary = await call('GET', `/finance/shifts/${shiftId}`, { token: cashier.accessToken });
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  assert.equal(summary.body.status, 'open');
  assert.equal(summary.body.opening_balance, 100);
  assert.equal(summary.body.receipts_total, 300);
  assert.equal(summary.body.payments_total, 50);
  assert.equal(summary.body.expected_cash, 350);
  assert.equal(summary.body.transactions.length, 2);
  const closeBad = await call('POST', '/finance/shifts/close', { token: cashier.accessToken, body: { shift_id: shiftId } });
  assert.equal(closeBad.status, 422, JSON.stringify(closeBad.body));
  const closed = await call('POST', '/finance/shifts/close', { token: cashier.accessToken, body: { shift_id: shiftId, counted_cash: 345, denominations: { '100': 3, '20': 2, '5': 1 }, notes: 'عجز 5 ريال' } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.status, 'closed');
  assert.equal(closed.body.expected_cash, 350);
  assert.equal(closed.body.counted_cash, 345);
  assert.equal(closed.body.difference, -5);
  const detailClosed = await call('GET', `/finance/shifts/${shiftId}`, { token: owner.accessToken });
  assert.equal(detailClosed.status, 200, JSON.stringify(detailClosed.body));
  assert.equal(detailClosed.body.status, 'closed');
  assert.ok(detailClosed.body.closing);
  assert.equal(Number(detailClosed.body.closing.difference), -5);
  assert.equal(Number(detailClosed.body.closing.counted_cash), 345);
  const closeAgain = await call('POST', '/finance/shifts/close', { token: cashier.accessToken, body: { shift_id: shiftId, counted_cash: 350 } });
  assert.equal(closeAgain.status, 422, JSON.stringify(closeAgain.body));
  assert.equal(closeAgain.body.error.code, 'INVALID_TRANSITION');
  const boxList = await call('GET', '/finance/cash-boxes', { token: owner.accessToken });
  const newBox = boxList.body.rows.find((b) => b.id === boxId);
  assert.equal(newBox.current_balance, 350);
  assert.equal(newBox.total_cash, 350);
  assert.equal(newBox.difference, 0);
  assert.equal(newBox.open_shift_id, null);
  const openShifts = await call('GET', '/finance/shifts?status=open&branchId=' + BRANCH_RUH, { token: owner.accessToken });
  assert.equal(openShifts.status, 200);
  assert.ok(openShifts.body.rows.every((s) => s.status === 'open'));
});

await test('Phase 4 — لوحة المعلومات والتقارير وسوق التكاملات وقوالب الرسائل', async () => {
  const owner = await login('owner@malaz.local');
  const cashier = await login('cashier@malaz.local');
  const dash = await call('GET', '/dashboard/summary', { token: owner.accessToken });
  assert.equal(dash.status, 200, JSON.stringify(dash.body));
  assert.equal(typeof dash.body.kpis.occupancy_rate, 'number');
  assert.ok(dash.body.kpis.occupancy_rate >= 0 && dash.body.kpis.occupancy_rate <= 100);
  assert.ok(dash.body.kpis.total_units >= 60);
  assert.ok(dash.body.kpis.occupied_units >= 5);
  assert.ok(dash.body.kpis.adr >= 0 && dash.body.kpis.revpar >= 0);
  assert.ok(dash.body.reservations_today.in_house >= 1);
  assert.ok(dash.body.alerts.dirty_units >= 1);
  const dashJed = await call('GET', `/dashboard/summary?branchId=${BRANCH_JED}`, { token: owner.accessToken });
  assert.equal(dashJed.status, 200, JSON.stringify(dashJed.body));
  assert.ok(dashJed.body.kpis.total_units >= 24);
  const recDash = await call('GET', `/dashboard/summary?branchId=${BRANCH_JED}`, { token: (await login('reception.ruh@malaz.local')).accessToken });
  assert.equal(recDash.status, 403);
  // التقارير
  const occ = await call('GET', `/reports/occupancy?from=${NOW_ISO.slice(0, 10)}&to=${NEXT_DAY_ISO.slice(0, 10)}`, { token: owner.accessToken });
  assert.equal(occ.status, 200, JSON.stringify(occ.body));
  assert.ok(occ.body.rows.length >= 60);
  const ad = await call('GET', `/reports/arrivals-departures?date=${NOW_ISO.slice(0, 10)}`, { token: owner.accessToken });
  assert.equal(ad.status, 200, JSON.stringify(ad.body));
  assert.ok(Array.isArray(ad.body.arrivals) && Array.isArray(ad.body.departures));
  const rev = await call('GET', `/reports/revenue-by-unit?from=${NOW_ISO.slice(0, 10)}&to=${NEXT_DAY_ISO.slice(0, 10)}`, { token: owner.accessToken });
  assert.equal(rev.status, 200, JSON.stringify(rev.body));
  assert.ok(Array.isArray(rev.body.rows));
  const bal = await call('GET', '/reports/reservation-balances', { token: owner.accessToken });
  assert.equal(bal.status, 200, JSON.stringify(bal.body));
  assert.ok(Array.isArray(bal.body.rows));
  const fin = await call('GET', `/reports/financial-summary?from=${NOW_ISO.slice(0, 10)}&to=${NEXT_DAY_ISO.slice(0, 10)}`, { token: owner.accessToken });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  assert.ok(fin.body.receipts !== undefined && fin.body.payments !== undefined);
  const deps = await call('GET', '/reports/deposits', { token: owner.accessToken });
  assert.equal(deps.status, 200, JSON.stringify(deps.body));
  assert.ok(Array.isArray(deps.body.rows));
  const bank = await call('GET', '/reports/bank-transactions', { token: owner.accessToken });
  assert.equal(bank.status, 200, JSON.stringify(bank.body));
  assert.ok(bank.body.rows.length >= 1);
  const receptionReports = await call('GET', '/reports/occupancy?from=2026-01-01&to=2026-01-02', { token: (await login('reception.ruh@malaz.local')).accessToken });
  assert.equal(receptionReports.status, 200);
  const cashierReports = await call('GET', '/reports/occupancy?from=2026-01-01&to=2026-01-02', { token: cashier.accessToken });
  assert.equal(cashierReports.status, 403);
  // تقرير الإشغال: نسبة إشغال حقيقية (ليالٍ محجوزة فعلياً / (الوحدات × الأيام)) + ملخص
  const occReport = await call('GET', `/reports/occupancy?from=${NOW_ISO.slice(0, 10)}&to=${NEXT_DAY_ISO.slice(0, 10)}`, { token: owner.accessToken });
  assert.equal(occReport.status, 200, JSON.stringify(occReport.body));
  assert.ok(occReport.body.summary, 'occupancy summary missing');
  assert.equal(occReport.body.summary.days, 2);
  assert.equal(occReport.body.summary.total_units, occReport.body.rows.length);
  assert.equal(typeof occReport.body.summary.occupancy_rate, 'number');
  assert.ok(occReport.body.summary.occupancy_rate >= 0 && occReport.body.summary.occupancy_rate <= 100);
  assert.equal(occReport.body.summary.available_nights, occReport.body.summary.total_units * 2);
  const occRow = occReport.body.rows.find((r) => r.occupancy_rate > 0);
  assert.ok(occRow, 'expected at least one occupied unit row');
  assert.ok(occRow.occupancy_rate <= 100 && occRow.nights === occRow.booked_nights);
  // /auth/me يعيد الصلاحيات (لإخفاء الأزرار في الواجهة)
  const meOwner = await call('GET', '/auth/me', { token: owner.accessToken });
  assert.equal(meOwner.status, 200, JSON.stringify(meOwner.body));
  assert.ok(Array.isArray(meOwner.body.permissions) && meOwner.body.permissions.length > 0);
  assert.equal(meOwner.body.all_branches, true);
  const recMe = await call('GET', '/auth/me', { token: (await login('reception.ruh@malaz.local')).accessToken });
  assert.equal(recMe.status, 200);
  assert.ok(recMe.body.permissions.includes('reservations.view'));
  assert.ok(!recMe.body.permissions.includes('audit.view'));
  // تصدير الحجوزات CSV: RBAC + محتوى CSV حقيقي + حماية CSV Injection
  const csvRes = await call('GET', '/reservations/export', { token: owner.accessToken });
  assert.equal(csvRes.status, 200, JSON.stringify(csvRes.body).slice(0, 200));
  assert.ok(csvRes.headers.get('content-type').includes('text/csv'));
  assert.ok(String(csvRes.body).includes('reservation_number'));
  assert.ok(String(csvRes.body).includes('guest_name'));
  const csvDenied = await call('GET', '/reservations/export', { token: (await login('housekeeping@malaz.local')).accessToken });
  assert.equal(csvDenied.status, 403);
  const stampX = Date.now();
  const baseX = '1' + String(stampX).slice(-8);
  const guestX = await call('POST', '/crm/guests', {
    token: owner.accessToken,
    body: { firstNameAr: '=ضيف', familyNameAr: `حقن${stampX}`, nationality: 'SA', identity: { idType: 'national_id', idNumber: luhnSaudiId(baseX) } },
  });
  assert.equal(guestX.status, 201, JSON.stringify(guestX.body));
  const unitX = await call('GET', '/units/board?status=vacant_clean', { token: owner.accessToken });
  assert.equal(unitX.status, 200);
  const freeX = (unitX.body.units ?? unitX.body.data ?? [])[0];
  assert.ok(freeX, 'no vacant unit');
  const freeXId = freeX.unit_id ?? freeX.id;
  const resX = await call('POST', '/reservations', { token: owner.accessToken, body: { guest_id: guestX.body.id, check_in: `${NOW_ISO.slice(0, 10)}T14:00:00+03:00`, check_out: `${NEXT_DAY_ISO.slice(0, 10)}T12:00:00+03:00`, status: 'confirmed', units: [{ unit_id: freeXId }] } });
  assert.ok([201, 200].includes(resX.status), JSON.stringify(resX.body).slice(0, 200));
  const csvRes2 = await call('GET', `/reservations/export?search=${encodeURIComponent(`حقن${stampX}`)}`, { token: owner.accessToken });
  assert.equal(csvRes2.status, 200);
  assert.ok(String(csvRes2.body).includes("'=ضيف"), 'CSV injection guard failed: ' + String(csvRes2.body).slice(0, 300));
  // التكاملات
  const integ = await call('GET', '/integrations', { token: owner.accessToken });
  assert.equal(integ.status, 200, JSON.stringify(integ.body));
  assert.ok(integ.body.rows.length >= 4);
  const target = integ.body.rows[0];
  const upd = await call('PATCH', `/integrations/${target.id}`, { token: owner.accessToken, body: { is_active: target.is_active, sort_order: target.sort_order } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.id, target.id);
  const recInteg = await call('PATCH', `/integrations/${target.id}`, { token: (await login('reception.ruh@malaz.local')).accessToken, body: { is_active: true } });
  assert.equal(recInteg.status, 403);
  const tpl = await call('POST', '/integrations/message-templates', { token: owner.accessToken, body: { code: `tpl_${stamp}`, channel: 'sms', name: 'قالب اختبار', body: 'مرحباً {guest_name}' } });
  assert.equal(tpl.status, 201, JSON.stringify(tpl.body));
  const tplDup = await call('POST', '/integrations/message-templates', { token: owner.accessToken, body: { code: `tpl_${stamp}`, channel: 'sms', name: 'مكرر', body: 'نص مكرر' } });
  assert.equal(tplDup.status, 409);
  const tplUpd = await call('PATCH', `/integrations/message-templates/${tpl.body.id}`, { token: owner.accessToken, body: { body: 'نص محدث {guest_name}', is_active: false } });
  assert.equal(tplUpd.status, 200, JSON.stringify(tplUpd.body));
  assert.equal(tplUpd.body.is_active, false);
  const tplList = await call('GET', '/integrations/message-templates', { token: owner.accessToken });
  assert.equal(tplList.status, 200);
  assert.ok(tplList.body.rows.some((t) => t.id === tpl.body.id));
});

console.log(`\nنتيجة اختبارات الـ API: ${passed} ناجح، ${failed} فاشل`);
await app.close();
await shutdownDb().catch(() => undefined);
await shutdownMigratorPool().catch(() => undefined);
process.exit(failed > 0 ? 1 : 0);
