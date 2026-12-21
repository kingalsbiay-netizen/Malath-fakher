# ADR-0008: PostgreSQL محلياً — Docker Compose قياسي + مسار مضمّن بديل

- **الحالة:** معتمد
- **التاريخ:** المرحلة 1

## السياق
`docker-compose` مطلوب لتشغيل PostgreSQL 16 + pgAdmin (مع Redis وMinIO) محلياً. بيئة تطوير المالك الحالية (Windows + Node.js + npm) قد لا تتوفر فيها Docker، ومعيار القبول: «أمر واحد يُنشئ القاعدة كاملة ببيانات تجريبية وتنجح كل الاختبارات».

## القرار
1. **المسار القياسي:** `docker-compose.yml` في الجذر:
   - `postgres:16` + سكربت تهيئة تلقائي (`infra/postgres/init/01-init.sh`) ينشئ الأدوار (`migrator`, `app_rw`, `app_ro`, `backup`) وقاعدتَي `malaz_fakher` و`malaz_fakher_test` ويمنح الصلاحيات.
   - `pgadmin4` مع تسجيل الخادم تلقائياً (`infra/pgadmin/servers.json`).
   - `redis:7-alpine` و`minio` (S3) لتكامل الحزمة التقنية.
   - Healthchecks وأحجام دائمة.
2. **المسار المضمّن (Fallback):** `packages/db/scripts/embedded-pg.mjs` يعتمد حزمة `embedded-postgres` (أرشيف PostgreSQL الرسمي لـ Windows/Linux/macOS) في `.pgdata/` على المنفذ `54329`، ثم يطبّق نفس سكربت التهيئة (الأدوار/القواعد).
3. **أمر واحد:** `npm run db:bootstrap` — يكتشف Docker العامل، وإلا يستخدم المضمّن — ثم: تهيئة → migrate → seed → إعداد قاعدة الاختبار → seed → اختبارات.
4. **الترحيلات:** Prisma Migrate (`prisma migrate deploy`) بصلاحية `migrator`، مع `down.sql` + سكربت Rollback (ADR-0002).

## التبعات
- (+) معيار القبول قابل للتحقق مع Docker أو بدونه، ونفس الترحيلات والاختبارات في الحالتين وفي CI.
- (−) يتطلب المسار المضمّن تنزيل حزمة PostgreSQL مرة واحدة (إنترنت).
