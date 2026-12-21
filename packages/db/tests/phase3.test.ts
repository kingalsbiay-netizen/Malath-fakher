import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_URL, CTX_SQL, Client, MIG_URL, Pool, T, ctxParams, expectPgError, withRollback } from './helpers';

describe('المرحلة 3: الوحدات وأنواعها والأسعار (ترحيل 0014/0015)', () => {
  let mig: Client;
  let pool: Pool;
  const ruh = { tenantId: T.TENANT, userId: T.USER_RECEPTION_RUH, branchIds: [T.BRANCH_RUH] } as const;

  beforeAll(async () => {
    mig = new Client({ connectionString: MIG_URL });
    await mig.connect();
    pool = new Pool({ connectionString: APP_URL, max: 6 });
  });
  afterAll(async () => {
    await pool.end();
    await mig.end();
  });

  it('rate_plans: أعمدة يومي/أسبوعي/شهري/سنوي/نهاية الأسبوع + قيود غير السالب', async () => {
    await withRollback(mig, async (c) => {
      const r = await c.query<Record<string, string | null>>(
        `INSERT INTO rate_plans (tenant_id, branch_id, unit_type_id, code, name_ar, rental_mode, base_price,
                                 weekly_price, monthly_price, yearly_price, weekend_price, weekend_days)
         VALUES ($1,$2,$3,'RP-P3-TEST','خطة اختبار','daily',0,1800,8000,80000,400.50,ARRAY[4,5]::smallint[])
         RETURNING weekly_price::float8 AS weekly_price, monthly_price::float8 AS monthly_price,
                   yearly_price::float8 AS yearly_price, weekend_price::float8 AS weekend_price, weekend_days`,
        [T.TENANT, T.BRANCH_RUH, T.UNIT_TYPE_STANDARD],
      );
      expect(Number(r.rows[0]!.weekly_price)).toBe(1800);
      expect(Number(r.rows[0]!.monthly_price)).toBe(8000);
      expect(Number(r.rows[0]!.yearly_price)).toBe(80000);
      expect(Number(r.rows[0]!.weekend_price)).toBe(400.5);
      expect(r.rows[0]!.weekend_days).toEqual([4, 5]);
      await expectPgError(
        c,
        `INSERT INTO rate_plans (tenant_id, branch_id, unit_type_id, code, name_ar, base_price, weekly_price)
         VALUES ($1,$2,$3,'RP-P3-NEG','سالب',100,-1)`,
        [T.TENANT, T.BRANCH_RUH, T.UNIT_TYPE_STANDARD],
        '23514',
      );
    });
  });

  it('seasons: تعديل مبلغ ثابت + عطلة نهاية الأسبوع + ربط اختياري بنوع وحدة', async () => {
    await withRollback(mig, async (c) => {
      const r = await c.query<Record<string, unknown>>(
        `INSERT INTO seasons (tenant_id, branch_id, name, start_date, end_date, adjustment_type, adjustment_value,
                              adjustment_amount_type, weekend_adjustment_value, weekend_days, unit_type_id, is_active)
         VALUES ($1,$2,'موسم اختبار','2026-11-01','2026-11-05','amount',100,true,12.5,ARRAY[4,5]::smallint[],$3,true)
         RETURNING adjustment_amount_type, weekend_adjustment_value::float8 AS weekend_adjustment_value, weekend_days, unit_type_id`,
        [T.TENANT, T.BRANCH_RUH, T.UNIT_TYPE_STANDARD],
      );
      expect(r.rows[0]!.adjustment_amount_type).toBe(true);
      expect(Number(r.rows[0]!.weekend_adjustment_value)).toBe(12.5);
      expect(r.rows[0]!.unit_type_id).toBe(T.UNIT_TYPE_STANDARD);
    });
  });

  it('tax_profiles: رسوم إضافية قابلة للضبط مع قيد النوع', async () => {
    await withRollback(mig, async (c) => {
      const r = await c.query<Record<string, unknown>>(
        `UPDATE tax_profiles SET extra_fee_name='رسوم نظافة', extra_fee_type='per_night', extra_fee_value=10,
                                 extra_fee_taxable=false, extra_fee_min_nights=2
          WHERE id=$1
          RETURNING extra_fee_name, extra_fee_type, extra_fee_value::float8 AS extra_fee_value, extra_fee_taxable, extra_fee_min_nights`,
        [T.TAX_RUH],
      );
      expect(r.rows[0]!.extra_fee_type).toBe('per_night');
      expect(Number(r.rows[0]!.extra_fee_value)).toBe(10);
      expect(r.rows[0]!.extra_fee_taxable).toBe(false);
      await expectPgError(
        c,
        `UPDATE tax_profiles SET extra_fee_type='bogus' WHERE id=$1`,
        [T.TAX_RUH],
        '23514',
      );
    });
  });

  it('unit_types: الأسرّة/الصور + مرافق النوع (N×N) مع RLS وقيد التكرار', async () => {
    await withRollback(mig, async (c) => {
      const r = await c.query<Record<string, unknown>>(
        `UPDATE unit_types SET beds=3, images='["https://example.com/a.jpg"]'::jsonb, sort_order=5
          WHERE id=$1 RETURNING beds, images, sort_order`,
        [T.UNIT_TYPE_STANDARD],
      );
      expect(r.rows[0]!.beds).toBe(3);
      expect(r.rows[0]!.images).toEqual(['https://example.com/a.jpg']);
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(CTX_SQL, ctxParams(ruh));
      const before = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM unit_type_amenities WHERE unit_type_id=$1`,
        [T.UNIT_TYPE_STANDARD],
      );
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO unit_type_amenities (tenant_id, branch_id, unit_type_id, amenity_id)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [T.TENANT, T.BRANCH_RUH, T.UNIT_TYPE_STANDARD, T.AMENITY_BALCONY],
      );
      const after = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM unit_type_amenities WHERE unit_type_id=$1`,
        [T.UNIT_TYPE_STANDARD],
      );
      expect(Number(after.rows[0]!.n)).toBe(Number(before.rows[0]!.n) + 1);
      // قيد فريد (نوع + مرفق) بين غير المحذوفة
      await client.query('SAVEPOINT sp_dup');
      await expect(
        client.query(
          `INSERT INTO unit_type_amenities (tenant_id, branch_id, unit_type_id, amenity_id) VALUES ($1,$2,$3,$4)`,
          [T.TENANT, T.BRANCH_RUH, T.UNIT_TYPE_STANDARD, T.AMENITY_BALCONY],
        ),
      ).rejects.toMatchObject({ code: '23505' });
      await client.query('ROLLBACK TO SAVEPOINT sp_dup');
      // مستأجر آخر لا يرى ولا يضيف
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [T.TENANT_OTHER]);
      const other = await client.query(`SELECT 1 FROM unit_type_amenities WHERE id=$1`, [inserted.rows[0]!.id]);
      expect(other.rows).toHaveLength(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('units: حالة التنظيف المستقلة + العلامات + إعادة بناء v_unit_board', async () => {
    await withRollback(mig, async (c) => {
      await c.query(
        `UPDATE units SET cleaning_status='cleaning', cleaning_updated_at=now(),
                          flags='{"vip":true,"locked":false}'::jsonb, needs_maintenance=true
          WHERE id=$1`,
        [T.UNIT_RUH_102],
      );
      const r = await c.query<Record<string, unknown>>(
        `SELECT cleaning_status, flags, needs_maintenance, cleaning_updated_at FROM units WHERE id=$1`,
        [T.UNIT_RUH_102],
      );
      expect(r.rows[0]!.cleaning_status).toBe('cleaning');
      expect(r.rows[0]!.flags).toEqual({ vip: true, locked: false });
      expect(r.rows[0]!.needs_maintenance).toBe(true);
      expect(r.rows[0]!.cleaning_updated_at).toBeTruthy();

      const v = await c.query<Record<string, unknown>>(
        `SELECT cleaning_status, flags, is_active, board_status FROM v_unit_board WHERE unit_id=$1`,
        [T.UNIT_RUH_102],
      );
      expect(v.rows[0]!.cleaning_status).toBe('cleaning');
      expect(v.rows[0]!.flags).toEqual({ vip: true, locked: false });
      expect(v.rows[0]!.board_status).toBe('awaiting_checkin');
      expect(v.rows[0]!.is_active).toBe(true);

      await expectPgError(c, `UPDATE units SET cleaning_status='sparkling' WHERE id=$1`, [T.UNIT_RUH_101], '22P02');
    });
  });

  it('unit_type_amenities و v_unit_board: صلاحيات app_rw/app_ro بعد 0014/0015', async () => {
    const r = await withRollback(mig, async (c) =>
      (
        await c.query<{ t1: boolean; t2: boolean; v1: boolean; v2: boolean }>(
          `SELECT has_table_privilege('app_rw','unit_type_amenities','INSERT') AS t1,
                  has_table_privilege('app_ro','unit_type_amenities','SELECT') AS t2,
                  has_table_privilege('app_rw','v_unit_board','SELECT') AS v1,
                  has_table_privilege('app_ro','v_unit_board','SELECT') AS v2`,
        )
      ).rows[0]!,
    );
    expect(r).toEqual({ t1: true, t2: true, v1: true, v2: true });
  });

  it('unit_status_history: تسجيل التغيير وقراءته ضمن RLS الفرع', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(CTX_SQL, ctxParams(ruh));
      const h = await client.query<{ id: string }>(
        `INSERT INTO unit_status_history (tenant_id, branch_id, unit_id, from_status, to_status, reason, changed_by)
         VALUES ($1,$2,$3,'vacant_clean','out_of_order','تسرب مياه', $4) RETURNING id`,
        [T.TENANT, T.BRANCH_RUH, T.UNIT_RUH_101, T.USER_OWNER],
      );
      expect(h.rows[0]!.id).toBeTruthy();
      const rows = await client.query(
        `SELECT id FROM unit_status_history WHERE unit_id=$1 ORDER BY changed_at DESC`,
        [T.UNIT_RUH_101],
      );
      expect(rows.rows.length).toBeGreaterThanOrEqual(1);
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [T.TENANT_OTHER]);
      const other = await client.query(`SELECT 1 FROM unit_status_history WHERE id=$1`, [h.rows[0]!.id]);
      expect(other.rows).toHaveLength(0);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });
});
