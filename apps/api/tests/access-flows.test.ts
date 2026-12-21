import 'reflect-metadata';
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import { startTestApi, DEMO, TENANT_IDS, type ApiTestClient } from './setup.ts';
import { totpCode } from '../src/core/totp.ts';

let api: ApiTestClient;

async function login(email: string): Promise<any> {
  const r = await api.fetch('POST', '/auth/login', { body: { email, password: DEMO.password } });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

describe('Access flows (API integration)', () => {
  beforeAll(async () => {
    api = await startTestApi();
  });
  afterAll(async () => {
    await api?.close();
  });

  it('owner can login and receive tokens', async () => {
    const body = await login(DEMO.email);
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();
    expect(body.tokenType).toBe('Bearer');
    expect(body.user.email).toBe(DEMO.email);
    expect(body.branches.length).toBeGreaterThanOrEqual(2);
    expect(body.permissions).toContain('users.manage');
  });

  it('owner can list branches via API', async () => {
    const { accessToken } = await login(DEMO.email);
    const r = await api.fetch('GET', '/branches', { token: accessToken });
    expect(r.status).toBe(200);
    expect(r.body.data.length).toBeGreaterThanOrEqual(2);
    const codes = r.body.data.map((b: { code: string }) => b.code);
    expect(codes).toContain('RUH');
  });

  it('unauthenticated request is rejected', async () => {
    const r = await api.fetch('GET', '/users');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('invalid password increments attempts and returns 401', async () => {
    const r = await api.fetch('POST', '/auth/login', { body: { email: 'reception.jed@malaz.local', password: 'wrong-password' } });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('account locks after repeated failures', async () => {
    const email = 'accountant@malaz.local';
    let last: any = null;
    for (let i = 0; i < 6; i++) {
      last = await api.fetch('POST', '/auth/login', { body: { email, password: 'bad-pass-' + i } });
    }
    expect(last.status).toBe(423);
    expect(last.body.error.code).toBe('ACCOUNT_LOCKED');
  });

  it('refresh token rotation invalidates old token family', async () => {
    const first = await login(DEMO.email);
    const r2 = await api.fetch('POST', '/auth/refresh', { body: { refreshToken: first.refreshToken } });
    expect(r2.status).toBe(200);
    expect(r2.body.refreshToken).toBeTruthy();
    expect(r2.body.refreshToken === first.refreshToken).toBe(false);

    // إعادة استخدام الرمز القديم (المدوّر) → كشف إعادة استخدام وإبطال العائلة
    const reuse = await api.fetch('POST', '/auth/refresh', { body: { refreshToken: first.refreshToken } });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('REFRESH_TOKEN_REUSED');

    // الرمز الجديد أصبح غير صالح أيضاً (العائلة أُبطلت)
    const after = await api.fetch('POST', '/auth/refresh', { body: { refreshToken: r2.body.refreshToken } });
    expect(after.status).toBe(401);
  });

  it('GM can view users but cannot manage them', async () => {
    const gm = await login(DEMO.gmEmail);
    const list = await api.fetch('GET', '/users', { token: gm.accessToken });
    expect(list.status).toBe(200);
    const create = await api.fetch('POST', '/users', {
      token: gm.accessToken,
      body: { email: 'gm-create@malaz.local', fullNameAr: 'اختبار' },
    });
    expect(create.status).toBe(403);
    expect(create.body.error.code).toBe('FORBIDDEN');
  });

  it('owner can create a user with role assignment, and new user can log in', async () => {
    const owner = await login(DEMO.email);
    const roles = await api.fetch('GET', '/roles', { token: owner.accessToken });
    const roleCode = roles.body.data.find((x: any) => x.code === 'receptionist');
    expect(roleCode).toBeTruthy();
    const email = `op.${Date.now()}@malaz.local`;
    const created = await api.fetch('POST', '/users', {
      token: owner.accessToken,
      body: {
        email,
        fullNameAr: 'موظف استقبال تجريبي',
        password: 'TempUser@2025',
        roleAssignments: [{ branchId: TENANT_IDS.BRANCH_RUH, roleId: roleCode.id, isPrimary: true }],
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.id).toBeTruthy();
    const logged = await api.fetch('POST', '/auth/login', { body: { email, password: 'TempUser@2025' } });
    expect(logged.status).toBe(200);
    expect(logged.body.permissions).toContain('reservations.view');
    expect(logged.body.branches.map((b: any) => b.id)).toContain(TENANT_IDS.BRANCH_RUH);
  });

  it('branch header rejects branches outside user membership', async () => {
    const rec = await login('reception.ruh@malaz.local');
    const ok = await api.fetch('GET', '/auth/me', { token: rec.accessToken, branchId: TENANT_IDS.BRANCH_RUH });
    expect(ok.status).toBe(200);
    const forbidden = await api.fetch('GET', '/auth/me', { token: rec.accessToken, branchId: TENANT_IDS.BRANCH_JED });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('BRANCH_FORBIDDEN');
  });

  it('4-eyes audit: audit log rows are written for user create and can be read/exported by owner', async () => {
    const owner = await login(DEMO.email);
    const list = await api.fetch('GET', '/audit-logs?action=users.create', { token: owner.accessToken });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(1);
    const csv = await api.fetch('GET', '/audit-logs/export?action=users.create', { token: owner.accessToken });
    expect(csv.status).toBe(200);
    expect(String(csv.body)).toContain('users.create');
  });

  it('2FA enrollment + login challenge flow', async () => {
    const owner = await login(DEMO.email);
    // نفعّل 2FA لمستخدم جديد معزول لتجنب كسر بقية الاختبارات
    const roleList = await api.fetch('GET', '/roles', { token: owner.accessToken });
    const receptionRole = roleList.body.data.find((x: any) => x.code === 'receptionist');
    expect(receptionRole).toBeTruthy();
    const email = `totp.${Date.now()}@malaz.local`;
    const created = await api.fetch('POST', '/users', {
      token: owner.accessToken,
      body: { email, fullNameAr: 'مستخدم TOTP', password: 'TotpUser@2025' },
    });
    expect(created.status).toBe(201);

    const first = await api.fetch('POST', '/auth/login', { body: { email, password: 'TotpUser@2025' } });
    const setup = await api.fetch('POST', '/auth/2fa/setup', { token: first.body.accessToken });
    expect(setup.status).toBe(200);
    const secret: string = setup.body.secret;
    expect(secret.length).toBe(32);
    expect(setup.body.recoveryCodes.length).toBe(10);
    const code = totpCode(secret, Math.floor(Date.now() / 30_000));
    const enable = await api.fetch('POST', '/auth/2fa/enable', { token: first.body.accessToken, body: { code } });
    expect(enable.status).toBe(200);

    const second = await api.fetch('POST', '/auth/login', { body: { email, password: 'TotpUser@2025' } });
    expect(second.status).toBe(200);
    expect(second.body.pending2fa).toBe(true);
    expect(second.body.tempToken).toBeTruthy();
    // محاولة الوصول بجلسة معلّقة مرفوضة
    const pendingMe = await api.fetch('GET', '/auth/me', { token: second.body.tempToken });
    expect(pendingMe.status).toBe(401);
    expect(pendingMe.body.error.code).toBe('TWO_FACTOR_REQUIRED');

    const code2 = totpCode(secret, Math.floor(Date.now() / 30_000));
    const verified = await api.fetch('POST', '/auth/2fa/verify', { token: second.body.tempToken, body: { code: code2 } });
    expect(verified.status).toBe(200);
    expect(verified.body.accessToken).toBeTruthy();
    expect(verified.body.tokenType).toBe('Bearer');
  });

  it('custom role CRUD and permission matrix', async () => {
    const owner = await login(DEMO.email);
    const created = await api.fetch('POST', '/roles', {
      token: owner.accessToken,
      body: {
        code: `night_auditor_${Date.now()}`,
        nameAr: 'مدقق ليلي',
        maxDiscountPercent: 10,
        maxDiscountAmount: 0,
        permissions: ['dashboard.view', 'reservations.view', 'audit.view'],
      },
    });
    expect(created.status).toBe(201);
    expect(created.body.permissions.length).toBe(3);
    const updated = await api.fetch('PATCH', `/roles/${created.body.id}`, {
      token: owner.accessToken,
      body: { permissions: ['dashboard.view', 'reservations.view', 'audit.view', 'reports.view'] },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.permissions).toContain('reports.view');
    const del = await api.fetch('DELETE', `/roles/${created.body.id}`, { token: owner.accessToken });
    expect(del.status).toBe(200);
  });

  it('audit log contains auth events', async () => {
    const owner = await login(DEMO.email);
    const page = await api.fetch('GET', '/audit-logs?pageSize=200', { token: owner.accessToken });
    expect(page.status).toBe(200);
    const actions = page.body.data.map((x: any) => x.action);
    expect(actions).toContain('auth.login_failed');
    expect(actions).toContain('auth.2fa_enabled');
  });
});
