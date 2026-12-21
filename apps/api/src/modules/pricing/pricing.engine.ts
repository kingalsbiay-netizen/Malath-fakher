/**
 * محرّك التسعير (Pricing Engine) — وحدة نقية بلا اتصال قاعدة بيانات (يسهل اختبارها).
 *
 * المدخلات: نوع وحدة + تواريخ الدخول/الخروج (تواريخ محلية بتوقيت الفرع YYYY-MM-DD) + نمط الإيجار
 *           (daily | monthly | yearly) + شركة اختيارية + احتلال اختياري + عدد الضيوف + كود عرض.
 * المسار التحليلي لكل ليلة:
 *   1) السعر الأساسي للليلة:
 *        - daily: خطة يومية أو base_price_daily، مع weekend_price إن كان اليوم من weekend_days
 *        - monthly/yearly: تقسيم إجمالي الفترة على عدد الليالي (سعر الإيجار الكلي ÷ الليالي)
 *          مع fallback على plan monthly_price/yearly_price ثم unit_type.base_price_monthly/yearly ثم daily×30/365
 *   2) المواسم: كل الليالي الواقعة ضمن [start_date, end_date] (تواريخ شاملة) تُعدَّل:
 *        - priority الأكبر يفوز عند التعدد (التعادل: الأطول مدة يفوز)
 *        - adjustment_type='percent' مع adjustment_amount_type=false → نسبة %
 *        - adjustment_amount_type=true (أو adjustment_type='amount') → مبلغ ثابت لكل ليلة
 *        - weekend_adjustment_value (نسبة %) يُطبَّق فقط على أيام weekend_days داخل الموسم
 *   3) عقد الشركة (اختياري): discount_type percent/amount + special_rates {unitTypeCode: price} لليالي
 *   4) العروض (اختياري): تنطبق إذا كانت مدة الإقامة ≥ min_nights وضمن [starts_at, ends_at] (إن وُجد)
 *      و (اختياري) كود العرض يطابق code؛ خصم percent مع سقف max_discount أو مبلغ ثابت.
 *   5) الضريبة من الملف الضريبي (ملف الفرع/مخصص): VAT% + رسوم أخرى (percent أو per_night)
 *      مع prices_include_vat: إن كانت الأسعار شاملة الضريبة تُستخرج الضريبة من الإجمالي (ضريبة مدوّرة عكسياً).
 *
 * كل الحسابات بالريال بدقة 2 خانة (تقريب half-up عبر Math.round مع EPSILON).
 */
export type RentalModeValue = 'daily' | 'monthly' | 'yearly';
export type DiscountTypeValue = 'percent' | 'amount';

export interface PricingRatePlan {
  id: string;
  code: string;
  name_ar: string;
  rental_mode: RentalModeValue;
  base_price: number;
  weekly_price: number | null;
  monthly_price: number | null;
  yearly_price: number | null;
  weekend_price: number | null;
  weekend_days: number[]; // 4=الخميس، 5=الجمعة (ISO: 1=الاثنين)
  extra_guest_price: number;
  min_nights: number;
  valid_from: string | null;
  valid_to: string | null;
  company_id: string | null;
  company_contract_id: string | null;
  is_active: boolean;
}

export interface PricingUnitType {
  id: string;
  code: string;
  name_ar: string;
  base_guests: number;
  max_guests: number;
  base_price_daily: number;
  base_price_monthly: number | null;
  base_price_yearly: number | null;
  extra_guest_price: number;
}

export interface PricingSeason {
  id: string;
  name: string;
  start_date: string;
  end_date: string;
  adjustment_type: DiscountTypeValue;
  adjustment_value: number;
  adjustment_amount_type: boolean;
  weekend_adjustment_value: number;
  weekend_days: number[];
  unit_type_id: string | null;
  priority: number;
  is_active: boolean;
}

export interface PricingPromotion {
  id: string;
  code: string;
  name_ar: string;
  discount_type: DiscountTypeValue;
  discount_value: number;
  min_nights: number;
  max_discount: number | null;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
}

