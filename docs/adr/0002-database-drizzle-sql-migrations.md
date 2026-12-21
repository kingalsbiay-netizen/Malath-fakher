# ADR-0002: PostgreSQL 16+ مع Prisma وترحيلات SQL قابلة للرجوع

- **الحالة:** معتمد (يستبدل اختيار Drizzle — المالك حدّد Prisma)
- **التاريخ:** المرحلة 1 — مراجعة بناءً على قرار المالك

## السياق
المواصفات المعتمدة لقاعدة البيانات تتطلب ميزات تتجاوز ما يعبّر عنه Prisma schema:
`EXCLUDE USING gist`، فهارس جزئية، Triggers، سياسات RLS، أدوار قاعدة بيانات، Partitioning، Views/Materialized Views، وأنواع ENUM. في المقابل حدد المالك Prisma كـ ORM وMigrations وSeeders.

## القرار
1. **Prisma هو ORM وSeeders:** `packages/db/prisma/schema/` (Prisma Schema متعدد الملفات حسب الوحدات) + Prisma Client.
2. **Prisma Migrate هو مُشغِّل الترحيلات:** `prisma migrate deploy` (إنتاج/اختبار) و`prisma migrate dev` (تطوير).
3. **SQL أولاً للكائنات المتقدمة:** كل ترحيل `migration.sql` يحتوي الـ DDL الكامل (جداول Prisma + القيود المتقدمة + RLS + Triggers + Views + التقسيم) المكتوب يدوياً ومُراجَعاً؛ لا يُعتمد على التوليد التلقائي لها.
4. **الرجوع (Rollback):** لكل ترحيل ملف `down.sql` بجانب `migration.sql`، وسكربت `scripts/rollback.mjs` ينفّذ down داخل معاملة ويحذف سجل الترحيل من `_prisma_migrations`. (Prisma Migrate لا يوفّر Rollback أصلياً.)
5. **اختبار الانحراف:** اختبار يقارن الأعمدة والقيود البسيطة في قاعدة البيانات الفعلية مع Prisma Schema؛ الكائنات المتقدمة (RLS/Triggers/EXCLUDE/Views) تُختبر وظيفياً.
6. **الجداول المقسّمة (`audit_logs`, `integration_logs`, `notifications`):** تُدار في SQL؛ في Prisma تُعرَّف بمفاتيح مركّبة تشمل عمود التقسيم.
7. **يفرض Prisma Migrate أن يكون مستخدم الترحيل مالك المخطط (`migrator`)**، والتطبيق يتصل بـ `app_rw` (RLS مفعّل، بلا BYPASSRLS).

## التبعات
- (+) يوافق قرار المالك (Prisma) مع الحفاظ على كل القيود المتقدمة في SQL.
- (+) Rollback موثّق ومُختبر لكل ترحيل.
- (−) ازدواجية التعريف (SQL + Prisma schema) تُدار باختبار انحراف وتوليد مراجَع.
- (−) ممنوع استخدام `prisma db push` أو `prisma migrate dev` لتوليد SQL تلقائي في هذا المشروع.
