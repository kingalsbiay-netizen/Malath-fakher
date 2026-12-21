/**
 * وحدة آلة الحالة (State Machine) للحالة التشغيلية للوحدة.
 * الحالات المخزّنة في units.status (ENUM unit_status):
 *   vacant_clean | vacant_dirty | occupied | out_of_order | maintenance
 * الحالات المشتقّة في لوحة الوحدات (تُحسب من الحجوزات/الإقامات — لا تُخزَّن):
 *   awaiting_checkin | due_out_today  (انظر v_unit_board / board_status)
 *
 * قاعدة التصميم: الإشغال (occupied) وتخطّي الحجز (awaiting_checkin) تديره الحجوزات (Phase 4) —
 * لا يجوز نقلهما يدوياً من شاشة الحالة، ويجب أن يخرج الراجع من occupied إلى vacant_* فقط،
 * ثم من فراغ إلى الصيانة/الإيقاف. هذا يمنع "موقوفة بلا سبب" أثناء الإشغال.
 */
export type UnitStatusValue = 'vacant_clean' | 'vacant_dirty' | 'occupied' | 'out_of_order' | 'maintenance';

export const UNIT_STATUSES: readonly UnitStatusValue[] = [
  'vacant_clean',
  'vacant_dirty',
  'occupied',
  'out_of_order',
  'maintenance',
] as const;

export type TransitionOrigin = 'manual' | 'system' | 'booking';

export interface TransitionRule {
  allowed: boolean;
  /** سبب الرفض إن لم يكن مسموحاً */
  code?: 'INVALID_TRANSITION' | 'MANUAL_FORBIDDEN' | 'REASON_REQUIRED';
  /** يلزم سبب نصي */
  reasonRequired?: boolean;
  message?: string;
}

const STATUS_LABEL: Record<UnitStatusValue, string> = {
  vacant_clean: 'شاغرة نظيفة',
  vacant_dirty: 'شاغرة متسخة',
  occupied: 'مؤجرة (مشغولة)',
  out_of_order: 'خارج الخدمة (موقوفة)',
  maintenance: 'تحت الصيانة',
};

/** الجدول: من → إلى → [مسموح، يتطلب سبباً] */
const TABLE: Record<UnitStatusValue, Partial<Record<UnitStatusValue, { allowReason?: boolean; manual?: boolean }>>> = {
  // من شاغرة نظيفة
  vacant_clean: {
    vacant_dirty: { allowReason: false },
    out_of_order: { allowReason: true }, // انتقال حساس — يتطلّب سبباً
    maintenance: { allowReason: true },
    occupied: { allowReason: false, manual: false }, // عبر الحجوزات فقط (check-in)
  },
  // من شاغرة متسخة (تنتج بعد مغادرة)
  vacant_dirty: {
    vacant_clean: { allowReason: false },
    out_of_order: { allowReason: true },
    maintenance: { allowReason: true },
    occupied: { allowReason: false, manual: false },
  },
  // من مشغولة: يُخرجها المغادرة إلى شاغرة متسخة أو نظيفة فقط — لا يمكن "إيقافها" مباشرة
  occupied: {
    vacant_dirty: { allowReason: false },
    vacant_clean: { allowReason: false },
    maintenance: { allowReason: false, manual: false }, // لا صيانة وسط الإشغال (تُسجَّل بعد الخروج)
    out_of_order: { allowReason: false, manual: false }, // ممنوع صراحةً كما في المواصفات
  },
  // من خارج الخدمة
  out_of_order: {
    vacant_clean: { allowReason: false },
    vacant_dirty: { allowReason: false },
    maintenance: { allowReason: true },
  },
  // من تحت الصيانة
  maintenance: {
    vacant_clean: { allowReason: false },
    vacant_dirty: { allowReason: false },
    out_of_order: { allowReason: true },
  },
};

export function statusLabel(s: string): string {
  return STATUS_LABEL[s as UnitStatusValue] ?? s;
}

