# apps/web — واجهة ملاذ فاخر

تُهيَّأ في **المرحلة 3+**.

## الحزمة
Next.js (App Router) + TypeScript + Tailwind CSS + shadcn/ui (Radix) + TanStack Query (حالة الخادم) + Zustand (حالة الواجهة) + دعم RTL كامل.

## البنية المستهدفة
```
src/
  app/                      # المسارات (RSC) — RTL أولاً، وضع داكن، i18n
  components/ui/            # مكوّنات shadcn/ui مخصّصة بهوية ملاذ فاخر
  features/<module>/        # hooks (TanStack Query) + stores (Zustand) + واجهات
  lib/                      # عميل API (REST /api/v1)، عميل WebSocket، i18n، auth
messages/
  ar.json                   # العربية (افتراضي)
  en.json                   # الإنجليزية
tests/                      # E2E (Playwright) — مسار التسكين الكامل
```

## التنقل (القائمة الجانبية)
لوحة المعلومات • الحجوزات • حالة الوحدات • خدمة الغرف • المالية • الخدمات الإضافية • العملاء والموردون • التقارير • السجلات (Audit) • التكاملات والخدمات • الإعدادات
(التفاصيل في `docs/architecture/02-information-architecture.md`)
