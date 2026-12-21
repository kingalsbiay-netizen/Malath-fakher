import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  APP_URL,
  Client,
  expectPgError,
  MIG_URL,
  Pool,
  T,
  withCtx,
  withRollback,
} from './helpers';

describe('ثبات الفواتير الصادرة والإشعارات ودفتر الصندوق', () => {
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

  it('يمنع تعديل الفاتورة الصادرة (UPDATE) بـ Trigger', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(c, `UPDATE invoices SET notes = 'تعديل غير مسموح' WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH], 'P0001');
      await expectPgError(c, `UPDATE invoices SET total = 1, subtotal = 1 WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH], 'P0001');
    });
  });

  it('يمنع حذف الفاتورة الصادرة (DELETE) بـ Trigger', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(c, `DELETE FROM invoices WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH], 'P0001');
    });
  });

  it('يمنع تعديل/إضافة/حذف بنود الفاتورة الصادرة', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(c, `UPDATE invoice_lines SET description = 'x' WHERE invoice_id = $1`, [T.INVOICE_CHECKED_OUT_RUH], 'P0001');
      await expectPgError(c, `DELETE FROM invoice_lines WHERE invoice_id = $1`, [T.INVOICE_CHECKED_OUT_RUH], 'P0001');
      await expectPgError(
        c,
        `INSERT INTO invoice_lines (tenant_id, branch_id, invoice_id, line_number, description, quantity, unit_price, tax_rate, tax_amount, line_total, line_total_with_tax)
         VALUES ($1,$2,$3,99,'بند مضاف بعد الإصدار',1,100,15,15,100,115)`,
        [T.TENANT, T.BRANCH_RUH, T.INVOICE_CHECKED_OUT_RUH],
        'P0001',
      );
    });
  });

  it('يمنع إصدار فاتورة بلا رقم أو تاريخ إصدار (CHECK)', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(
        c,
        `UPDATE invoices SET status = 'issued', issued_at = now(), issue_date = now(), issued_by = $2 WHERE id = $1`,
        [T.INVOICE_DRAFT_RUH, T.USER_CASHIER_RUH],
        '23514',
      );
    });
  });

  it('المسودة قابلة للتعديل والإصدار لاحقاً (مع رقم متسلسل + تاريخ + QR)', async () => {
    await withRollback(mig, async (c) => {
      await c.query(`UPDATE invoices SET notes = 'تعديل مسودة' WHERE id = $1`, [T.INVOICE_DRAFT_RUH]);
      const v = await c.query<{ version: number }>(`SELECT version FROM invoices WHERE id = $1`, [T.INVOICE_DRAFT_RUH]);
      expect(v.rows[0]!.version).toBe(2);

      await c.query(
        `INSERT INTO invoice_lines (tenant_id, branch_id, invoice_id, line_number, description, quantity, unit_price, tax_rate, tax_amount, line_total, line_total_with_tax)
         VALUES ($1,$2,$3,2,'خدمة إضافية',1,100,15,15,100,115)`,
        [T.TENANT, T.BRANCH_RUH, T.INVOICE_DRAFT_RUH],
      );
      await c.query(`DELETE FROM invoice_lines WHERE invoice_id = $1 AND line_number = 2`, [T.INVOICE_DRAFT_RUH]);

      const n = await c.query<{ seq: string; display_number: string }>(`SELECT * FROM next_document_number_year($1, 'invoice_standard', 'INV', NULL)`, [T.BRANCH_RUH]);
      await c.query(
        `UPDATE invoices SET status = 'issued', invoice_number = $2, display_number = $3, doc_seq = $2, issue_date = now(), issued_at = now(), issued_by = $4, qr_code = 'TESTQR' WHERE id = $1`,
        [T.INVOICE_DRAFT_RUH, n.rows[0]!.seq, n.rows[0]!.display_number, T.USER_CASHIER_RUH],
      );
      // بعد الإصدار: يُمنع التعديل
      await expectPgError(c, `UPDATE invoices SET notes = 'بعد الإصدار' WHERE id = $1`, [T.INVOICE_DRAFT_RUH], 'P0001');
    });
  });

  it('بعد الإصدار لا يمكن إعادة الفاتورة إلى draft (UPDATE على صادرة مرفوض)', async () => {
    await withRollback(mig, async (c) => {
      await expectPgError(c, `UPDATE invoices SET status = 'draft' WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH], 'P0001');
    });
  });

  it('الإشعار الدائن/المدين غير قابل للتعديل أو الحذف (صلاحيات + Trigger)', async () => {
    const ctx = { tenantId: T.TENANT, userId: T.USER_CASHIER_RUH, bypass: true } as const;
    const noteId = randomUUID();
    await withCtx(pool, ctx, async (c) => {
      const n = await c.query<{ n: string }>(`SELECT next_document_number($1, 'credit_note') AS n`, [T.BRANCH_RUH]);
      const inv = await c.query<{ invoice_number: string }>(`SELECT invoice_number FROM invoices WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH]);
      await c.query(
        `INSERT INTO credit_notes (id, tenant_id, branch_id, note_number, note_type, invoice_id, invoice_number, reason, subtotal, tax_total, total, issued_by)
         VALUES ($1,$2,$3,$4,'credit',$5,$6,'تصحيح اختباري',100,15,115,$7)`,
        [noteId, T.TENANT, T.BRANCH_RUH, n.rows[0]!.n, T.INVOICE_CHECKED_OUT_RUH, inv.rows[0]!.invoice_number, T.USER_CASHIER_RUH],
      );
    });
    await expect(withCtx(pool, ctx, (c) => c.query(`UPDATE credit_notes SET reason = 'تعديل' WHERE id = $1`, [noteId]))).rejects.toMatchObject({ code: '42501' });
    await expect(withCtx(pool, ctx, (c) => c.query(`DELETE FROM credit_notes WHERE id = $1`, [noteId]))).rejects.toMatchObject({ code: '42501' });
  });

  it('دفتر حركات الصندوق إضافي فقط: UPDATE و DELETE مرفوضان', async () => {
    const ctx = { tenantId: T.TENANT, userId: T.USER_CASHIER_RUH, bypass: true } as const;
    await expect(withCtx(pool, ctx, (c) => c.query(`UPDATE cash_box_transactions SET amount = 1`))).rejects.toMatchObject({ code: '42501' });
    await expect(withCtx(pool, ctx, (c) => c.query(`DELETE FROM cash_box_transactions`))).rejects.toMatchObject({ code: '42501' });
  });

  it('ZATCA المرحلة 1: QR المولّد فاتورة صادرة = TLV Base64 يحتوي الحقول الخمسة', async () => {
    const qr = await withCtx(pool, { tenantId: T.TENANT, userId: T.USER_AUDITOR, branchIds: [T.BRANCH_RUH] }, async (c) => {
      const q = await c.query<{ qr_code: string }>(`SELECT qr_code FROM invoices WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH]);
      return q.rows[0]!.qr_code;
    });
    expect(qr).toBeTruthy();
    const buf = Buffer.from(qr!, 'base64');
    const tags: Record<number, string> = {};
    let i = 0;
    while (i < buf.length) {
      const tag = buf[i]!;
      const len = buf[i + 1]!;
      tags[tag] = buf.subarray(i + 2, i + 2 + len).toString('utf8');
      i += 2 + len;
    }
    expect(Object.keys(tags).map(Number).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(tags[2]).toBe('300000000000003');
    expect(tags[4]).toBe('862.50');
    expect(tags[5]).toBe('112.50');
    expect(tags[1]).toContain('ملاذ فاخر');
    expect(Number.isNaN(Date.parse(tags[3]!))).toBe(false);
  });
});