/**
 * يقيّم انتقالاً محتملاً.
 * - `system` (محرّك الحجوزات/المغادرة) يسمح بانتقالات occupied↔vacant.
 * - `manual` (الشاشة/API) لا يسمح بانتقالات manual=false (occupied من/إلى).
 */
export function evaluateTransition(
  from: UnitStatusValue,
  to: UnitStatusValue,
  origin: TransitionOrigin,
  reason?: string | null,
): TransitionRule {
  if (!UNIT_STATUSES.includes(from) || !UNIT_STATUSES.includes(to)) {
    return { allowed: false, code: 'INVALID_TRANSITION', message: 'حالة غير معروفة' };
  }
  if (from === to) {
    return { allowed: false, code: 'INVALID_TRANSITION', message: 'الحالة الحالية مطابقة للحالة المطلوبة' };
  }
  // الإشغال لا يُدخل يدوياً من أي حالة (يُدار عبر الحجوزات/التسكين فقط)
  if (origin === 'manual' && to === 'occupied') {
    return { allowed: false, code: 'MANUAL_FORBIDDEN', message: 'الانتقال إلى «مشغولة» يتم عبر تسجيل الدخول فقط' };
  }
  const rule = TABLE[from][to];
  if (!rule) {
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      message: `الانتقال غير مسموح من «${STATUS_LABEL[from]}» إلى «${STATUS_LABEL[to]}»`,
    };
  }
  if (origin === 'manual' && rule.manual === false) {
    return {
      allowed: false,
      code: 'MANUAL_FORBIDDEN',
      message:
        from === 'occupied'
          ? 'لا يمكن تغيير حالة وحدة مشغولة يدوياً — تُنقل عبر تسجيل المغادرة أو الصيانة بعد الخروج'
          : 'الانتقال إلى «مشغولة» يتم عبر تسجيل الدخول فقط',
    };
  }
  if (rule.allowReason && origin === 'manual' && (!reason || reason.trim().length < 3)) {
    return {
      allowed: false,
      code: 'REASON_REQUIRED',
      reasonRequired: true,
      message: `الانتقال إلى «${STATUS_LABEL[to]}» يتطلّب سبباً واضحاً (3 أحرف على الأقل)`,
    };
  }
  return { allowed: true, reasonRequired: false };
}

/** قائمة الأهداف المسموحة لعرضها في الواجهة (تشمل ما يتطلب سبباً — الواجهة تطلبه قبل الإرسال) */
export function allowedTransitions(from: UnitStatusValue, origin: TransitionOrigin = 'manual'): UnitStatusValue[] {
  return UNIT_STATUSES.filter((to) => {
    if (to === from) return false;
    const rule = TABLE[from]?.[to];
    if (!rule) return false;
    if (origin === 'manual' && rule.manual === false) return false;
    return true;
  });
}

// ─────────────────────────── آلة حالة التنظيف (بسيطة) ───────────────────────────
export type CleaningStatusValue = 'clean' | 'dirty' | 'cleaning' | 'inspected';
export const CLEANING_STATUSES: readonly CleaningStatusValue[] = ['clean', 'dirty', 'cleaning', 'inspected'] as const;

/** التنظيف لا يقيّده الإشغال، فقط بعض القفزات غير المنطقية (مثلاً inspected → cleaning مقبول بعد مغادرة) */
const CLEANING_TRANSITIONS: Record<CleaningStatusValue, CleaningStatusValue[]> = {
  clean: ['dirty', 'cleaning', 'inspected'],
  dirty: ['cleaning', 'clean', 'inspected'],
  cleaning: ['dirty', 'clean', 'inspected'],
  inspected: ['dirty', 'cleaning', 'clean'],
};

export function canTransitionCleaning(from: CleaningStatusValue | null | undefined, to: CleaningStatusValue): boolean {
  if (!from) return true;
  if (from === to) return true;
  return CLEANING_TRANSITIONS[from]?.includes(to) ?? false;
}
