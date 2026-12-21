# packages/db — قاعدة البيانات

Prisma Schema + ترحيلات SQL أولاً (`prisma/migrations/NNNN_*/migration.sql` + `down.sql`) + Seeders + Views + RLS + اختبارات تكامل.
الحالة الحالية: المرحلتان 1–3 مطبّقتان (15 ترحيلاً حتى `0015_phase3_grants`) و**51 اختبار قاعدة ناجح**.

## البنية المستهدفة
```
prisma/migrations/  NNNN_<name>/migration.sql + down.sql (ترحيل مستقل لكل مجموعة/تغيير)
prisma/schema.prisma تعريف Prisma مطابق للـ DDL
prisma/seed.ts      Seed (مستأجر تجريبي، فرعان، 60 وحدة، 6 أنواع، 8 مرافق، خطط أسعار، مواسم، عروض...)
scripts/            migrate / rollback / seed / reset / embedded-pg / bootstrap / test-runner
tests/              اختبارات التكامل: RLS، القيود، التزامن، الفواتير، Views، المرحلة 3 (phase3.test.ts)
```

## الأدوار
`migrator` (DDL) • `app_rw` (التطبيق، RLS مفعّل) • `app_ro` (تقارير) • `backup` (نسخ احتياطي)
