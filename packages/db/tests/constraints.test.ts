import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  at,
  Client,
  expectPgError,
  insertReservationUnit,
  MIG_URL,
  newReservation,
  T,
  withRollback,
} from './helpers';

// حجز مساعد مؤقت (يُلغى دائماً مع التراجع) لأخذ الوحدة 101 خارج قيد EXCLUDE
async function tempHolding(c: Client, status: 'reserved' | 'cancelled' | 'no_show'): Promise<void> {
  const hold = await newReservation(c, { checkIn: at(0, '04:00'), checkOut: at(1, '02:00'), status: 'confirmed' });
  await insertReservationUnit(c, {
    reservationId: hold.id,
    unitId: T.UNIT_RUH_101,
    checkIn: at(0, '04:00'),
    checkOut: at(1, '02:00'),
    status,
  });
}

describe('القيود الحرجة على مستوى القاعدة', () => {
  let mig: Client;

  beforeAll(async () => {
    mig = new Client({ connectionString: MIG_URL });
    await mig.connect();
  });
  afterAll(async () => {
    await mig.end();
  });

  it('يمنع الحجز المزدوج لنفس الوحدة على فترات متداخلة (EXCLUDE USING gist)', async () => {
    await withRollback(mig, async (c) => {
      // الوحدة 101 محجوزة في الـ Seed من اليوم 14:00 حتى الغد 12:00
      const res = await newReservation(c, { checkIn: at(0, '15:00'), checkOut: at(1, '10:00') });
      await expectPgError(
        c,
        `INSERT INTO reservation_units (tenant_id, branch_id, reservation_id, unit_id, check_in, check_out) VALUES ($1,$2,$3,$4,$5,$6)`,
        [T.TENANT, T.BRANCH_RUH, res.id, T.UNIT_RUH_101, at(0, '15:00'), at(1, '10:00')],
        '23P01',
      );
    });
  });

  it('يسمح بالحجز المتجاور (نهاية فترة = بداية أخرى) لأن الفترة نصف مفتوحة [check_in, check_out)', async () => {
    await withRollback(mig, async (c) => {
      const res = await newReservation(c, { checkIn: at(1, '12:00'), checkOut: at(2, '12:00') });
      const id = await insertReservationUnit(c, {
        reservationId: res.id,
        unitId: T.UNIT_RUH_101,
        checkIn: at(1, '12:00'),
        checkOut: at(2, '12:00'),
      });
      expect(id).toBeTruthy();
    });
  });

  it('يستثني الحالات cancelled و no_show من قيد منع التداخل', async () => {
    await withRollback(mig, async (c) => {
      // حجز نشط يشغل الفترة كاملة حتى لا يتداخل الحجزان المؤقتان مع أي حجز قائم
      await tempHolding(c, 'cancelled');
      const cancelled = await newReservation(c, { checkIn: at(0, '15:00'), checkOut: at(1, '10:00'), status: 'cancelled' });
      await insertReservationUnit(c, {
        reservationId: cancelled.id,
        unitId: T.UNIT_RUH_101,
        checkIn: at(0, '15:00'),
        checkOut: at(1, '10:00'),
        status: 'cancelled',
      });
      const noShow = await newReservation(c, { checkIn: at(0, '16:00'), checkOut: at(1, '09:00'), status: 'no_show' });
      await insertReservationUnit(c, {
        reservationId: noShow.id,
        unitId: T.UNIT_RUH_101,
        checkIn: at(0, '16:00'),
        checkOut: at(1, '09:00'),
        status: 'no_show',
      });
    });
  });

  it('CHECK: تاريخ الخروج يجب أن يكون بعد تاريخ الدخول', async () => {
    await withRollback(mig, async (c) => {
      const n = await c.query<{ n: string }>(`SELECT next_document_number($1, 'reservation') AS n`, [T.BRANCH_RUH]);
      await expectPgError(
        c,
        `INSERT INTO reservations (tenant_id, branch_id, reservation_number, check_in, check_out, nights)
         VALUES ($1,$2,$3,$4,$4,1)`,
        [T.TENANT, T.BRANCH_RUH, n.rows[0]!.n, at(3, '14:00')],
        '23514',
      );
    });
  });

  it('CHECK: المبالغ غير سالبة (مصروف بمبلغ سالب مرفوض)', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(
        c,
        `INSERT INTO expenses (tenant_id, branch_id, expense_number, description, amount) VALUES ($1,$2,$3,'اختبار',$4)`,
        [T.TENANT, T.BRANCH_RUH, '999001', -10],
        '23514',
      );
      await expectPgError(
        c,
        `INSERT INTO expenses (tenant_id, branch_id, expense_number, description, amount) VALUES ($1,$2,$3,'اختبار',$4)`,
        [T.TENANT, T.BRANCH_RUH, '999002', 0],
        '23514',
      );
    });
  });

  it('CHECK: خصم التأمين لا يتجاوز المبلغ المقبوض', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(
        c,
        `UPDATE deposits SET applied_amount = 300, refunded_amount = 300 WHERE id = $1`,
        [T.DEPOSIT_ARRIVAL_RUH],
        '23514',
      );
    });
  });

  it('CHECK: مجموع الفاتورة = الجزئي - الخصم + الضريبة', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(
        c,
        `UPDATE invoices SET total = 9999 WHERE id = $1`,
        [T.INVOICE_DRAFT_RUH],
        '23514',
      );
    });
  });

  it('UNIQUE جزئي: رقم الوحدة فريد لكل فرع بين غير المحذوفة، ويسمح بالتكرار بعد الحذف الناعم أو في فرع آخر', async () => {
    await withRollback(mig, async (c) => {
      const insUnit = (branchId: string, buildingId: string, floorId: string, typeId: string, code: string) =>
        c.query(
          `INSERT INTO units (tenant_id, branch_id, building_id, floor_id, unit_type_id, code)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [T.TENANT, branchId, buildingId, floorId, typeId, code],
        );

      // 1) تكرار الرقم 101 داخل فرع الرياض → مرفوض
      await expectPgError(
        c,
        `INSERT INTO units (tenant_id, branch_id, building_id, floor_id, unit_type_id, code) VALUES ($1,$2,$3,$4,$5,'101')`,
        [T.TENANT, T.BRANCH_RUH, T.BUILDING_RUH, T.FLOOR_RUH_1, T.UNIT_TYPE_STANDARD],
        '23505',
      );

      // 2) الرقم 999 جديد في فرع جدة → مقبول
      await insUnit(T.BRANCH_JED, T.BUILDING_JED, T.FLOOR_JED_1, T.UNIT_TYPE_STUDIO, '999');
      // 3) تكراره في جدة → مرفوض
      await expectPgError(
        c,
        `INSERT INTO units (tenant_id, branch_id, building_id, floor_id, unit_type_id, code) VALUES ($1,$2,$3,$4,$5,'999')`,
        [T.TENANT, T.BRANCH_JED, T.BUILDING_JED, T.FLOOR_JED_1, T.UNIT_TYPE_STUDIO],
        '23505',
      );
      // 4) نفس الرقم 999 في فرع الرياض → مقبول (الفريد لكل فرع)
      await insUnit(T.BRANCH_RUH, T.BUILDING_RUH, T.FLOOR_RUH_1, T.UNIT_TYPE_STANDARD, '999');
      // 5) حذف ناعم لـ 999 في جدة ثم إعادة استخدام الرقم → مقبول
      await c.query(`UPDATE units SET deleted_at = now() WHERE branch_id = $1 AND code = '999'`, [T.BRANCH_JED]);
      await insUnit(T.BRANCH_JED, T.BUILDING_JED, T.FLOOR_JED_1, T.UNIT_TYPE_STUDIO, '999');
    });
  });

  it('UNIQUE جزئي: رقم الهوية الفعّال فريد لكل مستأجر (Blind Index)', async () => {
    await withRollback(mig, async (c) => {
      const existing = await c.query<{ id_type: string; id_number_hash: string }>(
        `SELECT id_type, id_number_hash FROM guest_identities WHERE guest_id = $1 AND is_primary`,
        [T.GUEST_1],
      );
      const row = existing.rows[0]!;
      // نفس الهوية على عميل آخر → مرفوض
      await expectPgError(
        c,
        `INSERT INTO guest_identities (tenant_id, guest_id, id_type, id_number_encrypted, id_number_hash, id_number_last4, is_primary)
         VALUES ($1,$2,$3,'enc','${row.id_number_hash}','1234',true)`,
        [T.TENANT, T.GUEST_2, row.id_type],
        '23505',
      );
      // بعد الحذف الناعم للهوية القديمة يُسمح بإعادة التسجيل
      await c.query(`UPDATE guest_identities SET deleted_at = now() WHERE guest_id = $1`, [T.GUEST_1]);
      await c.query(
        `INSERT INTO guest_identities (tenant_id, guest_id, id_type, id_number_encrypted, id_number_hash, id_number_last4, is_primary)
         VALUES ($1,$2,$3,'enc2',$4,'1234',true)`,
        [T.TENANT, T.GUEST_2, row.id_type, row.id_number_hash],
      );
    });
  });

  it('UNIQUE: رقم الفاتورة فريد لكل فرع', async () => {
    await withRollback(mig, async (c) => {
      const issued = await c.query<{ invoice_number: string }>(`SELECT invoice_number FROM invoices WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH]);
      await expectPgError(
        c,
        `UPDATE invoices SET invoice_number = $1 WHERE id = $2`,
        [issued.rows[0]!.invoice_number, T.INVOICE_DRAFT_RUH],
        '23505',
      );
    });
  });

  it('CHECK: الحجز الملغى/عدم الحضور يبقيان ضمن الحالات المسموحة فقط (ENUM)', async () => {
    await withRollback(mig, async (c) => {
      const n = await c.query<{ n: string }>(`SELECT next_document_number($1, 'reservation') AS n`, [T.BRANCH_RUH]);
      await expectPgError(
        c,
        `INSERT INTO reservations (tenant_id, branch_id, reservation_number, status, check_in, check_out, nights)
         VALUES ($1,$2,$3,'unknown_status',$4,$5,1)`,
        [T.TENANT, T.BRANCH_RUH, n.rows[0]!.n, at(3, '14:00'), at(4, '12:00')],
        '22P02',
      );
    });
  });

  it('قيد فريد: إقامة نشطة واحدة فقط لكل وحدة', async () => {
    await withRollback(mig, async (c) => {
      // الوحدة 104 مشغولة حالياً بإقامة نشطة (STAY_INHOUSE_RUH_1)
      await expectPgError(
        c,
        `INSERT INTO stays (id, tenant_id, branch_id, reservation_id, reservation_unit_id, unit_id, status, actual_check_in, expected_check_out)
         VALUES ($1,$2,$3,$4,(SELECT id FROM reservation_units WHERE reservation_id = $4 LIMIT 1),$5,'in_house',now(),now() + interval '1 day')`,
        [randomUUID(), T.TENANT, T.BRANCH_RUH, T.RES_INHOUSE_RUH_1, T.UNIT_RUH_104],
        '23505',
      );
    });
  });
});
