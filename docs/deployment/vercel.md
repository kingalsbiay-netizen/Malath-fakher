# نشر ملاذ فاخر على Vercel

يُنشر التطبيق كمشروعين مرتبطين بالمستودع نفسه: واجهة Next.js وخادم NestJS كدوال Node.js serverless. تبقى قاعدة PostgreSQL خدمة خارجية مثل Supabase؛ لا يوفر Vercel قاعدة بيانات PostgreSQL للتطبيق.

## قبل النشر

1. جهّز PostgreSQL وشغّل ترحيلات `packages/db` باستخدام بيانات اعتماد المهاجر. أنشئ مستخدم التطبيق `app_rw` بصلاحيات التطبيق وRLS، ولا تستخدم بيانات الدخول التجريبية في الإنتاج.
2. استخدم عنوان اتصال pooler مناسباً لاتصالات الدوال القصيرة من Vercel لـ`APP_DATABASE_URL`، وعنواناً بصلاحية ترحيل لـ`MIGRATOR_DATABASE_URL`. لا تشغّل `render-setup.mjs` من Vercel؛ فهو مخصص لبيئة Render.
3. أضف مشروعين من مستودع GitHub نفسه في Vercel:
   - **الواجهة:** Root Directory هو `apps/web`، مع إطار Next.js المكتشف تلقائياً.
   - **الـAPI:** Root Directory هو `apps/api`، واختر إطار **Other**، وأمر البناء `npm run build`. نقطة الدخول `api/[...path].ts` تخدم مسارات `/api/*`.
   - اترك أمر تثبيت الحزم الافتراضي ليستخدم Vercel مساحة عمل npm وملف القفل في جذر المستودع.
4. في مشروع الـAPI، أضف المتغيرات المطلوبة: `APP_DATABASE_URL`, `MIGRATOR_DATABASE_URL`, `JWT_ACCESS_SECRET`, `ENCRYPTION_KEY`, `BLIND_INDEX_KEY`, و`FIELD_ENCRYPTION_KEY`. استخدم أسراراً عشوائية مختلفة لكل بيئة، وضع `NODE_ENV=production`.
5. انسخ نطاق مشروع الـAPI المنشور إلى `NEXT_PUBLIC_API_URL` في مشروع الواجهة (دون `/api/v1` في نهاية القيمة)، ثم أعد نشر الواجهة. إعداد Next.js يمرّر `/api/v1/*` إلى الـAPI.
6. بعد النشر، تحقق من `https://<api-domain>/api/v1/health` ثم افتح الواجهة واختبر تسجيل الدخول والطلبات. أنشئ بيانات الإنتاج الأولية من مسار آمن بعد تطبيق الترحيلات.

تُخزَّن حاوية PostgreSQL على نحو خارجي، كما أن لكل دالة API حد اتصال صغير لتقليل استهلاك اتصالات قاعدة البيانات في بيئة serverless.