export interface PricingTaxProfile {
  id: string;
  name: string;
  vat_rate: number;
  prices_include_vat: boolean;
  rounding_mode: 'half_up' | 'bankers';
  extra_fee_name: string | null;
  extra_fee_type: 'none' | 'percent' | 'per_night';
  extra_fee_value: number;
  extra_fee_taxable: boolean;
  extra_fee_min_nights: number;
}

export interface PricingCompanyContract {
  id: string;
  discount_type: DiscountTypeValue | null;
  discount_value: number | null;
  special_rates: Record<string, number> | null;
  start_date: string;
  end_date: string;
}

export interface PricingCompany {
  id: string;
  name_ar: string;
}

export interface PricingEngineInput {
  unitType: PricingUnitType;
  checkIn: string; // YYYY-MM-DD (محلي)
  checkOut: string; // YYYY-MM-DD (محلي، exclusive)
  rentalMode: RentalModeValue;
  guests?: number;
  ratePlans: PricingRatePlan[];
  seasons: PricingSeason[];
  promotions: PricingPromotion[];
  taxProfile: PricingTaxProfile;
  company?: PricingCompany | null;
  companyContract?: PricingCompanyContract | null;
  occupancyRate?: number | null; // 0..100 (معلوماتي/لمحرّك التسعير الديناميكي المستقل)
  promoCode?: string | null;
  /** خيارات إضافية: تحديد خطة يدوياً (rate_plan_id) */
  ratePlanId?: string | null;
}

export interface NightBreakdown {
  date: string;
  /** ISO day-of-week: 1=الاثنين … 7=الأحد */
  weekday: number;
  isWeekend: boolean;
  base: number;
  /** اسم الموسم المطبَّق (أعلى أولوية) أو null */
  season: string | null;
  seasonAdjustment: number;
  weekendAdjustment: number;
  contractAdjustment: number;
  /** السعر النهائي لليلة بعد المواسم/العقد (قبل الضريبة) */
  final: number;
}

export interface PricingEngineResult {
  checkIn: string;
  checkOut: string;
  nights: number;
  rentalMode: RentalModeValue;
  ratePlan: { id: string; code: string; name_ar: string } | null;
  nightsBreakdown: NightBreakdown[];
  /** مجموع أسعار الليالي قبل الخصومات */
  roomSubtotal: number;
  /** تعديلات المواسم (موجبة = زيادة، سالبة = نقص — نعرضها كمجموع) */
  seasonAdjustmentTotal: number;
  /** خصم العقد */
  contractDiscount: number;
  /** خصم العرض المطبَّق (بما فيه سقف max_discount) */
  promotionDiscount: number;
  promotion: { code: string; name_ar: string } | null;
  /** صافي السعر بعد المواسم + العقد + الضيف الإضافي (قبل خصم العرض) */
  effectiveBeforePromo: number;
  /** ضيف إضافي (إن تجاوز guests حد base_guests) */
  extraGuestCharge: number;
  /** الإجمالي قبل الضريبة والرسوم (بعد كل الخصومات) */
  subtotalBeforeTax: number;
  /** رسوم أخرى (خدمة/بلدية/نظافة) قبل الضريبة */
  extraFee: number;
  /** وعاء الضريبة (يختلف إن كانت الأسعار شاملة الضريبة) */
  taxableBase: number;
  /** ضريبة القيمة المضافة */
  vatAmount: number;
  /** إجمالي الضريبة = VAT + الرسوم (إن كانت غير خاضعة) — نعرضها منفصلة صراحة */
  taxTotal: number;
  /** الإجمالي النهائي المطلوب */
  grandTotal: number;
  /** متوسط السعر لليلة */
  averagePerNight: number;
  taxProfile: { id: string; name: string; vat_rate: number; prices_include_vat: boolean };
  warnings: string[];
}

// ─────────────────────────── أدوات مساعدة ───────────────────────────

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const clamp0 = (n: number): number => (n < 0 ? 0 : n);

