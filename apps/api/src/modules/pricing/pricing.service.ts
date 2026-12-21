/**
 * خدمة التسعير: تحميل بيانات نوع الوحدة/الخطط/المواسم/العروض/الضريبة/الشركة من القاعدة
 * (داخل سياق RLS) ثم استدعاء المحرّك النقي، وإدارة CRUD لخطط الأسعار والمواسم والعروض والملفات الضريبية.
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx, type DbClient } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import type { AuthContext } from '../access/access.types';
import {
  calculatePrice,
  PricingInputError,
  type PricingEngineResult,
  type PricingCompanyContract,
  type PricingRatePlan,
  type PricingSeason,
  type PricingPromotion,
  type PricingTaxProfile,
  type PricingUnitType,
  type RentalModeValue,
} from './pricing.engine';

export interface QuoteInput {
  unitTypeId: string;
  checkIn: string;
  checkOut: string;
  rentalMode?: RentalModeValue;
  guests?: number;
  companyId?: string;
  promoCode?: string;
  ratePlanId?: string;
  occupancyRate?: number;
}

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class PricingService {
  // ───────────────────────── حاسبة السعر ─────────────────────────
  async quote(auth: AuthContext, input: QuoteInput): Promise<PricingEngineResult & { unitType: { id: string; code: string; name_ar: string } }> {
    if (!DATE_RE.test(input.checkIn) || !DATE_RE.test(input.checkOut)) {
      throw new AppError('VALIDATION_ERROR', 'التواريخ يجب أن تكون بصيغة YYYY-MM-DD');
    }
    const branchId = auth.branchId ?? auth.allowedBranchIds[0];
    if (!branchId) throw new AppError('BRANCH_FORBIDDEN', 'لا يوجد فرع متاح');
    const data = await withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const ut = await c.query<PricingUnitType & { id: string; code: string; name_ar: string }>(
        `SELECT id, code, name_ar, base_guests, max_guests, base_price_daily::float8 AS base_price_daily,
                base_price_monthly::float8 AS base_price_monthly, base_price_yearly::float8 AS base_price_yearly,
                extra_guest_price::float8 AS extra_guest_price
           FROM unit_types WHERE id = $1 AND deleted_at IS NULL`,
        [input.unitTypeId],
      );
      if (!ut.rows[0]) throw new AppError('NOT_FOUND', 'نوع الوحدة غير موجود');
      const plans = await c.query(
        `SELECT id, code, name_ar, rental_mode, base_price::float8 AS base_price, weekly_price::float8 AS weekly_price,
                monthly_price::float8 AS monthly_price, yearly_price::float8 AS yearly_price, weekend_price::float8 AS weekend_price,
                weekend_days, extra_guest_price::float8 AS extra_guest_price, min_nights,
                valid_from::text AS valid_from, valid_to::text AS valid_to, company_id, company_contract_id, is_active
           FROM rate_plans WHERE unit_type_id = $1 AND branch_id = $2 AND deleted_at IS NULL ORDER BY created_at`,
        [input.unitTypeId, branchId],
      );
      const seasons = await c.query(
        `SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, adjustment_type, adjustment_value::float8 AS adjustment_value,
                adjustment_amount_type, weekend_adjustment_value::float8 AS weekend_adjustment_value, weekend_days, unit_type_id, priority, is_active
           FROM seasons WHERE branch_id = $1 AND deleted_at IS NULL AND is_active
             AND (unit_type_id IS NULL OR unit_type_id = $2)`,
        [branchId, input.unitTypeId],
      );
      const promos = await c.query(
        `SELECT id, code, name_ar, discount_type, discount_value::float8 AS discount_value, min_nights,
                max_discount::float8 AS max_discount, starts_at::text AS starts_at, ends_at::text AS ends_at, is_active
           FROM promotions WHERE branch_id = $1 AND deleted_at IS NULL AND is_active`,
        [branchId],
      );
      const tax = await c.query(
        `SELECT id, name, vat_rate::float8 AS vat_rate, prices_include_vat, rounding_mode,
                extra_fee_name, extra_fee_type, extra_fee_value::float8 AS extra_fee_value, extra_fee_taxable, extra_fee_min_nights
           FROM tax_profiles WHERE branch_id = $1 AND deleted_at IS NULL AND is_active
          ORDER BY is_default DESC, created_at LIMIT 1`,
        [branchId],
      );
      let company = null as { id: string; name_ar: string } | null;
      let contract: PricingCompanyContract | null = null;
      if (input.companyId) {
        const co = await c.query(`SELECT id, name_ar FROM companies WHERE id = $1 AND deleted_at IS NULL`, [input.companyId]);
        if (!co.rows[0]) throw new AppError('NOT_FOUND', 'الشركة غير موجودة');
        company = co.rows[0] as { id: string; name_ar: string };
        const ct = await c.query(
          `SELECT id, discount_type, discount_value::float8 AS discount_value, special_rates, start_date::text AS start_date, end_date::text AS end_date
             FROM company_contracts
            WHERE company_id = $1 AND deleted_at IS NULL AND status = 'active'
              AND (branch_id = $2 OR branch_id IS NULL)
              AND start_date <= $3::date AND end_date >= $4::date
            ORDER BY branch_id NULLS LAST, start_date DESC LIMIT 1`,
          [input.companyId, branchId, input.checkIn, input.checkOut],
        );
        contract = (ct.rows[0] as PricingCompanyContract | undefined) ?? null;
      }
      return { ut: ut.rows[0]!, plans: plans.rows as PricingRatePlan[], seasons: seasons.rows as PricingSeason[], promos: promos.rows as PricingPromotion[], tax: tax.rows[0] as PricingTaxProfile | undefined, company, contract };
    });
    if (!data.tax) throw new AppError('NOT_FOUND', 'لا يوجد ملف ضريبي نشط لهذا الفرع');

    try {
      const result = calculatePrice({
        unitType: data.ut,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        rentalMode: input.rentalMode ?? 'daily',
        guests: input.guests,
        ratePlans: data.plans,
        seasons: data.seasons,
        promotions: data.promos,
        taxProfile: data.tax,
        company: data.company,
        companyContract: data.contract,
        promoCode: input.promoCode ?? null,
        ratePlanId: input.ratePlanId ?? null,
        occupancyRate: input.occupancyRate ?? null,
      });
      return { ...result, unitType: { id: data.ut.id, code: data.ut.code, name_ar: data.ut.name_ar } };
    } catch (e) {
      if (e instanceof PricingInputError) throw new AppError('VALIDATION_ERROR', e.message, { code: e.code });
      throw e;
    }
  }

  // ───────────────────────── CRUD: خطط الأسعار ─────────────────────────
  async listRatePlans(auth: AuthContext, unitTypeId?: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT rp.id, rp.code, rp.name_ar, rp.name_en, rp.rental_mode, rp.base_price::float8 AS base_price,
                rp.weekly_price::float8 AS weekly_price, rp.monthly_price::float8 AS monthly_price,
                rp.yearly_price::float8 AS yearly_price, rp.weekend_price::float8 AS weekend_price, rp.weekend_days,
                rp.extra_guest_price::float8 AS extra_guest_price, rp.min_nights, rp.valid_from::text AS valid_from, rp.valid_to::text AS valid_to,
                rp.company_id, rp.company_contract_id, rp.is_active, rp.branch_id, rp.unit_type_id,
                ut.code AS unit_type_code, ut.name_ar AS unit_type_name, b.name_ar AS branch_name
           FROM rate_plans rp JOIN unit_types ut ON ut.id = rp.unit_type_id JOIN branches b ON b.id = rp.branch_id
          WHERE rp.deleted_at IS NULL ${unitTypeId ? 'AND rp.unit_type_id = $1' : ''}
          ORDER BY ut.sort_order, ut.code, rp.rental_mode`,
        unitTypeId ? [unitTypeId] : [],
      );
      return { data: r.rows };
    });
  }

  async createRatePlan(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return this.write(auth, meta, 'rate_plans', input, async (c, v) => {
      if (v.valid_from && v.valid_to && String(v.valid_to) < String(v.valid_from)) {
        throw new AppError('VALIDATION_ERROR', 'تاريخ نهاية صلاحية الخطة قبل بدايتها');
      }
      const dup = await c.query(`SELECT 1 FROM rate_plans WHERE branch_id = $1 AND unit_type_id = $2 AND code = $3 AND deleted_at IS NULL`, [v.branch_id, v.unit_type_id, v.code]);
      if (dup.rowCount) throw new AppError('CONFLICT', 'رمز خطة السعر مستخدم لهذا النوع');
      const r = await c.query<{ id: string }>(
        `INSERT INTO rate_plans (tenant_id, branch_id, unit_type_id, code, name_ar, name_en, rental_mode, base_price, weekly_price,
                                 monthly_price, yearly_price, weekend_price, weekend_days, extra_guest_price, min_nights, valid_from, valid_to,
                                 company_id, company_contract_id, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21) RETURNING id`,
        [v.tenant_id, v.branch_id, v.unit_type_id, v.code, v.name_ar, v.name_en ?? null, v.rental_mode ?? 'daily',
          v.base_price ?? 0, v.weekly_price ?? null, v.monthly_price ?? null, v.yearly_price ?? null, v.weekend_price ?? null,
          v.weekend_days ?? [4, 5], v.extra_guest_price ?? 0, v.min_nights ?? 1, v.valid_from ?? null, v.valid_to ?? null,
          v.company_id ?? null, v.company_contract_id ?? null, v.is_active ?? true, auth.user.id],
      );
      return r.rows[0]!.id;
    }, 'rates.create');
  }

  async updateRatePlan(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return this.writeExisting(auth, meta, 'rate_plans', id, input, ['code', 'name_ar', 'name_en', 'rental_mode', 'base_price', 'weekly_price', 'monthly_price', 'yearly_price', 'weekend_price', 'weekend_days', 'extra_guest_price', 'min_nights', 'valid_from', 'valid_to', 'company_id', 'company_contract_id', 'is_active'], 'rates.update', (m) => {
      if (m.valid_from && m.valid_to && String(m.valid_to) < String(m.valid_from)) {
        throw new AppError('VALIDATION_ERROR', 'تاريخ نهاية صلاحية الخطة قبل بدايتها');
      }
    });
  }

  async deleteRatePlan(auth: AuthContext, id: string, meta: Meta) {
    return this.softDelete(auth, meta, 'rate_plans', id, 'rates.update');
  }

  // ───────────────────────── CRUD: المواسم ─────────────────────────
  async listSeasons(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT s.id, s.name, s.start_date::text AS start_date, s.end_date::text AS end_date, s.adjustment_type,
                s.adjustment_value::float8 AS adjustment_value, s.adjustment_amount_type,
                s.weekend_adjustment_value::float8 AS weekend_adjustment_value, s.weekend_days, s.unit_type_id,
                s.priority, s.is_active, s.branch_id, b.name_ar AS branch_name, ut.name_ar AS unit_type_name
           FROM seasons s JOIN branches b ON b.id = s.branch_id LEFT JOIN unit_types ut ON ut.id = s.unit_type_id
          WHERE s.deleted_at IS NULL ORDER BY s.priority DESC, s.start_date`,
      );
      return { data: r.rows };
    });
  }

  async createSeason(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return this.write(auth, meta, 'seasons', input, async (c, v) => {
      if (!v.start_date || !v.end_date) throw new AppError('VALIDATION_ERROR', 'تاريخ البداية والنهاية مطلوبان');
      if (String(v.start_date) > String(v.end_date)) throw new AppError('VALIDATION_ERROR', 'تاريخ النهاية قبل البداية');
      const r = await c.query<{ id: string }>(
        `INSERT INTO seasons (tenant_id, branch_id, name, start_date, end_date, adjustment_type, adjustment_value,
                              adjustment_amount_type, weekend_adjustment_value, weekend_days, unit_type_id, priority, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
        [v.tenant_id, v.branch_id, v.name, v.start_date, v.end_date, v.adjustment_type ?? 'percent', v.adjustment_value ?? 0,
          v.adjustment_amount_type ?? false, v.weekend_adjustment_value ?? 0, v.weekend_days ?? [4, 5], v.unit_type_id ?? null,
          v.priority ?? 0, v.is_active ?? true, auth.user.id],
      );
      return r.rows[0]!.id;
    }, 'rates.season.create');
  }

  async updateSeason(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return this.writeExisting(auth, meta, 'seasons', id, input, ['name', 'start_date', 'end_date', 'adjustment_type', 'adjustment_value', 'adjustment_amount_type', 'weekend_adjustment_value', 'weekend_days', 'unit_type_id', 'priority', 'is_active'], 'rates.season.update', (m) => {
      if (String(m.start_date) > String(m.end_date)) throw new AppError('VALIDATION_ERROR', 'تاريخ النهاية قبل البداية');
    });
  }

  async deleteSeason(auth: AuthContext, id: string, meta: Meta) {
    return this.softDelete(auth, meta, 'seasons', id, 'rates.season.update');
  }

  // ───────────────────────── CRUD: العروض ─────────────────────────
  async listPromotions(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT p.id, p.code, p.name_ar, p.name_en, p.discount_type, p.discount_value::float8 AS discount_value,
                p.min_nights, p.max_discount::float8 AS max_discount, p.starts_at::text AS starts_at, p.ends_at::text AS ends_at,
                p.is_active, p.branch_id, b.name_ar AS branch_name
           FROM promotions p JOIN branches b ON b.id = p.branch_id
          WHERE p.deleted_at IS NULL ORDER BY p.created_at DESC`,
      );
      return { data: r.rows };
    });
  }

  async createPromotion(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return this.write(auth, meta, 'promotions', input, async (c, v) => {
      if (v.discount_type === 'percent' && Number(v.discount_value) > 100) throw new AppError('VALIDATION_ERROR', 'نسبة الخصم > 100');
      if (v.starts_at && v.ends_at && new Date(String(v.ends_at)).getTime() < new Date(String(v.starts_at)).getTime()) {
        throw new AppError('VALIDATION_ERROR', 'نهاية العرض قبل بدايته');
      }
      const r = await c.query<{ id: string }>(
        `INSERT INTO promotions (tenant_id, branch_id, code, name_ar, name_en, discount_type, discount_value, min_nights,
                                 max_discount, starts_at, ends_at, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) RETURNING id`,
        [v.tenant_id, v.branch_id, v.code, v.name_ar, v.name_en ?? null, v.discount_type ?? 'percent', v.discount_value ?? 0,
          v.min_nights ?? 1, v.max_discount ?? null, v.starts_at ?? null, v.ends_at ?? null, v.is_active ?? true, auth.user.id],
      );
      return r.rows[0]!.id;
    }, 'promotions.create');
  }

  async updatePromotion(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return this.writeExisting(auth, meta, 'promotions', id, input, ['code', 'name_ar', 'name_en', 'discount_type', 'discount_value', 'min_nights', 'max_discount', 'starts_at', 'ends_at', 'is_active'], 'promotions.update', (m) => {
      if (m.discount_type === 'percent' && Number(m.discount_value) > 100) throw new AppError('VALIDATION_ERROR', 'نسبة الخصم > 100');
      if (m.starts_at && m.ends_at && new Date(String(m.ends_at)).getTime() < new Date(String(m.starts_at)).getTime()) {
        throw new AppError('VALIDATION_ERROR', 'نهاية العرض قبل بدايته');
      }
    });
  }

  async deletePromotion(auth: AuthContext, id: string, meta: Meta) {
    return this.softDelete(auth, meta, 'promotions', id, 'promotions.delete');
  }

  // ───────────────────────── CRUD: الملفات الضريبية ─────────────────────────
  async listTaxProfiles(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, name, vat_number, vat_rate::float8 AS vat_rate, prices_include_vat, rounding_mode,
                extra_fee_name, extra_fee_type, extra_fee_value::float8 AS extra_fee_value, extra_fee_taxable, extra_fee_min_nights,
                is_default, is_active, branch_id
           FROM tax_profiles WHERE deleted_at IS NULL ORDER BY branch_id, is_default DESC`,
      );
      return { data: r.rows };
    });
  }

  async updateTaxProfile(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return this.writeExisting(auth, meta, 'tax_profiles', id, input, ['name', 'vat_number', 'vat_rate', 'prices_include_vat', 'rounding_mode', 'extra_fee_name', 'extra_fee_type', 'extra_fee_value', 'extra_fee_taxable', 'extra_fee_min_nights', 'is_default', 'is_active'], 'tax_profiles.manage', (m) => {
      if (m.vat_number !== null && m.vat_number !== undefined && !/^\d{15}$/.test(String(m.vat_number))) {
        throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
      }
    });
  }

  async createTaxProfile(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return this.write(auth, meta, 'tax_profiles', input, async (c, v) => {
      if (v.vat_number && !/^\d{15}$/.test(String(v.vat_number))) throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
      const r = await c.query<{ id: string }>(
        `INSERT INTO tax_profiles (tenant_id, branch_id, name, vat_number, vat_rate, prices_include_vat, rounding_mode,
                                   extra_fee_name, extra_fee_type, extra_fee_value, extra_fee_taxable, extra_fee_min_nights,
                                   is_default, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15) RETURNING id`,
        [v.tenant_id, v.branch_id, v.name, v.vat_number ?? null, v.vat_rate ?? 15, v.prices_include_vat ?? false, v.rounding_mode ?? 'half_up',
          v.extra_fee_name ?? null, v.extra_fee_type ?? 'none', v.extra_fee_value ?? 0, v.extra_fee_taxable ?? true, v.extra_fee_min_nights ?? 1,
          v.is_default ?? false, v.is_active ?? true, auth.user.id],
      );
      return r.rows[0]!.id;
    }, 'tax_profiles.manage');
  }

  // ───────────────────────── أدوات CRUD مشتركة ─────────────────────────
  private async write(
    auth: AuthContext,
    meta: Meta,
    table: string,
    input: Record<string, unknown>,
    fn: (c: DbClient, v: Record<string, unknown>) => Promise<string>,
    action: string,
  ) {
    const branchId = String(input.branch_id ?? auth.branchId ?? auth.allowedBranchIds[0] ?? '');
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const v = { ...input, branch_id: branchId, tenant_id: auth.user.tenantId };
      const id = await fn(c, v);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, { action, entityType: table, entityId: id, after: v });
      return { id };
    });
  }

  private async writeExisting(
    auth: AuthContext,
    meta: Meta,
    table: string,
    id: string,
    input: Record<string, unknown>,
    allowedCols: string[],
    action: string,
    validate?: (merged: Record<string, unknown>) => void,
  ) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'السجل غير موجود');
      if (validate) {
        // لا تُطمس القيم الحالية بمفاتيح DTO غير المُرسلة (undefined) في الطلب الجزئي
        const merged: Record<string, unknown> = { ...(before.rows[0] as Record<string, unknown>) };
        for (const [k, v] of Object.entries(input)) if (v !== undefined) merged[k] = v;
        validate(merged);
      }
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      for (const col of allowedCols) {
        if (input[col] !== undefined) sets.push(`${col} = ${push(input[col])}`);
      }
      if (sets.length === 0) return before.rows[0];
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idp = push(id);
      await c.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      const after = await c.query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action, entityType: table, entityId: id, before: before.rows[0], after: after.rows[0] });
      return after.rows[0];
    });
  }

  private async softDelete(auth: AuthContext, meta: Meta, table: string, id: string, action: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM ${table} WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'السجل غير موجود');
      await c.query(`UPDATE ${table} SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action, entityType: table, entityId: id, before: before.rows[0], after: { deleted: true } });
      return { ok: true };
    });
  }
}
