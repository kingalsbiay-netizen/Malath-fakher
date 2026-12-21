import { describe, expect, it } from 'vitest';
import {
  calculatePrice,
  nightsBetween,
  isoWeekday,
  type PricingEngineInput,
  type PricingRatePlan,
  type PricingSeason,
  type PricingPromotion,
  type PricingTaxProfile,
} from '../../src/modules/pricing/pricing.engine.ts';
import {
  allowedTransitions,
  canTransitionCleaning,
  evaluateTransition,
} from '../../src/modules/property/unit-state.machine.ts';

const unitType = {
  id: 'ut-1',
  code: 'STD',
  name_ar: 'ستاندرد',
  base_guests: 2,
  max_guests: 4,
  base_price_daily: 350,
  base_price_monthly: 8000,
  base_price_yearly: 80000,
  extra_guest_price: 50,
};

const taxProfile: PricingTaxProfile = {
  id: 'tax-1',
  name: 'VAT',
  vat_rate: 15,
  prices_include_vat: false,
  rounding_mode: 'half_up',
  extra_fee_name: null,
  extra_fee_type: 'none',
  extra_fee_value: 0,
  extra_fee_taxable: true,
  extra_fee_min_nights: 1,
};

const baseInput: PricingEngineInput = {
  unitType,
  checkIn: '2026-06-07',
  checkOut: '2026-06-09',
  rentalMode: 'daily',
  ratePlans: [],
  seasons: [],
  promotions: [],
  taxProfile,
};

const dailyPlan: PricingRatePlan = {
  id: 'rp-1',
  code: 'RP-D',
  name_ar: 'يومي',
  rental_mode: 'daily',
  base_price: 350,
  weekly_price: null,
  monthly_price: null,
  yearly_price: null,
  weekend_price: 402.5,
  weekend_days: [4, 5],
  extra_guest_price: 0,
  min_nights: 1,
  valid_from: null,
  valid_to: null,
  company_id: null,
  company_contract_id: null,
  is_active: true,
};

const season: PricingSeason = {
  id: 's-1',
  name: 'رمضان',
  start_date: '2026-06-01',
  end_date: '2026-06-30',
  adjustment_type: 'percent',
  adjustment_value: 25,
  adjustment_amount_type: false,
  weekend_adjustment_value: 0,
  weekend_days: [4, 5],
  unit_type_id: null,
  priority: 1,
  is_active: true,
};

const promo: PricingPromotion = {
  id: 'p-1',
  code: 'P10',
  name_ar: 'خصم',
  discount_type: 'percent',
  discount_value: 10,
  min_nights: 2,
  max_discount: 50,
  starts_at: null,
  ends_at: null,
  is_active: true,
};

describe('Pricing engine (unit)', () => {
  it('يحسب الليالي وأساس الإيجار والضريبة 15%', () => {
    expect(nightsBetween('2026-06-07', '2026-06-09')).toBe(2);
    expect(isoWeekday('2026-06-04')).toBe(4);
    const r = calculatePrice(baseInput);
    expect(r.nights).toBe(2);
    expect(r.roomSubtotal).toBe(700);
    expect(r.vatAmount).toBe(105);
    expect(r.grandTotal).toBe(805);
    expect(r.averagePerNight).toBe(402.5);
  });

  it('يطبق سعر نهاية الأسبوع (الخميس/الجمعة)', () => {
    const r = calculatePrice({ ...baseInput, checkIn: '2026-06-04', checkOut: '2026-06-06', ratePlans: [dailyPlan] });
    expect(r.roomSubtotal).toBe(805);
    expect(r.nightsBreakdown.every((n) => n.isWeekend && n.base === 402.5)).toBe(true);
  });

  it('يطبق الموسم النسبي', () => {
    const r = calculatePrice({ ...baseInput, seasons: [season] });
    expect(r.seasonAdjustmentTotal).toBe(175);
    expect(r.subtotalBeforeTax).toBe(875);
    expect(r.vatAmount).toBe(131.25);
    expect(r.grandTotal).toBe(1006.25);
  });

  it('يطبق العرض مع سقف الخصم ويتجاهل كوداً غير مطابق', () => {
    const withPromo = calculatePrice({ ...baseInput, promotions: [promo] });
    expect(withPromo.promotionDiscount).toBe(50);
    expect(withPromo.grandTotal).toBe(747.5);
    const noMatch = calculatePrice({ ...baseInput, promotions: [promo], promoCode: 'NOPE' });
    expect(noMatch.promotionDiscount).toBe(0);
    expect(noMatch.grandTotal).toBe(805);
    expect(noMatch.warnings.length).toBeGreaterThanOrEqual(1);
  });

  it('الإيجار الشهري يوزّع 8000 على 30 ليلة بلا فقدان هللة', () => {
    const r = calculatePrice({ ...baseInput, checkIn: '2026-06-01', checkOut: '2026-07-01', rentalMode: 'monthly' });
    expect(r.nights).toBe(30);
    expect(r.roomSubtotal).toBe(8000);
    expect(r.vatAmount).toBe(1200);
    expect(r.grandTotal).toBe(9200);
  });

  it('الرسوم الإضافية والضريبة الشاملة', () => {
    const r = calculatePrice({ ...baseInput, taxProfile: { ...taxProfile, extra_fee_type: 'percent', extra_fee_value: 5, extra_fee_min_nights: 0 } });
    expect(r.extraFee).toBe(35);
    expect(r.taxableBase).toBe(735);
    expect(r.vatAmount).toBe(110.25);
    expect(r.grandTotal).toBe(845.25);
    const included = calculatePrice({ ...baseInput, taxProfile: { ...taxProfile, prices_include_vat: true } });
    expect(included.grandTotal).toBe(700);
    expect(Math.round(included.vatAmount * 100) / 100).toBe(91.3);
  });
});

describe('Unit state machine (unit)', () => {
  it('يمنع تغيير الحالة اليدوي للوحدة المشغولة', () => {
    expect(evaluateTransition('occupied', 'out_of_order', 'manual', 'محاولة').code).toBe('MANUAL_FORBIDDEN');
    expect(evaluateTransition('vacant_clean', 'occupied', 'manual').code).toBe('MANUAL_FORBIDDEN');
  });

  it('يتطلب سبباً للانتقال الحساس (خارج الخدمة/الصيانة)', () => {
    expect(evaluateTransition('vacant_clean', 'out_of_order', 'manual').code).toBe('REASON_REQUIRED');
    expect(evaluateTransition('vacant_clean', 'out_of_order', 'manual', 'x').code).toBe('REASON_REQUIRED');
    expect(evaluateTransition('vacant_clean', 'out_of_order', 'manual', 'تسرب مياه').allowed).toBe(true);
  });

  it('يحسب الأهداف المسموحة ويسمح بانتقالات التنظيف', () => {
    const allowed = allowedTransitions('vacant_clean', 'manual');
    expect(allowed).toContain('vacant_dirty');
    expect(allowed).toContain('maintenance');
    expect(allowed).not.toContain('occupied');
    expect(canTransitionCleaning('dirty', 'inspected')).toBe(true);
    expect(canTransitionCleaning('clean', 'dirty')).toBe(true);
  });
});
