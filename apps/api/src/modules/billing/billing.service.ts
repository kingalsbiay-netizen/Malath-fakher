/**
 * وحدة المالية (Billing / Finance) — المرحلة 4 (4.6):
 *  - سندات القبض (طريقة الدفع، المستلم من، الغرض، المبلغ، الوقت، ملاحظة) + سندات الصرف + سندات الأمر
 *  - سندات تسوية الصندوق + المصروفات
 *  - التأمينات: استلام / استرداد / تطبيق مرتبطة بالحجز
 *  - الفواتير الضريبية: مسودة → إصدار (رقم متسلسل + QR ZATCA) ثم غير قابلة للتعديل (إشعار دائن بدلاً منها)
 *    مع معاينة ثنائية اللغة (عربي/إنجليزي) وطباعة وإرسال
 *  - إشعارات دائنة/مدينة (Append-only)
 *  - الصناديق: الرصيد (مبدئي، وارد، صادر، تأمينات مستلمة/مصروفة، إجمالي النقد، الرصيد الحالي) وكشف الحركات
 *  - الورديات: فتح، ملخص، إقفال بجرد فعلي (فرق = فعلي - متوقع)
 *  - طرق الدفع (نقد/شبكة/تحويل/إلكتروني/آجل)
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx, type DbClient } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import { buildZatcaQr, decodeZatcaQr } from '../../core/zatca';
import type { AuthContext } from '../access/access.types';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

@Injectable()
export class BillingService {
  // ───────────────────────── أدوات داخلية ─────────────────────────
  private async resolveBranch(auth: AuthContext, branchId?: string | null): Promise<string> {
    const b = branchId ?? auth.branchId ?? auth.allowedBranchIds[0];
    if (!b) throw new AppError('BRANCH_FORBIDDEN', 'لا يوجد فرع متاح');
    if (!auth.allowedBranchIds.includes(b)) throw new AppError('BRANCH_FORBIDDEN', 'الفرع غير مصرّح للمستخدم');
    return b;
  }

  private async defaultCashBox(c: DbClient, branchId: string, cashBoxId?: string | null) {
    if (cashBoxId) {
      if (!UUID_RE.test(cashBoxId)) throw new AppError('NOT_FOUND', 'الصندوق غير موجود');
      const r = await c.query<{ id: string; branch_id: string; code: string; name_ar: string; is_active: boolean }>(
        `SELECT id, branch_id, code, name_ar, is_active FROM cash_boxes WHERE id = $1 AND deleted_at IS NULL`,
        [cashBoxId],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الصندوق غير موجود');
      if (r.rows[0].branch_id !== branchId) throw new AppError('BRANCH_FORBIDDEN', 'الصندوق لا يتبع فرع العملية');
      if (!r.rows[0].is_active) throw new AppError('VALIDATION_ERROR', 'الصندوق غير نشط');
      return r.rows[0];
    }
    const r = await c.query<{ id: string; branch_id: string; code: string; name_ar: string; is_active: boolean }>(
      `SELECT id, branch_id, code, name_ar, is_active FROM cash_boxes WHERE branch_id = $1 AND deleted_at IS NULL AND is_active ORDER BY code LIMIT 1`,
      [branchId],
    );
    if (!r.rows[0]) throw new AppError('NOT_FOUND', 'لا يوجد صندوق نشط لهذا الفرع');
    return r.rows[0];
  }

  private async openShiftForBox(c: DbClient, cashBoxId: string): Promise<string | null> {
    const r = await c.query<{ id: string }>(`SELECT id FROM shifts WHERE cash_box_id = $1 AND status = 'open' AND deleted_at IS NULL LIMIT 1`, [cashBoxId]);
    return r.rows[0]?.id ?? null;
  }

  /** حركة صندوق ذرّية (قفل الصندوق + تحديث الرصيد + دفتر إضافي) */
  private async applyCashTx(
    c: DbClient,
    auth: AuthContext,
    p: {
      cashBoxId: string;
      shiftId: string | null;
      txType: 'opening' | 'receipt' | 'payment' | 'deposit_receipt' | 'deposit_refund' | 'order' | 'settlement' | 'adjustment';
      direction: 'in' | 'out';
      amount: number;
      referenceType?: string | null;
      referenceId?: string | null;
      description?: string | null;
      occurredAt?: string | Date;
    },
  ) {
    const box = await c.query<{ branch_id: string; current_balance: string }>(
      `SELECT branch_id, current_balance::float8::text AS current_balance FROM cash_boxes WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [p.cashBoxId],
    );
    if (!box.rows[0]) throw new AppError('NOT_FOUND', 'الصندوق غير موجود');
    const cur = Number(box.rows[0].current_balance);
    const next = r2(p.direction === 'in' ? cur + p.amount : cur - p.amount);
    await c.query(`UPDATE cash_boxes SET current_balance = $2, updated_by = $3 WHERE id = $1`, [p.cashBoxId, next, auth.user.id]);
    const tx = await c.query(
      `INSERT INTO cash_box_transactions (tenant_id, branch_id, cash_box_id, shift_id, tx_type, direction, amount, balance_after,
                                          reference_type, reference_id, description, occurred_at, created_by)
       VALUES ($1,$2,$3,$4,$5::cash_tx_type,$6::cash_tx_direction,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id, balance_after::float8 AS balance_after, occurred_at`,
      [
        auth.user.tenantId, box.rows[0].branch_id, p.cashBoxId, p.shiftId, p.txType, p.direction, p.amount, next,
        p.referenceType ?? null, p.referenceId ?? null, p.description ?? null, p.occurredAt ?? new Date().toISOString(), auth.user.id,
      ],
    );
    return tx.rows[0] as { id: string; balance_after: number };
  }

  /** إعادة احتساب المدفوع/الرصيد للحجز وكشف حسابه من المدفوعات والتأمينات المطبَّقة */
  private async recalcReservation(c: DbClient, reservationId: string, userId: string | null) {
    const r = await c.query<{ paid: string }>(
      `SELECT (COALESCE((SELECT SUM(amount) FROM payments WHERE reservation_id = $1 AND direction = 'receipt' AND status = 'completed' AND deleted_at IS NULL), 0)
             - COALESCE((SELECT SUM(amount) FROM payments WHERE reservation_id = $1 AND direction = 'refund' AND status = 'completed' AND deleted_at IS NULL), 0)
             + COALESCE((SELECT SUM(applied_amount) FROM deposits WHERE reservation_id = $1 AND deleted_at IS NULL), 0))::float8::text AS paid`,
      [reservationId],
    );
    const paid = r2(Number(r.rows[0]?.paid ?? 0));
    await c.query(`UPDATE reservations SET paid_amount = $2, balance = total_amount - $2, updated_by = $3 WHERE id = $1`, [reservationId, paid, userId]);
    await c.query(`UPDATE folios SET total_payments = $2, balance = total_charges - $2, updated_by = $3 WHERE reservation_id = $1 AND deleted_at IS NULL`, [reservationId, paid, userId]);
    const res = await c.query<{ paid_amount: string; balance: string }>(`SELECT paid_amount::float8::text AS paid_amount, balance::float8::text AS balance FROM reservations WHERE id = $1`, [reservationId]);
    return { paid, balance: r2(Number(res.rows[0]?.balance ?? 0)) };
  }

  /**
   * ترقيم موحّد للمستندات (0021): يعيد الرقم التسلسلي للسنة + الرقم المنسّق (PREFIX-BRANCH-YYYY-NNNNNN).
   * يعتمد على document_sequences مع period_key = السنة الميلادية بالرياض، وقفل الصف يضمن عدم التكرار.
   */
  private async nextDocNumber(
    c: DbClient,
    branchId: string,
    docType: string,
    prefix: string,
  ): Promise<{ seq: string; display: string; year: number }> {
    const r = await c.query<{ seq: string; display_number: string }>(
      `SELECT seq::text AS seq, display_number FROM next_document_number_year($1, $2, $3, NULL)`,
      [branchId, docType, prefix],
    );
    const row = r.rows[0]!;
    const m = /-(\d{4})-/.exec(row.display_number);
    return { seq: row.seq, display: row.display_number, year: m ? Number(m[1]) : new Date().getFullYear() };
  }

  private async recomputeFolioFromItems(c: DbClient, folioId: string, userId: string | null) {
    const r = await c.query<{ charges: string }>(
      `SELECT COALESCE(SUM(line_total + tax_amount), 0)::float8::text AS charges FROM folio_items WHERE folio_id = $1 AND deleted_at IS NULL AND NOT is_voided`,
      [folioId],
    );
    const charges = r2(Number(r.rows[0]?.charges ?? 0));
    await c.query(`UPDATE folios SET total_charges = $2, balance = $2 - total_payments, updated_by = $3 WHERE id = $1`, [folioId, charges, userId]);
    return charges;
  }

  // ═══════════════════════════ طرق الدفع ═══════════════════════════
  async paymentMethods(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, code, name_ar, name_en, kind, requires_reference, is_credit, sort_order, is_active
           FROM payment_methods WHERE deleted_at IS NULL ORDER BY sort_order, code`,
      );
      return { rows: r.rows };
    });
  }

  async createPaymentMethod(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const code = String(input.code ?? '').trim().toLowerCase();
    const nameAr = String(input.name_ar ?? '').trim();
    if (!/^[a-z0-9_]{2,30}$/.test(code)) throw new AppError('VALIDATION_ERROR', 'رمز طريقة الدفع غير صالح');
    if (!nameAr) throw new AppError('VALIDATION_ERROR', 'الاسم العربي مطلوب');
    /** kind: cash | card | bank_transfer | online | credit | wallet */
    const kind = String(input.kind ?? 'cash');
    if (!['cash', 'card', 'bank_transfer', 'online', 'credit', 'other'].includes(kind)) throw new AppError('VALIDATION_ERROR', 'نوع طريقة الدفع غير صالح');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const dup = await c.query(`SELECT 1 FROM payment_methods WHERE code = $1 AND deleted_at IS NULL`, [code]);
      if (dup.rows[0]) throw new AppError('CONFLICT', 'رمز طريقة الدفع مستخدم', { constraint: 'uq_payment_methods_tenant_code' });
      const r = await c.query(
        `INSERT INTO payment_methods (tenant_id, code, name_ar, name_en, kind, requires_reference, is_credit, sort_order, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
         RETURNING id, code, name_ar, name_en, kind, requires_reference, is_credit, sort_order, is_active`,
        [auth.user.tenantId, code, nameAr, input.name_en ?? null, kind, Boolean(input.requires_reference ?? false), Boolean(input.is_credit ?? kind === 'credit'), Number(input.sort_order ?? 50), input.is_active !== false, auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'payment_method.created', entityType: 'payment_method', entityId: (r.rows[0] as { id: string }).id, after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async updatePaymentMethod(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM payment_methods WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'طريقة الدفع غير موجودة');
      const allowed = ['name_ar', 'name_en', 'kind', 'requires_reference', 'is_credit', 'sort_order', 'is_active'];
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const k of allowed) {
        if (input[k] !== undefined) {
          params.push(input[k]);
          sets.push(`${k} = $${params.length}`);
        }
      }
      if (!sets.length) throw new AppError('VALIDATION_ERROR', 'لا توجد تغييرات');
      params.push(auth.user.id);
      sets.push(`updated_by = $${params.length}`);
      params.push(id);
      const r = await c.query(`UPDATE payment_methods SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, code, name_ar, name_en, kind, requires_reference, is_credit, sort_order, is_active`, params);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'payment_method.updated', entityType: 'payment_method', entityId: id, before: before.rows[0], after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  // ═══════════════════════════ سندات القبض ═══════════════════════════
  async listReceiptVouchers(auth: AuthContext, q: { from?: string; to?: string; branchId?: string; reservationId?: string; search?: string; page?: string; pageSize?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const where: string[] = ['rv.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`rv.branch_id = ${add(q.branchId)}`);
      if (q.reservationId && UUID_RE.test(q.reservationId)) where.push(`rv.reservation_id = ${add(q.reservationId)}`);
      if (q.from) where.push(`rv.payment_time >= ${add(q.from)}::timestamptz`);
      if (q.to) where.push(`rv.payment_time <= ${add(q.to)}::timestamptz`);
      if (q.search?.trim()) {
        const p = `%${q.search.trim()}%`;
        where.push(`(rv.voucher_number::text LIKE ${add(p)} OR rv.display_number ILIKE ${add(p)} OR rv.payer_name ILIKE ${add(p)} OR rv.reference_no ILIKE ${add(p)} OR rv.purpose ILIKE ${add(p)})`);
      }
      const whereSql = where.join(' AND ');
      const total = await c.query<{ n: string }>(`SELECT count(*) AS n FROM receipt_vouchers rv WHERE ${whereSql}`, params);
      const rows = await c.query(
        `SELECT rv.id, rv.branch_id, rv.voucher_number::text AS voucher_number, rv.display_number, rv.status, rv.payment_method_id, pm.name_ar AS payment_method,
                rv.cash_box_id, cb.name_ar AS cash_box_name, rv.shift_id, rv.reservation_id, rv.folio_id, rv.invoice_id, rv.deposit_id,
                (rv.deposit_id IS NOT NULL) AS is_deposit,
                rv.payer_name, rv.purpose, rv.amount::float8 AS amount, rv.currency, rv.payment_time, rv.reference_no, rv.notes,
                rv.received_by, usr.full_name_ar AS received_by_name, rv.created_at
           FROM receipt_vouchers rv
           LEFT JOIN payment_methods pm ON pm.id = rv.payment_method_id
           LEFT JOIN cash_boxes cb ON cb.id = rv.cash_box_id
           LEFT JOIN users usr ON usr.id = rv.received_by
          WHERE ${whereSql}
          ORDER BY rv.payment_time DESC, rv.voucher_number DESC
          LIMIT ${add(pageSize)} OFFSET ${add((page - 1) * pageSize)}`,
        params,
      );
      return { total: Number(total.rows[0]!.n), page, pageSize, rows: rows.rows };
    });
  }

  async getReceiptVoucher(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT rv.*, rv.voucher_number::text AS voucher_number, rv.amount::float8 AS amount, (rv.deposit_id IS NOT NULL) AS is_deposit,
                pm.name_ar AS payment_method, cb.name_ar AS cash_box_name, usr.full_name_ar AS received_by_name
           FROM receipt_vouchers rv
           LEFT JOIN payment_methods pm ON pm.id = rv.payment_method_id
           LEFT JOIN cash_boxes cb ON cb.id = rv.cash_box_id
           LEFT JOIN users usr ON usr.id = rv.received_by
          WHERE rv.id = $1 AND rv.deleted_at IS NULL`,
        [id],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'سند القبض غير موجود');
      return r.rows[0];
    });
  }

  async createReceiptVoucher(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const amount = Number(input.amount ?? 0);
    if (!(amount > 0)) throw new AppError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر');
    const payerName = String(input.payer_name ?? '').trim();
    if (!payerName) throw new AppError('VALIDATION_ERROR', 'اسم المستلم منه مطلوب');
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      if (!input.payment_method_id || !UUID_RE.test(String(input.payment_method_id))) throw new AppError('VALIDATION_ERROR', 'طريقة الدفع مطلوبة');
      const pm = await c.query<{ id: string; is_credit: boolean; requires_reference: boolean; name_ar: string }>(
        `SELECT id, is_credit, requires_reference, name_ar FROM payment_methods WHERE id = $1 AND deleted_at IS NULL`,
        [input.payment_method_id],
      );
      if (!pm.rows[0]) throw new AppError('NOT_FOUND', 'طريقة الدفع غير موجودة');
      if (pm.rows[0].requires_reference && !input.reference_no) throw new AppError('VALIDATION_ERROR', 'رقم المرجع مطلوب لهذه الطريقة');
      const box = await this.defaultCashBox(c, branchId, input.cash_box_id as string | undefined);
      const shiftId = (input.shift_id as string | undefined) ?? (await this.openShiftForBox(c, box.id));

      let reservationId: string | null = (input.reservation_id as string | undefined) ?? null;
      let folioId: string | null = (input.folio_id as string | undefined) ?? null;
      let invoiceId: string | null = (input.invoice_id as string | undefined) ?? null;
      let depositId: string | null = (input.deposit_id as string | undefined) ?? null;
      if (reservationId) {
        const res = await c.query<{ id: string; branch_id: string; status: string }>(`SELECT id, branch_id, status FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [reservationId]);
        if (!res.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
        if (res.rows[0].branch_id !== branchId) throw new AppError('BRANCH_FORBIDDEN', 'الحجز في فرع آخر');
        const f = await c.query<{ id: string }>(`SELECT id FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [reservationId]);
        if (!folioId && f.rows[0]) folioId = f.rows[0].id;
      }
      if (depositId) {
        const d = await c.query<{ id: string; reservation_id: string }>(`SELECT id, reservation_id FROM deposits WHERE id = $1 AND deleted_at IS NULL`, [depositId]);
        if (!d.rows[0]) throw new AppError('NOT_FOUND', 'التأمين غير موجود');
        if (!reservationId) reservationId = d.rows[0].reservation_id;
      }
      if (invoiceId) {
        const inv = await c.query<{ id: string; branch_id: string }>(`SELECT id, branch_id FROM invoices WHERE id = $1 AND deleted_at IS NULL`, [invoiceId]);
        if (!inv.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
        if (inv.rows[0].branch_id !== branchId) throw new AppError('BRANCH_FORBIDDEN', 'الفاتورة في فرع آخر');
      }

      const num = await this.nextDocNumber(c, branchId, 'receipt_voucher', 'RCV');
      const paymentTime = input.payment_time ? new Date(String(input.payment_time)).toISOString() : new Date().toISOString();
      const voucher = await c.query<{ id: string; voucher_number: string; display_number: string }>(
        `INSERT INTO receipt_vouchers (tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, status, payment_method_id, cash_box_id, shift_id,
                                       reservation_id, folio_id, invoice_id, deposit_id, payer_name, purpose, amount, currency,
                                       payment_time, reference_no, notes, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'issued',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'SAR',$17,$18,$19,$20,$20,$20)
         RETURNING id, voucher_number::text AS voucher_number, display_number`,
        [
          auth.user.tenantId, branchId, num.seq, num.display, num.year, num.seq, input.payment_method_id, box.id, shiftId,
          reservationId, folioId, invoiceId, depositId, payerName, input.purpose ?? null, amount, paymentTime,
          input.reference_no ?? null, input.notes ?? null, auth.user.id,
        ],
      );
      const vid = voucher.rows[0]!.id;
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [branchId]);
      const direction = depositId ? 'deposit_receipt' : 'receipt';
      await c.query(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, voucher_id, reservation_id, folio_id,
                               invoice_id, deposit_id, payment_method_id, cash_box_id, shift_id, amount, currency, status,
                               reference_no, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4::payment_direction,'receipt',$5,$6,$7,$8,$9,$10,$11,$12,$13,'SAR','completed',$14,$15,$16,$16,$16)`,
        [
          auth.user.tenantId, branchId, pno.rows[0]!.n, direction, vid, reservationId, folioId, invoiceId, depositId,
          input.payment_method_id, box.id, shiftId, amount, input.reference_no ?? null, paymentTime, auth.user.id,
        ],
      );
      let tx: { id: string; balance_after: number } | null = null;
      if (!pm.rows[0].is_credit) {
        tx = await this.applyCashTx(c, auth, {
          cashBoxId: box.id, shiftId, txType: depositId ? 'deposit_receipt' : 'receipt', direction: 'in', amount,
          referenceType: 'receipt_voucher', referenceId: vid, description: input.purpose ? String(input.purpose) : `${pm.rows[0].name_ar} — ${payerName}`, occurredAt: paymentTime,
        });
      }
      if (reservationId) await this.recalcReservation(c, reservationId, auth.user.id);
      if (!reservationId && folioId) {
        await c.query(
          `UPDATE folios SET total_payments = total_payments + $2, balance = total_charges - (total_payments + $2), updated_by = $3 WHERE id = $1`,
          [folioId, amount, auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'receipt_voucher.created', entityType: 'receipt_voucher', entityId: vid,
        after: { voucher_number: voucher.rows[0]!.voucher_number, display_number: voucher.rows[0]!.display_number, amount, payer: payerName, reservation_id: reservationId },
      });
      return {
        ...(await this.getReceiptVoucherInTx(c, vid)),
        cash_transaction: tx,
      };
    });
  }

  private async getReceiptVoucherInTx(c: DbClient, id: string) {
    const r = await c.query(
      `SELECT rv.id, rv.branch_id, rv.voucher_number::text AS voucher_number, rv.display_number, rv.status, rv.payment_method_id, pm.name_ar AS payment_method,
              rv.cash_box_id, cb.name_ar AS cash_box_name, rv.shift_id, rv.reservation_id, rv.folio_id, rv.invoice_id, rv.deposit_id,
              rv.payer_name, rv.purpose, rv.amount::float8 AS amount, rv.currency, rv.payment_time, rv.reference_no, rv.notes,
              rv.received_by, usr.full_name_ar AS received_by_name, rv.created_at
         FROM receipt_vouchers rv
         LEFT JOIN payment_methods pm ON pm.id = rv.payment_method_id
         LEFT JOIN cash_boxes cb ON cb.id = rv.cash_box_id
         LEFT JOIN users usr ON usr.id = rv.received_by
        WHERE rv.id = $1`,
      [id],
    );
    return r.rows[0];
  }

  /**
   * تعديل بيانات سند قبض غير ملغى. المبلغ وطريقة الدفع غير قابلين للتعديل لأن لهما أثراً على الصندوق
   * والمدفوعات (استخدم سند استرداد أو إلغاء بدلاً منهما). كل تعديل يُسجَّل في سجل التدقيق.
   */
  async updateReceiptVoucher(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM receipt_vouchers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'سند القبض غير موجود');
      const v = cur.rows[0] as Record<string, any>;
      if (v.status === 'cancelled') throw new AppError('INVALID_TRANSITION', 'لا يمكن تعديل سند ملغى');

      const payerName = input.payer_name !== undefined ? String(input.payer_name).trim() : undefined;
      if (payerName !== undefined && !payerName) throw new AppError('VALIDATION_ERROR', 'اسم المستلم منه مطلوب');
      const purpose = input.purpose !== undefined ? (String(input.purpose).trim() || null) : undefined;
      const referenceNo = input.reference_no !== undefined ? (String(input.reference_no).trim() || null) : undefined;
      const notes = input.notes !== undefined ? (String(input.notes).trim() || null) : undefined;
      if (payerName === undefined && purpose === undefined && referenceNo === undefined && notes === undefined) {
        throw new AppError('VALIDATION_ERROR', 'لا توجد حقول قابلة للتعديل');
      }
      if (referenceNo !== undefined && v.payment_method_id) {
        const pm = await c.query<{ requires_reference: boolean }>(`SELECT requires_reference FROM payment_methods WHERE id = $1`, [v.payment_method_id]);
        if (pm.rows[0]?.requires_reference && !referenceNo) throw new AppError('VALIDATION_ERROR', 'رقم المرجع مطلوب لهذه الطريقة');
      }

      const before = { payer_name: v.payer_name, purpose: v.purpose, reference_no: v.reference_no, notes: v.notes };
      const upd = await c.query(
        `UPDATE receipt_vouchers SET payer_name = COALESCE($2, payer_name), purpose = CASE WHEN $3::boolean THEN $4 ELSE purpose END,
                reference_no = CASE WHEN $5::boolean THEN $6 ELSE reference_no END, notes = CASE WHEN $7::boolean THEN $8 ELSE notes END,
                updated_by = $9
          WHERE id = $1`,
        [id, payerName ?? null, purpose !== undefined, purpose ?? null, referenceNo !== undefined, referenceNo ?? null, notes !== undefined, notes ?? null, auth.user.id],
      );
      if (upd.rowCount === 0) throw new AppError('INTERNAL_ERROR', 'تعذّر تعديل السند');
      const after = { payer_name: payerName ?? v.payer_name, purpose: purpose !== undefined ? purpose : v.purpose, reference_no: referenceNo !== undefined ? referenceNo : v.reference_no, notes: notes !== undefined ? notes : v.notes };
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: v.branch_id, userId: auth.user.id, ...meta }, {
        action: 'receipt_voucher.updated', entityType: 'receipt_voucher', entityId: id, before, after,
      });
      return this.getReceiptVoucherInTx(c, id);
    });
  }

  /**
   * سند استرداد: إرجاع مبلغ من سند قبض مُصدر. يقيّد صرفاً من الصندوق، ويخفض المدفوع على الحجز.
   * لا يُنشئ جدولاً جديداً — يسجّل حركة استرداد مرتبطة بالسند الأصلي في payments و cash_box_transactions.
   */
  async refundReceiptVoucher(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM receipt_vouchers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'سند القبض غير موجود');
      const v = cur.rows[0] as Record<string, any>;
      if (v.status !== 'issued') throw new AppError('INVALID_TRANSITION', 'الاسترداد متاح للسندات المُصدرة فقط');
      if (v.deposit_id) throw new AppError('INVALID_TRANSITION', 'سند قبض تأمين — استخدم استرداد التأمين من نافذة التأمينات في المالية والمدفوعات');
      const pay = await c.query<{ id: string; amount: string; is_credit: boolean; payment_method_id: string }>(
        `SELECT p.id, p.amount::float8::text AS amount, pm.is_credit, p.payment_method_id
           FROM payments p JOIN payment_methods pm ON pm.id = p.payment_method_id
          WHERE p.voucher_type = 'receipt' AND p.voucher_id = $1 AND p.status = 'completed' FOR UPDATE OF p`,
        [id],
      );
      if (!pay.rows[0]) throw new AppError('INVALID_TRANSITION', 'لا توجد دفعة فعّالة مرتبطة بالسند');
      if (pay.rows[0].is_credit) throw new AppError('INVALID_TRANSITION', 'سندات الدفع الآجل تُعدّل بإشعار ولا تُسترد نقداً');
      const already = await c.query<{ n: string }>(
        `SELECT COALESCE(SUM(amount), 0)::float8::text AS n FROM payments WHERE voucher_type = 'receipt' AND direction = 'refund' AND voucher_id = $1 AND status = 'completed' AND deleted_at IS NULL`,
        [id],
      );
      const refundable = r2(Number(pay.rows[0].amount) - Number(already.rows[0]!.n));
      if (!(refundable > 0)) throw new AppError('INVALID_TRANSITION', 'لا يوجد مبلغ متبقٍ للاسترداد من هذا السند');
      const nowIso = new Date().toISOString();
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [v.branch_id]);
      const refundPay = await c.query<{ id: string }>(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, voucher_id, reservation_id, folio_id,
                               payment_method_id, cash_box_id, shift_id, amount, currency, status, reference_no, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,'refund'::payment_direction,'receipt',$4,$5,$6,$7,$8,$9,$10,'SAR','completed',$11,$12,$13,$13,$13) RETURNING id`,
        [auth.user.tenantId, v.branch_id, pno.rows[0]!.n, id, v.reservation_id, v.folio_id, pay.rows[0].payment_method_id,
          v.cash_box_id, v.shift_id, refundable, `استرداد ${v.display_number ?? v.voucher_number}`, nowIso, auth.user.id],
      );
      const tx = await this.applyCashTx(c, auth, {
        cashBoxId: v.cash_box_id, shiftId: v.shift_id, txType: 'adjustment', direction: 'out', amount: refundable,
        referenceType: 'receipt_voucher_refund', referenceId: refundPay.rows[0]!.id,
        description: `استرداد من سند قبض ${v.display_number ?? v.voucher_number}`, occurredAt: nowIso,
      });
      if (v.reservation_id) await this.recalcReservation(c, v.reservation_id, auth.user.id);
      if (!v.reservation_id && v.folio_id) {
        await c.query(`UPDATE folios SET total_payments = GREATEST(total_payments - $2, 0), balance = total_charges - GREATEST(total_payments - $2, 0), updated_by = $3 WHERE id = $1`, [v.folio_id, refundable, auth.user.id]);
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: v.branch_id, userId: auth.user.id, ...meta }, {
        action: 'receipt_voucher.refunded', entityType: 'receipt_voucher', entityId: id, after: { amount: refundable, refund_payment_id: refundPay.rows[0]!.id },
      });
      return { id, refunded: refundable, refundable_remaining: 0, cash_transaction: tx };
    });
  }

  async cancelReceiptVoucher(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM receipt_vouchers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'سند القبض غير موجود');
      const v = cur.rows[0] as Record<string, any>;
      if (v.status === 'cancelled') throw new AppError('INVALID_TRANSITION', 'السند ملغى مسبقاً');
      if (v.deposit_id) throw new AppError('INVALID_TRANSITION', 'سند قبض تأمين لا يُلغى — استخدم استرداد التأمين أو تطبيقه من نافذة التأمينات');
      const refunds = await c.query<{ n: string }>(
        `SELECT COALESCE(SUM(amount), 0)::float8::text AS n FROM payments WHERE voucher_type = 'receipt' AND direction = 'refund' AND voucher_id = $1 AND status = 'completed' AND deleted_at IS NULL`,
        [id],
      );
      if (Number(refunds.rows[0]!.n) > 0) throw new AppError('INVALID_TRANSITION', 'لا يمكن إلغاء سند صدر منه استرداد — ألغِ عبر إشعار/تسوية من المالية');
      await c.query(`UPDATE receipt_vouchers SET status = 'cancelled', updated_by = $2 WHERE id = $1`, [id, auth.user.id]);
      const pay = await c.query<{ id: string; payment_method_id: string; is_credit: boolean }>(
        `SELECT p.id, p.payment_method_id, pm.is_credit FROM payments p JOIN payment_methods pm ON pm.id = p.payment_method_id
          WHERE p.voucher_type = 'receipt' AND p.direction = 'receipt' AND p.voucher_id = $1 AND p.status = 'completed' FOR UPDATE OF p`,
        [id],
      );
      for (const p of pay.rows) {
        await c.query(`UPDATE payments SET status = 'voided', updated_by = $2 WHERE id = $1`, [p.id, auth.user.id]);
        if (!p.is_credit) {
          await this.applyCashTx(c, auth, {
            cashBoxId: v.cash_box_id, shiftId: v.shift_id, txType: 'adjustment', direction: 'out', amount: Number(v.amount),
            referenceType: 'receipt_voucher_cancel', referenceId: id, description: `إلغاء سند قبض #${v.voucher_number}`,
          });
        }
      }
      if (v.reservation_id) await this.recalcReservation(c, v.reservation_id, auth.user.id);
      if (!v.reservation_id && v.folio_id) {
        await c.query(`UPDATE folios SET total_payments = GREATEST(total_payments - $2, 0), balance = total_charges - GREATEST(total_payments - $2, 0), updated_by = $3 WHERE id = $1`, [v.folio_id, Number(v.amount), auth.user.id]);
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: v.branch_id, userId: auth.user.id, ...meta }, {
        action: 'receipt_voucher.cancelled', entityType: 'receipt_voucher', entityId: id, after: { amount: Number(v.amount) },
      });
      return this.getReceiptVoucherInTx(c, id);
    });
  }

  // ═══════════════════════════ سندات الصرف ═══════════════════════════
  async listPaymentVouchers(auth: AuthContext, q: { branchId?: string; from?: string; to?: string; page?: string; pageSize?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const where: string[] = ['pv.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`pv.branch_id = ${add(q.branchId)}`);
      if (q.from) where.push(`pv.payment_time >= ${add(q.from)}::timestamptz`);
      if (q.to) where.push(`pv.payment_time <= ${add(q.to)}::timestamptz`);
      const whereSql = where.join(' AND ');
      const total = await c.query<{ n: string }>(`SELECT count(*) AS n FROM payment_vouchers pv WHERE ${whereSql}`, params);
      const rows = await c.query(
        `SELECT pv.id, pv.branch_id, pv.voucher_number::text AS voucher_number, pv.display_number, pv.status, pv.payment_method_id, pm.name_ar AS payment_method,
                pv.cash_box_id, cb.name_ar AS cash_box_name, pv.shift_id, pv.reservation_id, pv.folio_id, pv.expense_id,
                pv.payee_name, pv.purpose, pv.amount::float8 AS amount, pv.currency, pv.payment_time, pv.reference_no, pv.notes,
                pv.paid_by, usr.full_name_ar AS paid_by_name, pv.created_at
           FROM payment_vouchers pv
           LEFT JOIN payment_methods pm ON pm.id = pv.payment_method_id
           LEFT JOIN cash_boxes cb ON cb.id = pv.cash_box_id
           LEFT JOIN users usr ON usr.id = pv.paid_by
          WHERE ${whereSql}
          ORDER BY pv.payment_time DESC, pv.voucher_number DESC
          LIMIT ${add(pageSize)} OFFSET ${add((page - 1) * pageSize)}`,
        params,
      );
      return { total: Number(total.rows[0]!.n), page, pageSize, rows: rows.rows };
    });
  }

  async createPaymentVoucher(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const amount = Number(input.amount ?? 0);
    if (!(amount > 0)) throw new AppError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر');
    const payeeName = String(input.payee_name ?? '').trim();
    if (!payeeName) throw new AppError('VALIDATION_ERROR', 'اسم المستفيد مطلوب');
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      if (!input.payment_method_id || !UUID_RE.test(String(input.payment_method_id))) throw new AppError('VALIDATION_ERROR', 'طريقة الدفع مطلوبة');
      const pm = await c.query<{ id: string; is_credit: boolean; name_ar: string }>(`SELECT id, is_credit, name_ar FROM payment_methods WHERE id = $1 AND deleted_at IS NULL`, [input.payment_method_id]);
      if (!pm.rows[0]) throw new AppError('NOT_FOUND', 'طريقة الدفع غير موجودة');
      const box = await this.defaultCashBox(c, branchId, input.cash_box_id as string | undefined);
      const shiftId = (input.shift_id as string | undefined) ?? (await this.openShiftForBox(c, box.id));
      const num = await this.nextDocNumber(c, branchId, 'payment_voucher', 'PV');
      const paymentTime = input.payment_time ? new Date(String(input.payment_time)).toISOString() : new Date().toISOString();
      const v = await c.query<{ id: string; voucher_number: string; display_number: string }>(
        `INSERT INTO payment_vouchers (tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, status, payment_method_id, cash_box_id, shift_id,
                                       reservation_id, folio_id, expense_id, payee_name, purpose, amount, currency, payment_time,
                                       reference_no, notes, paid_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'issued',$7,$8,$9,$10,$11,$12,$13,$14,$15,'SAR',$16,$17,$18,$19,$19,$19)
         RETURNING id, voucher_number::text AS voucher_number, display_number`,
        [
          auth.user.tenantId, branchId, num.seq, num.display, num.year, num.seq, input.payment_method_id, box.id, shiftId,
          input.reservation_id ?? null, input.folio_id ?? null, input.expense_id ?? null,
          payeeName, input.purpose ?? null, amount, paymentTime, input.reference_no ?? null, input.notes ?? null, auth.user.id,
        ],
      );
      const vid = v.rows[0]!.id;
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [branchId]);
      await c.query(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, voucher_id, reservation_id, folio_id,
                               payment_method_id, cash_box_id, shift_id, amount, currency, status, reference_no, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,'payment'::payment_direction,'payment',$4,$5,$6,$7,$8,$9,$10,'SAR','completed',$11,$12,$13,$13,$13)`,
        [
          auth.user.tenantId, branchId, pno.rows[0]!.n, vid, input.reservation_id ?? null, input.folio_id ?? null,
          input.payment_method_id, box.id, shiftId, amount, input.reference_no ?? null, paymentTime, auth.user.id,
        ],
      );
      let tx: { id: string; balance_after: number } | null = null;
      if (!pm.rows[0].is_credit) {
        tx = await this.applyCashTx(c, auth, {
          cashBoxId: box.id, shiftId, txType: 'payment', direction: 'out', amount,
          referenceType: 'payment_voucher', referenceId: vid, description: input.purpose ? String(input.purpose) : `سند صرف — ${payeeName}`, occurredAt: paymentTime,
        });
      }
      if (input.expense_id) {
        await c.query(`UPDATE expenses SET payment_voucher_id = $2, updated_by = $3 WHERE id = $1 AND deleted_at IS NULL`, [input.expense_id, vid, auth.user.id]);
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'payment_voucher.created', entityType: 'payment_voucher', entityId: vid, after: { voucher_number: v.rows[0]!.voucher_number, display_number: v.rows[0]!.display_number, amount, payee: payeeName },
      });
      return { id: vid, voucher_number: v.rows[0]!.voucher_number, display_number: v.rows[0]!.display_number, amount, payee_name: payeeName, cash_transaction: tx };
    });
  }

  async cancelPaymentVoucher(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM payment_vouchers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'سند الصرف غير موجود');
      const v = cur.rows[0] as Record<string, any>;
      if (v.status === 'cancelled') throw new AppError('INVALID_TRANSITION', 'السند ملغى مسبقاً');
      await c.query(`UPDATE payment_vouchers SET status = 'cancelled', updated_by = $2 WHERE id = $1`, [id, auth.user.id]);
      const pay = await c.query<{ id: string; is_credit: boolean }>(
        `SELECT p.id, pm.is_credit FROM payments p JOIN payment_methods pm ON pm.id = p.payment_method_id
          WHERE p.voucher_type = 'payment' AND p.voucher_id = $1 AND p.status = 'completed' FOR UPDATE OF p`,
        [id],
      );
      for (const p of pay.rows) {
        await c.query(`UPDATE payments SET status = 'voided', updated_by = $2 WHERE id = $1`, [p.id, auth.user.id]);
        if (!p.is_credit) {
          await this.applyCashTx(c, auth, {
            cashBoxId: v.cash_box_id, shiftId: v.shift_id, txType: 'adjustment', direction: 'in', amount: Number(v.amount),
            referenceType: 'payment_voucher_cancel', referenceId: id, description: `إلغاء سند صرف #${v.voucher_number}`,
          });
        }
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: v.branch_id, userId: auth.user.id, ...meta }, {
        action: 'payment_voucher.cancelled', entityType: 'payment_voucher', entityId: id, after: { amount: Number(v.amount) },
      });
      return { id, status: 'cancelled' };
    });
  }

  // ═══════════════════════════ سندات الأمر + تسوية الصندوق ═══════════════════════════
  async listOrderVouchers(auth: AuthContext, q: { branchId?: string; page?: string; pageSize?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const where: string[] = ['ov.deleted_at IS NULL'];
      const params: unknown[] = [];
      if (q.branchId && UUID_RE.test(q.branchId)) {
        params.push(q.branchId);
        where.push(`ov.branch_id = $${params.length}`);
      }
      const rows = await c.query(
        `SELECT ov.id, ov.branch_id, ov.voucher_number::text AS voucher_number, ov.display_number, ov.status, ov.order_type, ov.cash_box_id, cb.name_ar AS cash_box_name,
                ov.shift_id, ov.beneficiary_name, ov.amount::float8 AS amount, ov.currency, ov.order_time, ov.reference_no, ov.notes,
                ov.issued_by, usr.full_name_ar AS issued_by_name, ov.created_at
           FROM order_vouchers ov
           LEFT JOIN cash_boxes cb ON cb.id = ov.cash_box_id
           LEFT JOIN users usr ON usr.id = ov.issued_by
          WHERE ${where.join(' AND ')}
          ORDER BY ov.order_time DESC, ov.voucher_number DESC
          LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        params,
      );
      return { page, pageSize, rows: rows.rows };
    });
  }

  private async createOrderLike(auth: AuthContext, input: Record<string, unknown>, meta: Meta, kind: 'order' | 'settlement') {
    const amount = Number(input.amount ?? 0);
    if (!(amount > 0)) throw new AppError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر');
    const beneficiary = String(input.beneficiary_name ?? (kind === 'settlement' ? 'تسوية الصندوق' : '')).trim();
    if (!beneficiary) throw new AppError('VALIDATION_ERROR', 'اسم المستفيد مطلوب');
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    const orderType = kind === 'settlement' ? 'other' : String(input.order_type ?? 'bank_deposit');
    if (!['bank_deposit', 'transfer', 'other'].includes(orderType)) throw new AppError('VALIDATION_ERROR', 'نوع سند الأمر غير صالح');
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const box = await this.defaultCashBox(c, branchId, input.cash_box_id as string | undefined);
      const shiftId = (input.shift_id as string | undefined) ?? (await this.openShiftForBox(c, box.id));
      const num = await this.nextDocNumber(c, branchId, 'order_voucher', 'ORD');
      const time = input.order_time ? new Date(String(input.order_time)).toISOString() : new Date().toISOString();
      const v = await c.query<{ id: string; voucher_number: string; display_number: string }>(
        `INSERT INTO order_vouchers (tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, status, order_type, cash_box_id, shift_id, beneficiary_name,
                                     amount, currency, order_time, reference_no, notes, issued_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'issued',$7,$8,$9,$10,$11,'SAR',$12,$13,$14,$15,$15,$15) RETURNING id, voucher_number::text AS voucher_number, display_number`,
        [auth.user.tenantId, branchId, num.seq, num.display, num.year, num.seq, orderType, box.id, shiftId, beneficiary, amount, time, input.reference_no ?? null, input.notes ?? null, auth.user.id],
      );
      const vid = v.rows[0]!.id;
      const methodId = input.payment_method_id && UUID_RE.test(String(input.payment_method_id))
        ? String(input.payment_method_id)
        : await this.defaultCashMethodId(c);
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [branchId]);
      await c.query(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, voucher_id, payment_method_id, cash_box_id,
                               shift_id, amount, currency, status, reference_no, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,'order'::payment_direction,'order',$4,$5,$6,$7,$8,'SAR','completed',$9,$10,$11,$11,$11)`,
        [auth.user.tenantId, branchId, pno.rows[0]!.n, vid, methodId, box.id, shiftId, amount, input.reference_no ?? null, time, auth.user.id],
      );
      const txDirection = kind === 'settlement' ? (String(input.direction ?? 'out') === 'in' ? 'in' : 'out') : 'out';
      const tx = await this.applyCashTx(c, auth, {
        cashBoxId: box.id, shiftId, txType: kind === 'settlement' ? 'settlement' : 'order', direction: txDirection, amount,
        referenceType: 'order_voucher', referenceId: vid, description: `${kind === 'settlement' ? (txDirection === 'in' ? 'سند تسوية صندوق — إيداع' : 'سند تسوية صندوق') : 'سند أمر'} — ${beneficiary}`, occurredAt: time,
      });
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: kind === 'settlement' ? 'settlement_voucher.created' : 'order_voucher.created', entityType: 'order_voucher', entityId: vid,
        after: { voucher_number: v.rows[0]!.voucher_number, display_number: v.rows[0]!.display_number, amount, order_type: orderType, beneficiary },
      });
      return { id: vid, voucher_number: v.rows[0]!.voucher_number, display_number: v.rows[0]!.display_number, order_type: orderType, amount, direction: txDirection, beneficiary_name: beneficiary, cash_transaction: tx };
    });
  }

  private async defaultCashMethodId(c: DbClient): Promise<string> {
    const r = await c.query<{ id: string }>(`SELECT id FROM payment_methods WHERE kind = 'cash' AND deleted_at IS NULL ORDER BY sort_order LIMIT 1`);
    if (!r.rows[0]) throw new AppError('VALIDATION_ERROR', 'لا توجد طريقة دفع نقدية');
    return r.rows[0].id;
  }

  createOrderVoucher(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return this.createOrderLike(auth, input, meta, 'order');
  }

  createSettlementVoucher(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return this.createOrderLike(auth, input, meta, 'settlement');
  }

  async cancelOrderVoucher(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM order_vouchers WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'سند الأمر غير موجود');
      const v = cur.rows[0] as Record<string, any>;
      if (v.status === 'cancelled') throw new AppError('INVALID_TRANSITION', 'السند ملغى مسبقاً');
      await c.query(`UPDATE order_vouchers SET status = 'cancelled', updated_by = $2 WHERE id = $1`, [id, auth.user.id]);
      const pay = await c.query<{ id: string }>(`SELECT p.id FROM payments p WHERE p.voucher_type = 'order' AND p.voucher_id = $1 AND p.status = 'completed' FOR UPDATE OF p`, [id]);
      for (const p of pay.rows) {
        await c.query(`UPDATE payments SET status = 'voided', updated_by = $2 WHERE id = $1`, [p.id, auth.user.id]);
      }
      await this.applyCashTx(c, auth, {
        cashBoxId: v.cash_box_id, shiftId: v.shift_id, txType: 'adjustment', direction: 'in', amount: Number(v.amount),
        referenceType: 'order_voucher_cancel', referenceId: id, description: `إلغاء سند أمر #${v.voucher_number}`,
      });
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: v.branch_id, userId: auth.user.id, ...meta }, {
        action: 'order_voucher.cancelled', entityType: 'order_voucher', entityId: id, after: { amount: Number(v.amount) },
      });
      return { id, status: 'cancelled' };
    });
  }

  // ═══════════════════════════ المصروفات ═══════════════════════════
  async listExpenses(auth: AuthContext, q: { branchId?: string; from?: string; to?: string; page?: string; pageSize?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const where: string[] = ['e.deleted_at IS NULL'];
      const params: unknown[] = [];
      if (q.branchId && UUID_RE.test(q.branchId)) {
        params.push(q.branchId);
        where.push(`e.branch_id = $${params.length}`);
      }
      if (q.from) {
        params.push(q.from);
        where.push(`e.expense_date >= $${params.length}::date`);
      }
      if (q.to) {
        params.push(q.to);
        where.push(`e.expense_date <= $${params.length}::date`);
      }
      const rows = await c.query(
        `SELECT e.id, e.branch_id, e.expense_number::text AS expense_number, e.category, e.description, e.amount::float8 AS amount,
                e.currency, e.payment_method_id, pm.name_ar AS payment_method, e.cash_box_id, e.shift_id, e.payment_voucher_id,
                e.expense_date::text AS expense_date, e.notes, e.created_at
           FROM expenses e LEFT JOIN payment_methods pm ON pm.id = e.payment_method_id
          WHERE ${where.join(' AND ')} ORDER BY e.expense_date DESC, e.expense_number DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        params,
      );
      return { page, pageSize, rows: rows.rows };
    });
  }

  async createExpense(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const amount = Number(input.amount ?? 0);
    const description = String(input.description ?? '').trim();
    if (!(amount > 0)) throw new AppError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر');
    if (!description) throw new AppError('VALIDATION_ERROR', 'وصف المصروف مطلوب');
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const methodId = (input.payment_method_id as string | undefined) ?? (await this.defaultCashMethodId(c));
      const pm = await c.query<{ id: string; is_credit: boolean; name_ar: string }>(`SELECT id, is_credit, name_ar FROM payment_methods WHERE id = $1 AND deleted_at IS NULL`, [methodId]);
      if (!pm.rows[0]) throw new AppError('NOT_FOUND', 'طريقة الدفع غير موجودة');
      const box = await this.defaultCashBox(c, branchId, input.cash_box_id as string | undefined);
      const shiftId = (input.shift_id as string | undefined) ?? (await this.openShiftForBox(c, box.id));
      const expNo = await c.query<{ n: string }>(`SELECT next_document_number($1, 'expense') AS n`, [branchId]);
      const expDate = input.expense_date ? String(input.expense_date) : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date());
      const e = await c.query<{ id: string; expense_number: string }>(
        `INSERT INTO expenses (tenant_id, branch_id, expense_number, category, description, amount, currency, payment_method_id, cash_box_id, shift_id, expense_date, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'SAR',$7,$8,$9,$10::date,$11,$12,$12) RETURNING id, expense_number::text AS expense_number`,
        [auth.user.tenantId, branchId, expNo.rows[0]!.n, input.category ?? null, description, amount, methodId, box.id, shiftId, expDate, input.notes ?? null, auth.user.id],
      );
      const eid = e.rows[0]!.id;
      // سند الصرف المرتبط + الدفعة + حركة الصندوق
      const pvNo = await this.nextDocNumber(c, branchId, 'payment_voucher', 'PV');
      const nowIso = new Date().toISOString();
      const pv = await c.query<{ id: string; display_number: string }>(
        `INSERT INTO payment_vouchers (tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, status, payment_method_id, cash_box_id, shift_id, expense_id,
                                       payee_name, purpose, amount, currency, payment_time, notes, paid_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'issued',$7,$8,$9,$10,$11,$12,$13,'SAR',$14,$15,$16,$16,$16) RETURNING id, display_number`,
        [auth.user.tenantId, branchId, pvNo.seq, pvNo.display, pvNo.year, pvNo.seq, methodId, box.id, shiftId, eid, String(input.payee_name ?? description).trim(), input.category ?? description, amount, nowIso, input.notes ?? null, auth.user.id],
      );
      const pvId = pv.rows[0]!.id;
      await c.query(`UPDATE expenses SET payment_voucher_id = $2 WHERE id = $1`, [eid, pvId]);
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [branchId]);
      await c.query(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, voucher_id, payment_method_id, cash_box_id,
                               shift_id, amount, currency, status, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,'payment'::payment_direction,'payment',$4,$5,$6,$7,$8,'SAR','completed',$9,$10,$10,$10)`,
        [auth.user.tenantId, branchId, pno.rows[0]!.n, pvId, methodId, box.id, shiftId, amount, nowIso, auth.user.id],
      );
      let tx: { id: string; balance_after: number } | null = null;
      if (!pm.rows[0].is_credit) {
        tx = await this.applyCashTx(c, auth, {
          cashBoxId: box.id, shiftId, txType: 'payment', direction: 'out', amount, referenceType: 'payment_voucher', referenceId: pvId,
          description: `مصروف — ${description}`, occurredAt: nowIso,
        });
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'expense.created', entityType: 'expense', entityId: eid, after: { expense_number: e.rows[0]!.expense_number, amount, payment_voucher_id: pvId, payment_voucher_number: pv.rows[0]!.display_number },
      });
      return { id: eid, expense_number: e.rows[0]!.expense_number, payment_voucher_id: pvId, payment_voucher_number: pv.rows[0]!.display_number, amount, cash_transaction: tx };
    });
  }

  // ═══════════════════════════ التأمينات ═══════════════════════════
  async listDeposits(auth: AuthContext, q: { reservationId?: string; status?: string; branchId?: string } = {}) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['d.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.reservationId && UUID_RE.test(q.reservationId)) where.push(`d.reservation_id = ${add(q.reservationId)}`);
      if (q.status) where.push(`d.status = ${add(q.status)}::deposit_status`);
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`d.branch_id = ${add(q.branchId)}`);
      const r = await c.query(
        `SELECT d.id, d.branch_id, d.reservation_id, d.stay_id, d.guest_id, d.payment_method_id, d.deposit_type,
                d.amount::float8 AS amount, d.applied_amount::float8 AS applied_amount, d.refunded_amount::float8 AS refunded_amount,
                (d.amount - d.applied_amount - d.refunded_amount)::float8 AS remaining, d.currency, d.status, d.received_at, d.refunded_at, d.notes,
                r.reservation_number::text AS reservation_number
           FROM deposits d LEFT JOIN reservations r ON r.id = d.reservation_id
          WHERE ${where.join(' AND ')} ORDER BY d.received_at DESC`,
        params,
      );
      return { rows: r.rows };
    });
  }

  async receiveDeposit(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const amount = Number(input.amount ?? 0);
    if (!(amount > 0)) throw new AppError('VALIDATION_ERROR', 'مبلغ التأمين يجب أن يكون أكبر من صفر');
    if (!input.reservation_id || !UUID_RE.test(String(input.reservation_id))) throw new AppError('VALIDATION_ERROR', 'الحجز مطلوب');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const res = await c.query<{ id: string; branch_id: string; status: string; guest_id: string | null }>(
        `SELECT id, branch_id, status, guest_id FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [input.reservation_id],
      );
      if (!res.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const r = res.rows[0];
      if (['cancelled', 'checked_out'].includes(r.status)) throw new AppError('INVALID_TRANSITION', 'لا يمكن استلام تأمين لحجز منتهٍ أو ملغى');
      const pmId = (input.payment_method_id as string | undefined) ?? (await this.defaultCashMethodId(c));
      const pm = await c.query<{ id: string; is_credit: boolean; name_ar: string }>(`SELECT id, is_credit, name_ar FROM payment_methods WHERE id = $1 AND deleted_at IS NULL`, [pmId]);
      if (!pm.rows[0]) throw new AppError('NOT_FOUND', 'طريقة الدفع غير موجودة');
      const box = await this.defaultCashBox(c, r.branch_id, input.cash_box_id as string | undefined);
      const shiftId = (input.shift_id as string | undefined) ?? (await this.openShiftForBox(c, box.id));
      const nowIso = new Date().toISOString();
      const dep = await c.query<{ id: string }>(
        `INSERT INTO deposits (tenant_id, branch_id, reservation_id, guest_id, payment_method_id, deposit_type, amount, currency, status, received_at, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'SAR','held',$8,$9,$10,$10) RETURNING id`,
        [auth.user.tenantId, r.branch_id, r.id, r.guest_id, pmId, input.deposit_type ?? 'cash', amount, nowIso, input.notes ?? null, auth.user.id],
      );
      const depId = dep.rows[0]!.id;
      // سند قبض مرتبط بالتأمين (نوع «سند قبض تأمين» داخل سندات القبض)
      const vno = await this.nextDocNumber(c, r.branch_id, 'receipt_voucher', 'RCV');
      const payer = String(input.payer_name ?? '').trim() || 'تأمين حجز';
      const depositPurpose = 'تأمين حجز';
      const referenceNo = String(input.reference_no ?? '').trim() || null;
      const rv = await c.query<{ id: string; voucher_number: string; display_number: string }>(
        `INSERT INTO receipt_vouchers (tenant_id, branch_id, voucher_number, display_number, doc_year, doc_seq, status, payment_method_id, cash_box_id, shift_id,
                                       reservation_id, deposit_id, payer_name, purpose, amount, currency, payment_time, reference_no, notes, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'issued',$7,$8,$9,$10,$11,$12,$13,$14,'SAR',$15,$16,$17,$18,$18,$18) RETURNING id, voucher_number::text AS voucher_number, display_number`,
        [auth.user.tenantId, r.branch_id, vno.seq, vno.display, vno.year, vno.seq, pmId, box.id, shiftId, r.id, depId, payer, depositPurpose, amount, nowIso, referenceNo, input.notes ?? null, auth.user.id],
      );
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [r.branch_id]);
      await c.query(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, voucher_id, reservation_id, deposit_id,
                               payment_method_id, cash_box_id, shift_id, amount, currency, status, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,'deposit_receipt'::payment_direction,'receipt',$4,$5,$6,$7,$8,$9,$10,'SAR','completed',$11,$12,$12,$12)`,
        [auth.user.tenantId, r.branch_id, pno.rows[0]!.n, rv.rows[0]!.id, r.id, depId, pmId, box.id, shiftId, amount, nowIso, auth.user.id],
      );
      let tx: { id: string; balance_after: number } | null = null;
      if (!pm.rows[0].is_credit) {
        tx = await this.applyCashTx(c, auth, {
          cashBoxId: box.id, shiftId, txType: 'deposit_receipt', direction: 'in', amount,
          referenceType: 'receipt_voucher', referenceId: rv.rows[0]!.id, description: 'استلام تأمين حجز', occurredAt: nowIso,
        });
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: r.branch_id, userId: auth.user.id, ...meta }, {
        action: 'deposit.received', entityType: 'deposit', entityId: depId, after: { reservation_id: r.id, amount },
      });
      return {
        deposit: { id: depId, reservation_id: r.id, amount, applied_amount: 0, refunded_amount: 0, remaining: amount, status: 'held' },
        receipt_voucher: { id: rv.rows[0]!.id, voucher_number: rv.rows[0]!.voucher_number, display_number: rv.rows[0]!.display_number },
        cash_transaction: tx,
      };
    });
  }

  async refundDeposit(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM deposits WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'التأمين غير موجود');
      const d = cur.rows[0] as Record<string, any>;
      const remaining = r2(Number(d.amount) - Number(d.applied_amount) - Number(d.refunded_amount));
      if (remaining <= 0) throw new AppError('INVALID_TRANSITION', 'التأمين مستنفد بالكامل');
      const amount = input.amount !== undefined ? r2(Number(input.amount)) : remaining;
      if (!(amount > 0) || amount > remaining) throw new AppError('VALIDATION_ERROR', `المبلغ المطلوب يتجاوز المتبقي من التأمين (${remaining})`);
      const pmId = (input.payment_method_id as string | undefined) ?? d.payment_method_id ?? (await this.defaultCashMethodId(c));
      const pm = await c.query<{ id: string; is_credit: boolean }>(`SELECT id, is_credit FROM payment_methods WHERE id = $1 AND deleted_at IS NULL`, [pmId]);
      if (!pm.rows[0]) throw new AppError('NOT_FOUND', 'طريقة الدفع غير موجودة');
      const box = await this.defaultCashBox(c, d.branch_id, input.cash_box_id as string | undefined);
      const shiftId = (input.shift_id as string | undefined) ?? (await this.openShiftForBox(c, box.id));
      const nowIso = new Date().toISOString();
      const newRefunded = r2(Number(d.refunded_amount) + amount);
      const consumed = r2(Number(d.applied_amount) + newRefunded);
      const newStatus = consumed >= Number(d.amount) ? (Number(d.applied_amount) > 0 ? 'applied' : 'refunded') : (Number(d.applied_amount) > 0 ? 'partially_applied' : 'held');
      await c.query(
        `UPDATE deposits SET refunded_amount = $2, refunded_at = $3, status = $4::deposit_status, updated_by = $5 WHERE id = $1`,
        [id, newRefunded, nowIso, newStatus, auth.user.id],
      );
      const pno = await c.query<{ n: string }>(`SELECT next_document_number($1, 'payment') AS n`, [d.branch_id]);
      const pay = await c.query<{ id: string }>(
        `INSERT INTO payments (tenant_id, branch_id, payment_number, direction, voucher_type, reservation_id, deposit_id, payment_method_id,
                               cash_box_id, shift_id, amount, currency, status, paid_at, received_by, created_by, updated_by)
         VALUES ($1,$2,$3,'deposit_refund'::payment_direction,'payment',$4,$5,$6,$7,$8,$9,'SAR','completed',$10,$11,$11,$11) RETURNING id`,
        [auth.user.tenantId, d.branch_id, pno.rows[0]!.n, d.reservation_id, id, pmId, box.id, shiftId, amount, nowIso, auth.user.id],
      );
      let tx: { id: string; balance_after: number } | null = null;
      if (!pm.rows[0].is_credit) {
        tx = await this.applyCashTx(c, auth, {
          cashBoxId: box.id, shiftId, txType: 'deposit_refund', direction: 'out', amount,
          referenceType: 'deposit_refund', referenceId: pay.rows[0]!.id, description: 'استرداد تأمين حجز', occurredAt: nowIso,
        });
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: d.branch_id, userId: auth.user.id, ...meta }, {
        action: 'deposit.refunded', entityType: 'deposit', entityId: id, after: { amount, refunded_amount: newRefunded, status: newStatus },
      });
      if (d.reservation_id) await this.recalcReservation(c, d.reservation_id, auth.user.id);
      return { id, amount, refunded_amount: newRefunded, applied_amount: r2(Number(d.applied_amount)), remaining: r2(Number(d.amount) - consumed), status: newStatus, cash_transaction: tx };
    });
  }

  async applyDeposit(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM deposits WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'التأمين غير موجود');
      const d = cur.rows[0] as Record<string, any>;
      const remaining = r2(Number(d.amount) - Number(d.applied_amount) - Number(d.refunded_amount));
      if (remaining <= 0) throw new AppError('INVALID_TRANSITION', 'التأمين مستنفد بالكامل');
      const amount = input.amount !== undefined ? r2(Number(input.amount)) : remaining;
      if (!(amount > 0) || amount > remaining) throw new AppError('VALIDATION_ERROR', `المبلغ يتجاوز المتبقي من التأمين (${remaining})`);
      const newApplied = r2(Number(d.applied_amount) + amount);
      const consumed = r2(newApplied + Number(d.refunded_amount));
      const newStatus = consumed >= Number(d.amount) ? 'applied' : 'partially_applied';
      await c.query(`UPDATE deposits SET applied_amount = $2, status = $3::deposit_status, updated_by = $4 WHERE id = $1`, [id, newApplied, newStatus, auth.user.id]);
      const rec = await this.recalcReservation(c, d.reservation_id, auth.user.id);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: d.branch_id, userId: auth.user.id, ...meta }, {
        action: 'deposit.applied', entityType: 'deposit', entityId: id, after: { amount, applied_amount: newApplied, status: newStatus },
      });
      return { id, amount, applied_amount: newApplied, remaining: r2(Number(d.amount) - consumed), status: newStatus, reservation_paid: rec.paid, reservation_balance: rec.balance };
    });
  }

  // ═══════════════════════════ الفواتير الضريبية ═══════════════════════════
  private async sellerInfo(c: DbClient, branchId: string) {
    const b = await c.query<{ name_ar: string; vat_number: string | null; address: string | null }>(
      `SELECT name_ar, vat_number, address FROM branches WHERE id = $1`,
      [branchId],
    );
    const s = await c.query<{ key: string; value: string }>(
      `SELECT key, value::text AS value FROM settings WHERE key IN ('org.invoice_seller_name','org.invoice_vat_number','org.invoice_seller_address') AND deleted_at IS NULL AND (branch_id IS NULL OR branch_id = $1) ORDER BY branch_id NULLS FIRST`,
      [branchId],
    );
    const map = new Map<string, string>();
    for (const row of s.rows) {
      try {
        map.set(row.key, JSON.parse(row.value ?? 'null'));
      } catch {
        map.set(row.key, String(row.value ?? '').replace(/^"|"$/g, ''));
      }
    }
    const name = map.get('org.invoice_seller_name') || b.rows[0]?.name_ar || 'ملاذ فاخر';
    const vat = map.get('org.invoice_vat_number') || b.rows[0]?.vat_number || '';
    const address = map.get('org.invoice_seller_address') || b.rows[0]?.address || null;
    return { name, vat, address };
  }

  private async buyerInfo(c: DbClient, guestId: string | null, companyId: string | null) {
    let buyer_name: string | null = null;
    let buyer_vat_number: string | null = null;
    let buyer_address: string | null = null;
    let buyer_id_type: string | null = null;
    let buyer_id_number: string | null = null;
    if (companyId) {
      const co = await c.query<{ name_ar: string; vat_number: string | null; address: string | null }>(`SELECT name_ar, vat_number, address FROM companies WHERE id = $1`, [companyId]);
      if (co.rows[0]) {
        buyer_name = co.rows[0].name_ar;
        buyer_vat_number = co.rows[0].vat_number;
        buyer_address = co.rows[0].address;
      }
    }
    if (!buyer_name && guestId) {
      const g = await c.query<{ name: string; address: string | null }>(
        `SELECT trim(coalesce(first_name_ar,'') || ' ' || coalesce(father_name_ar,'') || ' ' || coalesce(grandfather_name_ar,'') || ' ' || coalesce(family_name_ar,'')) AS name, address FROM guests WHERE id = $1`,
        [guestId],
      );
      if (g.rows[0]) {
        buyer_name = g.rows[0].name;
        buyer_address = g.rows[0].address;
      }
      const gi = await c.query<{ id_type: string; id_number_last4: string }>(
        `SELECT id_type, id_number_last4 FROM guest_identities WHERE guest_id = $1 AND deleted_at IS NULL ORDER BY is_primary DESC, created_at LIMIT 1`,
        [guestId],
      );
      if (gi.rows[0]) {
        buyer_id_type = gi.rows[0].id_type;
        buyer_id_number = `******${gi.rows[0].id_number_last4}`;
      }
    }
    return { buyer_name, buyer_vat_number, buyer_address, buyer_id_type, buyer_id_number };
  }

  async listInvoices(auth: AuthContext, q: { branchId?: string; status?: string; reservationId?: string; search?: string; page?: string; pageSize?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const where: string[] = ['i.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`i.branch_id = ${add(q.branchId)}`);
      if (q.status) where.push(`i.status = ${add(q.status)}::invoice_status`);
      if (q.reservationId && UUID_RE.test(q.reservationId)) where.push(`i.reservation_id = ${add(q.reservationId)}`);
      if (q.search?.trim()) {
        const p = `%${q.search.trim()}%`;
        where.push(`(i.invoice_number::text LIKE ${add(p)} OR i.display_number ILIKE ${add(p)} OR i.buyer_name ILIKE ${add(p)} OR i.buyer_vat_number ILIKE ${add(p)})`);
      }
      const whereSql = where.join(' AND ');
      const total = await c.query<{ n: string }>(`SELECT count(*) AS n FROM invoices i WHERE ${whereSql}`, params);
      const rows = await c.query(
        `SELECT i.id, i.branch_id, br.code AS branch_code, br.name_ar AS branch_name, i.invoice_number::text AS invoice_number, i.display_number, i.invoice_type, i.status,
                i.einvoice_status, i.folio_id, i.reservation_id, i.guest_id, i.company_id, i.issue_date, i.supply_date::text AS supply_date,
                i.due_date::text AS due_date, i.currency, i.seller_name, i.seller_vat_number, i.buyer_name, i.buyer_vat_number,
                i.subtotal::float8 AS subtotal, i.discount_total::float8 AS discount_total, i.tax_total::float8 AS tax_total,
                i.total::float8 AS total, i.paid_amount::float8 AS paid_amount, i.qr_code, i.notes, i.issued_by, i.issued_at, i.created_at
           FROM invoices i JOIN branches br ON br.id = i.branch_id
          WHERE ${whereSql}
          ORDER BY i.created_at DESC, i.invoice_number DESC NULLS LAST
          LIMIT ${add(pageSize)} OFFSET ${add((page - 1) * pageSize)}`,
        params,
      );
      return { total: Number(total.rows[0]!.n), page, pageSize, rows: rows.rows };
    });
  }

  async getInvoice(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT i.id, i.branch_id, i.invoice_number::text AS invoice_number, i.display_number, i.invoice_uuid, i.invoice_type, i.status, i.einvoice_status,
                i.folio_id, i.reservation_id, i.guest_id, i.company_id, i.issue_date, i.supply_date::text AS supply_date, i.due_date::text AS due_date,
                i.currency, i.seller_name, i.seller_vat_number, i.seller_address, i.buyer_name, i.buyer_vat_number, i.buyer_address,
                i.buyer_id_type, i.buyer_id_number, i.subtotal::float8 AS subtotal, i.discount_total::float8 AS discount_total,
                i.tax_total::float8 AS tax_total, i.total::float8 AS total, i.paid_amount::float8 AS paid_amount, i.qr_code,
                i.notes, i.issued_by, i.issued_at, i.created_at, i.updated_at
           FROM invoices i WHERE i.id = $1 AND i.deleted_at IS NULL`,
        [id],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
      const lines = await c.query(
        `SELECT id, line_number, description, quantity::float8 AS quantity, unit_price::float8 AS unit_price,
                discount_amount::float8 AS discount_amount, tax_rate::float8 AS tax_rate, tax_amount::float8 AS tax_amount,
                line_total::float8 AS line_total, line_total_with_tax::float8 AS line_total_with_tax
           FROM invoice_lines WHERE invoice_id = $1 AND deleted_at IS NULL ORDER BY line_number`,
        [id],
      );
      const notes = await c.query(
        `SELECT id, note_number::text AS note_number, note_uuid, note_type, reason, subtotal::float8 AS subtotal,
                tax_total::float8 AS tax_total, total::float8 AS total, currency, qr_code, issued_at
           FROM credit_notes WHERE invoice_id = $1 ORDER BY issued_at DESC`,
        [id],
      );
      const inv = r.rows[0] as Record<string, any>;
      return {
        ...inv,
        lines: lines.rows,
        credit_notes: notes.rows,
        qr_fields: inv.qr_code ? decodeZatcaQr(String(inv.qr_code)) : null,
        immutable: inv.status === 'issued',
      };
    });
  }

  async createInvoice(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    const invoiceType = String(input.invoice_type ?? 'standard');
    if (!['standard', 'simplified'].includes(invoiceType)) throw new AppError('VALIDATION_ERROR', 'نوع الفاتورة غير صالح');
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      let reservationId: string | null = (input.reservation_id as string | undefined) ?? null;
      let folioId: string | null = (input.folio_id as string | undefined) ?? null;
      let guestId: string | null = (input.guest_id as string | undefined) ?? null;
      let companyId: string | null = (input.company_id as string | undefined) ?? null;
      let supplyDate: string | null = (input.supply_date as string | undefined) ?? null;
      let dueDate: string | null = (input.due_date as string | undefined) ?? null;

      let lineInputs: Array<{ description: string; quantity: number; unit_price: number; discount_amount?: number; tax_rate?: number }> =
        Array.isArray(input.lines) ? (input.lines as Array<Record<string, any>>).map((l) => ({
          description: String(l.description ?? ''), quantity: Number(l.quantity ?? 1), unit_price: Number(l.unit_price ?? 0),
          discount_amount: Number(l.discount_amount ?? 0), tax_rate: l.tax_rate !== undefined ? Number(l.tax_rate) : 15,
        })) : [];
      let discountTotal = 0;

      if (reservationId) {
        const res = await c.query<{ id: string; branch_id: string; guest_id: string | null; company_id: string | null; check_in: Date; check_out: Date }>(
          `SELECT id, branch_id, guest_id, company_id, check_in, check_out FROM reservations WHERE id = $1 AND deleted_at IS NULL`,
          [reservationId],
        );
        if (!res.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
        if (res.rows[0].branch_id !== branchId) throw new AppError('BRANCH_FORBIDDEN', 'الحجز في فرع آخر');
        guestId = guestId ?? res.rows[0].guest_id;
        companyId = companyId ?? res.rows[0].company_id;
        supplyDate = supplyDate ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date(res.rows[0].check_in));
        const f = await c.query<{ id: string }>(`SELECT id FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [reservationId]);
        folioId = folioId ?? f.rows[0]?.id ?? null;
        if (!lineInputs.length && folioId) {
          const fi = await c.query<{ item_type: string; description: string; quantity: string; unit_price: string; tax_rate: string; discount_amount: string }>(
            `SELECT item_type, description, quantity::float8::text AS quantity, unit_price::float8::text AS unit_price,
                    tax_rate::float8::text AS tax_rate, discount_amount::float8::text AS discount_amount
               FROM folio_items WHERE folio_id = $1 AND deleted_at IS NULL AND NOT is_voided
                AND item_type IN ('room_charge','service','penalty') ORDER BY posted_at, id`,
            [folioId],
          );
          const discItems = await c.query<{ d: string }>(
            `SELECT COALESCE(SUM(discount_amount), 0)::float8::text AS d FROM folio_items
              WHERE folio_id = $1 AND deleted_at IS NULL AND NOT is_voided AND item_type = 'discount'`,
            [folioId],
          );
          const totalDisc = r2(Number(discItems.rows[0]?.d ?? 0));
          const grossSum = fi.rows.reduce((s, x) => s + Number(x.quantity) * Number(x.unit_price), 0);
          lineInputs = fi.rows.map((x) => {
            const gross = r2(Number(x.quantity) * Number(x.unit_price));
            const share = grossSum > 0 ? r2((totalDisc * gross) / grossSum) : 0;
            return { description: x.description, quantity: Number(x.quantity), unit_price: Number(x.unit_price), discount_amount: share, tax_rate: Number(x.tax_rate) };
          });
          discountTotal = totalDisc;
        }
      }
      if (!lineInputs.length) throw new AppError('VALIDATION_ERROR', 'بنود الفاتورة مطلوبة (أو اربطها بحجز له كشف حساب)');

      let subtotal = 0, taxTotal = 0, discountSum = 0;
      const builtLines = lineInputs.map((l, idx) => {
        const gross = r2(l.quantity * l.unit_price);
        const disc = r2(l.discount_amount ?? 0);
        const net = r2(gross - disc);
        const rate = l.tax_rate ?? 15;
        const tax = r2((net * rate) / 100);
        subtotal = r2(subtotal + gross);
        discountSum = r2(discountSum + disc);
        taxTotal = r2(taxTotal + tax);
        return { line_number: idx + 1, description: l.description, quantity: l.quantity, unit_price: l.unit_price, discount_amount: disc, tax_rate: rate, tax_amount: tax, line_total: net, line_total_with_tax: r2(net + tax) };
      });
      if (discountTotal && Math.abs(discountSum - discountTotal) < 0.05) discountSum = discountTotal;
      const total = r2(subtotal - discountSum + taxTotal);
      const seller = await this.sellerInfo(c, branchId);
      if (!seller.vat || !/^\d{15}$/.test(seller.vat)) throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي للمنشأة غير مضبوط في الإعدادات (org.invoice_vat_number)');
      const buyer = await this.buyerInfo(c, guestId, companyId);
      const inv = await c.query<{ id: string }>(
        `INSERT INTO invoices (tenant_id, branch_id, invoice_number, invoice_type, status, einvoice_status, folio_id, reservation_id, guest_id, company_id,
                               supply_date, due_date, currency, seller_name, seller_vat_number, seller_address,
                               buyer_name, buyer_vat_number, buyer_address, buyer_id_type, buyer_id_number,
                               subtotal, discount_total, tax_total, total, paid_amount, notes, created_by, updated_by)
         VALUES ($1,$2,NULL,$3,'draft','not_submitted',$4,$5,$6,$7,$8::date,$9::date,'SAR',$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,0,$22,$23,$23)
         RETURNING id`,
        [
          auth.user.tenantId, branchId, invoiceType, folioId, reservationId, guestId, companyId, supplyDate, dueDate,
          seller.name, seller.vat, seller.address, buyer.buyer_name, buyer.buyer_vat_number, buyer.buyer_address, buyer.buyer_id_type, buyer.buyer_id_number,
          subtotal, discountSum, taxTotal, total, input.notes ?? null, auth.user.id,
        ],
      );
      const invoiceId = inv.rows[0]!.id;
      for (const l of builtLines) {
        await c.query(
          `INSERT INTO invoice_lines (tenant_id, branch_id, invoice_id, line_number, description, quantity, unit_price, discount_amount, tax_rate, tax_amount, line_total, line_total_with_tax, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`,
          [auth.user.tenantId, branchId, invoiceId, l.line_number, l.description, l.quantity, l.unit_price, l.discount_amount, l.tax_rate, l.tax_amount, l.line_total, l.line_total_with_tax, auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'invoice.created', entityType: 'invoice', entityId: invoiceId, after: { reservation_id: reservationId, total, invoice_type: invoiceType },
      });
      return { id: invoiceId, status: 'draft', total, subtotal, discount_total: discountSum, tax_total: taxTotal, lines: builtLines.length };
    });
  }

  async updateInvoice(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM invoices WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
      const inv = cur.rows[0] as Record<string, any>;
      if (inv.status === 'issued') throw new AppError('INVALID_TRANSITION', 'الفاتورة صادرة غير قابلة للتعديل — أصدر إشعاراً دائناً');
      if (Array.isArray(input.lines)) {
        const lineInputs = (input.lines as Array<Record<string, any>>).map((l) => ({
          description: String(l.description ?? ''), quantity: Number(l.quantity ?? 1), unit_price: Number(l.unit_price ?? 0),
          discount_amount: Number(l.discount_amount ?? 0), tax_rate: l.tax_rate !== undefined ? Number(l.tax_rate) : 15,
        }));
        if (!lineInputs.length) throw new AppError('VALIDATION_ERROR', 'بنود الفاتورة مطلوبة');
        await c.query(`DELETE FROM invoice_lines WHERE invoice_id = $1`, [id]);
        let subtotal = 0, taxTotal = 0, discountSum = 0;
        let n = 0;
        for (const l of lineInputs) {
          n++;
          const gross = r2(l.quantity * l.unit_price);
          const disc = r2(l.discount_amount);
          const net = r2(gross - disc);
          const tax = r2((net * l.tax_rate) / 100);
          subtotal = r2(subtotal + gross);
          discountSum = r2(discountSum + disc);
          taxTotal = r2(taxTotal + tax);
          await c.query(
            `INSERT INTO invoice_lines (tenant_id, branch_id, invoice_id, line_number, description, quantity, unit_price, discount_amount, tax_rate, tax_amount, line_total, line_total_with_tax, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`,
            [auth.user.tenantId, inv.branch_id, id, n, l.description, l.quantity, l.unit_price, disc, l.tax_rate, tax, net, r2(net + tax), auth.user.id],
          );
        }
        const total = r2(subtotal - discountSum + taxTotal);
        await c.query(
          `UPDATE invoices SET subtotal = $2, discount_total = $3, tax_total = $4, total = $5, updated_by = $6,
                  notes = COALESCE($7, notes), due_date = COALESCE($8::date, due_date), supply_date = COALESCE($9::date, supply_date) WHERE id = $1`,
          [id, subtotal, discountSum, taxTotal, total, auth.user.id, input.notes ?? null, input.due_date ?? null, input.supply_date ?? null],
        );
      } else {
        await c.query(
          `UPDATE invoices SET notes = COALESCE($2, notes), due_date = COALESCE($3::date, due_date), supply_date = COALESCE($4::date, supply_date), updated_by = $5 WHERE id = $1`,
          [id, input.notes ?? null, input.due_date ?? null, input.supply_date ?? null, auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: inv.branch_id, userId: auth.user.id, ...meta }, {
        action: 'invoice.updated', entityType: 'invoice', entityId: id, before: { total: Number(inv.total) },
      });
      return this.getInvoiceInTx(c, id);
    });
  }

  private async getInvoiceInTx(c: DbClient, id: string): Promise<Record<string, any>> {
    const r = await c.query(
      `SELECT i.id, i.branch_id, i.invoice_number::text AS invoice_number, i.display_number, i.invoice_uuid, i.invoice_type, i.status, i.einvoice_status,
              i.folio_id, i.reservation_id, i.guest_id, i.company_id, i.issue_date, i.supply_date::text AS supply_date, i.due_date::text AS due_date,
              i.currency, i.seller_name, i.seller_vat_number, i.seller_address, i.buyer_name, i.buyer_vat_number, i.buyer_address,
              i.buyer_id_type, i.buyer_id_number, i.subtotal::float8 AS subtotal, i.discount_total::float8 AS discount_total,
              i.tax_total::float8 AS tax_total, i.total::float8 AS total, i.paid_amount::float8 AS paid_amount, i.qr_code,
              i.notes, i.issued_by, i.issued_at, i.created_at, i.updated_at
         FROM invoices i WHERE i.id = $1 AND i.deleted_at IS NULL`,
      [id],
    );
    if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
    const lines = await c.query(
      `SELECT id, line_number, description, quantity::float8 AS quantity, unit_price::float8 AS unit_price,
              discount_amount::float8 AS discount_amount, tax_rate::float8 AS tax_rate, tax_amount::float8 AS tax_amount,
              line_total::float8 AS line_total, line_total_with_tax::float8 AS line_total_with_tax
         FROM invoice_lines WHERE invoice_id = $1 AND deleted_at IS NULL ORDER BY line_number`,
      [id],
    );
    const inv = r.rows[0] as Record<string, any>;
    return { ...inv, lines: lines.rows, qr_fields: inv.qr_code ? decodeZatcaQr(String(inv.qr_code)) : null, immutable: inv.status === 'issued' };
  }

  async issueInvoice(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM invoices WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
      const inv = cur.rows[0] as Record<string, any>;
      if (inv.status === 'issued') throw new AppError('INVALID_TRANSITION', 'الفاتورة صادرة مسبقاً');
      const lines = await c.query<{ n: string }>(`SELECT count(*) AS n FROM invoice_lines WHERE invoice_id = $1 AND deleted_at IS NULL`, [id]);
      if (Number(lines.rows[0]!.n) === 0) throw new AppError('VALIDATION_ERROR', 'لا يمكن إصدار فاتورة بلا بنود');
      const isSimplified = inv.invoice_type === 'simplified';
      const num = await this.nextDocNumber(c, inv.branch_id, isSimplified ? 'invoice_simplified' : 'invoice_standard', isSimplified ? 'SIM' : 'INV');
      const now = new Date();
      const qr = buildZatcaQr({
        sellerName: inv.seller_name, vatNumber: inv.seller_vat_number, timestamp: now.toISOString(),
        totalWithVat: Number(inv.total), vatAmount: Number(inv.tax_total),
      });
      await c.query(
        `UPDATE invoices SET status = 'issued', invoice_number = $2, display_number = $3, doc_year = $4, doc_seq = $2, issue_date = $5, issued_at = $5, issued_by = $6,
                qr_code = $7, updated_by = $6 WHERE id = $1`,
        [id, num.seq, num.display, num.year, now.toISOString(), auth.user.id, qr],
      );
      await c.query(
        `INSERT INTO notifications (tenant_id, branch_id, user_id, title, body, category, channel, status, data)
         VALUES ($1,$2,$3,$4,$5,'billing','in_app','pending',$6::jsonb)`,
        [auth.user.tenantId, inv.branch_id, auth.user.id, `فاتورة صادرة ${num.display}`, `إجمالي ${Number(inv.total)} ر.س`, JSON.stringify({ invoice_id: id, invoice_number: num.seq, display_number: num.display })],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: inv.branch_id, userId: auth.user.id, ...meta }, {
        action: 'invoice.issued', entityType: 'invoice', entityId: id,
        after: { invoice_number: num.seq, display_number: num.display, total: Number(inv.total), qr_code: qr, einvoice_status: 'not_submitted' },
      });
      return this.getInvoiceInTx(c, id);
    });
  }

  /** معاينة الفاتورة (عربي/إنجليزي) للطباعة/PDF */
  async previewInvoice(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const inv = await this.getInvoiceInTx(c, id);
      const isSimplified = inv.invoice_type === 'simplified';
      return {
        document: {
          type: inv.invoice_type,
          type_ar: isSimplified ? 'فاتورة إلكترونية مبسطة' : 'فاتورة ضريبية',
          type_en: isSimplified ? 'Simplified Tax Invoice' : 'Tax Invoice',
          status: inv.status,
          immutable: inv.immutable,
          invoice_number: inv.invoice_number,
          display_number: inv.display_number ?? null,
          invoice_uuid: inv.invoice_uuid,
          issue_date: inv.issue_date,
          supply_date: inv.supply_date,
          due_date: inv.due_date,
          currency: inv.currency,
        },
        seller: {
          name: inv.seller_name, vat_number: inv.seller_vat_number, address: inv.seller_address,
          label_ar: 'البائع', label_en: 'Seller',
        },
        buyer: {
          name: inv.buyer_name, vat_number: inv.buyer_vat_number, address: inv.buyer_address,
          id_type: inv.buyer_id_type, id_number: inv.buyer_id_number,
          label_ar: 'المشتري', label_en: 'Buyer',
        },
        lines: inv.lines,
        columns_ar: ['#', 'الوصف', 'الكمية', 'سعر الوحدة', 'الخصم', 'نسبة الضريبة', 'الضريبة', 'الإجمالي', 'الإجمالي شامل الضريبة'],
        columns_en: ['#', 'Description', 'Qty', 'Unit Price', 'Discount', 'VAT %', 'VAT', 'Total', 'Total incl. VAT'],
        totals: {
          subtotal: inv.subtotal, discount_total: inv.discount_total, tax_total: inv.tax_total, total: inv.total,
          paid_amount: inv.paid_amount, balance_due: r2(Number(inv.total) - Number(inv.paid_amount)),
          labels: {
            subtotal: { ar: 'الإجمالي قبل الضريبة', en: 'Subtotal' },
            discount: { ar: 'الخصم', en: 'Discount' },
            vat: { ar: 'ضريبة القيمة المضافة', en: 'VAT' },
            total: { ar: 'الإجمالي', en: 'Total' },
            paid: { ar: 'المدفوع', en: 'Paid' },
            balance: { ar: 'المتبقي', en: 'Balance Due' },
          },
        },
        qr_code: inv.qr_code,
        qr_fields: inv.qr_fields,
        footer: { ar: 'شكراً لاختياركم ملاذ فاخر', en: 'Thank you for choosing Malaz Fakher' },
        notes: inv.notes,
        printable: true,
      };
    });
  }

  async printInvoice(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const inv = await c.query<{ branch_id: string; invoice_number: string | null; display_number: string | null; status: string }>(`SELECT branch_id, invoice_number::text AS invoice_number, display_number, status FROM invoices WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!inv.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
      if (inv.rows[0].status !== 'issued') throw new AppError('INVALID_TRANSITION', 'لا يمكن طباعة فاتورة غير صادرة');
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: inv.rows[0].branch_id, userId: auth.user.id, ...meta }, {
        action: 'invoice.printed', entityType: 'invoice', entityId: id, after: { invoice_number: inv.rows[0].invoice_number },
      });
      return { printed: true, invoice_number: inv.rows[0].invoice_number, display_number: inv.rows[0].display_number ?? null, printed_at: new Date().toISOString() };
    });
  }

  async sendInvoice(auth: AuthContext, id: string, input: { channel?: 'email' | 'sms'; recipient?: string }, meta: Meta) {
    const channel = input.channel ?? 'email';
    if (!['email', 'sms'].includes(channel)) throw new AppError('VALIDATION_ERROR', 'قناة الإرسال غير صالحة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const inv = await c.query<{ id: string; branch_id: string; invoice_number: string | null; display_number: string | null; status: string; guest_id: string | null; buyer_name: string | null; total: string }>(
        `SELECT id, branch_id, invoice_number::text AS invoice_number, display_number, status, guest_id, buyer_name, total::float8::text AS total FROM invoices WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!inv.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
      const row = inv.rows[0];
      if (row.status !== 'issued') throw new AppError('INVALID_TRANSITION', 'لا يمكن إرسال فاتورة غير صادرة');
      let recipient = input.recipient ?? null;
      if (!recipient && row.guest_id) {
        const g = await c.query<{ email: string | null; phone: string | null }>(`SELECT email, phone FROM guests WHERE id = $1`, [row.guest_id]);
        recipient = channel === 'email' ? g.rows[0]?.email ?? null : g.rows[0]?.phone ?? null;
      }
      if (!recipient) throw new AppError('VALIDATION_ERROR', 'لا يوجد مستلم (بريد/جوال) — حدّد recipient');
      const label = row.display_number ?? `#${row.invoice_number}`;
      const title = channel === 'email' ? `إرسال الفاتورة الضريبية ${label}` : `إشعار الفاتورة ${label}`;
      const notif = await c.query<{ id: string }>(
        `INSERT INTO notifications (tenant_id, branch_id, user_id, title, body, category, channel, status, data)
         VALUES ($1,$2,$3,$4,$5,'billing',$6,'pending',$7::jsonb) RETURNING id`,
        [auth.user.tenantId, row.branch_id, auth.user.id, title, `إلى ${recipient} — إجمالي ${row.total} ر.س`, channel, JSON.stringify({ invoice_id: id, invoice_number: row.invoice_number, display_number: row.display_number, recipient })],
      );
      // تسجيل محاولة تكامل (رسائل) — لا اتصال خارجي حقيقي في هذه المرحلة
      const integ = await c.query<{ id: string }>(`SELECT id FROM integrations WHERE category = 'messaging' AND deleted_at IS NULL ORDER BY sort_order LIMIT 1`);
      if (integ.rows[0]) {
        await c.query(
          `INSERT INTO integration_logs (tenant_id, branch_id, integration_id, direction, action, status, request_payload, response_payload, duration_ms)
           VALUES ($1,$2,$3,'outbound','invoice.send','success',$4::jsonb,$5::jsonb,0)`,
          [auth.user.tenantId, row.branch_id, integ.rows[0].id, JSON.stringify({ invoice_id: id, channel, recipient }), JSON.stringify({ queued: true, notification_id: notif.rows[0]!.id })],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: row.branch_id, userId: auth.user.id, ...meta }, {
        action: 'invoice.sent', entityType: 'invoice', entityId: id, after: { channel, recipient },
      });
      return { sent: true, channel, recipient, notification_id: notif.rows[0]!.id };
    });
  }

  async listCreditNotes(auth: AuthContext, invoiceId: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, note_number::text AS note_number, note_uuid, note_type, invoice_id, invoice_number::text AS invoice_number,
                reason, subtotal::float8 AS subtotal, tax_total::float8 AS tax_total, total::float8 AS total, currency, qr_code, issued_at, issued_by
           FROM credit_notes WHERE invoice_id = $1 ORDER BY issued_at DESC`,
        [invoiceId],
      );
      return { rows: r.rows };
    });
  }

  async createCreditNote(auth: AuthContext, invoiceId: string, input: Record<string, unknown>, meta: Meta) {
    const noteType = String(input.note_type ?? 'credit');
    if (!['credit', 'debit'].includes(noteType)) throw new AppError('VALIDATION_ERROR', 'نوع الإشعار غير صالح');
    const reason = String(input.reason ?? '').trim();
    if (reason.length < 3) throw new AppError('REASON_REQUIRED', 'سبب الإشعار مطلوب');
    const amount = r2(Number(input.amount ?? 0));
    if (!(amount > 0)) throw new AppError('VALIDATION_ERROR', 'مبلغ الإشعار يجب أن يكون أكبر من صفر');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const inv = await c.query(`SELECT * FROM invoices WHERE id = $1 AND deleted_at IS NULL`, [invoiceId]);
      if (!inv.rows[0]) throw new AppError('NOT_FOUND', 'الفاتورة غير موجودة');
      const row = inv.rows[0] as Record<string, any>;
      if (row.status !== 'issued') throw new AppError('INVALID_TRANSITION', 'الإشعارات تُصدر فقط على فاتورة صادرة');
      // المبلغ قبل الضريبة
      const taxRate = Number(row.subtotal) > 0 ? r2((Number(row.tax_total) / Number(row.subtotal)) * 100) : 15;
      const subtotal = amount;
      const tax = r2((subtotal * taxRate) / 100);
      const total = r2(subtotal + tax);
      const existing = await c.query<{ credit: string; debit: string }>(
        `SELECT COALESCE(SUM(total) FILTER (WHERE note_type = 'credit'), 0)::float8::text AS credit,
                COALESCE(SUM(total) FILTER (WHERE note_type = 'debit'), 0)::float8::text AS debit
           FROM credit_notes WHERE invoice_id = $1`,
        [invoiceId],
      );
      if (noteType === 'credit') {
        const maxCredit = r2(Number(row.total) - Number(existing.rows[0]?.credit ?? 0) + Number(existing.rows[0]?.debit ?? 0));
        if (total > maxCredit + 0.01) throw new AppError('VALIDATION_ERROR', `مبلغ الإشعار الدائن يتجاوز المتبقي من الفاتورة (${maxCredit})`);
      }
      const num = await this.nextDocNumber(c, row.branch_id, 'credit_note', noteType === 'credit' ? 'CRN' : 'DBN');
      const now = new Date();
      const qr = buildZatcaQr({
        sellerName: row.seller_name, vatNumber: row.seller_vat_number, timestamp: now.toISOString(), totalWithVat: total, vatAmount: tax,
      });
      const r = await c.query<{ id: string; note_number: string }>(
        `INSERT INTO credit_notes (tenant_id, branch_id, note_number, note_type, invoice_id, invoice_number, reason, subtotal, tax_total, total, currency, qr_code, issued_at, issued_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4::credit_note_type,$5,$6,$7,$8,$9,$10,'SAR',$11,$12,$13,$13,$13) RETURNING id, note_number::text AS note_number`,
        [auth.user.tenantId, row.branch_id, num.seq, noteType, invoiceId, row.invoice_number, reason, subtotal, tax, total, qr, now.toISOString(), auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: row.branch_id, userId: auth.user.id, ...meta }, {
        action: noteType === 'credit' ? 'credit_note.issued' : 'debit_note.issued', entityType: 'credit_note', entityId: r.rows[0]!.id,
        after: { invoice_id: invoiceId, note_number: r.rows[0]!.note_number, total },
      });
      return {
        id: r.rows[0]!.id, note_number: r.rows[0]!.note_number, note_type: noteType, invoice_id: invoiceId,
        invoice_number: row.invoice_number, reason, subtotal, tax_total: tax, total, qr_code: qr, qr_fields: decodeZatcaQr(qr), issued_at: now.toISOString(),
      };
    });
  }

  // ═══════════════════════════ الصناديق ═══════════════════════════
  async listCashBoxes(auth: AuthContext) {
    // سياق كل الفروع المسموحة (تجاوز X-Branch-Id) لعرض كل الصناديق وتصفيتها من شاشة الأرصدة
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: auth.allowedBranchIds }, async (c) => {
      const r = await c.query(
        `SELECT cb.id, cb.branch_id, br.name_ar AS branch_name, cb.code, cb.name_ar, cb.name_en, cb.opening_balance::float8 AS opening_balance,
                cb.current_balance::float8 AS current_balance, cb.is_active,
                COALESCE(t.received,0)::float8 AS received, COALESCE(t.paid,0)::float8 AS paid,
                COALESCE(t.deposit_received,0)::float8 AS deposit_received, COALESCE(t.deposit_paid,0)::float8 AS deposit_paid,
                COALESCE(t.orders,0)::float8 AS orders, COALESCE(t.settlements,0)::float8 AS settlements,
                COALESCE(t.settlements_in,0)::float8 AS settlements_in,
                COALESCE(t.adjustments_in,0)::float8 AS adjustments_in, COALESCE(t.adjustments_out,0)::float8 AS adjustments_out,
                COALESCE(t.received_count,0)::int AS received_count, COALESCE(t.paid_count,0)::int AS paid_count,
                COALESCE(t.deposit_received_count,0)::int AS deposit_received_count, COALESCE(t.deposit_paid_count,0)::int AS deposit_paid_count,
                COALESCE(t.orders_count,0)::int AS orders_count, COALESCE(t.settlements_count,0)::int AS settlements_count,
                COALESCE(t.settlements_in_count,0)::int AS settlements_in_count,
                COALESCE(t.adjustments_in_count,0)::int AS adjustments_in_count, COALESCE(t.adjustments_out_count,0)::int AS adjustments_out_count,
                (SELECT id FROM shifts s WHERE s.cash_box_id = cb.id AND s.status = 'open' AND s.deleted_at IS NULL LIMIT 1) AS open_shift_id
           FROM cash_boxes cb
           JOIN branches br ON br.id = cb.branch_id
           LEFT JOIN LATERAL (
             SELECT
               SUM(amount) FILTER (WHERE tx_type = 'receipt' AND direction = 'in') AS received,
               SUM(amount) FILTER (WHERE tx_type = 'payment' AND direction = 'out') AS paid,
               SUM(amount) FILTER (WHERE tx_type = 'deposit_receipt' AND direction = 'in') AS deposit_received,
               SUM(amount) FILTER (WHERE tx_type = 'deposit_refund' AND direction = 'out') AS deposit_paid,
               SUM(amount) FILTER (WHERE tx_type = 'order' AND direction = 'out') AS orders,
               SUM(amount) FILTER (WHERE tx_type = 'settlement' AND direction = 'out') AS settlements,
               SUM(amount) FILTER (WHERE tx_type = 'settlement' AND direction = 'in') AS settlements_in,
               SUM(amount) FILTER (WHERE tx_type = 'adjustment' AND direction = 'in') AS adjustments_in,
               SUM(amount) FILTER (WHERE tx_type = 'adjustment' AND direction = 'out') AS adjustments_out,
               COUNT(*) FILTER (WHERE tx_type = 'receipt' AND direction = 'in') AS received_count,
               COUNT(*) FILTER (WHERE tx_type = 'payment' AND direction = 'out') AS paid_count,
               COUNT(*) FILTER (WHERE tx_type = 'deposit_receipt' AND direction = 'in') AS deposit_received_count,
               COUNT(*) FILTER (WHERE tx_type = 'deposit_refund' AND direction = 'out') AS deposit_paid_count,
               COUNT(*) FILTER (WHERE tx_type = 'order' AND direction = 'out') AS orders_count,
               COUNT(*) FILTER (WHERE tx_type = 'settlement' AND direction = 'out') AS settlements_count,
               COUNT(*) FILTER (WHERE tx_type = 'settlement' AND direction = 'in') AS settlements_in_count,
               COUNT(*) FILTER (WHERE tx_type = 'adjustment' AND direction = 'in') AS adjustments_in_count,
               COUNT(*) FILTER (WHERE tx_type = 'adjustment' AND direction = 'out') AS adjustments_out_count
             FROM cash_box_transactions t WHERE t.cash_box_id = cb.id
           ) t ON true
          WHERE cb.deleted_at IS NULL
          ORDER BY cb.branch_id, cb.code`,
      );
      const rows = r.rows.map((row: any) => {
        const totalCash = r2(
          Number(row.opening_balance) + Number(row.received) + Number(row.deposit_received) + Number(row.adjustments_in) + Number(row.settlements_in)
          - Number(row.paid) - Number(row.deposit_paid) - Number(row.orders) - Number(row.settlements) - Number(row.adjustments_out),
        );
        return { ...row, total_cash: totalCash, computed_balance: totalCash, difference: r2(Number(row.current_balance) - totalCash) };
      });
      return { rows };
    });
  }

  async cashBoxStatement(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const box = await c.query(`SELECT id, branch_id, code, name_ar, opening_balance::float8 AS opening_balance, current_balance::float8 AS current_balance FROM cash_boxes WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!box.rows[0]) throw new AppError('NOT_FOUND', 'الصندوق غير موجود');
      const txs = await c.query(
        `SELECT t.id, t.tx_type, t.direction, t.amount::float8 AS amount, t.balance_after::float8 AS balance_after,
                t.reference_type, t.reference_id, t.description, t.occurred_at, t.shift_id, t.created_at
           FROM cash_box_transactions t WHERE t.cash_box_id = $1 ORDER BY t.occurred_at DESC, t.created_at DESC LIMIT 500`,
        [id],
      );
      return { box: box.rows[0], transactions: txs.rows };
    });
  }

  async createCashBox(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    const code = String(input.code ?? '').trim().toUpperCase();
    const nameAr = String(input.name_ar ?? '').trim();
    if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) throw new AppError('VALIDATION_ERROR', 'رمز الصندوق غير صالح');
    if (!nameAr) throw new AppError('VALIDATION_ERROR', 'اسم الصندوق مطلوب');
    const opening = r2(Number(input.opening_balance ?? 0));
    if (opening < 0) throw new AppError('VALIDATION_ERROR', 'الرصيد الافتتاحي لا يكون سالباً');
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const dup = await c.query(`SELECT 1 FROM cash_boxes WHERE branch_id = $1 AND code = $2 AND deleted_at IS NULL`, [branchId, code]);
      if (dup.rows[0]) throw new AppError('CONFLICT', 'رمز الصندوق مستخدم في هذا الفرع');
      const r = await c.query(
        `INSERT INTO cash_boxes (tenant_id, branch_id, code, name_ar, name_en, opening_balance, current_balance, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$6,true,$7,$7) RETURNING id, code, name_ar, opening_balance::float8 AS opening_balance, current_balance::float8 AS current_balance`,
        [auth.user.tenantId, branchId, code, nameAr, input.name_en ?? null, opening, auth.user.id],
      );
      const box = r.rows[0] as { id: string };
      if (opening > 0) {
        await c.query(
          `INSERT INTO cash_box_transactions (tenant_id, branch_id, cash_box_id, tx_type, direction, amount, balance_after, description, created_by)
           VALUES ($1,$2,$3,'opening','in',$4,$4,'رصيد افتتاحي',$5)`,
          [auth.user.tenantId, branchId, box.id, opening, auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'cash_box.created', entityType: 'cash_box', entityId: box.id, after: { code, opening },
      });
      return r.rows[0];
    });
  }

  // ═══════════════════════════ الورديات ═══════════════════════════
  async listShifts(auth: AuthContext, q: { branchId?: string; status?: string } = {}) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['s.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`s.branch_id = ${add(q.branchId)}`);
      if (q.status) where.push(`s.status = ${add(q.status)}::shift_status`);
      const r = await c.query(
        `SELECT s.id, s.branch_id, br.name_ar AS branch_name, s.cash_box_id, cb.name_ar AS cash_box_name, s.user_id, u.full_name_ar AS user_name,
                s.shift_number::text AS shift_number, s.status, s.opened_at, s.opening_balance::float8 AS opening_balance,
                s.closed_at, s.closing_expected::float8 AS closing_expected, s.closing_actual::float8 AS closing_actual, s.difference::float8 AS difference, s.notes
           FROM shifts s JOIN branches br ON br.id = s.branch_id JOIN cash_boxes cb ON cb.id = s.cash_box_id LEFT JOIN users u ON u.id = s.user_id
          WHERE ${where.join(' AND ')} ORDER BY s.opened_at DESC`,
        params,
      );
      return { rows: r.rows };
    });
  }

  private async shiftSummary(c: DbClient, shiftId: string) {
    const s = await c.query(
      `SELECT s.id, s.branch_id, s.cash_box_id, cb.name_ar AS cash_box_name, s.user_id, s.shift_number::text AS shift_number, s.status,
              s.opened_at, s.opening_balance::float8 AS opening_balance, s.closed_at,
              s.closing_expected::float8 AS closing_expected, s.closing_actual::float8 AS closing_actual, s.difference::float8 AS difference, s.notes
         FROM shifts s JOIN cash_boxes cb ON cb.id = s.cash_box_id WHERE s.id = $1 AND s.deleted_at IS NULL`,
      [shiftId],
    );
    if (!s.rows[0]) throw new AppError('NOT_FOUND', 'الوردية غير موجودة');
    const t = await c.query<{ receipts: string; payments: string; deposit_receipts: string; deposit_refunds: string; orders: string; settlements: string; adj_in: string; adj_out: string }>(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE tx_type = 'receipt' AND direction = 'in'), 0)::float8::text AS receipts,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'payment' AND direction = 'out'), 0)::float8::text AS payments,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'deposit_receipt' AND direction = 'in'), 0)::float8::text AS deposit_receipts,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'deposit_refund' AND direction = 'out'), 0)::float8::text AS deposit_refunds,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'order' AND direction = 'out'), 0)::float8::text AS orders,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'settlement' AND direction = 'out'), 0)::float8::text AS settlements,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'adjustment' AND direction = 'in'), 0)::float8::text AS adj_in,
              COALESCE(SUM(amount) FILTER (WHERE tx_type = 'adjustment' AND direction = 'out'), 0)::float8::text AS adj_out
         FROM cash_box_transactions WHERE shift_id = $1`,
      [shiftId],
    );
    const row = s.rows[0] as Record<string, any>;
    const sums = t.rows[0]!;
    const receipts = r2(Number(sums.receipts));
    const payments = r2(Number(sums.payments));
    const depRec = r2(Number(sums.deposit_receipts));
    const depRef = r2(Number(sums.deposit_refunds));
    const orders = r2(Number(sums.orders));
    const settlements = r2(Number(sums.settlements));
    const adjIn = r2(Number(sums.adj_in));
    const adjOut = r2(Number(sums.adj_out));
    const expected = r2(Number(row.opening_balance) + receipts + depRec + adjIn - payments - depRef - orders - settlements - adjOut);
    return {
      ...row,
      receipts_total: receipts,
      payments_total: payments,
      deposit_receipts_total: depRec,
      deposit_refunds_total: depRef,
      orders_total: orders,
      settlements_total: settlements,
      adjustments_total: r2(adjIn - adjOut),
      expected_cash: expected,
    };
  }

  async getShift(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const summary = await this.shiftSummary(c, id);
      const closing = await c.query(`SELECT * FROM shift_closings WHERE shift_id = $1 AND deleted_at IS NULL`, [id]);
      const txs = await c.query(
        `SELECT id, tx_type, direction, amount::float8 AS amount, balance_after::float8 AS balance_after, description, reference_type, occurred_at
           FROM cash_box_transactions WHERE shift_id = $1 ORDER BY occurred_at`,
        [id],
      );
      return { ...summary, closing: closing.rows[0] ?? null, transactions: txs.rows };
    });
  }

  async openShift(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const branchId = await this.resolveBranch(auth, input.branch_id as string | undefined);
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const box = await this.defaultCashBox(c, branchId, input.cash_box_id as string | undefined);
      const open = await c.query(`SELECT id, shift_number FROM shifts WHERE cash_box_id = $1 AND status = 'open' AND deleted_at IS NULL`, [box.id]);
      if (open.rows[0]) throw new AppError('CONFLICT', 'يوجد وردية مفتوحة لهذا الصندوق', { shiftId: (open.rows[0] as { id: string }).id });
      const last = await c.query<{ n: string }>(`SELECT COALESCE(MAX(shift_number), 0) AS n FROM shifts WHERE branch_id = $1 AND cash_box_id = $2`, [branchId, box.id]);
      const shiftNumber = Number(last.rows[0]!.n) + 1;
      const boxRow = await c.query<{ current_balance: string }>(`SELECT current_balance::float8::text AS current_balance FROM cash_boxes WHERE id = $1 FOR UPDATE`, [box.id]);
      const opening = input.opening_balance !== undefined ? r2(Number(input.opening_balance)) : r2(Number(boxRow.rows[0]?.current_balance ?? 0));
      if (opening < 0) throw new AppError('VALIDATION_ERROR', 'الرصيد الافتتاحي لا يكون سالباً');
      const r = await c.query(
        `INSERT INTO shifts (tenant_id, branch_id, cash_box_id, user_id, shift_number, status, opened_at, opening_balance, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,'open',now(),$6,$7,$4,$4) RETURNING id, shift_number::text AS shift_number, status, opened_at, opening_balance::float8 AS opening_balance`,
        [auth.user.tenantId, branchId, box.id, auth.user.id, shiftNumber, opening, input.notes ?? null],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'shift.opened', entityType: 'shift', entityId: (r.rows[0] as { id: string }).id, after: { cash_box_id: box.id, shift_number: shiftNumber, opening_balance: opening },
      });
      return r.rows[0];
    });
  }

  async closeShift(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const shiftId = String(input.shift_id ?? '');
    if (!UUID_RE.test(shiftId)) throw new AppError('VALIDATION_ERROR', 'معرّف الوردية مطلوب');
    const counted = r2(Number(input.counted_cash ?? NaN));
    if (!Number.isFinite(counted) || counted < 0) throw new AppError('VALIDATION_ERROR', 'النقد المعدود (الجرد الفعلي) مطلوب');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM shifts WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [shiftId]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الوردية غير موجودة');
      const shift = cur.rows[0] as Record<string, any>;
      if (shift.status === 'closed') throw new AppError('INVALID_TRANSITION', 'الوردية مقفلة مسبقاً');
      const sum = await this.shiftSummary(c, shiftId);
      const expected = sum.expected_cash;
      const difference = r2(counted - expected);
      const now = new Date().toISOString();
      await c.query(
        `UPDATE shifts SET status = 'closed', closed_at = $2, closing_expected = $3, closing_actual = $4, difference = $5, notes = COALESCE($6, notes), updated_by = $7 WHERE id = $1`,
        [shiftId, now, expected, counted, difference, input.notes ?? null, auth.user.id],
      );
      await c.query(
        `INSERT INTO shift_closings (tenant_id, branch_id, shift_id, cash_box_id, opening_balance, receipts_total, payments_total, deposit_receipts_total,
                                     deposit_refunds_total, orders_total, settlement_amount, expected_cash, counted_cash, difference, denominations, notes, closed_by, closed_at, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$17,$17)`,
        [
          auth.user.tenantId, shift.branch_id, shiftId, shift.cash_box_id, Number(shift.opening_balance),
          sum.receipts_total, sum.payments_total, sum.deposit_receipts_total, sum.deposit_refunds_total, sum.orders_total,
          sum.settlements_total, expected, counted, difference, JSON.stringify(input.denominations ?? {}), input.notes ?? null, auth.user.id, now,
        ],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: shift.branch_id, userId: auth.user.id, ...meta }, {
        action: 'shift.closed', entityType: 'shift', entityId: shiftId,
        after: { opening_balance: Number(shift.opening_balance), expected_cash: expected, counted_cash: counted, difference },
      });
      return { ...(await this.shiftSummary(c, shiftId)), counted_cash: counted, difference, status: 'closed', closed_at: now };
    });
  }
}