/** عدد الليالي بين تاريخين محليين (بدون مناطق زمنية لتفادي انزياح DST/UTC) */
export function nightsBetween(checkIn: string, checkOut: string): number {
  const a = Date.parse(`${checkIn}T00:00:00Z`);
  const b = Date.parse(`${checkOut}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  return Math.round((b - a) / 86_400_000);
}

export function addDays(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  return new Date(t + days * 86_400_000).toISOString().slice(0, 10);
}

/** يوم الأسبوع بتسمية ISO: 1=الاثنين … 7=الأحد */
export function isoWeekday(date: string): number {
  const js = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0=الأحد
  return js === 0 ? 7 : js;
}

/** أحجام الإيجار الشهري/السنوي: أسعار كاملة تُقسَّم على ليالي الفترة (لا يوجد كسر شهر تناسُبي) */
function periodTotals(
  input: PricingEngineInput,
  nights: number,
  plan: PricingRatePlan | null,
): { total: number; source: string } | null {
  const ut = input.unitType;
  if (input.rentalMode === 'monthly') {
    const p = plan?.monthly_price ?? ut.base_price_monthly;
    if (p !== null && p !== undefined) return { total: Number(p), source: 'monthly_price' };
    return { total: nights * (plan?.base_price ?? ut.base_price_daily) * 30, source: 'monthly_from_daily_x30' };
  }
  if (input.rentalMode === 'yearly') {
    const p = plan?.yearly_price ?? ut.base_price_yearly;
    if (p !== null && p !== undefined) return { total: Number(p), source: 'yearly_price' };
    return { total: nights * (plan?.base_price ?? ut.base_price_daily) * 365, source: 'yearly_from_daily_x365' };
  }
  return null;
}

/**
 * اختيار خطة السعر:
 *  - إن حُددت ratePlanId وكانت مناسبة (نوع الوحدة/النمط/مفعلة/ضمن التاريخ) تُستخدم.
 *  - وإلا: المطابقة حسب النمط والأولوية: (1) خطة الشركة إن وُجدت شركة (company_id) (2) خطة عامة
 *    (company_id IS NULL) مع النمط نفسه (3) خطة النمط الأقرب ثم الأساسية.
 *  - نفضّل الخطة ذات company_id للشركة على العامة لنفس النمط (أسعار الشركات).
 */
export function selectRatePlan(input: PricingEngineInput, nights: number, companyId: string | null): PricingRatePlan | null {
  const candidates = input.ratePlans.filter((p) => p.is_active);
  if (input.ratePlanId) {
    const explicit = candidates.find((p) => p.id === input.ratePlanId);
    if (explicit) return explicit;
  }
  const inRange = (p: PricingRatePlan): boolean => {
    if (p.valid_from && input.checkIn < p.valid_from) return false;
    if (p.valid_to && input.checkIn > p.valid_to) return false;
    if (p.min_nights > 1 && nights < p.min_nights) return false;
    return true;
  };
  const usable = candidates.filter(inRange);
  // 1) خطة مطابقة للشركة
  if (companyId) {
    const comp = usable
      .filter((p) => p.company_id === companyId && p.rental_mode === input.rentalMode)
      .sort((a, b) => Number(b.rental_mode === input.rentalMode) - Number(a.rental_mode === input.rentalMode));
    if (comp[0]) return comp[0];
  }
  // 2) خطة عامة بنفس النمط
  const sameMode = usable.filter((p) => !p.company_id && p.rental_mode === input.rentalMode);
  if (sameMode[0]) return sameMode[0];
  // 3) خطة عامة يومية (fallback مع التعديل)
  const daily = usable.filter((p) => !p.company_id && p.rental_mode === 'daily');
  if (daily[0]) return daily[0];
  return usable.find((p) => !p.company_id) ?? usable[0] ?? null;
}

/** موسم المطابقة لليوم: أعلى أولوية، ثم الأطول، ثم الأحدث */
export function pickSeasonForNight(
  day: string,
  unitTypeId: string,
  seasons: PricingSeason[],
): PricingSeason | null {
  const matching = seasons.filter(
    (s) => s.is_active && s.start_date <= day && s.end_date >= day &&
      (s.unit_type_id === null || s.unit_type_id === unitTypeId),
  );
  if (matching.length === 0) return null;
  matching.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const lenA = Date.parse(a.end_date) - Date.parse(a.start_date);
    const lenB = Date.parse(b.end_date) - Date.parse(b.start_date);
    if (lenB !== lenA) return lenB - lenA;
    return a.id < b.id ? -1 : 1;
  });
  return matching[0]!;
}

function roundMoney(n: number, mode: 'half_up' | 'bankers'): number {
  if (mode === 'bankers') {
    const x = n * 100;
    const f = Math.floor(x);
    const diff = x - f;
    if (Math.abs(diff - 0.5) < 1e-9) {
      return (f % 2 === 0 ? f : f + 1) / 100;
    }
    return Math.round(x) / 100;
  }
  return r2(n);
}

// ─────────────────────────── المحرّك ───────────────────────────

export function calculatePrice(input: PricingEngineInput): PricingEngineResult {
  const warnings: string[] = [];
  const nights = nightsBetween(input.checkIn, input.checkOut);
  if (!Number.isFinite(nights) || nights <= 0) {
    throw new PricingInputError('INVALID_STAY_RANGE', 'تاريخ المغادرة يجب أن يكون بعد تاريخ الدخول');
  }
  if (nights > 3660) throw new PricingInputError('STAY_TOO_LONG', 'مدة الإقامة تتجاوز الحد الأقصى (10 سنوات)');

  const ut = input.unitType;
  const companyId = input.company?.id ?? null;
  const plan = selectRatePlan(input, nights, companyId);
  const weekendsDefault = [4, 5]; // الخميس/الجمعة
  const weekendDaysForPlan = plan?.weekend_days?.length ? plan.weekend_days : weekendsDefault;

  // 1) السعر الأساسي لكل ليلة
  const period = periodTotals(input, nights, plan);
  const baseNightPrice = (day: string): { base: number; isWeekend: boolean } => {
    const wd = isoWeekday(day);
    if (input.rentalMode !== 'daily' && period) {
      // إيجار شهري/سنوي: توزيع الإجمالي على الليالي بالتساوي (نُبقي الكسر الدقيق للتجميع ثم ندوّر الإجمالي)
      return { base: period.total / nights, isWeekend: false };
    }
    const isWeekend = weekendDaysForPlan.includes(wd);
    const planIsDaily = plan && plan.rental_mode === 'daily';
    if (planIsDaily && isWeekend && plan!.weekend_price !== null && plan!.weekend_price !== undefined) {
      return { base: Number(plan!.weekend_price), isWeekend };
    }
    // خطة بنمط مختلف (مثلاً شهرية مختارة يدوياً مع طلب يومي) → base_price
    return { base: Number(plan?.base_price ?? ut.base_price_daily), isWeekend };
  };

  // 2) عقد الشركة: أسعار خاصة لنوع الوحدة (special_rates[unitTypeCode]) — إن كانت الفترة ضمن العقد
  const contractApplies =
    !!input.companyContract &&
    input.checkIn >= input.companyContract.start_date &&
    input.checkOut <= addDays(input.companyContract.end_date, 1);
  if (input.company && !input.companyContract) {
    warnings.push('لا يوجد عقد ساري للشركة في فترة الإقامة — طُبّقت الأسعار العامة');
  }
  const contractSpecial = contractApplies && input.companyContract!.special_rates
    ? Number(input.companyContract!.special_rates[ut.code] ?? NaN)
    : NaN;
  const contractPercent = contractApplies && input.companyContract!.discount_type === 'percent'
    ? Number(input.companyContract!.discount_value ?? 0) : 0;

  // 3) ليالي
  const nightsBreakdown: NightBreakdown[] = [];
  let roomSubtotal = 0;
  let seasonAdjustmentTotal = 0;
  let contractAdjustmentTotal = 0;
  for (let i = 0; i < nights; i++) {
    const day = addDays(input.checkIn, i);
    const wd = isoWeekday(day);
    const { base, isWeekend } = baseNightPrice(day);
    let price = base;
    // العقد: السعر الخاص يفوز على الخصم النسبي
    let contractAdj = 0;
    if (contractApplies) {
      if (Number.isFinite(contractSpecial) && contractSpecial > 0) {
        contractAdj = r2(contractSpecial - price);
        price = contractSpecial;
      } else if (contractPercent > 0) {
        contractAdj = -r2((price * clampPercent(contractPercent)) / 100);
        price = r2(price + contractAdj);
      }
    }
    // الموسم
    const season = pickSeasonForNight(day, ut.id, input.seasons);
    let seasonAdj = 0;
    let weekendAdj = 0;
    if (season) {
      if (season.adjustment_amount_type || season.adjustment_type === 'amount') {
        // مبلغ ثابت لكل ليلة (قد يكون خصماً؟ العقد: adjustment_value يُعامل كزيادة ما لم يكن adjustment_type=amount مع سالب مستحيل بمستوى القيد ≥ 0)
        seasonAdj = r2(season.adjustment_value);
      } else if (season.adjustment_value > 0) {
        seasonAdj = r2((price * clampPercent(season.adjustment_value)) / 100);
      }
      price = r2(price + seasonAdj);
      const seasonWeekendDays = season.weekend_days?.length ? season.weekend_days : weekendsDefault;
      if (season.weekend_adjustment_value > 0 && seasonWeekendDays.includes(wd)) {
        weekendAdj = r2((price * clampPercent(season.weekend_adjustment_value)) / 100);
        price = r2(price + weekendAdj);
      }
      void isWeekend;
    }
    roomSubtotal += base;
    seasonAdjustmentTotal += seasonAdj + weekendAdj;
    contractAdjustmentTotal += contractAdj;
    nightsBreakdown.push({
      date: day,
      weekday: wd,
      isWeekend: isWeekend || (season?.weekend_days?.includes(wd) ?? false),
      base: r2(base),
      season: season?.name ?? null,
      seasonAdjustment: r2(seasonAdj),
      weekendAdjustment: r2(weekendAdj),
      contractAdjustment: r2(contractAdj),
      final: r2(price),
    });
  }
  roomSubtotal = r2(roomSubtotal);
  seasonAdjustmentTotal = r2(seasonAdjustmentTotal);
  contractAdjustmentTotal = r2(contractAdjustmentTotal);
  const roomAfterSeasonsAndContract = r2(roomSubtotal + seasonAdjustmentTotal + contractAdjustmentTotal);

  // 4) الضيف الإضافي
  const guests = input.guests ?? ut.base_guests;
  const extraGuests = Math.max(0, guests - ut.base_guests);
  if (guests > ut.max_guests) warnings.push(`عدد الضيوف (${guests}) يتجاوز السعة القصوى (${ut.max_guests})`);
  const extraGuestUnitPrice = plan?.extra_guest_price ?? ut.extra_guest_price;
  const extraGuestCharge = r2(extraGuests * extraGuestUnitPrice * nights);
  if (extraGuestCharge > 0) warnings.push(`ضيف إضافي: ${extraGuests} × ${extraGuestUnitPrice} لكل ليلة`);

  // 5) العروض
  const eligiblePromos = input.promotions.filter((p) => {
    if (!p.is_active) return false;
    if (nights < p.min_nights) return false;
    if (p.starts_at && input.checkIn < p.starts_at.slice(0, 10)) return false;
    if (p.ends_at && input.checkIn > p.ends_at.slice(0, 10)) return false;
    if (input.promoCode) return p.code === input.promoCode;
    return true;
  });
  // عند عدم تمرير كود: نختار أفضل عرض (أكبر خصم) من المؤهلين
  let promoDiscount = 0;
  let appliedPromo: { code: string; name_ar: string } | null = null;
  const baseForPromo = r2(roomAfterSeasonsAndContract + extraGuestCharge);
  for (const p of eligiblePromos) {
    let d = 0;
    if (p.discount_type === 'percent') {
      d = r2((baseForPromo * clampPercent(p.discount_value)) / 100);
    } else {
      d = r2(p.discount_value);
    }
    if (p.max_discount !== null && p.max_discount !== undefined) d = Math.min(d, Number(p.max_discount));
    d = Math.min(d, baseForPromo); // لا يتجاوز الإجمالي
    if (d > promoDiscount) {
      promoDiscount = d;
      appliedPromo = { code: p.code, name_ar: p.name_ar };
    }
  }
  if (input.promoCode && !appliedPromo) warnings.push(`كود العرض «${input.promoCode}» غير مطبق (غير مؤهل أو منتهي)`);

  const subtotalBeforeTax = clamp0(r2(baseForPromo - promoDiscount));

  // 6) الرسوم الأخرى + الضريبة من الملف الضريبي
  const tp = input.taxProfile;
  let extraFee = 0;
  if (tp.extra_fee_type === 'percent' && tp.extra_fee_value > 0 && nights >= (tp.extra_fee_min_nights ?? 0)) {
    extraFee = r2((subtotalBeforeTax * clampPercent(tp.extra_fee_value)) / 100);
  } else if (tp.extra_fee_type === 'per_night' && tp.extra_fee_value > 0 && nights >= (tp.extra_fee_min_nights ?? 0)) {
    extraFee = r2(tp.extra_fee_value * nights);
  }
  const vatRate = clampPercent(tp.vat_rate);
  const taxableBase = r2(subtotalBeforeTax + (tp.extra_fee_taxable ? extraFee : 0));
  let vatAmount: number;
  let grandTotal: number;
  if (tp.prices_include_vat) {
    // الأسعار شاملة الضريبة: الإجمالي = subtotal + الرسوم. الضريبة المستخرجة = الإجمالي × rate/(100+rate)
    const total = r2(subtotalBeforeTax + extraFee);
    const taxable = tp.extra_fee_taxable ? total : subtotalBeforeTax;
    vatAmount = roundMoney((taxable * vatRate) / (100 + vatRate), tp.rounding_mode);
    // إن كانت الرسوم غير خاضعة للضريبة، تُحسب الضريبة من subtotal فقط
    if (!tp.extra_fee_taxable) {
      vatAmount = roundMoney((subtotalBeforeTax * vatRate) / (100 + vatRate), tp.rounding_mode);
    }
    grandTotal = total;
  } else {
    vatAmount = roundMoney((taxableBase * vatRate) / 100, tp.rounding_mode);
    grandTotal = r2(taxableBase + vatAmount);
  }
  const taxTotal = r2(vatAmount + (tp.extra_fee_taxable ? 0 : extraFee)); // إن كانت الرسوم غير خاضعة فهي تُعرض ضمن «الضريبة والرسوم»
  const averagePerNight = nights > 0 ? r2(grandTotal / nights) : 0;

  return {
    checkIn: input.checkIn,
    checkOut: input.checkOut,
    nights,
    rentalMode: input.rentalMode,
    ratePlan: plan ? { id: plan.id, code: plan.code, name_ar: plan.name_ar } : null,
    nightsBreakdown,
    roomSubtotal,
    seasonAdjustmentTotal,
    contractDiscount: r2(-Math.min(0, contractAdjustmentTotal)),
    promotionDiscount: r2(promoDiscount),
    promotion: appliedPromo,
    effectiveBeforePromo: baseForPromo,
    extraGuestCharge,
    subtotalBeforeTax,
    extraFee,
    taxableBase,
    vatAmount,
    taxTotal,
    grandTotal,
    averagePerNight,
    taxProfile: { id: tp.id, name: tp.name, vat_rate: tp.vat_rate, prices_include_vat: tp.prices_include_vat },
    warnings,
  };
}

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

export class PricingInputError extends Error {
  public readonly code: 'INVALID_STAY_RANGE' | 'STAY_TOO_LONG';
  constructor(code: 'INVALID_STAY_RANGE' | 'STAY_TOO_LONG', message: string) {
    super(message);
    this.code = code;
  }
}
