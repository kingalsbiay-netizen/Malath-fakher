# نشر ملاذ فاخر على Vercel + Supabase

يُنشر التطبيق كمشروعين على Vercel مرتبطين بالمستودع نفسه، مع إبقاء قاعدة PostgreSQL على Supabase:

| المشروع | Root Directory | الإطار | ملاحظات |
|---|---|---|---|
| `malaz-web` | `apps/web` | Next.js | يمرّر `/api/v1/*` إلى خادم API عبر rewrite في `next.config.ts` |
| `malaz-api` | `apps/api` | NestJS (اكتشاف تلقائي عبر `src/main.ts`) | يُبنى كدالة Vercel واحدة تخدم كل المسارات (`/api/v1/*` وغيرها) بدون مجلد إخراج |

> Vercel لا يوفّر PostgreSQL؛ قاعدة البيانات تبقى على Supabase. لا تستخدم بيانات الدخول التجريبية في الإنتاج.

## 1) تهيئة قاعدة بيانات Supabase (مرة واحدة من جهازك)

1. من Supabase Dashboard → **Project Settings → Database → Connection string** اختر **Session pooler** (المنفذ `5432`). ستحتاج كلمة مرور دور `postgres` (إن نسيتها أعد تعيينها من **Reset database password**).
2. من جذر المستودع شغّل سكربت التهيئة الموحّد `npm run db:setup` مع تمرير المتغيرات التالية (استبدل القيم بأخرى قوية وفريدة):

```powershell
$env:DATABASE_URL="postgresql://postgres.<project-ref>:<DB_PASSWORD>@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require"
$env:APP_RW_PASSWORD="<كلمة مرور قوية لدور التطبيق>"
$env:APP_RO_PASSWORD="<كلمة مرور قوية لدور القراءة>"
$env:MALAZ_SEED_PASSWORD="<كلمة مرور الدخول الأولية للمستخدمين>"
$env:FIELD_ENCRYPTION_KEY="<نفس القيمة التي ستوضع في Vercel>"
$env:BLIND_INDEX_KEY="<نفس القيمة التي ستوضع في Vercel>"
npm run db:setup
```

ماذا يفعل `db:setup`؟
- ينشئ الدورين `app_rw` (تشغيل التطبيق مع RLS) و`app_ro` (قراءة فقط) بكلمتي المرور المعطاتين.
- يطبّق الترحيلات `0001` → `0024` بالترتيب ويسجّلها في `_prisma_migrations`.
- يزرع البيانات الأولية مرة واحدة فقط (إن كان جدول `tenants` فارغاً) باستخدام `MALAZ_SEED_PASSWORD` ومفاتيح التشفير الممرّرة.
- يكتب `.env` محلياً إن لم يكن موجوداً (لا ترفع `.env` إلى Git).

ملاحظات:
- **مهم:** يجب أن تكون `FIELD_ENCRYPTION_KEY` و`BLIND_INDEX_KEY` المستخدمة أثناء الزرع مطابقة تماماً لقيم مشروع API على Vercel، وإلا تعذّر فكّ الحقول المشفّرة والبحث بالبصمة.
- إن ظهر خطأ شهادة SSL (`self-signed certificate in certificate chain`) على جهاز عليه وكيل/مضاد فيروسات، أضف `&uselibpqcompat=true` إلى نهاية `DATABASE_URL` أثناء التشغيل المحلي فقط.
- لا تشغّل هذا السكربت من داخل Vercel؛ Vercel لا ينفّذ `preDeployCommand`.

## 2) نشر API على Vercel

1. Vercel → **Add New → Project** → استورد مستودع GitHub.
2. **Root Directory:** `apps/api` — **Framework Preset:** `NestJS` (يكتشف Vercel نقطة الدخول `src/main.ts` تلقائياً ويبني التطبيق كدالة واحدة بدون مجلد إخراج؛ لا تضع `Other` لأنها تتوقع مجلد `public`).
3. أضف متغيرات البيئة التالية لكل البيئات (Production وPreview وDevelopment):

| المتغير | القيمة |
|---|---|
| `APP_DATABASE_URL` | `postgresql://app_rw.<project-ref>:<APP_RW_PASSWORD>@aws-1-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=require` |
| `MIGRATOR_DATABASE_URL` | `postgresql://postgres.<project-ref>:<DB_PASSWORD>@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require` |
| `JWT_ACCESS_SECRET` | سر عشوائي قوي (32 حرفاً على الأقل) |
| `ENCRYPTION_KEY` | سر عشوائي قوي (32 بايت base64 أو نص قوي) |
| `BLIND_INDEX_KEY` | نفس القيمة المستخدمة في `db:setup` |
| `FIELD_ENCRYPTION_KEY` | نفس القيمة المستخدمة في `db:setup` |

