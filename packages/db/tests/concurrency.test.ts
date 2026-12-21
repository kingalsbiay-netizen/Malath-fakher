import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  APP_URL,
  at,
  Client,
  CTX_SQL,
  ctxParams,
  insertReservationUnit,
  MIG_URL,
  newReservation,
  Pool,
  T,
  type Ctx,
} from './helpers';

const CTX: Ctx = { tenantId: T.TENANT, userId: T.USER_OWNER, bypass: true };

async function bookingAttempt(
  pool: Pool,
  opts: { reservationId: string; unitId: string; checkIn: string; checkOut: string; status?: string },
): Promise<{ ok: boolean; code?: string }> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(CTX_SQL, ctxParams(CTX));
    await insertReservationUnit(c, {
      reservationId: opts.reservationId,
      unitId: opts.unitId,
      checkIn: opts.checkIn,
      checkOut: opts.checkOut,
      status: opts.status ?? 'reserved',
    });
    await c.query('COMMIT');
    return { ok: true };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    return { ok: false, code: (err as { code?: string }).code };
  } finally {
    c.release();
  }
}

describe('التزامن العالي (50 طلباً متوازياً)', () => {
  let mig: Client;
  let pool: Pool;

  beforeAll(async () => {
    mig = new Client({ connectionString: MIG_URL });
    await mig.connect();
    pool = new Pool({ connectionString: APP_URL, max: 60 });
  });

  afterAll(async () => {
    await pool.end();
    await mig.end();
  });

  it('ترقيم سندات القبض: 50 معاملة متوازية تحصل على 50 رقماً متسلسلاً بلا تكرار وبلا ثغرات', async () => {
    const beforeRes = await mig.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM receipt_vouchers WHERE branch_id = $1`,
      [T.BRANCH_RUH],
    );
    const N = 50;
    const tasks = Array.from({ length: N }, async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(CTX_SQL, ctxParams(CTX));
        const n = await c.query<{ seq: string; display_number: string }>(
          `SELECT * FROM next_document_number_year($1, 'receipt_voucher', 'RCV', 2039)`,
          [T.BRANCH_RUH],
        );
        const seq = n.rows[0]!.seq;
        // إبقاء المعاملة مفتوحة قليلاً لزيادة التنافس على قفل الصف
        await new Promise((r) => setTimeout(r, 5));
        await c.query(
          `INSERT INTO receipt_vouchers (id, tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, payment_method_id, cash_box_id, payer_name, amount, payment_time)
           VALUES ($1, $2, $3, $4, $5, 2039, $4, $6, $7, 'اختبار التزامن', 10.00, now())`,
          [randomUUID(), T.TENANT, T.BRANCH_RUH, seq, n.rows[0]!.display_number, T.PAYMENT_METHODS.cash, T.CASHBOX_RUH],
        );
        await c.query('COMMIT');
        return Number(seq);
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    });

    const numbers = (await Promise.all(tasks)).sort((a, b) => a - b);
    expect(numbers).toHaveLength(N);
    expect(new Set(numbers).size).toBe(N);

    // متصلة بلا أي فجوة
    for (let i = 1; i < numbers.length; i++) {
      expect(numbers[i]).toBe(numbers[i - 1]! + 1);
    }

    // العدد الفعلي للصفوف = السابق + 50
    const afterRes = await mig.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM receipt_vouchers WHERE branch_id = $1`,
      [T.BRANCH_RUH],
    );
    expect(Number(afterRes.rows[0]!.c)).toBe(Number(beforeRes.rows[0]!.c) + N);

    // العدّاد السنوي مطابق لأعلى رقم
    const seq = await mig.query<{ last_number: string }>(
      `SELECT last_number FROM document_sequences WHERE branch_id = $1 AND doc_type = 'receipt_voucher' AND period_key = '2039'`,
      [T.BRANCH_RUH],
    );
    expect(Number(seq.rows[0]!.last_number)).toBe(numbers[numbers.length - 1]);
  });

  it('لا حجز مزدوج تحت التزامن: 10 محاولات متوازية لنفس الوحدة والفترة → واحدة تنجح و9 تُرفض بـ 23P01', async () => {
    const checkIn = at(20, '14:00');
    const checkOut = at(22, '12:00');
    const reservations: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await newReservation(mig, { checkIn, checkOut });
      reservations.push(r.id);
    }

    const attempts = await Promise.all(
      reservations.map((reservationId) =>
        bookingAttempt(pool, { reservationId, unitId: T.UNIT_RUH_107, checkIn, checkOut, status: 'reserved' }),
      ),
    );

    const succeeded = attempts.filter((a) => a.ok);
    const rejected = attempts.filter((a) => !a.ok);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(9);
    expect(rejected.every((a) => a.code === '23P01')).toBe(true);
  });

  it('بعد وجود حجز نشط على الفترة، الحجز الملغى لنفس الفترة يُقبل (خارج قيد EXCLUDE)', async () => {
    const checkIn = at(20, '14:00');
    const checkOut = at(22, '12:00');
    const cancelled = await newReservation(mig, { checkIn, checkOut, status: 'cancelled' });
    const res = await bookingAttempt(pool, {
      reservationId: cancelled.id,
      unitId: T.UNIT_RUH_107,
      checkIn,
      checkOut,
      status: 'cancelled',
    });
    expect(res).toEqual({ ok: true });
  });
});
