/**
 * وحدة الاستقبال والحجوزات (Frontdesk) — المرحلة 4 (4.3 شاشة الحجز):
 *  - معالج الحجز 3 خطوات: بيانات أساسية (فردي/جماعي، مؤقت/مؤكد، مصدر/غرض/مرجع خارجي،
 *    نمط إيجار يومي/شهري/سنوي، دخول/خروج، عدد ليالٍ، تمديد تلقائي، تاريخ نهاية اختياري)
 *    + جدول الوحدات (عدة وحدات، نقل نزيل بين وحدتين) + النزلاء (اختيار/إضافة سريعة/شركة متعاقدة/مرافقون/رابط تسجيل ذاتي)
 *    + الملخص المالي المباشر (إيجار، خصم، إضافات، غرامات، فرعي، ضريبة، إجمالي) + تجاوز سعر يدوي بصلاحية
 *  - تسجيل الدخول (إنشاء إقامات + إشغال الوحدات + فحص القائمة السوداء) / المغادرة (إخلاء + مهمة تنظيف)
 *  - تمديد الإقامة، نقل نزيل بين وحدتين، إلغاء، عدم حضور
 *  - ملخص الحجز، كشف الحساب، العقد، قائمة النزلاء، قائمة الوحدات، الجدول الزمني
 *  - شريط حالة التكاملات (أخضر/أحمر) أعلى شاشة الحجز
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx, type DbClient } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../core/env';
import type { AuthContext } from '../access/access.types';
import { CrmService, type GuestInput } from '../crm/crm.service';
import { normalizePhone, validateIdNumber, type IdTypeValue } from '../crm/id-validation';
import { blindIndex, encryptSecret } from '../../core/crypto';
import { loadUnitRow, transitionUnitStatus } from './unit-status';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dayMs = 86_400_000;

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export interface ReservationUnitInput {
  unit_id: string;
  check_in?: string;
  check_out?: string;
  rate?: number;
  adults?: number;
  children?: number;
  notes?: string;
  guest_id?: string;
}

export interface AddonInput {
  description: string;
  quantity?: number;
  unit_price: number;
  tax_rate?: number;
}

export interface ReservationInput {
  branch_id?: string;
  booking_type?: 'individual' | 'group';
  status?: 'tentative' | 'confirmed';
  source_id?: string | null;
  external_source_ref?: string | null;
  purpose_id?: string | null;
  rental_mode?: 'daily' | 'monthly' | 'yearly';
  check_in: string;
  check_out?: string;
  nights?: number;
  auto_extend?: boolean;
  end_date?: string | null;
  end_date_hijri?: string | null;
  guest_id?: string | null;
  new_guest?: GuestInput | null;
  company_id?: string | null;
  contract_id?: string | null;
  adults?: number;
  children?: number;
  units: ReservationUnitInput[];
  companions?: Array<{ guest_id: string; reservation_unit_id?: string | null }>;
  addons?: AddonInput[];
  penalty_total?: number;
  discount_type?: 'percent' | 'amount' | null;
  discount_value?: number | null;
  override_subtotal?: number | null;
  notes?: string | null;
}

export interface ReservationListQuery {
  branchId?: string;
  status?: string;
  bookingType?: string;
  from?: string;
  to?: string;
  guestId?: string;
  companyId?: string;
  sourceId?: string;
  search?: string;
  page?: string;
  pageSize?: string;
}

// ───────────────────────── أدوات زمنية ─────────────────────────
function riyadhDateStr(value: string | Date): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
/** يوم الأسبوع ISO: 1=الاثنين … 7=الأحد (بعد إزاحة الرياض) */
function isoWeekdayOf(dateStr: string): number {
  const d = new Date(`${dateStr}T12:00:00+03:00`);
  const wd = new Date(d.getTime() + 3 * 3_600_000).getUTCDay(); // 0=الأحد
  return wd === 0 ? 7 : wd;
}
function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00+03:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return riyadhDateStr(d);
}
function nightsBetween(checkIn: string | Date, checkOut: string | Date): number {
  const diff = (new Date(checkOut).getTime() - new Date(checkIn).getTime()) / dayMs;
  return Math.max(1, Math.round(diff));
}
function isoOrThrow(v: string, field: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new AppError('VALIDATION_ERROR', `صيغة التاريخ غير صالحة: ${field}`);
  return d;
}

@Injectable()
export class FrontdeskService {
  constructor(private readonly crm: CrmService) {}

