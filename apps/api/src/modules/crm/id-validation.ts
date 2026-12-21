/**
 * التحقق من أرقام الهوية (سعودية/إقامة/خليجية/جواز) + الاقتراح التلقائي لنوع الهوية من الجنسية.
 * المرجع: مواصفات المرحلة 4 — 4.4 العملاء (CRM):
 *  "تحقق: الجنسية، نوع الضيف (مواطن/مقيم/خليجي/زائر)، نوع الهوية + رقمها، رقم الإصدار،
 *   دولة الإصدار مع التحقق من رقم الهوية والاقتراح التلقائي"
 */
export type IdTypeValue = 'national_id' | 'iqama' | 'passport' | 'gcc_id' | 'other';
export type GuestTypeValue = 'citizen' | 'resident' | 'gcc_citizen' | 'visitor';

export const ID_TYPES: readonly IdTypeValue[] = ['national_id', 'iqama', 'passport', 'gcc_id', 'other'] as const;
export const GUEST_TYPES: readonly GuestTypeValue[] = ['citizen', 'resident', 'gcc_citizen', 'visitor'] as const;

/** دول مجلس التعاون (رموز ISO-3166 alpha-2) */
const GCC_COUNTRIES = new Set(['SA', 'AE', 'KW', 'QA', 'BH', 'OM']);

const ARAB_LETTERS = /[\u0600-\u06FF]/;
const EN_LETTERS = /[A-Za-z]/;
const COUNTRY_RE = /^[A-Z]{2}$/;

export interface IdValidationResult {
  valid: boolean;
  /** رسالة الخطأ بالعربية إن كانت القيمة غير صالحة */
  message?: string;
  /** القيمة المُطبَّعة (بلا مسافات، أحرف كبيرة) */
  normalized: string;
}

/** تطبيع رقم الهوية: حذف الفراغات والشرطات → أحرف كبيرة */
export function normalizeIdNumber(raw: string): string {
  return String(raw ?? '')
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}

/** التحقق من رقم الهوية الوطنية السعودية / الإقامة: 10 خانات، تبدأ بـ1 (مواطن) أو 2 (مقيم) */
function isValidSaudiId(digits: string): boolean {
  if (!/^[12]\d{9}$/.test(digits)) return false;
  // خوارزمية لوه (Luhn) المعتمدة لأرقام الهوية الوطنية/الإقامة
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const d = Number(digits[i]);
    if (i % 2 === 1) {
      const doubled = d * 2;
      sum += Math.floor(doubled / 10) + (doubled % 10);
    } else {
      sum += d;
    }
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[9]);
}

/** التحقق من رقم هوية مواطن خليجي: 3 خانات رمز دولة + رقم (9–12 خانة، أرقام فقط) */
function isValidGccId(raw: string): boolean {
  const v = raw.replace(/\s+/g, '');
  if (!/^\d{9,15}$/.test(v)) return false;
  // البادئة 3 خانات: 784 (الإمارات) أو 682 (السعودية) أو 612 (قطر) أو 410/408 (الكويت) أو 650 (البحرين) أو 512 (عُمان)
  const prefixes = ['784', '682', '612', '410', '408', '650', '512'];
  return prefixes.some((p) => v.startsWith(p));
}

