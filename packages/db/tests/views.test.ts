import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_URL, Client, MIG_URL, Pool, T, withCtx } from './helpers';

describe('Views و Materialized Views (مع احترام RLS)', () => {
  let mig: Client;
  let pool: Pool;
  const ruh = { tenantId: T.TENANT, userId: T.USER_RECEPTION_RUH, branchIds: [T.BRANCH_RUH] } as const;
  const jed = { tenantId: T.TENANT, userId: T.USER_RECEPTION_JED, branchIds: [T.BRANCH_JED] } as const;

  beforeAll(async () => {
    mig = new Client({ connectionString: MIG_URL });
    await mig.connect();
    pool = new Pool({ connectionString: APP_URL, max: 6 });
  });
  afterAll(async () => {
    await pool.end();
    await mig.end();
  });

  it('v_unit_board: عدد الوحدات وحالات اللوحة المشتقة (الرياض)', async () => {
    const rows = await withCtx(pool, ruh, async (c) => {
      const r = await c.query<{ unit_id: string; unit_code: string; board_status: string; branch_id: string }>(
        `SELECT unit_id, unit_code, board_status, branch_id FROM v_unit_board ORDER BY unit_code`,
      );
      return r.rows;
    });
    expect(rows).toHaveLength(36);
    const byId = new Map(rows.map((r) => [r.unit_id, r.board_status]));
    expect(byId.get(T.UNIT_RUH_101)).toBe('awaiting_checkin'); // وصول اليوم 14:00
    expect(byId.get(T.UNIT_RUH_102)).toBe('awaiting_checkin'); // وصول اليوم 15:00
    expect(byId.get(T.UNIT_RUH_103)).toBe('occupied'); // إقامة نشطة
    expect(byId.get(T.UNIT_RUH_106)).toBe('vacant_dirty');
    expect(byId.get(T.UNIT_RUH_107)).toBe('vacant_clean');
    expect(byId.get(T.UNIT_RUH_201)).toBe('occupied');
    expect(byId.get(T.UNIT_RUH_112)).toBe('awaiting_checkin');
  });

  it('v_unit_board: مستخدم جدة يرى 24 وحدة فقط ولا يرى وحدات الرياض', async () => {
    const rows = await withCtx(pool, jed, async (c) => {
      const r = await c.query<{ unit_id: string; branch_id: string }>(`SELECT unit_id, branch_id FROM v_unit_board`);
      return r.rows;
    });
    expect(rows).toHaveLength(24);
    expect(rows.every((r) => r.branch_id === T.BRANCH_JED)).toBe(true);
    expect(rows.some((r) => r.unit_id === T.UNIT_RUH_101)).toBe(false);
  });

  it('v_today_arrivals: وصول اليوم للرياض 3 و لجدة 1', async () => {
    const ruhRows = await withCtx(pool, ruh, async (c) =>
      (await c.query<{ reservation_id: string }>(`SELECT DISTINCT reservation_id FROM v_today_arrivals`)).rows,
    );
    expect(new Set(ruhRows.map((r) => r.reservation_id))).toEqual(
      new Set([T.RES_ARRIVAL_RUH_1, T.RES_ARRIVAL_RUH_2, T.RES_ARRIVAL_RUH_DEPOSIT]),
    );
    const jedRows = await withCtx(pool, jed, async (c) =>
      (await c.query<{ reservation_id: string }>(`SELECT DISTINCT reservation_id FROM v_today_arrivals`)).rows,
    );
    const jedIds = jedRows.map((r) => r.reservation_id);
    expect(jedIds).toContain(T.RES_ARRIVAL_JED);
    // كل الصفوف لحجوزات جدة (أي حجوزات وصل الرياض لا تظهر لمستخدم جدة)
    expect(jedIds.some((id) => ruhRows.some((r) => r.reservation_id === id))).toBe(false);
  });

  it('v_today_departures: تشمل مغادرة الرياض اليوم ولا تُظهر إقامات جدة', async () => {
    const ruhRows = await withCtx(pool, ruh, async (c) =>
      (await c.query<{ stay_id: string }>(`SELECT stay_id FROM v_today_departures`)).rows,
    );
    expect(ruhRows.map((r) => r.stay_id)).toEqual([T.STAY_DEPART_RUH]);
    const jedRows = await withCtx(pool, jed, async (c) =>
      (await c.query<{ stay_id: string }>(`SELECT stay_id FROM v_today_departures`)).rows,
    );
    expect(jedRows).toEqual([]);
  });

  it('v_in_house_guests: 4 نزلاء مقيمين في الرياض ونزيل واحد في جدة', async () => {
    const ruhN = await withCtx(pool, ruh, async (c) =>
      (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM v_in_house_guests`)).rows[0]!.n,
    );
    const jedN = await withCtx(pool, jed, async (c) =>
      (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM v_in_house_guests`)).rows[0]!.n,
    );
    expect(ruhN).toBe(4);
    expect(jedN).toBe(1);
  });

  it('v_reservation_financials: الرصيد المحسوب = الرسوم + الضريبة - المقبوضات', async () => {
    const rows = await withCtx(pool, ruh, async (c) =>
      (
        await c.query<{ reservation_id: string; computed_balance: string; receipts_total: string }>(
          `SELECT reservation_id, computed_balance, receipts_total FROM v_reservation_financials WHERE reservation_id = ANY($1::uuid[])`,
          [[T.RES_CHECKED_OUT_RUH, T.RES_INHOUSE_RUH_1]],
        )
      ).rows,
    );
    const paidOff = rows.find((r) => r.reservation_id === T.RES_CHECKED_OUT_RUH)!;
    expect(Number(paidOff.receipts_total)).toBe(862.5);
    expect(Number(paidOff.computed_balance)).toBe(0);

    const inHouse = rows.find((r) => r.reservation_id === T.RES_INHOUSE_RUH_1)!;
    expect(Number(inHouse.receipts_total)).toBe(500);
    expect(Number(inHouse.computed_balance)).toBe(1570);
  });

  it('v_cashbox_balances: رصيد الصندوق المحسوب يطابق الرصيد المخزّن', async () => {
    const row = await withCtx(pool, ruh, async (c) =>
      (await c.query<{ code: string; computed_balance: string; recorded_balance: string; total_in: string; total_out: string }>(
        `SELECT code, computed_balance, recorded_balance, total_in, total_out FROM v_cashbox_balances WHERE cash_box_id = $1`,
        [T.CASHBOX_RUH],
      )).rows[0]!,
    );
    expect(row.code).toBe('RUH-MAIN');
    expect(Number(row.total_in)).toBe(1862.5);
    expect(Number(row.total_out)).toBe(1150);
    expect(Number(row.computed_balance)).toBe(1712.5);
    expect(Number(row.recorded_balance)).toBe(1712.5);
  });

  it('v_dashboard_daily: مؤشرات الإشغال والإيراد للرياض (مفلترة بالمستأجر والفروع)', async () => {
    const rows = await withCtx(pool, ruh, async (c) =>
      (await c.query<Record<string, string>>(`SELECT * FROM v_dashboard_daily`)).rows,
    );
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.branch_id).toBe(T.BRANCH_RUH);
    expect(Number(row.total_units)).toBe(36);
    expect(Number(row.occupied_units)).toBe(4);
    expect(Number(row.vacant_units)).toBeGreaterThanOrEqual(29);
    expect(Number(row.out_of_order_units)).toBe(1);
    expect(Number(row.occupancy_rate)).toBe(11.11); // 4 / 36
    expect(Number(row.arrivals_today)).toBe(3);
    expect(Number(row.departures_today)).toBe(1);
    expect(Number(row.collections_today)).toBe(1000); // 500 دفعة + 500 تأمين
    expect(Number(row.payouts_today)).toBe(150);
  });

  it('v_dashboard_daily: جدة ترى صفها فقط، ومستأجر آخر لا يرى شيئاً', async () => {
    const jedRow = await withCtx(pool, jed, async (c) => (await c.query<{ branch_id: string; total_units: string }>(`SELECT branch_id, total_units FROM v_dashboard_daily`)).rows);
    expect(jedRow).toHaveLength(1);
    expect(jedRow[0]!.branch_id).toBe(T.BRANCH_JED);
    expect(Number(jedRow[0]!.total_units)).toBe(24);

    const other = await withCtx(pool, { tenantId: T.TENANT_OTHER, bypass: true }, async (c) =>
      (await c.query(`SELECT 1 FROM v_dashboard_daily`)).rows,
    );
    expect(other).toEqual([]);
  });

  it('الـ Materialized View غير قابل للاستعلام مباشرة من app_rw (يُقرأ عبر v_dashboard_daily فقط)', async () => {
    await expect(
      withCtx(pool, ruh, (c) => c.query(`SELECT 1 FROM mv_branch_dashboard_daily LIMIT 1`)),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