- استخدم **Transaction pooler** (المنفذ `6543`) في `APP_DATABASE_URL` لأن دوال Vercel قصيرة العمر وتفتح اتصالات متكررة؛ أما `MIGRATOR_DATABASE_URL` فيستخدم Session pooler (المنفذ `5432`).
- إن كان اسم المستأجر في Pooler مختلفاً عن `aws-1-eu-west-1.pooler.supabase.com` فانسخه كما يظهر في لوحة Supabase.
- لا تضع `NEXT_OUTPUT=export` في مشروع API.
- يتحقق الخادم عند الإقلاع من وجود المتغيرات المطلوبة وخلوّها من القيم التطويرية (`change-me` / `malaz-dev`) ويرفض الإقلاع برسالة واضحة إن نقص شيء.

4. بعد النشر تحقق من:
   - `https://<api-domain>/api/v1/health` → يجب أن يعيد `{"status":"ok",...,"checks":{"database":"ok"}}`
   - `https://<api-domain>/api/v1/docs` → واجهة Swagger

## 3) نشر الواجهة على Vercel

1. Vercel → **Add New → Project** → استورد المستودع نفسه مرة أخرى.
2. **Root Directory:** `apps/web` — **Framework Preset:** `Next.js` (اكتشاف تلقائي).
3. أضف متغير البيئة `NEXT_PUBLIC_API_URL` = `https://<api-domain>` (بدون `/api/v1` وبدون `/` في النهاية) لكل البيئات. البناء يفشل برسالة واضحة إن لم تُضبط القيمة (حماية في `next.config.ts`).
4. انشر المشروع. إعداد `rewrites` في `next.config.ts` يمرّر `/api/v1/*` من نطاق الواجهة إلى نطاق API، لذا لا حاجة لإعداد CORS إضافي.
   - النطاق الأساسي للواجهة: `https://malath-fakher.vercel.app/`
   - مسار الحجوزات: `https://malath-fakher.vercel.app/reservations`
   - لا تضبط `basePath` إلى `/reservations`; فهو مسار صفحة داخل التطبيق وليس مجلد نشر أو جذر المشروع.
5. بعد أي تغيير في `NEXT_PUBLIC_API_URL` أو في نطاق API أعد نشر الواجهة (القيمة تُدمج وقت البناء).

## 4) التحقق النهائي

- افتح `https://malath-fakher.vercel.app/login` وسجّل الدخول بحساب المالك وكلمة المرور التي وضعتها في `MALAZ_SEED_PASSWORD`.
- تحقق من صفحة الحجوزات عبر `https://malath-fakher.vercel.app/reservations`.
- تحقق من تحميل لوحة التحكم والوحدات والحجوزات (الطلبات تمر عبر `/api/v1` → API).
- ملف `apps/web/public/config.js` يترك `window.MALAZ_API_URL` فارغاً افتراضياً ليعمل عبر المسار النسبي `/api/v1` (rewrite). على استضافة ثابتة مثل InfinityFree عدّل `config.js` وضع `https://<api-domain>` بدلاً من القيمة الفارغة.

## استكشاف الأخطاء

| العَرَض | السبب المحتمل | الحل |
|---|---|---|
| `Missing or unsafe production environment variables: ...` | متغير ناقص أو ما زال بقيمة تطويرية | أضف المتغير في Vercel وأعد النشر |
| `NEXT_PUBLIC_API_URL must be set for Vercel deployments` | متغير الواجهة غير مضبوط | أضفه في مشروع `malaz-web` لكل البيئات |
| health يعيد `database: down` أو 500 | رابط قاعدة البيانات خاطئ/كلمة المرور غير صحيحة/SSL | تحقق من `APP_DATABASE_URL` و`MIGRATOR_DATABASE_URL` |
| فشل تسجيل الدخول مع صحة الاتصال | `tenants` فارغ (لم يُنفَّذ `db:setup`) أو كلمة مرور غير مطابقة | نفّذ `db:setup` وتحقق من `MALAZ_SEED_PASSWORD` |
| `password authentication failed` | كلمة مرور `app_rw` في `APP_DATABASE_URL` لا تطابق ما ضُبط في `db:setup` | أعد تشغيل `db:setup` بنفس `APP_RW_PASSWORD` أو صحّح متغير Vercel |