export function validateIdNumber(idType: IdTypeValue, raw: string, issuingCountry?: string | null): IdValidationResult {
  const normalized = normalizeIdNumber(raw);
  if (!normalized) return { valid: false, normalized, message: 'رقم الهوية مطلوب' };
  const country = issuingCountry ? String(issuingCountry).toUpperCase() : null;

  switch (idType) {
    case 'national_id': {
      if (!/^\d{10}$/.test(normalized)) return { valid: false, normalized, message: 'الرقم الوطني يجب أن يكون 10 أرقام' };
      if (!normalized.startsWith('1')) return { valid: false, normalized, message: 'الرقم الوطني يبدأ بالرقم 1' };
      if (!isValidSaudiId(normalized)) return { valid: false, normalized, message: 'الرقم الوطني غير صالح (فشل التحقق)' };
      return { valid: true, normalized };
    }
    case 'iqama': {
      if (!/^\d{10}$/.test(normalized)) return { valid: false, normalized, message: 'رقم الإقامة يجب أن يكون 10 أرقام' };
      if (!normalized.startsWith('2')) return { valid: false, normalized, message: 'رقم الإقامة يبدأ بالرقم 2' };
      if (!isValidSaudiId(normalized)) return { valid: false, normalized, message: 'رقم الإقامة غير صالح (فشل التحقق)' };
      return { valid: true, normalized };
    }
    case 'gcc_id': {
      if (!isValidGccId(normalized)) return { valid: false, normalized, message: 'رقم الهوية الخليجية غير صالح (رمز الدولة + رقم)' };
      return { valid: true, normalized };
    }
    case 'passport': {
      if (!/^[A-Z0-9]{5,15}$/.test(normalized)) return { valid: false, normalized, message: 'رقم الجواز يجب أن يكون 5–15 حرفاً/رقماً' };
      if (!country) return { valid: false, normalized, message: 'دولة الإصدار مطلوبة للجواز' };
      if (!COUNTRY_RE.test(country)) return { valid: false, normalized, message: 'دولة الإصدار يجب أن تكون رمزاً دولياً من حرفين (ISO)' };
      return { valid: true, normalized };
    }
    case 'other':
    default:
      if (normalized.length < 3) return { valid: false, normalized, message: 'رقم الهوية قصير جداً' };
      return { valid: true, normalized };
  }
}

/**
 * الاقتراح التلقائي لنوع الهوية/نوع الضيف/دولة الإصدار من الجنسية:
 *  - سعودي → مواطن، هوية وطنية، دولة SA
 *  - خليجي → مواطن خليجي، هوية خليجية، دولته
 *  - غير ذلك → زائر، جواز سفر، دولته
 */
export function suggestIdentity(nationality?: string | null): { guestType: GuestTypeValue; idType: IdTypeValue; issuingCountry: string | null } {
  const n = nationality ? String(nationality).toUpperCase() : null;
  if (!n || n === 'SA') return { guestType: 'citizen', idType: 'national_id', issuingCountry: 'SA' };
  if (GCC_COUNTRIES.has(n)) return { guestType: 'gcc_citizen', idType: 'gcc_id', issuingCountry: n };
  return { guestType: 'visitor', idType: 'passport', issuingCountry: n };
}

/** تطبيع رقم الجوال حسب رمز الدولة (دفتر الأستاذ الموحد: أرقام فقط بجانب كود الدولة) */
export function normalizePhone(countryCode: string, phone: string): { countryCode: string; phone: string } {
  const cc = String(countryCode || '+966').trim().replace(/\s+/g, '');
  const cleanCc = cc.startsWith('+') ? cc : `+${cc}`;
  let p = String(phone ?? '').replace(/[\s-]+/g, '');
  // إزالة صفر البداية المحلي ثم كود الدولة إن أُلحق بالرقم
  if (p.startsWith(cleanCc)) p = p.slice(cleanCc.length);
  else if (p.startsWith('00' + cleanCc.slice(1))) p = p.slice(2 + cleanCc.length - 1);
  if (p.startsWith('0')) p = p.slice(1);
  return { countryCode: cleanCc, phone: p };
}

/** اسم رباعي بالعربية: يجب أن يحتوي حروفاً عربية على الأقل في الأول والأخير، وبلا أحرف لاتينية */
export function validateArabicName(name: string | undefined | null, label: string): string | null {
  const v = String(name ?? '').trim();
  if (!v) return `${label} مطلوب`;
  if (!ARAB_LETTERS.test(v)) return `${label} يجب أن يكون بالعربية`;
  if (EN_LETTERS.test(v)) return `${label} يجب ألا يحتوي أحرفاً لاتينية`;
  return null;
}

/** اسم إنجليزي اختياري: إن وُجد يجب أن يحتوي حروفاً لاتينية */
export function validateEnglishName(name: string | undefined | null, label: string): string | null {
  const v = String(name ?? '').trim();
  if (!v) return null;
  if (!EN_LETTERS.test(v)) return `${label} يجب أن يكون بالإنجليزية`;
  return null;
}
