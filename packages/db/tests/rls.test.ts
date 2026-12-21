import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Pool, APP_URL, MIG_URL, T, withCtx } from './helpers';

describe('RLS: عزل المستأجرين والفروع', () => {
  let mig: Client;
  let pool: Pool;

  beforeAll(async () => {
    mig = new Client({ connectionString: MIG_URL });
    await mig.connect();
    pool = new Pool({ connectionString: APP_URL, max: 10 });
  });

  afterAll(async () => {
    await pool.end();
    await mig.end();
  });

  it('كل الجداول التشغيلية في public مفعّل عليها RLS (عدا _prisma_migrations)', async () => {
    const r = await mig.query<{ relname: string }>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND NOT c.relispartition
          AND c.relname <> '_prisma_migrations'
          AND NOT c.relrowsecurity
        ORDER BY c.relname`,
    );
    expect(r.rows.map((x) => x.relname)).toEqual([]);
  });

  it('مستأجر آخر لا يرى أي بيانات للمستأجر التجريبي (Fail-Closed)', async () => {
    const result = await withCtx(pool, { tenantId: T.TENANT_OTHER, bypass: true }, async (c) => {
      const units = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM units');
      const reservations = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM reservations');
      const guests = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM guests');
      const invoices = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM invoices');
      return {
        units: units.rows[0]!.n,
        reservations: reservations.rows[0]!.n,
        guests: guests.rows[0]!.n,
        invoices: invoices.rows[0]!.n,
      };
    });
    expect(result).toEqual({ units: 0, reservations: 0, guests: 0, invoices: 0 });
  });

  it('مستأجر آخر لا يستطيع إدخال صف لمستأجر التجريبي (WITH CHECK)', async () => {
    await expect(
      withCtx(pool, { tenantId: T.TENANT_OTHER, bypass: true }, (c) =>
        c.query(
          `INSERT INTO units (tenant_id, branch_id, building_id, floor_id, unit_type_id, code)
           VALUES ($1, $2, $3, $4, $5, 'HACK-1')`,
          [T.TENANT, T.BRANCH_RUH, T.BUILDING_RUH, T.FLOOR_RUH_1, T.UNIT_TYPE_STANDARD],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('المستخدم المقيّد بفرع جدة يرى وحدات وحجوزات جدة فقط', async () => {
    const result = await withCtx(pool, { tenantId: T.TENANT, userId: T.USER_BM_JED, branchIds: [T.BRANCH_JED] }, async (c) => {
      const units = await c.query<{ total: number; ruh: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE branch_id = $1)::int AS ruh FROM units`,
        [T.BRANCH_RUH],
      );
      const reservations = await c.query<{ total: number; ruh: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE branch_id = $1)::int AS ruh FROM reservations`,
        [T.BRANCH_RUH],
      );
      const branches = await c.query<{ id: string }>('SELECT id FROM branches');
      return { units: units.rows[0]!, reservations: reservations.rows[0]!, branches: branches.rows.map((b) => b.id) };
    });
    expect(result.units).toEqual({ total: 24, ruh: 0 });
    expect(result.reservations.total).toBeGreaterThan(0);
    expect(result.reservations.ruh).toBe(0);
    expect(result.branches).toEqual([T.BRANCH_JED]);
  });

  it('صاحب كل الفروع (bypass) يرى وحدات الفرعين (60 وحدة)', async () => {
    const n = await withCtx(pool, { tenantId: T.TENANT, userId: T.USER_OWNER, bypass: true }, async (c) => {
      const r = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM units');
      return r.rows[0]!.n;
    });
    expect(n).toBe(60);
  });

  it('العملاء ملف موحّد على مستوى المستأجر: تظهر للمستخدم المقيّد بفرع', async () => {
    const n = await withCtx(pool, { tenantId: T.TENANT, branchIds: [T.BRANCH_JED] }, async (c) => {
      const r = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM guests');
      return r.rows[0]!.n;
    });
    expect(n).toBe(20);
  });

  it('audit_logs إضافي فقط: الإدخال مسموح والتعديل/الحذف مرفوضان', async () => {
    const ctx = { tenantId: T.TENANT, userId: T.USER_OWNER, bypass: true } as const;
    await withCtx(pool, ctx, (c) =>
      c.query(
        `INSERT INTO audit_logs (tenant_id, branch_id, user_id, action, entity_type, entity_id, after_data)
         VALUES ($1, $2, $3, 'test.audit', 'unit', $4, '{"ok":true}'::jsonb)`,
        [T.TENANT, T.BRANCH_RUH, T.USER_OWNER, T.UNIT_RUH_101],
      ),
    );
    await expect(withCtx(pool, ctx, (c) => c.query(`UPDATE audit_logs SET action = 'tampered' WHERE action = 'test.audit'`))).rejects.toBeDefined();
    await expect(withCtx(pool, ctx, (c) => c.query(`DELETE FROM audit_logs WHERE action = 'test.audit'`))).rejects.toBeDefined();

    // لا يمكن كتابة سجل تدقيق لمستأجر آخر
    await expect(
      withCtx(pool, ctx, (c) =>
        c.query(
          `INSERT INTO audit_logs (tenant_id, user_id, action, entity_type) VALUES ($1, $2, 'x', 'unit')`,
          [T.TENANT_OTHER, T.USER_OWNER],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('الصلاحيات على مستوى قاعدة البيانات مفروضة كما هي مصممة', async () => {
    const r = await mig.query<{ rw_audit_update: boolean; ro_sessions: boolean; ro_audit_insert: boolean; rw_invoice_update: boolean; rw_credit_update: boolean }>(
      `SELECT has_table_privilege('app_rw', 'audit_logs', 'UPDATE')       AS rw_audit_update,
              has_table_privilege('app_ro', 'sessions', 'SELECT')          AS ro_sessions,
              has_table_privilege('app_ro', 'audit_logs', 'INSERT')        AS ro_audit_insert,
              has_table_privilege('app_rw', 'invoices', 'UPDATE')          AS rw_invoice_update,
              has_table_privilege('app_rw', 'credit_notes', 'UPDATE')      AS rw_credit_update`,
    );
    expect(r.rows[0]).toEqual({
      rw_audit_update: false,
      ro_sessions: false,
      ro_audit_insert: false,
      rw_invoice_update: true,
      rw_credit_update: false,
    });
  });

  it('app_rw ليس لديه BYPASSRLS ولا صلاحيات مالك', async () => {
    const r = await mig.query<{ rolbypassrls: boolean; rolsuper: boolean; rolcreatedb: boolean }>(
      `SELECT rolbypassrls, rolsuper, rolcreatedb FROM pg_roles WHERE rolname = 'app_rw'`,
    );
    expect(r.rows[0]).toEqual({ rolbypassrls: false, rolsuper: false, rolcreatedb: false });
  });

  it('عميل بلا سياق مستأجر لا يرى شيئاً (RLS Fail-Closed)', async () => {
    const c = await pool.connect();
    try {
      const r = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM units');
      expect(r.rows[0]!.n).toBe(0);
    } finally {
      c.release();
    }
  });
});
