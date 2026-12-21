import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  APP_URL,
  at,
  Client,
  CTX_SQL,
  ctxParams,
  expectPgError,
  MIG_URL,
  Pool,
  T,
  withCtx,
  withRollback,
  type Ctx,
} from './helpers';

const CTX: Ctx = { tenantId: T.TENANT, userId: T.USER_OWNER, bypass: true };

describe('نظام ترقيم المستندات الموحّد (0021) — صيغة PREFIX-BRANCH-YYYY-NNNNNN', () => {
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

  it('format_document_number: يبني الصيغة الصحيحة بأصفار بادئة 6 خانات', async () => {
    const r = await mig.query<{ a: string; b: string; c: string }>(
      `SELECT format_document_number('inv', 'ruh', 2026, 1) AS a,
              format_document_number('SIM', 'JED', 2026, 42) AS b,
              format_document_number('RCV', 'RUH', 2026, 999999) AS c`,
    );
    expect(r.rows[0]).toEqual({ a: 'INV-RUH-2026-000001', b: 'SIM-JED-2026-000042', c: 'RCV-RUH-2026-999999' });
  });

  it('next_document_number_year: عدّاد سنوي مستقل لكل نوع/سنة/فرع', async () => {
    await withRollback(mig, async (c) => {
      // العدّاد السنوي يبدأ من أعلى رقم قديم في الفرع (فهارس قديمة متصلة عبر السنوات) — نحسب نقطة البداية الفعلية
      const floor = async (branch: string) =>
        Number((await c.query<{ n: string }>(`SELECT COALESCE(max(invoice_number), 0)::text AS n FROM invoices WHERE branch_id = $1`, [branch])).rows[0]!.n);
      const ruh0 = await floor(T.BRANCH_RUH);
      const jed0 = await floor(T.BRANCH_JED);
      const a = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'invoice_standard', 'INV', 2031)`, [T.BRANCH_RUH]);
      const b = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'invoice_standard', 'INV', 2031)`, [T.BRANCH_RUH]);
      const c2 = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'invoice_standard', 'INV', 2032)`, [T.BRANCH_RUH]);
      const d = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'invoice_simplified', 'SIM', 2031)`, [T.BRANCH_RUH]);
      const j = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'invoice_standard', 'INV', 2031)`, [T.BRANCH_JED]);
      const pad = (n: number) => String(n).padStart(6, '0');
      expect(a.rows[0]!.display_number).toBe(`INV-RUH-2031-${pad(Number(a.rows[0]!.seq))}`);
      expect(Number(b.rows[0]!.seq)).toBe(Number(a.rows[0]!.seq) + 1);
      // سنة جديدة → عدّاد مستقل يبدأ فوق أعلى رقم قديم متاح (يتخطى المحجوز)
      const c2seq = Number(c2.rows[0]!.seq);
      expect(c2seq).toBeGreaterThanOrEqual(ruh0 + 1);
      expect(c2.rows[0]!.display_number).toBe(`INV-RUH-2032-${pad(c2seq)}`);
      // نوع مبسط مستقل
      expect(d.rows[0]!.display_number).toBe(`SIM-RUH-2031-${pad(Number(d.rows[0]!.seq))}`);
      // فرع جدة مستقل
      expect(j.rows[0]!.display_number).toBe(`INV-JED-2031-${pad(Number(j.rows[0]!.seq))}`);
      expect(Number(a.rows[0]!.seq)).toBeGreaterThanOrEqual(ruh0 + 1);
      expect(Number(j.rows[0]!.seq)).toBeGreaterThanOrEqual(jed0 + 1);
    });
  });

  it('Backfill: الفواتير والسندات الصادرة تحمل display_number صحيحاً والفهرس الفريد يمنع التكرار', async () => {
    const inv = await mig.query<{ display_number: string }>(`SELECT display_number FROM invoices WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH]);
    expect(/^INV-RUH-\d{4}-\d{6}$/.test(inv.rows[0]!.display_number)).toBe(true);
    const rv = await mig.query<{ c: string }>(`SELECT count(*)::text AS c FROM receipt_vouchers WHERE display_number IS NULL`);
    expect(rv.rows[0]!.c).toBe('0');
    await withRollback(mig, async (c) => {
      await c.query(`UPDATE receipt_vouchers SET status = 'cancelled' WHERE id = (SELECT id FROM receipt_vouchers LIMIT 1)`);
      await expectPgError(
        c,
        `INSERT INTO receipt_vouchers (tenant_id, branch_id, voucher_number, display_number, payment_method_id, cash_box_id, payer_name, amount)
         SELECT tenant_id, branch_id, voucher_number, display_number, payment_method_id, cash_box_id, 'تكرار', 1 FROM (SELECT * FROM receipt_vouchers WHERE display_number IS NOT NULL LIMIT 1 OFFSET 1) x`,
        [],
        '23505',
      );
    });
  });

  it('التزامن العالي: 50 معاملة متوازية تحصل على 50 رقماً متسلسلاً بلا تكرار وبلا ثغرات', async () => {
    const year = 2040;
    const before = await mig.query<{ n: string }>(
      `SELECT COALESCE(last_number, 0)::text AS n FROM document_sequences WHERE branch_id = $1 AND doc_type = 'receipt_voucher' AND period_key = $2`,
      [T.BRANCH_RUH, String(year)],
    );
    const legacyMax = Number((await mig.query<{ n: string }>(`SELECT COALESCE(max(voucher_number), 0)::text AS n FROM receipt_vouchers WHERE branch_id = $1`, [T.BRANCH_RUH])).rows[0]!.n);
    const startLegacy = Math.max(Number(before.rows[0]?.n ?? 0), legacyMax);

    const tasks = Array.from({ length: 50 }, async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(CTX_SQL, ctxParams(CTX));
        const n = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'receipt_voucher', 'RCV', $2)`, [T.BRANCH_RUH, year]);
        const row = n.rows[0]!;
        await new Promise((r) => setTimeout(r, 5));
        await c.query(
          `INSERT INTO receipt_vouchers (id, tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, payment_method_id, cash_box_id, payer_name, amount, payment_time)
           VALUES ($1,$2,$3,$4,$5,$6,$4,$7,$8,'اختبار التزامن 50',10.00,now())`,
          [randomUUID(), T.TENANT, T.BRANCH_RUH, row.seq, row.display_number, year, T.PAYMENT_METHODS.cash, T.CASHBOX_RUH],
        );
        await c.query('COMMIT');
        return Number(row.seq);
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    });
    const seqs = (await Promise.all(tasks)).sort((a, b) => a - b);
    const expected = Array.from({ length: 50 }, (_, i) => startLegacy + i + 1);
    expect(seqs).toEqual(expected);
    expect(new Set(seqs).size).toBe(50);
    const displays = await mig.query<{ display_number: string }>(
      `SELECT display_number FROM receipt_vouchers WHERE doc_year = $1 AND display_number IS NOT NULL`,
      [year],
    );
    for (const r of displays.rows) expect(/^RCV-RUH-2040-\d{6}$/.test(r.display_number)).toBe(true);
  });
});