  // ───────────────────────── قائمة الحجوزات ─────────────────────────
  async list(auth: AuthContext, q: ReservationListQuery) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const params: unknown[] = [];
      const where: string[] = ['r.deleted_at IS NULL'];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`r.branch_id = ${add(q.branchId)}`);
      if (q.status) where.push(`r.status = ${add(q.status)}::reservation_status`);
      if (q.bookingType) where.push(`r.booking_type = ${add(q.bookingType)}`);
      if (q.guestId && UUID_RE.test(q.guestId)) where.push(`r.guest_id = ${add(q.guestId)}`);
      if (q.companyId && UUID_RE.test(q.companyId)) where.push(`r.company_id = ${add(q.companyId)}`);
      if (q.sourceId && UUID_RE.test(q.sourceId)) where.push(`r.source_id = ${add(q.sourceId)}`);
      if (q.from) where.push(`r.check_in >= ${add(q.from)}::timestamptz`);
      if (q.to) where.push(`r.check_out <= ${add(q.to)}::timestamptz`);
      if (q.search?.trim()) {
        const p = `%${q.search.trim()}%`;
        where.push(`(r.reservation_number::text LIKE ${add(p)} OR r.external_source_ref ILIKE ${add(p)} OR g.first_name_ar ILIKE ${add(p)} OR g.family_name_ar ILIKE ${add(p)} OR g.phone ILIKE ${add(p)})`);
      }
      const whereSql = where.join(' AND ');
      const total = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM reservations r LEFT JOIN guests g ON g.id = r.guest_id WHERE ${whereSql}`, params,
      );
      const rows = await c.query(
        `SELECT r.id, r.branch_id, br.name_ar AS branch_name, r.reservation_number::text AS reservation_number,
                r.booking_type, r.status, r.source_id, ls.name_ar AS source_name, r.external_source_ref,
                r.purpose_id, lp.name_ar AS purpose_name, r.rental_mode,
                r.check_in, r.check_out, r.nights, r.adults, r.children, r.auto_extend, r.end_date::text AS end_date,
                r.guest_id, g.first_name_ar, g.father_name_ar, g.grandfather_name_ar, g.family_name_ar,
                NULLIF(trim(coalesce(g.first_name_ar,'') || ' ' || coalesce(g.father_name_ar,'') || ' ' ||
                            coalesce(g.grandfather_name_ar,'') || ' ' || coalesce(g.family_name_ar,'')), '') AS guest_name,
                g.phone AS guest_phone, r.company_id, co.name_ar AS company_name,
                r.room_total::float8 AS room_total, r.services_total::float8 AS services_total,
                r.discount_amount::float8 AS discount_amount, r.penalty_total::float8 AS penalty_total,
                r.subtotal::float8 AS subtotal, r.tax_amount::float8 AS tax_amount,
                r.total_amount::float8 AS total_amount, r.paid_amount::float8 AS paid_amount, r.balance::float8 AS balance,
                (SELECT count(*)::int FROM reservation_units ru WHERE ru.reservation_id = r.id AND ru.deleted_at IS NULL) AS units_count,
                (SELECT string_agg(u.code, ', ' ORDER BY u.code) FROM reservation_units ru JOIN units u ON u.id = ru.unit_id
                  WHERE ru.reservation_id = r.id AND ru.deleted_at IS NULL) AS units_summary,
                EXISTS (SELECT 1 FROM blacklist b WHERE b.is_active AND b.deleted_at IS NULL AND
                        (b.guest_id = r.guest_id OR b.phone = g.phone)) AS guest_blacklisted
           FROM reservations r
           JOIN branches br ON br.id = r.branch_id
           LEFT JOIN guests g ON g.id = r.guest_id
           LEFT JOIN companies co ON co.id = r.company_id
           LEFT JOIN lookup_sources ls ON ls.id = r.source_id
           LEFT JOIN lookup_purposes lp ON lp.id = r.purpose_id
          WHERE ${whereSql}
          ORDER BY r.check_in DESC, r.reservation_number DESC
          LIMIT ${add(pageSize)} OFFSET ${add((page - 1) * pageSize)}`,
        params,
      );
      return { total: Number(total.rows[0]!.n), page, pageSize, rows: rows.rows };
    });
  }

  /** تصدير الحجوزات CSV — نفس فلاتر القائمة، بلا ترقيم صفحات، مع حماية CSV Injection */
  async exportCsv(auth: AuthContext, q: ReservationListQuery, limit = 10_000): Promise<string> {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const params: unknown[] = [];
      const where: string[] = ['r.deleted_at IS NULL'];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`r.branch_id = ${add(q.branchId)}`);
      if (q.status) where.push(`r.status = ${add(q.status)}::reservation_status`);
      if (q.bookingType) where.push(`r.booking_type = ${add(q.bookingType)}`);
      if (q.from) where.push(`r.check_in >= ${add(q.from)}::timestamptz`);
      if (q.to) where.push(`r.check_out <= ${add(q.to)}::timestamptz`);
      if (q.search?.trim()) {
        const p = `%${q.search.trim()}%`;
        where.push(`(r.reservation_number::text LIKE ${add(p)} OR g.first_name_ar ILIKE ${add(p)} OR g.family_name_ar ILIKE ${add(p)} OR g.phone ILIKE ${add(p)})`);
      }
      const r = await c.query(
        `SELECT r.reservation_number::text AS reservation_number, br.name_ar AS branch_name, r.status,
                (g.first_name_ar || ' ' || g.family_name_ar) AS guest_name, g.phone AS guest_phone,
                r.check_in, r.check_out, r.nights, r.total_amount::float8 AS total_amount, r.paid_amount::float8 AS paid_amount,
                r.balance::float8 AS balance, r.created_at
           FROM reservations r
           JOIN branches br ON br.id = r.branch_id
           LEFT JOIN guests g ON g.id = r.guest_id
          WHERE ${where.join(' AND ')}
          ORDER BY r.check_in DESC, r.reservation_number DESC
          LIMIT $${params.length + 1}`,
        [...params, limit],
      );
      const esc = (v: unknown): string => {
        let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const cols = ['reservation_number', 'branch_name', 'status', 'guest_name', 'guest_phone', 'check_in', 'check_out', 'nights', 'total_amount', 'paid_amount', 'balance', 'created_at'];
      const lines = [cols.join(',')];
      for (const row of r.rows as Record<string, unknown>[]) lines.push(cols.map((col) => esc(row[col])).join(','));
      return `\ufeff${lines.join('\r\n')}`;
    });
  }

  // ─────────────── محرك التسعير الداخلي (سعر الليلة + إجمالي البند) ───────────────
  private async resolveVatRate(c: DbClient, branchId: string): Promise<number> {
    const t = await c.query<{ vat_rate: string }>(
      `SELECT vat_rate FROM tax_profiles WHERE branch_id = $1 AND deleted_at IS NULL AND is_active ORDER BY is_default DESC, created_at LIMIT 1`,
      [branchId],
    );
    return t.rows[0] ? Number(t.rows[0].vat_rate) : 15;
  }

  private async resolveUnitLine(
    c: DbClient,
    opts: { branchId: string; unitId: string; rentalMode: string; checkIn: Date; checkOut: Date; nights: number; contractId?: string | null },
  ): Promise<{ unitCode: string; unitTypeId: string; unitTypeCode: string; rate: number; total: number; source: string; contractSpecialRate: boolean }> {
    const u = await c.query<{ code: string; unit_type_id: string; tcode: string; bd: string; bm: string | null; by: string | null }>(
      `SELECT u.code, u.unit_type_id, ut.code AS tcode,
              ut.base_price_daily::float8::text AS bd, ut.base_price_monthly::float8::text AS bm, ut.base_price_yearly::float8::text AS by
         FROM units u JOIN unit_types ut ON ut.id = u.unit_type_id
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [opts.unitId],
    );
    if (!u.rows[0]) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
    const unit = u.rows[0];
    const baseDaily = Number(unit.bd ?? 0);
    const baseMonthly = unit.bm !== null ? Number(unit.bm) : null;
    const baseYearly = unit.by !== null ? Number(unit.by) : null;

    // سعر خاص من عقد الشركة (special_rates مفاتيحها رموز أنواع الوحدات)
    let contractSpecial: number | null = null;
    if (opts.contractId) {
      const ct = await c.query<{ special_rates: Record<string, number> | null }>(
        `SELECT special_rates FROM company_contracts WHERE id = $1 AND deleted_at IS NULL AND status = 'active'`,
        [opts.contractId],
      );
      const sr = ct.rows[0]?.special_rates ?? null;
      if (sr && typeof sr[unit.tcode] === 'number') contractSpecial = Number(sr[unit.tcode]);
    }

    const plan = await c.query<{ base_price: string; monthly_price: string | null; yearly_price: string | null; weekend_price: string | null; weekend_days: number[] | null }>(
      `SELECT base_price::float8::text AS base_price, monthly_price::float8::text AS monthly_price, yearly_price::float8::text AS yearly_price,
              weekend_price::float8::text AS weekend_price, weekend_days
         FROM rate_plans
        WHERE unit_type_id = $1 AND branch_id = $2 AND rental_mode = $3::rental_mode AND deleted_at IS NULL AND is_active
          AND (valid_from IS NULL OR valid_from <= $4::date) AND (valid_to IS NULL OR valid_to >= $5::date)
        ORDER BY created_at LIMIT 1`,
      [unit.unit_type_id, opts.branchId, opts.rentalMode, riyadhDateStr(opts.checkIn), riyadhDateStr(opts.checkOut)],
    );
    const rp = plan.rows[0];
    let total: number;
    let source: string;
    let contractSpecialRate = false;

    if (opts.rentalMode === 'monthly') {
      const monthly = rp?.monthly_price !== null && rp?.monthly_price !== undefined ? Number(rp.monthly_price) : (baseMonthly ?? baseDaily * 30);
      if (contractSpecial !== null) {
        contractSpecialRate = true;
        total = contractSpecial;
        source = 'contract_special_rate';
      } else {
        total = monthly;
        source = 'monthly_price';
      }
      total = r2((total * Math.max(1, opts.nights)) / 30);
    } else if (opts.rentalMode === 'yearly') {
      const yearly = rp?.yearly_price !== null && rp?.yearly_price !== undefined ? Number(rp.yearly_price) : (baseYearly ?? baseDaily * 365);
      if (contractSpecial !== null) {
        contractSpecialRate = true;
        total = contractSpecial;
        source = 'contract_special_rate';
      } else {
        total = yearly;
        source = 'yearly_price';
      }
      total = r2((total * Math.max(1, opts.nights)) / 365);
    } else {
      const weekendPrice = rp?.weekend_price !== null && rp?.weekend_price !== undefined ? Number(rp.weekend_price) : null;
      const weekendDays = rp?.weekend_days ?? [4, 5];
      const weekdayPrice = contractSpecial !== null ? contractSpecial : (rp ? Number(rp.base_price) : baseDaily);
      if (contractSpecial !== null) {
        contractSpecialRate = true;
        source = 'contract_special_rate';
      } else {
        source = rp ? 'rate_plan' : 'unit_type_base';
      }
      let sum = 0;
      const startDate = riyadhDateStr(opts.checkIn);
      for (let i = 0; i < opts.nights; i++) {
        const wd = isoWeekdayOf(addDays(startDate, i));
        sum += weekendPrice !== null && weekendDays.includes(wd) ? weekendPrice : weekdayPrice;
      }
      total = r2(sum);
    }
    return {
      unitCode: unit.code,
      unitTypeId: unit.unit_type_id,
      unitTypeCode: unit.tcode,
      rate: opts.nights > 0 ? r2(total / opts.nights) : 0,
      total,
      source,
      contractSpecialRate,
    };
  }

  // ─────────────── حساب الملخص المالي والتحقق من حدود الخصم ───────────────
  private checkDiscountCap(auth: AuthContext, base: number, discount: number): void {
    if (discount <= 0 || base <= 0) return;
    const pct = (discount / base) * 100;
    const pctExceeded = auth.maxDiscountPercent < 100 && pct > auth.maxDiscountPercent + 1e-6;
    const amtExceeded = auth.maxDiscountAmount > 0 && discount > auth.maxDiscountAmount + 1e-6;
    if (pctExceeded || amtExceeded) {
      throw new AppError('MANUAL_FORBIDDEN', `الخصم يتجاوز الحد المسموح لدورك (${auth.maxDiscountPercent}% / ${auth.maxDiscountAmount} ريال)`, {
        maxDiscountPercent: auth.maxDiscountPercent,
        maxDiscountAmount: auth.maxDiscountAmount,
        requestedPercent: Math.round(pct * 100) / 100,
        requestedAmount: discount,
      });
    }
  }

  private async buildFinancials(
    c: DbClient,
    auth: AuthContext,
    input: {
      branchId: string;
      vatRate: number;
      rentalMode: string;
      checkIn: Date;
      checkOut: Date;
      nights: number;
      contractId?: string | null;
      units: ReservationUnitInput[];
      addons?: AddonInput[];
      penalty_total?: number;
      discount_type?: 'percent' | 'amount' | null;
      discount_value?: number | null;
      override_subtotal?: number | null;
    },
  ) {
    const lines: Array<{
      unitId: string; unitCode: string; rate: number; nights: number; checkIn: Date; checkOut: Date;
      lineTotal: number; source: string; explicitRate: boolean; adults: number; children: number; notes?: string | null; guest_id?: string | null;
    }> = [];
    let roomTotal = 0;
    let autoDiscountBase = 0;
    let autoDiscountAmount = 0;

    // خصم العقد التلقائي (إن وُجد عقد نشط بلا خصم يدوي)
    let contract: { discount_type: string | null; discount_value: number | null } | null = null;
    if (input.contractId) {
      const ct = await c.query<{ discount_type: string | null; discount_value: string | null }>(
        `SELECT discount_type, discount_value::float8::text AS discount_value FROM company_contracts
          WHERE id = $1 AND deleted_at IS NULL AND status = 'active' AND start_date <= $2::date AND end_date >= $3::date`,
        [input.contractId, riyadhDateStr(input.checkIn), riyadhDateStr(input.checkOut)],
      );
      if (ct.rows[0]) contract = { discount_type: ct.rows[0].discount_type, discount_value: ct.rows[0].discount_value !== null ? Number(ct.rows[0].discount_value) : null };
    }

    for (const u of input.units) {
      const unitCheckIn = u.check_in ? isoOrThrow(u.check_in, 'units.check_in') : input.checkIn;
      const unitCheckOut = u.check_out ? isoOrThrow(u.check_out, 'units.check_out') : input.checkOut;
      if (unitCheckOut <= unitCheckIn) throw new AppError('VALIDATION_ERROR', 'تاريخ خروج الوحدة يجب أن يكون بعد تاريخ الدخول');
      const unitNights = nightsBetween(unitCheckIn, unitCheckOut);
      const resolved = await this.resolveUnitLine(c, {
        branchId: input.branchId, unitId: u.unit_id, rentalMode: input.rentalMode,
        checkIn: unitCheckIn, checkOut: unitCheckOut, nights: unitNights, contractId: input.contractId ?? null,
      });
      let rate = resolved.rate;
      let lineTotal = resolved.total;
      let source = resolved.source;
      let explicitRate = false;
      if (u.rate !== undefined && u.rate !== null) {
        explicitRate = true;
        rate = r2(Number(u.rate));
        lineTotal = r2(rate * unitNights);
        source = 'manual';
        // تجاوز السعر اليدوي: يُطبَّق عليه سقف الخصم أيضاً
        const implied = resolved.total - lineTotal;
        if (implied > 0) {
          this.checkDiscountCap(auth, resolved.total, implied);
        }
      }
      roomTotal = r2(roomTotal + lineTotal);
      lines.push({
        unitId: u.unit_id, unitCode: resolved.unitCode, rate, nights: unitNights, checkIn: unitCheckIn, checkOut: unitCheckOut,
        lineTotal, source, explicitRate, adults: u.adults ?? 1, children: u.children ?? 0, notes: u.notes ?? null, guest_id: u.guest_id ?? null,
      });
    }

    const servicesTotal = r2((input.addons ?? []).reduce((s, a) => s + r2(Number(a.unit_price) * Number(a.quantity ?? 1)), 0));
    const penaltyTotal = r2(Math.max(0, Number(input.penalty_total ?? 0)));
    const baseSubtotal = r2(roomTotal + servicesTotal + penaltyTotal);

    // حساب الخصم
    let discountAmount = 0;
    let discountType: 'percent' | 'amount' | null = null;
    let discountValue: number | null = null;
    let manualDiscount = false;

    if (input.override_subtotal !== undefined && input.override_subtotal !== null) {
      // تجاوز يدوي للإجمالي قبل الضريبة
      const target = r2(Number(input.override_subtotal));
      if (target < 0) throw new AppError('VALIDATION_ERROR', 'الإجمالي اليدوي لا يكون سالباً');
      const disc = r2(baseSubtotal - target);
      if (disc > 0) this.checkDiscountCap(auth, baseSubtotal, disc);
      discountAmount = disc;
      discountType = 'amount';
      discountValue = disc;
      manualDiscount = true;
    } else if (input.discount_type && input.discount_value !== undefined && input.discount_value !== null) {
      const dv = Number(input.discount_value);
      if (dv < 0) throw new AppError('VALIDATION_ERROR', 'قيمة الخصم لا تكون سالبة');
      if (input.discount_type === 'percent' && dv > 100) throw new AppError('VALIDATION_ERROR', 'نسبة الخصم لا تتجاوز 100%');
      discountAmount = input.discount_type === 'percent' ? r2((baseSubtotal * dv) / 100) : r2(dv);
      if (discountAmount > baseSubtotal) discountAmount = baseSubtotal;
      this.checkDiscountCap(auth, baseSubtotal, discountAmount);
      discountType = input.discount_type;
      discountValue = dv;
      manualDiscount = true;
    } else if (contract && contract.discount_type && contract.discount_value !== null) {
      discountAmount = contract.discount_type === 'percent' ? r2((roomTotal * contract.discount_value) / 100) : r2(contract.discount_value);
      if (discountAmount > baseSubtotal) discountAmount = baseSubtotal;
      discountType = contract.discount_type as 'percent' | 'amount';
      discountValue = contract.discount_value;
      autoDiscountAmount = discountAmount;
      autoDiscountBase = roomTotal;
    }

    const subtotal = r2(baseSubtotal - discountAmount);
    const items: Array<{
      itemType: 'room_charge' | 'service' | 'discount' | 'penalty';
      description: string;
      quantity: number;
      unitPrice: number;
      discountAmount: number;
      taxRate: number;
      taxAmount: number;
      lineTotal: number;
      serviceDate: string;
    }> = [];
    const vat = input.vatRate;
    for (const l of lines) {
      items.push({
        itemType: 'room_charge',
        description: `إيجار الوحدة ${l.unitCode} — ${l.nights} ليلة`,
        quantity: l.nights,
        unitPrice: l.rate,
        discountAmount: 0,
        taxRate: vat,
        taxAmount: r2((l.lineTotal * vat) / 100),
        lineTotal: l.lineTotal,
        serviceDate: riyadhDateStr(l.checkIn),
      });
    }
    for (const a of input.addons ?? []) {
      const qty = Number(a.quantity ?? 1);
      const lineTotal = r2(Number(a.unit_price) * qty);
      const tRate = a.tax_rate ?? vat;
      items.push({
        itemType: 'service',
        description: a.description,
        quantity: qty,
        unitPrice: r2(Number(a.unit_price)),
        discountAmount: 0,
        taxRate: tRate,
        taxAmount: r2((lineTotal * tRate) / 100),
        lineTotal,
        serviceDate: riyadhDateStr(input.checkIn),
      });
    }
    if (penaltyTotal > 0) {
      items.push({
        itemType: 'penalty',
        description: 'غرامات ورسوم إضافية',
        quantity: 1,
        unitPrice: penaltyTotal,
        discountAmount: 0,
        taxRate: vat,
        taxAmount: r2((penaltyTotal * vat) / 100),
        lineTotal: penaltyTotal,
        serviceDate: riyadhDateStr(input.checkIn),
      });
    }
    if (discountAmount > 0) {
      items.push({
        itemType: 'discount',
        description: discountType === 'percent' ? `خصم ${discountValue}%` : 'خصم مبلغ مقطوع',
        quantity: 1,
        unitPrice: discountAmount,
        discountAmount,
        taxRate: vat,
        taxAmount: -r2((discountAmount * vat) / 100),
        lineTotal: -discountAmount,
        serviceDate: riyadhDateStr(input.checkIn),
      });
    }
    const taxAmount = r2(items.reduce((s, it) => s + it.taxAmount, 0));
    const totalAmount = r2(subtotal + taxAmount);
    return {
      lines,
      roomTotal,
      servicesTotal,
      penaltyTotal,
      discountType,
      discountValue,
      discountAmount,
      subtotal,
      taxAmount,
      totalAmount,
      items,
      manualDiscount,
      manualOverride: lines.some((l) => l.explicitRate) || (input.override_subtotal !== undefined && input.override_subtotal !== null),
      contractDiscount: autoDiscountAmount > 0,
      baseSubtotal,
      autoDiscountBase,
    };
  }

  // ─────────────── كتابة/إعادة كتابة بنود كشف الحساب ───────────────
  private async syncFolio(
    c: DbClient,
    auth: AuthContext,
    reservation: { id: string; branch_id: string; reservation_number: string; guest_id: string | null; company_id: string | null },
    fin: Awaited<ReturnType<FrontdeskService['buildFinancials']>>,
    paidAmount: number,
  ) {
    let folio = await c.query<{ id: string; folio_number: string }>(
      `SELECT id, folio_number::text AS folio_number FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`,
      [reservation.id],
    );
    let folioId: string;
    if (!folio.rows[0]) {
      const num = await c.query<{ n: string }>(`SELECT next_document_number($1, 'folio') AS n`, [reservation.branch_id]);
      const ins = await c.query<{ id: string }>(
        `INSERT INTO folios (tenant_id, branch_id, folio_number, reservation_id, guest_id, company_id, status, currency, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,'open','SAR',$7,$7) RETURNING id`,
        [auth.user.tenantId, reservation.branch_id, num.rows[0]!.n, reservation.id, reservation.guest_id, reservation.company_id, auth.user.id],
      );
      folioId = ins.rows[0]!.id;
    } else {
      folioId = folio.rows[0].id;
    }
    // إلغاء بنود الإيجار/الخدمات/الغرامات/الخصم السابقة (is_voided) وإدراج البنود الجديدة
    await c.query(
      `UPDATE folio_items SET is_voided = true, voided_by = $2, voided_at = now(), updated_by = $2
        WHERE folio_id = $1 AND deleted_at IS NULL AND NOT is_voided AND item_type IN ('room_charge','service','penalty','discount')
          AND source_table = 'reservation'`,
      [folioId, auth.user.id],
    );
    for (const it of fin.items) {
      await c.query(
        `INSERT INTO folio_items (tenant_id, branch_id, folio_id, item_type, description, quantity, unit_price, discount_amount,
                                  tax_rate, tax_amount, line_total, source_table, source_id, service_date, posted_by, created_by, updated_by)
         VALUES ($1,$2,$3,$4::folio_item_type,$5,$6,$7,$8,$9,$10,$11,'reservation',$12,$13::date,$14,$14,$14)`,
        [
          auth.user.tenantId, reservation.branch_id, folioId, it.itemType, it.description, it.quantity, it.unitPrice,
          it.discountAmount, it.taxRate, it.taxAmount, it.lineTotal, reservation.id, it.serviceDate, auth.user.id,
        ],
      );
    }
    await c.query(`UPDATE folios SET total_charges = $2, total_discounts = $3, total_payments = $4, balance = $5, updated_by = $6 WHERE id = $1`, [
      folioId, fin.totalAmount, fin.discountAmount, paidAmount, r2(fin.totalAmount - paidAmount), auth.user.id,
    ]);
    return folioId;
  }

  /** إعادة احتساب إجماليات كشف الحساب من بنوده الفعّالة */
  private async recalcFolio(c: DbClient, folioId: string, userId: string | null, discounts?: number) {
    const r = await c.query<{ charges: string }>(
      `SELECT COALESCE(SUM(line_total + tax_amount), 0)::float8::text AS charges FROM folio_items WHERE folio_id = $1 AND deleted_at IS NULL AND NOT is_voided`,
      [folioId],
    );
    const charges = r2(Number(r.rows[0]?.charges ?? 0));
    if (discounts !== undefined) {
      await c.query(`UPDATE folios SET total_charges = $2, total_discounts = $3, balance = $2 - total_payments, updated_by = $4 WHERE id = $1`, [
        folioId, charges, discounts, userId,
      ]);
    } else {
      await c.query(`UPDATE folios SET total_charges = $2, balance = $2 - total_payments, updated_by = $3 WHERE id = $1`, [folioId, charges, userId]);
    }
    return charges;
  }

  /** إعادة احتساب إجماليات الحجز من بنود كشف الحساب الفعّالة (بعد التمديد) */
  private async recalcReservationFromFolio(c: DbClient, reservationId: string, userId: string | null) {
    const r = await c.query<{ subtotal: string; tax: string; disc: string }>(
      `SELECT COALESCE(SUM(fi.line_total), 0)::float8::text AS subtotal,
              COALESCE(SUM(fi.tax_amount), 0)::float8::text AS tax,
              COALESCE(SUM(fi.discount_amount), 0)::float8::text AS disc
         FROM folios f JOIN folio_items fi ON fi.folio_id = f.id AND fi.deleted_at IS NULL AND NOT fi.is_voided
        WHERE f.reservation_id = $1 AND f.deleted_at IS NULL`,
      [reservationId],
    );
    const subtotal = r2(Number(r.rows[0]?.subtotal ?? 0));
    const tax = r2(Number(r.rows[0]?.tax ?? 0));
    const disc = r2(Number(r.rows[0]?.disc ?? 0));
    const total = r2(subtotal + tax);
    await c.query(
      `UPDATE reservations SET subtotal = $2, tax_amount = $3, total_amount = $4, discount_amount = $5, balance = $4 - paid_amount, updated_by = $6 WHERE id = $1`,
      [reservationId, subtotal, tax, total, disc, userId],
    );
    return { subtotal, tax, total, disc };
  }

  // ───────────────────────── إنشاء حجز ─────────────────────────
  async create(auth: AuthContext, input: ReservationInput, meta: Meta) {
    if (!input.units || input.units.length === 0) throw new AppError('VALIDATION_ERROR', 'يجب اختيار وحدة واحدة على الأقل');
    if (input.units.length > 50) throw new AppError('VALIDATION_ERROR', 'عدد الوحدات في الحجز الواحد يتجاوز 50');
    const branchId = input.branch_id ?? auth.branchId ?? auth.allowedBranchIds[0];
    if (!branchId) throw new AppError('BRANCH_FORBIDDEN', 'لا يوجد فرع متاح');
    if (!auth.allowedBranchIds.includes(branchId)) throw new AppError('BRANCH_FORBIDDEN', 'الفرع غير مصرّح للمستخدم');

    const checkIn = isoOrThrow(input.check_in, 'check_in');
    let checkOut: Date;
    if (input.check_out) checkOut = isoOrThrow(input.check_out, 'check_out');
    else if (input.nights && input.nights > 0) checkOut = new Date(checkIn.getTime() + input.nights * dayMs);
    else throw new AppError('VALIDATION_ERROR', 'تاريخ الخروج أو عدد الليالي مطلوب');
    if (checkOut <= checkIn) throw new AppError('VALIDATION_ERROR', 'تاريخ الخروج يجب أن يكون بعد تاريخ الدخول');
    const nights = input.nights && input.nights > 0 ? input.nights : nightsBetween(checkIn, checkOut);
    const bookingType = input.booking_type ?? 'individual';
    if (!['individual', 'group'].includes(bookingType)) throw new AppError('VALIDATION_ERROR', 'نوع الحجز غير صالح');
    const status = input.status ?? 'tentative';
    if (!['tentative', 'confirmed'].includes(status)) throw new AppError('VALIDATION_ERROR', 'حالة الحجز عند الإنشاء يجب أن تكون مؤقتة أو مؤكدة');
    const rentalMode = input.rental_mode ?? 'daily';
    if (!['daily', 'monthly', 'yearly'].includes(rentalMode)) throw new AppError('VALIDATION_ERROR', 'نمط الإيجار غير صالح');
    const unitIds = input.units.map((u) => u.unit_id);
    if (new Set(unitIds).size !== unitIds.length) throw new AppError('VALIDATION_ERROR', 'لا يمكن تكرار نفس الوحدة في حجز واحد');

    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      // 1) العميل: اختيار قائم أو إضافة سريعة
      let guestId = input.guest_id ?? null;
      if (!guestId && input.new_guest) {
        const created = (await this.crm.createGuestInTx(c, auth, input.new_guest, meta)) as { id?: string };
        guestId = created.id ?? null;
        if (!guestId) throw new AppError('INTERNAL_ERROR', 'تعذر إنشاء العميل');
      }
      if (guestId) {
        const g = await c.query(`SELECT id FROM guests WHERE id = $1 AND deleted_at IS NULL`, [guestId]);
        if (!g.rows[0]) throw new AppError('NOT_FOUND', 'العميل غير موجود');
      }
      // 2) التحقق من الوحدات وتوفرها
      for (const u of input.units) {
        const unit = await loadUnitRow(c, u.unit_id);
        if (!unit) throw new AppError('NOT_FOUND', 'إحدى الوحدات غير موجودة');
        if (unit.branch_id !== branchId) throw new AppError('BRANCH_FORBIDDEN', 'الوحدة لا تنتمي لفرع الحجز');
        const uIn = u.check_in ? isoOrThrow(u.check_in, 'units.check_in') : checkIn;
        const uOut = u.check_out ? isoOrThrow(u.check_out, 'units.check_out') : checkOut;
        const overlap = await c.query(
          `SELECT 1 FROM reservation_units ru JOIN reservations r ON r.id = ru.reservation_id
            WHERE ru.unit_id = $1 AND ru.deleted_at IS NULL AND r.deleted_at IS NULL
              AND ru.status NOT IN ('cancelled','no_show')
              AND tstzrange(ru.check_in, ru.check_out, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)') LIMIT 1`,
          [u.unit_id, uIn, uOut],
        );
        if (overlap.rows[0]) throw new AppError('CONFLICT', `الوحدة ${unit.code} محجوزة في الفترة المختارة`, { constraint: 'ex_reservation_units_no_overlap', unitId: u.unit_id });
        if (unit.status === 'out_of_order' || unit.status === 'maintenance') {
          throw new AppError('INVALID_TRANSITION', `الوحدة ${unit.code} غير متاحة حالياً (${unit.status === 'out_of_order' ? 'خارج الخدمة' : 'تحت الصيانة'})`);
        }
      }
      // 3) الحساب المالي
      const vatRate = await this.resolveVatRate(c, branchId);
      const fin = await this.buildFinancials(c, auth, {
        branchId, vatRate, rentalMode, checkIn, checkOut, nights,
        contractId: input.contract_id ?? null, units: input.units, addons: input.addons,
        penalty_total: input.penalty_total, discount_type: input.discount_type, discount_value: input.discount_value,
        override_subtotal: input.override_subtotal,
      });
      // 4) إدراج رأس الحجز
      const num = await c.query<{ n: string }>(`SELECT next_document_number($1, 'reservation') AS n`, [branchId]);
      const res = await c.query<{ id: string; reservation_number: string }>(
        `INSERT INTO reservations (tenant_id, branch_id, reservation_number, booking_type, status, source_id, external_source_ref,
                                   purpose_id, rental_mode, check_in, check_out, nights, adults, children, auto_extend, end_date, end_date_hijri,
                                   guest_id, company_id, contract_id, currency, room_total, services_total, discount_type, discount_value,
                                   discount_amount, penalty_total, subtotal, tax_amount, total_amount, paid_amount, balance,
                                   discount_approved_by, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5::reservation_status,$6,$7,$8,$9::rental_mode,$10,$11,$12,$13,$14,$15,$16::date,$17,
                 $18,$19,$20,'SAR',$21,$22,$23::discount_type,$24,$25,$26,$27,$28,$29,0,$29,$30,$31,$32,$32)
         RETURNING id, reservation_number::text AS reservation_number`,
        [
          auth.user.tenantId, branchId, num.rows[0]!.n, bookingType, status, input.source_id ?? null, input.external_source_ref ?? null,
          input.purpose_id ?? null, rentalMode, checkIn.toISOString(), checkOut.toISOString(), nights,
          input.adults ?? 1, input.children ?? 0, input.auto_extend ?? false, input.end_date ?? null, input.end_date_hijri ?? null,
          guestId, input.company_id ?? null, input.contract_id ?? null,
          fin.roomTotal, fin.servicesTotal, fin.discountType, fin.discountValue, fin.discountAmount, fin.penaltyTotal,
          fin.subtotal, fin.taxAmount, fin.totalAmount,
          fin.manualDiscount || fin.manualOverride ? auth.user.id : null, input.notes ?? null, auth.user.id,
        ],
      );
      const reservationId = res.rows[0]!.id;

      // 5) وحدات الحجز
      const unitLineByUnit = new Map(fin.lines.map((l) => [l.unitId, l]));
      const ruIds: Record<string, string> = {};
      for (const u of input.units) {
        const l = unitLineByUnit.get(u.unit_id)!;
        try {
          const ru = await c.query<{ id: string }>(
            `INSERT INTO reservation_units (tenant_id, branch_id, reservation_id, unit_id, guest_id, status, rental_mode,
                                            check_in, check_out, nights, rate, adults, children, notes, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,'reserved',$6::rental_mode,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
            [
              auth.user.tenantId, branchId, reservationId, u.unit_id, u.guest_id ?? guestId, rentalMode,
              l.checkIn.toISOString(), l.checkOut.toISOString(), l.nights, l.rate, l.adults, l.children, l.notes ?? null, auth.user.id,
            ],
          );
          ruIds[u.unit_id] = ru.rows[0]!.id;
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === '23P01') throw new AppError('CONFLICT', 'تعارض في حجز الوحدة (حجز مزدوج)', { constraint: 'ex_reservation_units_no_overlap', unitId: u.unit_id });
          throw e;
        }
      }

      // 6) النزلاء: المضيف + المرافقون
      if (guestId) {
        await c.query(
          `INSERT INTO reservation_guests (tenant_id, branch_id, reservation_id, guest_id, guest_role, is_primary, created_by, updated_by)
           VALUES ($1,$2,$3,$4,'primary',true,$5,$5)`,
          [auth.user.tenantId, branchId, reservationId, guestId, auth.user.id],
        );
      }
      for (const comp of input.companions ?? []) {
        if (comp.guest_id === guestId) continue;
        const g = await c.query(`SELECT id FROM guests WHERE id = $1 AND deleted_at IS NULL`, [comp.guest_id]);
        if (!g.rows[0]) throw new AppError('NOT_FOUND', 'أحد المرافقين غير موجود');
        await c.query(
          `INSERT INTO reservation_guests (tenant_id, branch_id, reservation_id, reservation_unit_id, guest_id, guest_role, is_primary, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,'companion',false,$6,$6)
           ON CONFLICT (reservation_id, guest_id) WHERE deleted_at IS NULL DO NOTHING`,
          [auth.user.tenantId, branchId, reservationId, comp.reservation_unit_id ?? null, comp.guest_id, auth.user.id],
        );
      }

      // 7) كشف الحساب
      await this.syncFolio(c, auth, {
        id: reservationId, branch_id: branchId, reservation_number: res.rows[0]!.reservation_number, guest_id: guestId, company_id: input.company_id ?? null,
      }, fin, 0);

      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'reservation.created', entityType: 'reservation', entityId: reservationId,
        after: { reservation_number: res.rows[0]!.reservation_number, status, total: fin.totalAmount, units: unitIds },
      });
      return this.getReservationInTx(c, auth, reservationId, meta);
    });
  }

  // ─────────────── تفاصيل الحجز (الملخص الشامل) ───────────────
  private async getReservationInTx(c: DbClient, auth: AuthContext, id: string, _meta: Meta): Promise<Record<string, any>> {
    if (!UUID_RE.test(id)) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
    const r = await c.query(
      `SELECT r.id, r.tenant_id, r.branch_id, br.name_ar AS branch_name, r.reservation_number::text AS reservation_number,
              r.booking_type, r.status, r.source_id, ls.name_ar AS source_name, r.external_source_ref,
              r.purpose_id, lp.name_ar AS purpose_name, r.rental_mode, r.check_in, r.check_out, r.nights,
              r.adults, r.children, r.auto_extend, r.end_date::text AS end_date, r.end_date_hijri,
              r.guest_id, r.company_id, co.name_ar AS company_name, r.contract_id, ct.contract_number,
              r.currency, r.room_total::float8 AS room_total, r.services_total::float8 AS services_total,
              r.discount_type, r.discount_value::float8 AS discount_value, r.discount_amount::float8 AS discount_amount,
              r.penalty_total::float8 AS penalty_total, r.subtotal::float8 AS subtotal, r.tax_amount::float8 AS tax_amount,
              r.total_amount::float8 AS total_amount, r.paid_amount::float8 AS paid_amount, r.balance::float8 AS balance,
              r.discount_approved_by, r.notes, r.cancellation_reason, r.cancelled_at, r.cancelled_by,
              r.checked_in_at, r.checked_out_at, r.created_by, r.created_at, r.updated_at,
              g.first_name_ar, g.father_name_ar, g.grandfather_name_ar, g.family_name_ar,
              NULLIF(trim(coalesce(g.first_name_ar,'') || ' ' || coalesce(g.father_name_ar,'') || ' ' ||
                          coalesce(g.grandfather_name_ar,'') || ' ' || coalesce(g.family_name_ar,'')), '') AS guest_name,
              g.phone AS guest_phone, g.email AS guest_email, g.guest_type, g.nationality,
              (SELECT gi.id_number_last4 FROM guest_identities gi WHERE gi.guest_id = g.id AND gi.deleted_at IS NULL AND gi.is_primary LIMIT 1) AS guest_id_last4
         FROM reservations r
         JOIN branches br ON br.id = r.branch_id
         LEFT JOIN guests g ON g.id = r.guest_id
         LEFT JOIN companies co ON co.id = r.company_id
         LEFT JOIN company_contracts ct ON ct.id = r.contract_id
         LEFT JOIN lookup_sources ls ON ls.id = r.source_id
         LEFT JOIN lookup_purposes lp ON lp.id = r.purpose_id
        WHERE r.id = $1 AND r.deleted_at IS NULL`,
      [id],
    );
    if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
    const res = r.rows[0] as Record<string, any>;
    const units = await c.query(
      `SELECT ru.id, ru.unit_id, u.code AS unit_code, u.name AS unit_name, u.unit_type_id, ut.name_ar AS unit_type_name,
              ut.code AS unit_type_code, f.floor_number, b.name_ar AS building_name, ru.guest_id, ru.status, ru.rental_mode,
              ru.check_in, ru.check_out, ru.nights, ru.rate::float8 AS rate,
              (ru.rate * ru.nights)::float8 AS line_total, ru.adults, ru.children, ru.discount_amount::float8 AS discount_amount,
              ru.notes, ru.checked_in_at, ru.checked_out_at,
              s.id AS stay_id, s.status AS stay_status, s.actual_check_in, s.expected_check_out, s.actual_check_out
         FROM reservation_units ru
         JOIN units u ON u.id = ru.unit_id
         JOIN unit_types ut ON ut.id = u.unit_type_id
         JOIN floors f ON f.id = u.floor_id
         JOIN buildings b ON b.id = u.building_id
         LEFT JOIN stays s ON s.reservation_unit_id = ru.id AND s.status = 'in_house' AND s.deleted_at IS NULL
        WHERE ru.reservation_id = $1 AND ru.deleted_at IS NULL
        ORDER BY ru.created_at, u.code`,
      [id],
    );
    const guests = await c.query(
      `SELECT rg.id, rg.guest_id, rg.reservation_unit_id, rg.guest_role, rg.is_primary,
              g.first_name_ar, g.father_name_ar, g.grandfather_name_ar, g.family_name_ar,
              NULLIF(trim(coalesce(g.first_name_ar,'') || ' ' || coalesce(g.father_name_ar,'') || ' ' ||
                          coalesce(g.grandfather_name_ar,'') || ' ' || coalesce(g.family_name_ar,'')), '') AS full_name_ar,
              g.phone, g.email, g.guest_type, g.nationality
         FROM reservation_guests rg JOIN guests g ON g.id = rg.guest_id
        WHERE rg.reservation_id = $1 AND rg.deleted_at IS NULL
        ORDER BY rg.is_primary DESC, rg.created_at`,
      [id],
    );
    const folio = await c.query(
      `SELECT f.id, f.folio_number::text AS folio_number, f.status, f.total_charges::float8 AS total_charges,
              f.total_payments::float8 AS total_payments, f.total_discounts::float8 AS total_discounts, f.balance::float8 AS balance
         FROM folios f WHERE f.reservation_id = $1 AND f.deleted_at IS NULL ORDER BY f.created_at LIMIT 1`,
      [id],
    );
    let folioItems: unknown[] = [];
    if (folio.rows[0]) {
      const fi = await c.query(
        `SELECT id, item_type, description, quantity::float8 AS quantity, unit_price::float8 AS unit_price,
                discount_amount::float8 AS discount_amount, tax_rate::float8 AS tax_rate, tax_amount::float8 AS tax_amount,
                line_total::float8 AS line_total, is_voided, posted_at
           FROM folio_items WHERE folio_id = $1 AND deleted_at IS NULL ORDER BY posted_at, id`,
        [(folio.rows[0] as { id: string }).id],
      );
      folioItems = fi.rows;
    }
    const payments = await c.query(
      `SELECT p.id, p.payment_number::text AS payment_number, p.direction, p.amount::float8 AS amount, p.paid_at, p.status,
              p.payment_method_id, pm.name_ar AS payment_method, p.voucher_type, p.voucher_id,
              rv.display_number AS voucher_display_number, rv.status AS voucher_status
         FROM payments p LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
         LEFT JOIN receipt_vouchers rv ON rv.id = p.voucher_id AND p.voucher_type = 'receipt'
        WHERE p.reservation_id = $1 AND p.deleted_at IS NULL ORDER BY p.paid_at DESC`,
      [id],
    );
    const deposits = await c.query(
      `SELECT d.id, d.amount::float8 AS amount, d.applied_amount::float8 AS applied_amount, d.refunded_amount::float8 AS refunded_amount,
              d.status, d.deposit_type, d.received_at
         FROM deposits d WHERE d.reservation_id = $1 AND d.deleted_at IS NULL ORDER BY d.received_at DESC`,
      [id],
    );
    // تنبيه القائمة السوداء
    const blacklist: Array<Record<string, unknown>> = [];
    if (res.guest_id) {
      const hashes = await c.query<{ h: string }>(`SELECT id_number_hash AS h FROM guest_identities WHERE guest_id = $1 AND deleted_at IS NULL`, [res.guest_id]);
      const bl = await c.query(
        `SELECT id, reason, level, starts_at, ends_at, is_active FROM blacklist
          WHERE deleted_at IS NULL AND is_active AND (guest_id = $1 OR ($3::text[] IS NOT NULL AND id_number_hash = ANY($3::text[])) OR ($2::text IS NOT NULL AND phone = $2))`,
        [res.guest_id, res.guest_phone ?? null, hashes.rows.length ? hashes.rows.map((x) => x.h) : null],
      );
      blacklist.push(...bl.rows);
    }
    return {
      ...res,
      units: units.rows,
      guests: guests.rows,
      folio: folio.rows[0] ? { ...(folio.rows[0] as Record<string, unknown>), items: folioItems } : null,
      payments: payments.rows,
      deposits: deposits.rows,
      blacklistAlert: blacklist.length
        ? { level: blacklist.some((b) => b.level === 'block') ? 'block' : 'warning', entries: blacklist }
        : null,
      financialSummary: {
        rent: res.room_total,
        addons: res.services_total,
        penalties: res.penalty_total,
        discount: res.discount_amount,
        subtotal: res.subtotal,
        tax: res.tax_amount,
        total: res.total_amount,
        paid: res.paid_amount,
        balance: res.balance,
      },
    };
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => this.getReservationInTx(c, auth, id, { ip: null, userAgent: null, requestId: null }));
  }

  // ───────────────────────── تعديل الحجز (حفظ المعالج) ─────────────────────────
  async update(auth: AuthContext, id: string, input: Partial<ReservationInput>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (['cancelled', 'no_show', 'checked_out'].includes(res.status)) {
        throw new AppError('INVALID_TRANSITION', 'لا يمكن تعديل حجز ملغى أو منتهٍ');
      }
      const branchId = res.branch_id as string;
      const origCheckInMs = new Date(res.check_in).getTime();
      const origCheckOutMs = new Date(res.check_out).getTime();
      const checkIn = input.check_in ? isoOrThrow(input.check_in, 'check_in') : new Date(res.check_in);
      let checkOut: Date = input.check_out ? isoOrThrow(input.check_out, 'check_out') : new Date(res.check_out);
      if (input.nights && !input.check_out) checkOut = new Date(checkIn.getTime() + input.nights * dayMs);
      if (checkOut <= checkIn) throw new AppError('VALIDATION_ERROR', 'تاريخ الخروج يجب أن يكون بعد تاريخ الدخول');
      const nights = input.nights && input.nights > 0 ? input.nights : nightsBetween(checkIn, checkOut);
      const rentalMode = input.rental_mode ?? res.rental_mode;
      const bookingType = input.booking_type ?? res.booking_type;
      const reservationDatesChanged = checkIn.getTime() !== origCheckInMs || checkOut.getTime() !== origCheckOutMs;

      // سطور الوحدات النشطة حالياً (توريد/مسجّل دخول) — أساس المقارنة واكتشاف تغيير التواريخ
      const curUnitRows = await c.query<{ unit_id: string; check_in: Date; check_out: Date; rate: string; adults: number; children: number; notes: string | null; guest_id: string | null }>(
        `SELECT unit_id, check_in, check_out, rate::float8::text AS rate, adults, children, notes, guest_id
           FROM reservation_units WHERE reservation_id = $1 AND deleted_at IS NULL AND status NOT IN ('cancelled','no_show','checked_out')
          ORDER BY created_at`,
        [id],
      );
      const curUnitIds = new Set(curUnitRows.rows.map((x) => x.unit_id));

      let unitInputs: ReservationUnitInput[];
      let reinsertUnits = false;
      if (input.units) {
        if (input.units.length === 0) throw new AppError('VALIDATION_ERROR', 'يجب اختيار وحدة واحدة على الأقل');
        const sameUnitSet = input.units.length === curUnitIds.size && input.units.every((u) => curUnitIds.has(u.unit_id));
        if (res.status === 'checked_in' && !sameUnitSet) {
          throw new AppError('INVALID_TRANSITION', 'لا يمكن تغيير وحدات حجز مسجّل الدخول — استخدم نقل النزيل أو تمديد الإقامة');
        }
        reinsertUnits = res.status !== 'checked_in';
        unitInputs = input.units.map((u) => ({
          ...u,
          check_in: u.check_in ? isoOrThrow(u.check_in, 'units.check_in').toISOString() : checkIn.toISOString(),
          check_out: u.check_out ? isoOrThrow(u.check_out, 'units.check_out').toISOString() : checkOut.toISOString(),
        }));
      } else {
        // تعديل تواريخ الحجز دون تمرير وحدات: تُطبَّق التواريخ الجديدة على سطور الوحدات التي كانت
        // مطابقة لتواريخ الحجز القديمة، وتبقى التواريخ المخصصة لأي وحدة (حجز متعدد الوحدات) كما هي.
        unitInputs = curUnitRows.rows.map((u) => ({
          unit_id: u.unit_id,
          check_in: (new Date(u.check_in).getTime() === origCheckInMs ? checkIn : new Date(u.check_in)).toISOString(),
          check_out: (new Date(u.check_out).getTime() === origCheckOutMs ? checkOut : new Date(u.check_out)).toISOString(),
          rate: Number(u.rate), adults: u.adults, children: u.children, notes: u.notes ?? undefined, guest_id: u.guest_id ?? undefined,
        }));
      }

      // كشف أي تغيير في التواريخ أو ما يرتبط بها (نوع الإيجار/المدة/التمديد التلقائي/تاريخ الانتهاء)
      const curUnitById = new Map(curUnitRows.rows.map((u) => [u.unit_id, u]));
      const unitDatesChanged = unitInputs.some((u) => {
        const old = curUnitById.get(u.unit_id);
        if (!old) return true;
        return new Date(old.check_in).getTime() !== new Date(u.check_in!).getTime()
          || new Date(old.check_out).getTime() !== new Date(u.check_out!).getTime();
      });
      const origEndDate = res.end_date ? riyadhDateStr(res.end_date) : null;
      const newEndDate = input.end_date !== undefined ? (input.end_date ?? null) : origEndDate;
      const datesChanged =
        reservationDatesChanged || unitDatesChanged || rentalMode !== res.rental_mode ||
        nights !== Number(res.nights) ||
        (input.auto_extend !== undefined && Boolean(input.auto_extend) !== Boolean(res.auto_extend)) ||
        newEndDate !== origEndDate;
      if (datesChanged && !auth.permissions.has('reservations.dates.update')) {
        throw new AppError('FORBIDDEN', 'تعديل تواريخ الحجز متاح للمالك أو المدير فقط');
      }

      // تحقق التعارض لكل وحدة (باستثناء سطور هذا الحجز) عند اختيار وحدات أو تغيير التواريخ
      if (input.units || datesChanged) {
        for (const u of unitInputs) {
          const uIn = u.check_in ? isoOrThrow(u.check_in, 'units.check_in') : checkIn;
          const uOut = u.check_out ? isoOrThrow(u.check_out, 'units.check_out') : checkOut;
          const overlap = await c.query(
            `SELECT 1 FROM reservation_units ru JOIN reservations r ON r.id = ru.reservation_id
              WHERE ru.unit_id = $1 AND ru.reservation_id <> $4 AND ru.deleted_at IS NULL AND r.deleted_at IS NULL
                AND ru.status NOT IN ('cancelled','no_show')
                AND tstzrange(ru.check_in, ru.check_out, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)') LIMIT 1`,
            [u.unit_id, uIn, uOut, id],
          );
          if (overlap.rows[0]) throw new AppError('CONFLICT', 'الوحدة محجوزة في الفترة المختارة', { constraint: 'ex_reservation_units_no_overlap', unitId: u.unit_id });
        }
      }
      const guestId = input.guest_id !== undefined ? input.guest_id : res.guest_id;
      const companyId = input.company_id !== undefined ? input.company_id : res.company_id;
      const contractId = input.contract_id !== undefined ? input.contract_id : res.contract_id;

      const vatRate = await this.resolveVatRate(c, branchId);
      const addons = input.addons !== undefined ? input.addons : await this.currentAddons(c, id);
      const fin = await this.buildFinancials(c, auth, {
        branchId, vatRate, rentalMode, checkIn, checkOut, nights, contractId, units: unitInputs,
        addons,
        penalty_total: input.penalty_total ?? Number(res.penalty_total),
        discount_type: input.discount_type !== undefined ? input.discount_type : res.discount_type,
        discount_value: input.discount_value !== undefined ? input.discount_value : (res.discount_value !== null ? Number(res.discount_value) : null),
        override_subtotal: input.override_subtotal,
      });

      await c.query(
        `UPDATE reservations SET booking_type = $2, source_id = $3, external_source_ref = $4, purpose_id = $5, rental_mode = $6::rental_mode,
                check_in = $7, check_out = $8, nights = $9, adults = $10, children = $11, auto_extend = $12, end_date = $13::date,
                end_date_hijri = $14, guest_id = $15, company_id = $16, contract_id = $17,
                room_total = $18, services_total = $19, discount_type = $20::discount_type, discount_value = $21, discount_amount = $22,
                penalty_total = $23, subtotal = $24, tax_amount = $25, total_amount = $26, balance = $26 - paid_amount,
                discount_approved_by = CASE WHEN $27 THEN $28 ELSE discount_approved_by END,
                notes = $29, status = COALESCE($30::reservation_status, status), updated_by = $28
          WHERE id = $1`,
        [
          id, bookingType,
          input.source_id !== undefined ? input.source_id : res.source_id,
          input.external_source_ref !== undefined ? input.external_source_ref : res.external_source_ref,
          input.purpose_id !== undefined ? input.purpose_id : res.purpose_id,
          rentalMode, checkIn.toISOString(), checkOut.toISOString(), nights,
          input.adults ?? res.adults, input.children ?? res.children,
          input.auto_extend ?? res.auto_extend, input.end_date !== undefined ? input.end_date : res.end_date,
          input.end_date_hijri !== undefined ? input.end_date_hijri : res.end_date_hijri,
          guestId, companyId, contractId,
          fin.roomTotal, fin.servicesTotal, fin.discountType, fin.discountValue, fin.discountAmount, fin.penaltyTotal,
          fin.subtotal, fin.taxAmount, fin.totalAmount,
          fin.manualDiscount || fin.manualOverride, auth.user.id, input.notes !== undefined ? input.notes : res.notes,
          input.status ?? null,
        ],
      );

      try {
        if (reinsertUnits && input.units) {
          await c.query(`UPDATE reservation_units SET deleted_at = now(), updated_by = $2 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, auth.user.id]);
          const unitLineByUnit = new Map(fin.lines.map((l) => [l.unitId, l]));
          for (const u of input.units) {
            const l = unitLineByUnit.get(u.unit_id)!;
            await c.query(
              `INSERT INTO reservation_units (tenant_id, branch_id, reservation_id, unit_id, guest_id, status, rental_mode,
                                              check_in, check_out, nights, rate, adults, children, notes, created_by, updated_by)
               VALUES ($1,$2,$3,$4,$5,'reserved',$6::rental_mode,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
              [
                auth.user.tenantId, branchId, id, u.unit_id, u.guest_id ?? guestId, rentalMode,
                l.checkIn.toISOString(), l.checkOut.toISOString(), l.nights, l.rate, l.adults, l.children, l.notes ?? null, auth.user.id,
              ],
            );
          }
        } else {
          // تحديث أسعار وتواريخ السطور الحالية وفق الحساب الجديد (يشمل الحجز المسجّل الدخول عند تعديل التواريخ)
          for (const l of fin.lines) {
            await c.query(
              `UPDATE reservation_units SET rate = $3, nights = $4, check_in = $5, check_out = $6, rental_mode = $7::rental_mode, updated_by = $8
                WHERE reservation_id = $1 AND unit_id = $2 AND deleted_at IS NULL AND status IN ('reserved','checked_in')`,
              [id, l.unitId, l.rate, l.nights, l.checkIn.toISOString(), l.checkOut.toISOString(), rentalMode, auth.user.id],
            );
          }
          // مزامنة الإقامات النشطة مع تاريخ الخروج الجديد للوحدة
          await c.query(
            `UPDATE stays s SET expected_check_out = ru.check_out, updated_by = $2
               FROM reservation_units ru
              WHERE ru.id = s.reservation_unit_id AND ru.reservation_id = $1 AND ru.deleted_at IS NULL
                AND s.deleted_at IS NULL AND s.status = 'in_house'`,
            [id, auth.user.id],
          );
        }
      } catch (e: any) {
        if (e?.code === '23P01') throw new AppError('CONFLICT', 'الوحدة محجوزة في الفترة المختارة', { constraint: 'ex_reservation_units_no_overlap' });
        throw e;
      }
      await this.syncFolio(c, auth, { id, branch_id: branchId, reservation_number: String(res.reservation_number), guest_id: guestId, company_id: companyId }, fin, Number(res.paid_amount));
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'reservation.updated', entityType: 'reservation', entityId: id,
        ...(datesChanged ? { before: { check_in: res.check_in, check_out: res.check_out, rental_mode: res.rental_mode } } : {}),
        after: {
          total: fin.totalAmount,
          ...(datesChanged ? { datesChanged: true, check_in: checkIn.toISOString(), check_out: checkOut.toISOString(), rental_mode: rentalMode } : {}),
        },
      });
      return this.getReservationInTx(c, auth, id, meta);
    });
  }

  private async currentAddons(c: DbClient, reservationId: string): Promise<AddonInput[]> {
    const r = await c.query<{ description: string; quantity: string; unit_price: string; tax_rate: string }>(
      `SELECT fi.description, fi.quantity::float8::text AS quantity, fi.unit_price::float8::text AS unit_price, fi.tax_rate::float8::text AS tax_rate
         FROM folio_items fi JOIN folios f ON f.id = fi.folio_id
        WHERE f.reservation_id = $1 AND f.deleted_at IS NULL AND fi.deleted_at IS NULL AND NOT fi.is_voided
          AND fi.item_type = 'service' AND fi.source_table = 'reservation'`,
      [reservationId],
    );
    return r.rows.map((x) => ({ description: x.description, quantity: Number(x.quantity), unit_price: Number(x.unit_price), tax_rate: Number(x.tax_rate) }));
  }

  private async currentUnitsAsInput(c: DbClient, reservationId: string, _rentalMode: string): Promise<ReservationUnitInput[]> {
    const rows = await c.query<{ unit_id: string; check_in: Date; check_out: Date; rate: string; adults: number; children: number; notes: string | null; guest_id: string | null }>(
      `SELECT unit_id, check_in, check_out, rate::float8::text AS rate, adults, children, notes, guest_id
         FROM reservation_units WHERE reservation_id = $1 AND deleted_at IS NULL AND status NOT IN ('cancelled','no_show','checked_out')
        ORDER BY created_at`,
      [reservationId],
    );
    return rows.rows.map((r) => ({
      unit_id: r.unit_id, check_in: r.check_in.toISOString(), check_out: r.check_out.toISOString(),
      rate: Number(r.rate), adults: r.adults, children: r.children, notes: r.notes ?? undefined, guest_id: r.guest_id ?? undefined,
    }));
  }

  // ───────────────────────── تسجيل الدخول (Check-in) ─────────────────────────
  async checkIn(auth: AuthContext, id: string, opts: { overrideBlacklist?: boolean; notes?: string } = {}, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (!['tentative', 'confirmed'].includes(res.status)) {
        throw new AppError('INVALID_TRANSITION', 'لا يمكن تسجيل الدخول إلا لحجز مؤقت أو مؤكد');
      }
      // 1) فحص القائمة السوداء
      const alerts: Array<Record<string, unknown>> = [];
      if (res.guest_id) {
        const hashes = await c.query<{ h: string }>(`SELECT id_number_hash AS h FROM guest_identities WHERE guest_id = $1 AND deleted_at IS NULL`, [res.guest_id]);
        const g = await c.query<{ phone: string | null }>(`SELECT phone FROM guests WHERE id = $1`, [res.guest_id]);
        const bl = await c.query(
          `SELECT id, reason, level, starts_at, ends_at FROM blacklist
            WHERE deleted_at IS NULL AND is_active AND (guest_id = $1 OR ($3::text[] IS NOT NULL AND id_number_hash = ANY($3::text[])) OR ($2::text IS NOT NULL AND phone = $2))`,
          [res.guest_id, g.rows[0]?.phone ?? null, hashes.rows.length ? hashes.rows.map((x) => x.h) : null],
        );
        alerts.push(...bl.rows);
      }
      const block = alerts.some((a) => a.level === 'block');
      if (block && !opts.overrideBlacklist) {
        throw new AppError('CONFLICT', 'العميل مدرج في القائمة السوداء (منع) — لا يمكن تسجيل الدخول', { blacklist: alerts });
      }
      if (block && opts.overrideBlacklist && !auth.permissions.has('crm.blacklist.manage')) {
        throw new AppError('FORBIDDEN', 'تجاوز المنع يتطلب صلاحية إدارة القائمة السوداء');
      }
      // 2) الوحدات → إقامات
      const units = await c.query<{ id: string; unit_id: string; guest_id: string | null; check_out: Date; adults: number; children: number; code: string }>(
        `SELECT ru.id, ru.unit_id, ru.guest_id, ru.check_out, ru.adults, ru.children, u.code
           FROM reservation_units ru JOIN units u ON u.id = ru.unit_id
          WHERE ru.reservation_id = $1 AND ru.deleted_at IS NULL AND ru.status = 'reserved'
          ORDER BY u.code FOR UPDATE OF ru`,
        [id],
      );
      if (!units.rows.length) throw new AppError('INVALID_TRANSITION', 'لا توجد وحدات بانتظار تسجيل الدخول في هذا الحجز');
      const now = new Date();
      for (const ru of units.rows) {
        const unit = await loadUnitRow(c, ru.unit_id);
        if (!unit) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
        if (unit.status === 'occupied') {
          throw new AppError('CONFLICT', `الوحدة ${ru.code} مشغولة حالياً — تعذّر تسجيل الدخول`, { unitId: ru.unit_id, unitCode: ru.code });
        }
        if (unit.status === 'out_of_order' || unit.status === 'maintenance') {
          throw new AppError('INVALID_TRANSITION', `الوحدة ${ru.code} ${unit.status === 'out_of_order' ? 'خارج الخدمة' : 'تحت الصيانة'} — تعذّر تسجيل الدخول`, { unitId: ru.unit_id });
        }
        const tr = await transitionUnitStatus(c, unit, 'occupied', {
          tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'booking',
          referenceType: 'reservation', referenceId: id,
        });
        if (!tr.ok) throw new AppError(tr.code, tr.message);
        await c.query(
          `INSERT INTO stays (tenant_id, branch_id, reservation_id, reservation_unit_id, unit_id, guest_id, status,
                              actual_check_in, expected_check_out, adults, children, notes, checked_in_by, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,'in_house',$7,$8,$9,$10,$11,$12,$12,$12)`,
          [
            auth.user.tenantId, res.branch_id, id, ru.id, ru.unit_id, ru.guest_id ?? res.guest_id,
            now.toISOString(), ru.check_out.toISOString(), ru.adults, ru.children, opts.notes ?? null, auth.user.id,
          ],
        );
        await c.query(
          `UPDATE reservation_units SET status = 'checked_in', checked_in_at = now(), updated_by = $3 WHERE id = $1 AND reservation_id = $2`,
          [ru.id, id, auth.user.id],
        );
      }
      await c.query(
        `UPDATE reservations SET status = 'checked_in', checked_in_at = now(), updated_by = $2 WHERE id = $1`,
        [id, auth.user.id],
      );
      // تأكيد وجود كشف حساب
      const folio = await c.query(`SELECT id FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
      if (!folio.rows[0]) {
        const vatRate = await this.resolveVatRate(c, res.branch_id);
        const unitInputs = await this.currentUnitsAsInput(c, id, res.rental_mode);
        const fin = await this.buildFinancials(c, auth, {
          branchId: res.branch_id, vatRate, rentalMode: res.rental_mode, checkIn: new Date(res.check_in), checkOut: new Date(res.check_out),
          nights: res.nights, contractId: res.contract_id ?? null, units: unitInputs, penalty_total: Number(res.penalty_total),
        });
        await this.syncFolio(c, auth, { id, branch_id: res.branch_id, reservation_number: String(res.reservation_number), guest_id: res.guest_id, company_id: res.company_id }, fin, Number(res.paid_amount));
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.checked_in', entityType: 'reservation', entityId: id,
        after: { units: units.rows.map((u) => u.code), blacklistOverride: block && opts.overrideBlacklist === true, alerts: alerts.length },
      });
      const detail = await this.getReservationInTx(c, auth, id, meta);
      return { ...detail, checkinAlerts: alerts, blacklistOverrideUsed: block && opts.overrideBlacklist === true };
    });
  }

  // ───────────────────────── تسجيل الخروج (Check-out) ─────────────────────────
  async checkOut(auth: AuthContext, id: string, opts: { unit_id?: string; notes?: string } = {}, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (res.status !== 'checked_in') throw new AppError('INVALID_TRANSITION', 'لا يمكن تسجيل الخروج إلا لحجز مسجّل الدخول');
      const stays = await c.query<{ id: string; unit_id: string; reservation_unit_id: string; reservation_id: string; code: string }>(
        `SELECT s.id, s.unit_id, s.reservation_unit_id, s.reservation_id, u.code
           FROM stays s JOIN units u ON u.id = s.unit_id
          WHERE s.reservation_id = $1 AND s.status = 'in_house' AND s.deleted_at IS NULL
            AND ($2::uuid IS NULL OR s.unit_id = $2::uuid)
          ORDER BY u.code FOR UPDATE OF s`,
        [id, opts.unit_id ?? null],
      );
      if (!stays.rows.length) throw new AppError('INVALID_TRANSITION', 'لا توجد إقامات نشطة لتسجيل الخروج');
      const now = new Date();
      const hkTasks: Array<Record<string, unknown>> = [];
      for (const st of stays.rows) {
        await c.query(
          `UPDATE stays SET status = 'checked_out', actual_check_out = $2, checked_out_by = $3, updated_by = $3, notes = COALESCE($4, notes) WHERE id = $1`,
          [st.id, now.toISOString(), auth.user.id, opts.notes ?? null],
        );
        await c.query(
          `UPDATE reservation_units SET status = 'checked_out', checked_out_at = now(), updated_by = $3 WHERE id = $1 AND reservation_id = $2`,
          [st.reservation_unit_id, id, auth.user.id],
        );
        const unit = await loadUnitRow(c, st.unit_id);
        if (unit && unit.status === 'occupied') {
          const tr = await transitionUnitStatus(c, unit, 'vacant_dirty', {
            tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system',
            referenceType: 'reservation', referenceId: id, cleaning: 'dirty',
          });
          if (!tr.ok) throw new AppError(tr.code, tr.message);
        }
        // مهمة تنظيف تلقائية بعد مغادرة النزيل
        const due = new Date(now.getTime() + 2 * 3_600_000);
        const hk = await c.query(
          `INSERT INTO housekeeping_tasks (tenant_id, branch_id, unit_id, task_type, status, priority, reservation_id, stay_id, notes, due_at, created_by, updated_by)
           VALUES ($1,$2,$3,'checkout_clean','pending','high',$4,$5,$6,$7,$8,$8) RETURNING id, unit_id, priority, due_at, status`,
          [auth.user.tenantId, res.branch_id, st.unit_id, id, st.id, `تنظيف بعد مغادرة النزيل — الوحدة ${st.code}`, due.toISOString(), auth.user.id],
        );
        hkTasks.push(hk.rows[0] as Record<string, unknown>);
      }
      const remaining = await c.query<{ n: string }>(
        `SELECT count(*) AS n FROM reservation_units WHERE reservation_id = $1 AND deleted_at IS NULL AND status NOT IN ('cancelled','checked_out','no_show')`,
        [id],
      );
      let statusAfter = res.status as string;
      if (Number(remaining.rows[0]!.n) === 0) {
        await c.query(`UPDATE reservations SET status = 'checked_out', checked_out_at = $2, updated_by = $3 WHERE id = $1`, [id, now.toISOString(), auth.user.id]);
        statusAfter = 'checked_out';
        await c.query(
          `UPDATE folios SET status = CASE WHEN balance <= 0 THEN 'settled'::folio_status ELSE 'closed'::folio_status END,
                  closed_at = now(), closed_by = $2, updated_by = $2
            WHERE reservation_id = $1 AND deleted_at IS NULL`,
          [id, auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.checked_out', entityType: 'reservation', entityId: id,
        after: { units: stays.rows.map((s) => s.code), reservationStatus: statusAfter },
      });
      const detail = await this.getReservationInTx(c, auth, id, meta);
      const bal = Number(detail.balance ?? 0);
      return {
        ...detail,
        checkout: {
          unitsCheckedOut: stays.rows.map((s) => s.code),
          housekeepingTasks: hkTasks,
          balanceDue: bal > 0 ? bal : 0,
          settled: bal <= 0,
        },
      };
    });
  }

  // ───────────────────────── استرجاع الحجز بعد المغادرة (Revert Check-out) ─────────────────────────
  // صلاحية حصرية للمالك والمدير العام: يعيد الحجز المسجّل الخروج إلى «مسجّل الدخول»:
  //  - الإقامات: checked_out → in_house (إلغاء actual_check_out/checked_out_by)
  //  - وحدات الحجز: checked_out → checked_in
  //  - الوحدة التشغيلية: vacant_dirty/vacant_clean → occupied (عبر آلة الحالة — origin=system)
  //  - إلغاء مهام التنظيف المعلّقة الناتجة عن المغادرة
  //  - إعادة فتح كشف الحساب إن كان مغلقاً/مسدداً
  async revertCheckOut(auth: AuthContext, id: string, opts: { notes?: string } = {}, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (res.status !== 'checked_out') {
        throw new AppError('INVALID_TRANSITION', 'يمكن استرجاع الحجز فقط بعد تسجيل المغادرة بالكامل');
      }
      // الإقامات المسجّل خروجها بهذا الحجز (نسترجع كل الوحدات التي خرجت)
      const stays = await c.query<{ id: string; unit_id: string; reservation_unit_id: string; code: string }>(
        `SELECT s.id, s.unit_id, s.reservation_unit_id, u.code
           FROM stays s JOIN units u ON u.id = s.unit_id
          WHERE s.reservation_id = $1 AND s.status = 'checked_out' AND s.deleted_at IS NULL
          ORDER BY u.code FOR UPDATE OF s`,
        [id],
      );
      if (!stays.rows.length) throw new AppError('INVALID_TRANSITION', 'لا توجد إقامات مسجّل خروجها لاسترجاعها');
      const revertedUnits: string[] = [];
      const cancelledTasks: string[] = [];
      for (const st of stays.rows) {
        // 1) الإقامات: عودة إلى in_house
        await c.query(
          `UPDATE stays SET status = 'in_house', actual_check_out = NULL, checked_out_by = NULL, updated_by = $2 WHERE id = $1`,
          [st.id, auth.user.id],
        );
        // 2) وحدات الحجز: عودة إلى checked_in
        await c.query(
          `UPDATE reservation_units SET status = 'checked_in', checked_out_at = NULL, updated_by = $2 WHERE id = $1 AND reservation_id = $3`,
          [st.reservation_unit_id, auth.user.id, id],
        );
        // 3) الوحدة التشغيلية: من شاغرة (متسخة/نظيفة) إلى مشغولة — عبر آلة الحالة
        const unit = await loadUnitRow(c, st.unit_id);
        if (unit && (unit.status === 'vacant_dirty' || unit.status === 'vacant_clean')) {
          const tr = await transitionUnitStatus(c, unit, 'occupied', {
            tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system',
            referenceType: 'reservation', referenceId: id,
            reason: opts.notes ?? 'استرجاع حجز بعد المغادرة',
          });
          if (!tr.ok) throw new AppError(tr.code, `تعذّر إعادة إشغال الوحدة ${unit.code}: ${tr.message}`);
        }
        // 4) إلغاء مهام التنظيف المعلّقة الناتجة عن المغادرة لهذه الوحدة/الإقامة
        const hk = await c.query(
          `UPDATE housekeeping_tasks SET status = 'cancelled', updated_by = $2, updated_at = now()
            WHERE reservation_id = $3 AND status = 'pending' AND deleted_at IS NULL
              AND (stay_id = $1 OR unit_id = $4)
            RETURNING id::text`,
          [st.id, auth.user.id, id, st.unit_id],
        );
        for (const row of hk.rows) cancelledTasks.push(row.id);
        revertedUnits.push(st.code);
      }
      // 5) الحجز: عودة إلى checked_in
      await c.query(
        `UPDATE reservations SET status = 'checked_in', updated_by = $2 WHERE id = $1`,
        [id, auth.user.id],
      );
      // 6) إعادة فتح كشف الحساب إن كان مغلقاً/مسدداً بعد المغادرة
      await c.query(
        `UPDATE folios SET status = 'open'::folio_status, closed_at = NULL, closed_by = NULL, updated_by = $2
          WHERE reservation_id = $1 AND deleted_at IS NULL AND status IN ('closed','settled')`,
        [id, auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.checkout_reverted', entityType: 'reservation', entityId: id,
        before: { reservationStatus: 'checked_out' },
        after: { reservationStatus: 'checked_in', units: revertedUnits, cancelledHousekeepingTasks: cancelledTasks, notes: opts.notes ?? null },
      });
      const detail = await this.getReservationInTx(c, auth, id, meta);
      return {
        ...detail,
        revert: {
          unitsReverted: revertedUnits,
          cancelledHousekeepingTasks: cancelledTasks,
        },
      };
    });
  }

  // ───────────────────────── نقل نزيل بين وحدتين ─────────────────────────
  async transfer(auth: AuthContext, id: string, input: { from_unit_id: string; to_unit_id: string; guest_id?: string; notes?: string }, meta: Meta) {
    if (input.from_unit_id === input.to_unit_id) throw new AppError('VALIDATION_ERROR', 'الوحدة المصدر والوجهة متطابقتان');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (['cancelled', 'no_show', 'checked_out'].includes(res.status)) throw new AppError('INVALID_TRANSITION', 'لا يمكن نقل نزيل في حجز منتهٍ أو ملغى');
      const fromRu = await c.query<{ id: string; unit_id: string; rate: string; check_in: Date; check_out: Date; adults: number; children: number; guest_id: string | null; status: string }>(
        `SELECT id, unit_id, rate::float8::text AS rate, check_in, check_out, adults, children, guest_id, status
           FROM reservation_units WHERE reservation_id = $1 AND unit_id = $2 AND deleted_at IS NULL AND status NOT IN ('cancelled','no_show','checked_out')
          FOR UPDATE`,
        [id, input.from_unit_id],
      );
      if (!fromRu.rows[0]) throw new AppError('NOT_FOUND', 'لا توجد وحدة مصدر فعّالة بهذا الحجز');
      const from = fromRu.rows[0];
      const toUnit = await loadUnitRow(c, input.to_unit_id);
      if (!toUnit) throw new AppError('NOT_FOUND', 'الوحدة الوجهة غير موجودة');
      if (toUnit.branch_id !== res.branch_id) throw new AppError('BRANCH_FORBIDDEN', 'الوحدة الوجهة في فرع آخر');
      const now = new Date();
      const isCheckedIn = res.status === 'checked_in';
      const stay = await c.query<{ id: string }>(
        `SELECT id FROM stays WHERE reservation_unit_id = $1 AND status = 'in_house' AND deleted_at IS NULL FOR UPDATE`,
        [from.id],
      );

      if (isCheckedIn) {
        if (toUnit.status === 'occupied' || toUnit.status === 'out_of_order' || toUnit.status === 'maintenance') {
          throw new AppError('INVALID_TRANSITION', `الوحدة الوجهة ${toUnit.code} غير متاحة (${toUnit.status})`);
        }
        // قصر فترة الوحدة القديمة على لحظة النقل
        const fromIn = new Date(from.check_in);
        const cutAt = new Date(Math.min(now.getTime(), new Date(from.check_out).getTime()));
        await c.query(`UPDATE reservation_units SET check_out = $2, status = 'checked_out', checked_out_at = $2, updated_by = $3 WHERE id = $1`, [
          from.id, (cutAt > fromIn ? cutAt : now).toISOString(), auth.user.id,
        ]);
        if (stay.rows[0]) {
          await c.query(`UPDATE stays SET status = 'checked_out', actual_check_out = $2, checked_out_by = $3, updated_by = $3 WHERE id = $1`, [
            stay.rows[0].id, now.toISOString(), auth.user.id,
          ]);
        }
        const oldUnit = await loadUnitRow(c, from.unit_id);
        if (oldUnit && oldUnit.status === 'occupied') {
          const tr = await transitionUnitStatus(c, oldUnit, 'vacant_dirty', {
            tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system', referenceType: 'reservation', referenceId: id, cleaning: 'dirty',
          });
          if (!tr.ok) throw new AppError(tr.code, tr.message);
        }
        await c.query(
          `INSERT INTO housekeeping_tasks (tenant_id, branch_id, unit_id, task_type, status, priority, reservation_id, stay_id, notes, created_by, updated_by)
           VALUES ($1,$2,$3,'checkout_clean','pending','high',$4,$5,$6,$7,$7)`,
          [auth.user.tenantId, res.branch_id, from.unit_id, id, stay.rows[0]?.id ?? null, `تنظيف بعد نقل النزيل من الوحدة ${oldUnit?.code ?? ''}`, auth.user.id],
        );
        // فترة الوحدة الجديدة: من الآن (أو من دخول الحجز إن كان لاحقاً) حتى خروج الحجز
        const remainderStart = now > fromIn ? now : fromIn;
        const origOut = new Date(from.check_out);
        const newCheckOut = origOut > remainderStart ? origOut : new Date(remainderStart.getTime() + dayMs);
        const newNights = nightsBetween(remainderStart, newCheckOut);
        try {
          const newRu = await c.query<{ id: string }>(
            `INSERT INTO reservation_units (tenant_id, branch_id, reservation_id, unit_id, guest_id, status, rental_mode,
                                            check_in, check_out, nights, rate, adults, children, notes, checked_in_at, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,'checked_in',$6::rental_mode,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) RETURNING id`,
            [
              auth.user.tenantId, res.branch_id, id, input.to_unit_id, input.guest_id ?? from.guest_id ?? res.guest_id,
              res.rental_mode, remainderStart.toISOString(), newCheckOut.toISOString(), newNights, Number(from.rate),
              from.adults, from.children, input.notes ?? null, now.toISOString(), auth.user.id,
            ],
          );
          const tr = await transitionUnitStatus(c, toUnit, 'occupied', {
            tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'booking', referenceType: 'reservation', referenceId: id,
          });
          if (!tr.ok) throw new AppError(tr.code, tr.message);
          await c.query(
            `INSERT INTO stays (tenant_id, branch_id, reservation_id, reservation_unit_id, unit_id, guest_id, status,
                                actual_check_in, expected_check_out, adults, children, notes, checked_in_by, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,'in_house',$7,$8,$9,$10,$11,$12,$12,$12)`,
            [
              auth.user.tenantId, res.branch_id, id, newRu.rows[0]!.id, input.to_unit_id, input.guest_id ?? from.guest_id ?? res.guest_id,
              now.toISOString(), newCheckOut.toISOString(), from.adults, from.children, input.notes ?? null, auth.user.id,
            ],
          );
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === '23P01') throw new AppError('CONFLICT', `الوحدة ${toUnit.code} محجوزة في الفترة المتبقية`, { constraint: 'ex_reservation_units_no_overlap' });
          throw e;
        }
      } else {
        // غير مسجَّل الدخول: تبديل الوحدة مباشرة مع فحص التعارض
        if (toUnit.status === 'out_of_order' || toUnit.status === 'maintenance') {
          throw new AppError('INVALID_TRANSITION', `الوحدة الوجهة ${toUnit.code} غير متاحة`);
        }
        const overlap = await c.query(
          `SELECT 1 FROM reservation_units ru JOIN reservations r ON r.id = ru.reservation_id
            WHERE ru.unit_id = $1 AND ru.reservation_id <> $4 AND ru.deleted_at IS NULL AND r.deleted_at IS NULL
              AND ru.status NOT IN ('cancelled','no_show')
              AND tstzrange(ru.check_in, ru.check_out, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)') LIMIT 1`,
          [input.to_unit_id, from.check_in, from.check_out, id],
        );
        if (overlap.rows[0]) throw new AppError('CONFLICT', `الوحدة ${toUnit.code} محجوزة في الفترة المختارة`, { constraint: 'ex_reservation_units_no_overlap' });
        await c.query(`UPDATE reservation_units SET unit_id = $2, notes = COALESCE($3, notes), updated_by = $4 WHERE id = $1`, [
          from.id, input.to_unit_id, input.notes ?? null, auth.user.id,
        ]);
        // إعادة تسمية بند الإيجار في كشف الحساب (نفس السعر — يمكن إعادة التسعير عبر تعديل الحجز)
        await c.query(
          `UPDATE folio_items SET description = replace(description, 'الوحدة ' || (SELECT code FROM units WHERE id = $2), 'الوحدة ' || (SELECT code FROM units WHERE id = $3)),
                  updated_by = $4
            WHERE source_table = 'reservation' AND source_id = $1 AND item_type = 'room_charge' AND deleted_at IS NULL AND NOT is_voided`,
          [id, input.from_unit_id, input.to_unit_id, auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.transferred', entityType: 'reservation', entityId: id,
        after: { fromUnitId: input.from_unit_id, toUnitId: input.to_unit_id },
      });
      return this.getReservationInTx(c, auth, id, meta);
    });
  }

  // ───────────────────────── نقل بين الفروع ─────────────────────────
  async transferBranch(auth: AuthContext, id: string, input: { branch_id: string; reason?: string }, meta: Meta) {
    if (!auth.allowedBranchIds.includes(input.branch_id)) throw new AppError('BRANCH_FORBIDDEN', 'الفرع الوجهة غير مصرّح للمستخدم');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (!auth.allowedBranchIds.includes(res.branch_id)) throw new AppError('BRANCH_FORBIDDEN', 'لا تملك صلاحية على فرع الحجز الحالي');
      if (res.branch_id === input.branch_id) throw new AppError('VALIDATION_ERROR', 'الحجز في الفرع المطلوب أصلاً');
      if (!['tentative', 'confirmed'].includes(res.status)) throw new AppError('INVALID_TRANSITION', 'لا يمكن نقل حجز مسجّل الدخول أو منتهٍ بين الفروع');
      const target = await c.query(`SELECT id, name_ar, is_active FROM branches WHERE id = $1 AND deleted_at IS NULL`, [input.branch_id]);
      if (!target.rows[0]) throw new AppError('NOT_FOUND', 'الفرع الوجهة غير موجود');
      if (!target.rows[0].is_active) throw new AppError('VALIDATION_ERROR', 'الفرع الوجهة غير نشط');
      const units = await c.query(`SELECT 1 FROM reservation_units WHERE reservation_id = $1 AND deleted_at IS NULL AND status NOT IN ('cancelled','no_show') LIMIT 1`, [id]);
      if (units.rows[0]) {
        const targetUnits = await c.query(`SELECT count(*)::int AS n FROM units WHERE branch_id = $1 AND deleted_at IS NULL AND is_active`, [input.branch_id]);
        if (Number(targetUnits.rows[0].n) === 0) throw new AppError('VALIDATION_ERROR', 'الفرع الوجهة بلا وحدات فعّالة');
      }
      await c.query(`UPDATE reservations SET branch_id = $2, updated_by = $3 WHERE id = $1`, [id, input.branch_id, auth.user.id]);
      await c.query(`UPDATE reservation_units SET branch_id = $2, updated_by = $3 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, input.branch_id, auth.user.id]);
      await c.query(`UPDATE reservation_guests SET branch_id = $2, updated_by = $3 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, input.branch_id, auth.user.id]);
      await c.query(`UPDATE folios SET branch_id = $2, updated_by = $3 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, input.branch_id, auth.user.id]);
      await c.query(`UPDATE folio_items SET branch_id = $2, updated_by = $3 WHERE folio_id IN (SELECT id FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL) AND deleted_at IS NULL`, [id, input.branch_id, auth.user.id]);
      await c.query(`UPDATE stays SET branch_id = $2, updated_by = $3 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, input.branch_id, auth.user.id]);
      await c.query(`UPDATE deposits SET branch_id = $2, updated_by = $3 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, input.branch_id, auth.user.id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: input.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.branch_transferred', entityType: 'reservation', entityId: id,
        before: { branch_id: res.branch_id }, after: { branch_id: input.branch_id, reason: input.reason ?? null },
      });
      return this.getReservationInTx(c, auth, id, meta);
    });
  }

  // ───────────────────────── تمديد الإقامة ─────────────────────────
  async extend(auth: AuthContext, id: string, input: { new_check_out?: string; extra_nights?: number; reason?: string }, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (['cancelled', 'no_show', 'checked_out'].includes(res.status)) throw new AppError('INVALID_TRANSITION', 'لا يمكن تمديد حجز منتهٍ أو ملغى');
      const oldOut = new Date(res.check_out);
      let newOut: Date;
      if (input.new_check_out) newOut = isoOrThrow(input.new_check_out, 'new_check_out');
      else if (input.extra_nights && input.extra_nights > 0) newOut = new Date(oldOut.getTime() + input.extra_nights * dayMs);
      else throw new AppError('VALIDATION_ERROR', 'تاريخ المغادرة الجديد أو عدد الليالي الإضافية مطلوب');
      if (newOut <= oldOut) throw new AppError('VALIDATION_ERROR', 'تاريخ المغادرة الجديد يجب أن يكون بعد الحالي');
      const oldIn = new Date(res.check_in);
      const totalNights = nightsBetween(oldIn, newOut);
      const extraNights = nightsBetween(oldOut, newOut);

      const units = await c.query<{ id: string; unit_id: string; rate: string; check_out: Date; status: string; code: string }>(
        `SELECT ru.id, ru.unit_id, ru.rate::float8::text AS rate, ru.check_out, ru.status, u.code
           FROM reservation_units ru JOIN units u ON u.id = ru.unit_id
          WHERE ru.reservation_id = $1 AND ru.deleted_at IS NULL AND ru.status IN ('reserved','checked_in')
          ORDER BY u.code`,
        [id],
      );
      // فحص تعارض الوحدات في الليالي الإضافية (سطور أخرى)
      for (const u of units.rows) {
        const overlap = await c.query(
          `SELECT 1 FROM reservation_units ru JOIN reservations r ON r.id = ru.reservation_id
            WHERE ru.unit_id = $1 AND ru.reservation_id <> $2 AND ru.deleted_at IS NULL AND r.deleted_at IS NULL
              AND ru.status NOT IN ('cancelled','no_show')
              AND tstzrange(ru.check_in, ru.check_out, '[)') && tstzrange($3::timestamptz, $4::timestamptz, '[)') LIMIT 1`,
          [u.unit_id, id, oldOut.toISOString(), newOut.toISOString()],
        );
        if (overlap.rows[0]) throw new AppError('CONFLICT', `الوحدة ${u.code} محجوزة في الليالي الإضافية`, { constraint: 'ex_reservation_units_no_overlap' });
      }
      let extraTotal = 0;
      for (const u of units.rows) {
        const rate = Number(u.rate);
        const extra = r2(rate * extraNights);
        extraTotal = r2(extraTotal + extra);
        await c.query(
          `UPDATE reservation_units SET check_out = $2, nights = nights + $3, updated_by = $4 WHERE id = $1`,
          [u.id, newOut.toISOString(), extraNights, auth.user.id],
        );
        const stay = await c.query<{ id: string; expected_check_out: Date }>(
          `SELECT id, expected_check_out FROM stays WHERE reservation_unit_id = $1 AND status = 'in_house' AND deleted_at IS NULL FOR UPDATE`,
          [u.id],
        );
        if (stay.rows[0]) {
          await c.query(`UPDATE stays SET expected_check_out = $2, updated_by = $3 WHERE id = $1`, [stay.rows[0].id, newOut.toISOString(), auth.user.id]);
          await c.query(
            `INSERT INTO stay_extensions (tenant_id, branch_id, stay_id, old_check_out, new_check_out, extra_amount, reason, approved_by, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$8)`,
            [auth.user.tenantId, res.branch_id, stay.rows[0].id, new Date(stay.rows[0].expected_check_out).toISOString(), newOut.toISOString(), extra, input.reason ?? null, auth.user.id],
          );
        }
      }
      // تحديث رأس الحجز (المبالغ تُحتسب من بنود كشف الحساب بعد إضافة الإيجار الإضافي)
      const newRoom = r2(Number(res.room_total) + extraTotal);
      const baseSubtotal = r2(newRoom + Number(res.services_total) + Number(res.penalty_total));
      const discount = res.discount_type === 'percent' && res.discount_value !== null
        ? r2((baseSubtotal * Number(res.discount_value)) / 100)
        : Number(res.discount_amount);
      const disc = Math.min(discount, baseSubtotal);
      const vatRate = await this.resolveVatRate(c, res.branch_id);
      await c.query(
        `UPDATE reservations SET check_out = $2, nights = $3, room_total = $4, discount_amount = $5, updated_by = $6 WHERE id = $1`,
        [id, newOut.toISOString(), totalNights, newRoom, disc, auth.user.id],
      );
      // كشف الحساب: إضافة بنود الإيجار الإضافي + تحديث بند الخصم إن لزم
      const folio = await c.query<{ id: string }>(`SELECT id FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [id]);
      if (folio.rows[0]) {
        const folioId = folio.rows[0].id;
        for (const u of units.rows) {
          const rate = Number(u.rate);
          const extraLine = r2(rate * extraNights);
          await c.query(
            `INSERT INTO folio_items (tenant_id, branch_id, folio_id, item_type, description, quantity, unit_price, discount_amount,
                                      tax_rate, tax_amount, line_total, source_table, source_id, service_date, posted_by, created_by, updated_by)
             VALUES ($1,$2,$3,'room_charge',$4,$5,$6,0,$7,$8,$9,'reservation',$10,$11::date,$12,$12,$12)`,
            [
              auth.user.tenantId, res.branch_id, folioId, `إيجار إضافي (تمديد) — الوحدة ${u.code} — ${extraNights} ليلة`, extraNights, rate,
              vatRate, r2((extraLine * vatRate) / 100), extraLine, id, riyadhDateStr(oldOut), auth.user.id,
            ],
          );
        }
        // إعادة إدراج بند الخصم وفق القيمة الجديدة
        await c.query(
          `UPDATE folio_items SET is_voided = true, voided_by = $2, voided_at = now(), updated_by = $2
            WHERE folio_id = $1 AND deleted_at IS NULL AND NOT is_voided AND source_table = 'reservation' AND item_type = 'discount'`,
          [folioId, auth.user.id],
        );
        if (disc > 0) {
          await c.query(
            `INSERT INTO folio_items (tenant_id, branch_id, folio_id, item_type, description, quantity, unit_price, discount_amount,
                                      tax_rate, tax_amount, line_total, source_table, source_id, service_date, posted_by, created_by, updated_by)
             VALUES ($1,$2,$3,'discount',$4,1,$5,$5,$6,$7,$8,'reservation',$9,$10::date,$11,$11,$11)`,
            [
              auth.user.tenantId, res.branch_id, folioId,
              res.discount_type === 'percent' ? `خصم ${res.discount_value}%` : 'خصم مبلغ مقطوع',
              disc, vatRate, -r2((disc * vatRate) / 100), -disc, id, riyadhDateStr(res.check_in), auth.user.id,
            ],
          );
        }
        await this.recalcFolio(c, folioId, auth.user.id, disc);
        await this.recalcReservationFromFolio(c, id, auth.user.id);
      } else {
        const subtotal = r2(baseSubtotal - disc);
        const taxAmount = r2((subtotal * vatRate) / 100);
        await c.query(
          `UPDATE reservations SET subtotal = $2, tax_amount = $3, total_amount = $4, balance = $4 - paid_amount, updated_by = $5 WHERE id = $1`,
          [id, subtotal, taxAmount, r2(subtotal + taxAmount), auth.user.id],
        );
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.extended', entityType: 'reservation', entityId: id,
        after: { old_check_out: oldOut.toISOString(), new_check_out: newOut.toISOString(), extra_nights: extraNights, extra_total: extraTotal },
      });
      const detail = await this.getReservationInTx(c, auth, id, meta);
      return { ...detail, extension: { extraNights, extraTotal, newCheckOut: newOut.toISOString() } };
    });
  }

  // ───────────────────────── إلغاء / عدم حضور ─────────────────────────
  async cancel(auth: AuthContext, id: string, input: { reason?: string }, meta: Meta) {
    const cancelReason = (input.reason ?? '').trim();
    if (cancelReason.length < 3) throw new AppError('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (!['tentative', 'confirmed'].includes(res.status)) {
        throw new AppError('INVALID_TRANSITION', 'لا يمكن إلغاء حجز مسجّل الدخول أو منتهٍ — سجّل الخروج أولاً');
      }
      await c.query(
        `UPDATE reservations SET status = 'cancelled', cancellation_reason = $2::text, cancelled_at = now(), cancelled_by = $3, updated_by = $3 WHERE id = $1`,
        [id, cancelReason, auth.user.id],
      );
      await c.query(`UPDATE reservation_units SET status = 'cancelled', updated_by = $2 WHERE reservation_id = $1 AND deleted_at IS NULL AND status = 'reserved'`, [id, auth.user.id]);
      await c.query(
        `UPDATE folio_items SET is_voided = true, voided_by = $2, voided_at = now(), updated_by = $2
          WHERE folio_id IN (SELECT id FROM folios WHERE reservation_id = $1 AND deleted_at IS NULL) AND deleted_at IS NULL AND NOT is_voided`,
        [id, auth.user.id],
      );
      await c.query(
        `UPDATE folios SET total_charges = 0, total_discounts = 0, balance = 0, status = 'closed', closed_at = now(), closed_by = $2, updated_by = $2 WHERE reservation_id = $1 AND deleted_at IS NULL`,
        [id, auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.cancelled', entityType: 'reservation', entityId: id, after: { reason: cancelReason },
      });
      return this.getReservationInTx(c, auth, id, meta);
    });
  }

  async noShow(auth: AuthContext, id: string, input: { reason?: string } = {}, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM reservations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = cur.rows[0] as Record<string, any>;
      if (!['tentative', 'confirmed'].includes(res.status)) throw new AppError('INVALID_TRANSITION', 'عدم الحضور يُسجَّل فقط لحجز مؤقت أو مؤكد');
      await c.query(
        `UPDATE reservations SET status = 'no_show', cancellation_reason = COALESCE($2, cancellation_reason), updated_by = $3 WHERE id = $1`,
        [id, input.reason ?? null, auth.user.id],
      );
      await c.query(`UPDATE reservation_units SET status = 'no_show', updated_by = $2 WHERE reservation_id = $1 AND deleted_at IS NULL`, [id, auth.user.id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: res.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.no_show', entityType: 'reservation', entityId: id,
      });
      return this.getReservationInTx(c, auth, id, meta);
    });
  }

  // ───────────────────────── النزلاء والمرافقون ─────────────────────────
  async addCompanion(auth: AuthContext, id: string, input: { guest_id: string; reservation_unit_id?: string }, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const res = await c.query(`SELECT id, branch_id, guest_id FROM reservations WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!res.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const r = res.rows[0] as { branch_id: string; guest_id: string | null };
      if (input.guest_id === r.guest_id) throw new AppError('VALIDATION_ERROR', 'المضيف مضاف أصلاً كضيف رئيسي');
      const g = await c.query(`SELECT id FROM guests WHERE id = $1 AND deleted_at IS NULL`, [input.guest_id]);
      if (!g.rows[0]) throw new AppError('NOT_FOUND', 'المرافق غير موجود');
      const ins = await c.query(
        `INSERT INTO reservation_guests (tenant_id, branch_id, reservation_id, reservation_unit_id, guest_id, guest_role, is_primary, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,'companion',false,$6,$6)
         ON CONFLICT (reservation_id, guest_id) WHERE deleted_at IS NULL DO UPDATE SET reservation_unit_id = EXCLUDED.reservation_unit_id, updated_by = EXCLUDED.updated_by
         RETURNING id, guest_id, reservation_unit_id, guest_role, is_primary`,
        [auth.user.tenantId, r.branch_id, id, input.reservation_unit_id ?? null, input.guest_id, auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: r.branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.companion_added', entityType: 'reservation', entityId: id, after: { guest_id: input.guest_id },
      });
      return ins.rows[0];
    });
  }

  async removeCompanion(auth: AuthContext, id: string, guestId: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT rg.id, rg.branch_id FROM reservation_guests rg JOIN reservations r ON r.id = rg.reservation_id
          WHERE rg.reservation_id = $1 AND rg.guest_id = $2 AND rg.deleted_at IS NULL AND NOT rg.is_primary AND r.deleted_at IS NULL`,
        [id, guestId],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'المرافق غير موجود');
      await c.query(`UPDATE reservation_guests SET deleted_at = now(), updated_by = $3 WHERE reservation_id = $1 AND guest_id = $2 AND NOT is_primary`, [id, guestId, auth.user.id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: (r.rows[0] as { branch_id: string }).branch_id, userId: auth.user.id, ...meta }, {
        action: 'reservation.companion_removed', entityType: 'reservation', entityId: id, after: { guest_id: guestId },
      });
      return { removed: true, guestId };
    });
  }

  // ───────────────────────── كشف الحساب / العقد / الجدول الزمني ─────────────────────────
  async statement(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const detail = await this.getReservationInTx(c, auth, id, { ip: null, userAgent: null, requestId: null });
      const invoices = await c.query(
        `SELECT id, invoice_number::text AS invoice_number, invoice_type, status, issue_date, total::float8 AS total,
                paid_amount::float8 AS paid_amount, qr_code, einvoice_status
           FROM invoices WHERE reservation_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC`,
        [id],
      );
      const refunds = await c.query(
        `SELECT p.id, p.payment_number::text AS payment_number, p.amount::float8 AS amount, p.paid_at, p.reference_no,
                pm.name_ar AS payment_method, rv.id AS source_voucher_id, rv.display_number AS source_display_number
           FROM payments p
           LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
           LEFT JOIN receipt_vouchers rv ON rv.id = p.voucher_id AND p.voucher_type = 'receipt'
          WHERE p.reservation_id = $1 AND p.direction = 'refund' AND p.deleted_at IS NULL ORDER BY p.paid_at DESC`,
        [id],
      );
      const receipts = await c.query(
        `SELECT rv.id, rv.voucher_number::text AS voucher_number, rv.display_number, rv.amount::float8 AS amount, rv.payment_time, rv.payer_name, rv.purpose,
                rv.status, (rv.deposit_id IS NOT NULL) AS is_deposit, rv.deposit_id,
                pm.name_ar AS payment_method, pm.is_credit AS method_is_credit, rv.reference_no, rv.notes,
                (SELECT COALESCE(SUM(rp.amount), 0) FROM payments rp
                  WHERE rp.voucher_type = 'receipt' AND rp.direction = 'refund' AND rp.voucher_id = rv.id AND rp.status = 'completed' AND rp.deleted_at IS NULL)::float8 AS refunded_amount
           FROM receipt_vouchers rv LEFT JOIN payment_methods pm ON pm.id = rv.payment_method_id
          WHERE rv.reservation_id = $1 AND rv.deleted_at IS NULL ORDER BY rv.payment_time DESC`,
        [id],
      );
      const activeItems = ((detail.folio?.items ?? []) as Array<Record<string, any>>).filter((it) => !it.is_voided);
      const charges = r2(activeItems.reduce((s, it) => s + Number(it.line_total) + Number(it.tax_amount), 0));
      return {
        reservation: {
          id: detail.id, reservation_number: detail.reservation_number, status: detail.status, branch_id: detail.branch_id,
          branch_name: detail.branch_name, guest_name: detail.guest_name, company_name: detail.company_name,
          check_in: detail.check_in, check_out: detail.check_out, nights: detail.nights,
        },
        folio: detail.folio,
        items: detail.folio?.items ?? [],
        charges: r2(charges),
        payments: detail.payments,
        receipts: receipts.rows,
        refunds: refunds.rows,
        invoices: invoices.rows,
        deposits: detail.deposits,
        summary: {
          charges: r2(charges),
          paid: detail.paid_amount,
          balance: detail.balance,
          depositsHeld: r2((detail.deposits as Array<Record<string, any>>).reduce((s, d) => s + (Number(d.amount) - Number(d.applied_amount) - Number(d.refunded_amount)), 0)),
        },
      };
    });
  }

  /** بيانات عقد الإقامة للطباعة (عربي/إنجليزي) */
  async contract(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const detail = await this.getReservationInTx(c, auth, id, { ip: null, userAgent: null, requestId: null });
      const branch = await c.query(
        `SELECT name_ar, name_en, vat_number, cr_number, phone, email, address, city, check_in_time, check_out_time, timezone FROM branches WHERE id = $1`,
        [detail.branch_id],
      );
      const guest = detail.guest_id
        ? await c.query(
            `SELECT g.id, g.first_name_ar, g.father_name_ar, g.grandfather_name_ar, g.family_name_ar,
                    g.first_name_en, g.family_name_en, g.phone_country_code, g.phone, g.email, g.guest_type, g.nationality,
                    (SELECT id_type FROM guest_identities gi WHERE gi.guest_id = g.id AND gi.is_primary AND gi.deleted_at IS NULL LIMIT 1) AS id_type,
                    (SELECT id_number_last4 FROM guest_identities gi WHERE gi.guest_id = g.id AND gi.is_primary AND gi.deleted_at IS NULL LIMIT 1) AS id_last4
               FROM guests g WHERE g.id = $1`,
            [detail.guest_id],
          )
        : { rows: [] };
      return {
        title: 'عقد إقامة — Accommodation Contract',
        contract_number: `CTR-${detail.reservation_number}`,
        issued_at: new Date().toISOString(),
        branch: branch.rows[0] ?? null,
        guest: guest.rows[0] ?? null,
        company: detail.company_id ? { id: detail.company_id, name: detail.company_name, contract_number: detail.contract_number } : null,
        stay: {
          check_in: detail.check_in, check_out: detail.check_out, nights: detail.nights, rental_mode: detail.rental_mode,
          booking_type: detail.booking_type, adults: detail.adults, children: detail.children,
        },
        units: detail.units,
        guests: detail.guests,
        financials: detail.financialSummary,
        terms: [
          'يلتزم النزيل باحترام أنظمة الفندق ومواعيد الدخول والخروج.',
          'يُمنع التدخين داخل الوحدات في غير الأماكن المخصصة.',
          'يُسدد أي مبلغ مستحق عند المغادرة أو حسب شروط الشركة المتعاقدة.',
          `موعد الدخول ${branch.rows[0]?.check_in_time ?? '14:00'} وموعد الخروج ${branch.rows[0]?.check_out_time ?? '12:00'}.`,
        ],
        signature_fields: ['توقيع النزيل', 'توقيع موظف الاستقبال', 'ختم المنشأة'],
      };
    });
  }

  async timeline(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT reservation_unit_id, unit_id, unit_code, unit_type_name, unit_status, reservation_status,
                check_in, check_out, rate::float8 AS rate, rental_mode, guest_name
           FROM v_reservation_timeline WHERE reservation_id = $1 ORDER BY check_in, unit_code`,
        [id],
      );
      return { rows: r.rows };
    });
  }

  // ─────────────── رابط تسجيل ذاتي للنزيل (بوابة العملاء) ───────────────
  private portalSecret(): string {
    return (env.BLIND_INDEX_KEY ?? 'malaz-portal-secret') + ':portal-registration';
  }

  async portalLink(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(`SELECT id, tenant_id, branch_id, reservation_number FROM reservations WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const row = r.rows[0] as { id: string; tenant_id: string; branch_id: string; reservation_number: string };
      const payload = Buffer.from(JSON.stringify({ r: row.id, t: row.tenant_id, b: row.branch_id, n: row.reservation_number, exp: Date.now() + 7 * dayMs })).toString('base64url');
      const sig = createHmac('sha256', this.portalSecret()).update(payload).digest('base64url');
      const token = `${payload}.${sig}`;
      const base = process.env.PUBLIC_WEB_URL ?? 'https://app.malaz.local';
      return {
        reservation_id: id,
        reservation_number: row.reservation_number,
        token,
        // الرابط العام: نموذج تسجيل بيانات النزيل (اسم/جوال/بريد/هوية) قبل الوصول
        registration_url: `${base}/guest-registration?token=${encodeURIComponent(token)}`,
        api_registration_url: `/api/v1/public/registration/${encodeURIComponent(token)}`,
        expires_in_days: 7,
      };
    });
  }

  /** استقبال تسجيل النزيل الذاتي عبر الرمز الموقّع (بدون مصادقة) */
  async publicRegister(token: string, input: Record<string, unknown>) {
    let data: { r: string; t: string; b: string; n: string; exp: number };
    try {
      const [payload, sig] = String(token).split('.');
      if (!payload || !sig) throw new Error('bad token');
      const expected = createHmac('sha256', this.portalSecret()).update(payload).digest('base64url');
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('bad sig');
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new AppError('VALIDATION_ERROR', 'رابط التسجيل غير صالح أو منتهي');
    }
    if (!data || !data.r || !data.t || !data.b || typeof data.exp !== 'number' || data.exp < Date.now()) {
      throw new AppError('VALIDATION_ERROR', 'انتهت صلاحية رابط التسجيل');
    }
    const firstNameAr = String(input.firstNameAr ?? '').trim();
    const familyNameAr = String(input.familyNameAr ?? '').trim();
    const phone = input.phone ? String(input.phone).trim() : null;
    const email = input.email ? String(input.email).trim().toLowerCase() : null;
    const idNumber = input.idNumber ? String(input.idNumber).trim() : null;
    const idType = input.idType ? String(input.idType) : 'national_id';
    const nationality = input.nationality ? String(input.nationality).toUpperCase() : 'SA';
    if (!firstNameAr || !familyNameAr) throw new AppError('VALIDATION_ERROR', 'الاسم الأول واسم العائلة مطلوبان');
    const nat = normalizePhone('+966', phone ?? '');

    const ctx = { tenantId: data.t, userId: null, branchIds: [data.b], bypassBranch: false };
    const result = await withTenantTx(ctx, async (c) => {
      const r = await c.query(`SELECT id, guest_id, status FROM reservations WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [data.r, data.t]);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const reservation = r.rows[0] as { id: string; guest_id: string | null; status: string };
      if (!['tentative', 'confirmed'].includes(reservation.status)) throw new AppError('INVALID_TRANSITION', 'الحجز لم يعد يقبل التسجيل الذاتي');
      // إن كان للحجز نزيل مسجَّل: حدّث جهة الاتصال فقط إن كانت فارغة
      if (reservation.guest_id) {
        if (phone || email) {
          await c.query(
            `UPDATE guests SET phone = COALESCE(phone, $2), email = COALESCE(email, $3), updated_at = now() WHERE id = $1`,
            [reservation.guest_id, nat.phone || null, email],
          );
        }
        return { registered: true, guest_id: reservation.guest_id, mode: 'updated_existing' };
      }
      const v = idNumber ? validateIdNumber(idType as IdTypeValue, idNumber, nationality) : { valid: true as const, normalized: '' };
      if (idNumber && !v.valid) throw new AppError('VALIDATION_ERROR', (v as { message?: string }).message ?? 'رقم الهوية غير صالح');
      const g = await c.query<{ id: string }>(
        `INSERT INTO guests (tenant_id, first_name_ar, family_name_ar, guest_type, nationality, phone_country_code, phone, email, country, birth_date, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4::guest_type,$5,$6,$7,$8,'SA',$9::date,'تسجيل ذاتي من بوابة النزيل',$10,$10) RETURNING id`,
        [
          data.t, firstNameAr, familyNameAr,
          nationality === 'SA' ? 'citizen' : ['AE', 'KW', 'QA', 'BH', 'OM'].includes(nationality) ? 'gcc_citizen' : 'visitor',
          nationality, nat.countryCode, nat.phone || null, email, input.birthDate ? String(input.birthDate) : null, null,
        ],
      );
      const guestId = g.rows[0]!.id;
      if (idNumber && v.normalized) {
        const hash = blindIndex(v.normalized);
        const dup = await c.query(`SELECT guest_id FROM guest_identities WHERE id_number_hash = $1 AND id_type = $2::id_type AND is_primary AND deleted_at IS NULL LIMIT 1`, [hash, idType]);
        if (!dup.rows[0]) {
          await c.query(
            `INSERT INTO guest_identities (tenant_id, guest_id, id_type, id_number_encrypted, id_number_hash, id_number_last4, issuing_country, is_primary)
             VALUES ($1,$2,$3::id_type,$4,$5,$6,$7,true)`,
            [data.t, guestId, idType, encryptSecret(v.normalized), hash, v.normalized.slice(-4), nationality],
          );
        }
      }
      await c.query(`UPDATE reservations SET guest_id = $2, updated_at = now() WHERE id = $1`, [reservation.id, guestId]);
      await c.query(
        `INSERT INTO reservation_guests (tenant_id, branch_id, reservation_id, guest_id, guest_role, is_primary)
         VALUES ($1,$2,$3,$4,'primary',true) ON CONFLICT (reservation_id, guest_id) WHERE deleted_at IS NULL DO NOTHING`,
        [data.t, data.b, reservation.id, guestId],
      );
      await c.query(`UPDATE folios SET guest_id = $2 WHERE reservation_id = $1 AND deleted_at IS NULL`, [reservation.id, guestId]);
      return { registered: true, guest_id: guestId, mode: 'created_guest' };
    });
    return { ...result, reservation_number: data.n };
  }

  /** طلب النزيل تسجيل الدخول/الخروج ذاتياً عبر البوابة — يحتاج تأكيد الاستقبال */
  async publicRequestCheckinOut(token: string, action: 'check_in' | 'check_out', input: { notes?: string } = {}) {
    const data = this.verifyPortalToken(token);
    const ctx = { tenantId: data.t, userId: null, branchIds: [data.b], bypassBranch: false };
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(`SELECT id, status FROM reservations WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [data.r, data.t]);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الحجز غير موجود');
      const res = r.rows[0] as { id: string; status: string };
      if (action === 'check_in') {
        if (!['tentative', 'confirmed'].includes(res.status)) throw new AppError('INVALID_TRANSITION', 'لا يمكن طلب تسجيل الدخول في هذه الحالة');
        await c.query(`UPDATE reservations SET self_checkin_requested_at = now(), updated_at = now() WHERE id = $1`, [res.id]);
      } else {
        if (res.status !== 'checked_in') throw new AppError('INVALID_TRANSITION', 'لا يمكن طلب تسجيل الخروج قبل تسجيل الدخول');
        await c.query(`UPDATE reservations SET self_checkout_requested_at = now(), updated_at = now() WHERE id = $1`, [res.id]);
      }
      await c.query(
        `INSERT INTO notifications (tenant_id, branch_id, user_id, title, body, category, channel, status, data)
         VALUES ($1,$2,NULL,$3,$4,'frontdesk','in_app','pending',$5::jsonb)`,
        [data.t, data.b, action === 'check_in' ? 'طلب تسجيل دخول ذاتي' : 'طلب تسجيل خروج ذاتي', input.notes ?? `الحجز ${data.n}`, JSON.stringify({ reservation_id: res.id, action })],
      );
      return { requested: true, action, reservation_id: res.id, reservation_number: data.n };
    });
  }

  private verifyPortalToken(token: string): { r: string; t: string; b: string; n: string; exp: number } {
    try {
      const [payload, sig] = String(token).split('.');
      if (!payload || !sig) throw new Error('bad token');
      const expected = createHmac('sha256', this.portalSecret()).update(payload).digest('base64url');
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('bad sig');
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { r: string; t: string; b: string; n: string; exp: number };
      if (!data || !data.r || !data.t || !data.b || typeof data.exp !== 'number' || data.exp < Date.now()) throw new Error('expired');
      return data;
    } catch {
      throw new AppError('VALIDATION_ERROR', 'رابط التسجيل غير صالح أو منتهي');
    }
  }

  // ───────────────────────── شريط حالة التكاملات ─────────────────────────
  async integrationStatus(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, branch_id, provider, category, name_ar, name_en, status, last_status, last_sync_at, is_active, sort_order,
                COALESCE((SELECT error_message FROM integration_logs il WHERE il.integration_id = integrations.id
                           ORDER BY created_at DESC LIMIT 1), NULL) AS last_error,
                (SELECT count(*)::int FROM integration_logs il WHERE il.integration_id = integrations.id AND il.status = 'failed'
                   AND il.created_at > now() - interval '24 hours') AS failures_24h
           FROM integrations WHERE deleted_at IS NULL ORDER BY sort_order, name_ar`,
      );
      const items = r.rows.map((row) => {
        const s = row as Record<string, any>;
        const healthy = s.status === 'connected' && s.last_status === 'success';
        const color = healthy ? 'green' : (s.status === 'disabled' || s.status === 'disconnected') ? 'gray' : 'red';
        return { ...s, healthy, color, status_label_ar: healthy ? 'متصل' : s.status === 'error' ? 'خطأ' : s.status === 'disabled' ? 'معطّل' : s.status === 'disconnected' ? 'غير متصل' : s.status };
      });
      return {
        items,
        summary: {
          total: items.length,
          green: items.filter((i) => i.color === 'green').length,
          red: items.filter((i) => i.color === 'red').length,
          gray: items.filter((i) => i.color === 'gray').length,
        },
      };
    });
  }
}
