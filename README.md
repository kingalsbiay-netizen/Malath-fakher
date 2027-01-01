# ملاذ فاخر — Malaz Fakher

منصة SaaS متعددة المستأجرين لإدارة المنشآت الفندقية والشقق المخدومة (PMS)، أصلية التصميم والهوية والكود.
- واجهة عربية RTL افتراضية + إنجليزية، تبديل فوري.
- تقويم هجري (أم القرى) وميلادي معاً.
- الريال السعودي، ضريبة قيمة مضافة 15%، فوترة ZATCA (QR للمرحلة الأولى، ثم المرحلة الثانية).
- تجاوب كامل (Desktop / Tablet / Mobile) + وضع داكن.
- بحث شامل `Ctrl/⌘+K` واختصارات لوحة مفاتيح.

## حالة المشروع (الترقيم المعتمد 1–9)
| المرحلة | النطاق | الحالة |
|---|---|---|
| **1** | وثيقة المعمارية + ERD + هيكل المشروع + ADRs + قاعدة البيانات PostgreSQL كاملة (DDL، Prisma، Seed، Views، RLS، اختبارات، Docker/CI) | ✅ منجزة |
| **2** | المصادقة (JWT/Refresh/2FA/جلسات)، المستأجرون والفروع، المستخدمون، الأدوار والصلاحيات (RBAC + ABAC)، سجل التدقيق — خادم NestJS + OpenAPI | ✅ منجزة |
| **3** | الوحدات وأنواعها والأسعار (خطط، مواسم، عروض، ملفات ضريبية) + لوحة حالة الوحدات وآلة الحالة وسجل التغيير — خادم NestJS + قاعدة البيانات | ✅ منجزة — **55 اختبار قاعدة + 21 اختبار API** ناجحة عبر `npm run db:bootstrap` — واجهة Next.js جاهزة |
| 4 | العملاء والشركات + الحجوزات + التسكين + منع التعارض + Timeline | — |
| 5 | المالية: السندات، الفواتير، الصندوق، الورديات، التأمينات + ZATCA | — |
| 6 | خدمة الغرف والصيانة | — |
| 7 | لوحة المعلومات والتقارير (فرع/مجمّعة) + Report Builder + تصدير/جدولة | — |
| 8 | التكاملات (Odoo/رسائل/دفع/حكومي/Channel Manager) + Public API + Webhooks + Marketplace | — |
| 9 | الاختبارات الشاملة + الأمان + Docker/CI + بيانات تجريبية + التوثيق | — |

> **قاعدة العمل:** التوقف بعد كل مرحلة لمراجعة المالك.
> ملاحظة: ما كان يُسمى «المرحلة 2: قاعدة البيانات» أصبح جزءاً من أساس **المرحلة 1** وفق الترقيم المعتمد أعلاه.

## الحزمة التقنية المعتمدة
| الطبقة | التقنية |
|---|---|
| الواجهة `apps/web` | Next.js + TypeScript + Tailwind + shadcn/ui + TanStack Query + Zustand + RTL كامل (تُهيَّأ في المرحلة 3) |
| الخادم `apps/api` | NestJS (Modular Monolith) + REST موثّق بـ OpenAPI (Swagger) |
| البيانات `packages/db` | PostgreSQL 16+ + Prisma (Migrate) + ترحيلات SQL أولاً + `down.sql` + Seeders + RLS |
| الكاش/الطوابير | Redis + BullMQ (المراحل التالية) |
| الوقت الحقيقي | WebSocket Gateway (غرف tenant/branch/user) — المراحل التالية |
| الملفات | S3-compatible (MinIO محلياً) |
| المصادقة | JWT Access (15 دقيقة) + Refresh دوّار مع كشف إعادة الاستخدام + 2FA (TOTP) + جلسات + RBAC/ABAC + سجل تدقيق |
| الأحداث | Domain Events + Outbox (`domain_events`) |
| DevOps | Docker + docker-compose + GitHub Actions CI + `.env.example` + Health checks |

## التوثيق
- [الرؤية والمبادئ](docs/01-vision-and-principles.md)
- [وثيقة المعمارية](docs/architecture/01-architecture-overview.md)
- [هندسة المعلومات — التنقل والوحدات](docs/architecture/02-information-architecture.md)
- [سجل القرارات ADRs](docs/adr/README.md) — ومنها [ADR-0004 المصادقة](docs/adr/0004-auth-and-rbac-design.md) و[ADR-0010 نطاق الفروع وسياق المصادقة](docs/adr/0010-rbac-branch-scope-and-system-context.md)
- **قاعدة البيانات:** [مخطط ERD](docs/database/01-erd.md) • [القاموس والفهرسة والتقسيم والنسخ الاحتياطي](docs/database/02-data-dictionary-and-operations.md)
- **توثيق المراحل:** [المرحلة 2 — الوصول والصلاحيات](docs/phases/phase-2-access.md) • [المرحلة 3 — الوحدات والأسعار ولوحة الحالة](docs/phases/phase-3-units-pricing.md)

## هيكل المستودع
```
apps/
  web/                Next.js (يُهيَّأ في المرحلة 3)
  api/                NestJS: core (env/db/crypto/jwt/totp/guards/audit) + modules (access, audit, property, pricing, platform) + scripts + tests
packages/
  db/                 Prisma schema + migrations (SQL + down.sql) + seed + scripts + tests
  core/               Shared Kernel
docs/                 الرؤية، المعمارية، ADRs، قاعدة البيانات
infra/                تهيئة PostgreSQL و pgAdmin
docker-compose.yml    postgres + pgadmin + redis + minio
.github/workflows/    CI
.env.example          نموذج متغيرات البيئة
```

## البدء السريع
### تشغيل النظام كاملاً بضغطة واحدة (Windows)
بعد `npm install` و`npm run db:bootstrap` (مرة واحدة):
- انقر نقراً مزدوجاً على **`start-malaz.cmd`** (أو شغّل `powershell -ExecutionPolicy Bypass -File .\start-malaz.ps1`).
- يقوم المشغّل بتشغيل: PostgreSQL المضمّن (54329) ← خادم API (4000) ← الواجهة (3000) ثم يفتح المتصفح على http://localhost:3000/login.
- السجلات تُكتب في مجلد `.tmp/` (pg-run / api-run / web-run).
- إن كانت الخدمات تعمل مسبقاً يتخطاها المشغّل دون إعادة تشغيل.

### الأوامر اليدوية
```bash
cp .env.example .env
npm install

npm run db:bootstrap      # أمر القبول: تهيئة + migrate + seed + قاعدة الاختبار + 55 اختبار قاعدة + 21 اختبار API
npm run dev               # تشغيل خادم API (http://localhost:4000/api/v1 — التوثيق: /api/v1/docs)
npm run build && npm run start -w @malaz/web   # تشغيل الواجهة (http://localhost:3000)
```
- **مع Docker:** يستخدم `docker compose` تلقائياً (PostgreSQL 16 + pgAdmin على http://localhost:5050 + Redis + MinIO) مع تهيئة تلقائية للأدوار والقواعد.
- **بدون Docker:** يتحول تلقائياً إلى PostgreSQL المضمّن (`embedded-postgres`) على المنفذ `54329` داخل `.pgdata/` — نفس الترحيلات ونفس الاختبارات. (`DB_MODE=docker|embedded|auto`)

### أوامر قاعدة البيانات والخادم
| الأمر | الوظيفة |
|---|---|
| `npm run db:bootstrap` | أمر القبول الكامل (قاعدة + بيانات + كل الاختبارات) |
| `npm run db:migrate` | تنفيذ الترحيلات (`prisma migrate deploy` أو `migrate-sql`) |
| `npm run db:rollback -w @malaz/db -- 1` | الرجوع عن آخر ترحيل عبر `down.sql` |
| `npm run db:seed` | إعادة البيانات التجريبية (مستأجر، فرعان، 60 وحدة، 20 عميلاً، 16 حجزاً...) |
| `npm run db:reset` | إسقاط المخطط ← migrate ← seed |
| `npm run db:setup` | تهيئة قاعدة سحابية (Supabase/Render): أدوار `app_rw`/`app_ro` + ترحيلات + زرع أولي — يتطلب `DATABASE_URL` |
| `npm run test:db` | اختبارات التكامل (RLS، القيود، التزامن، الفواتير، Views، المرحلة 3) |
| `npm run api:test` | اختبارات الواجهة (وحدة + تكامل عبر HTTP) على قاعدة **الاختبارات** |
| `npm run api:dev` | تشغيل API للتطوير (يتطلب قاعدة شغالة: `db:embedded:start` ثم `db:migrate` + `db:seed`) |
| `npm run db:embedded:start` | تشغيل PostgreSQL المضمّن في المقدمة (بدون Docker) |

**بيانات الدخول التجريبية:** `owner@malaz.local` / `Malaz@1234` — (وكذلك `gm@`, `manager.ruh@`, `manager.jed@`, `reception.ruh@`, `reception.jed@`, `cashier@`, `accountant@`, `housekeeping@`, `maintenance@`, `auditor@malaz.local`).

### النشر على Render مع قاعدة Supabase
1. أنشئ مشروع PostgreSQL في Supabase، وانسخ رابط **Session Pooler** مع SSL.
2. أنشئ Blueprint من المستودع في Render. أدخل رابط الاتصال في `DATABASE_URL`، وكلمة مرور أولية قوية وفريدة في `MALAZ_SEED_PASSWORD`؛ لا تستخدم كلمة المرور التجريبية في بيئة منشورة.
3. ينفّذ Render ترحيلات قاعدة البيانات ويجهّز أدوار التطبيق. بعد نجاح `/api/v1/health`، تُخدم الواجهة من `malaz-web` وتتصل بـ`malaz-api`.
4. أضف النطاق المخصص لخدمة `malaz-web` في Render، ثم أنشئ سجل CNAME في Cloudflare إلى اسم المضيف الذي يعرضه Render، مع إيقاف Proxy أثناء التحقق الأولي.

### النشر على Vercel
يمكن نشر الواجهة وخادم NestJS كدوال serverless في مشروعي Vercel منفصلين، مع إبقاء PostgreSQL على خدمة خارجية. راجع [دليل النشر على Vercel](docs/deployment/vercel.md) لخطوات إعداد المشروعين ومتغيرات البيئة.
بعد النشر، يكون جذر واجهة المشروع على `https://malath-fakher.vercel.app/` ومسار الحجوزات على `https://malath-fakher.vercel.app/reservations`؛ ويجب ضبط Root Directory إلى `apps/web` دون استخدام `/reservations` كـ base path.

### نقاط نهاية المرحلة 2 (مختصر)
- `POST /auth/login` → رموز الجلسة أو `pending2fa` + `tempToken`
- `POST /auth/2fa/verify` • `setup/enable/disable` • `POST /auth/refresh` (تدوير + كشف إعادة الاستخدام) • `POST /auth/logout`
- `GET /auth/me` • `GET /auth/sessions` • `revoke` / `revoke-all` • `POST /auth/change-password`
- `GET/POST/PATCH /users` • `status` • `unlock` • `reset-password` • `roles` (إسناد/استبدال إزالة)
- `GET/POST/PATCH/DELETE /roles` • `GET /roles/permissions` (فهرس للمصفوفة)
- `GET/POST/PATCH/DELETE /branches`
- `GET /audit-logs` • `/audit-logs/stats` • `/audit-logs/export` (CSV) • `/audit-logs/:id`
- `GET /health`
- هيدر اختياري في كل الطلبات: `X-Branch-Id` (الفرع النشط — غير مصرح → `403 BRANCH_FORBIDDEN`)
- الأخطاء موحّدة: `{ "error": { "code", "message", "details", "requestId" } }`

### نقاط نهاية المرحلة 3 (مختصر)
- **الوحدات:** `GET /units/board` (لوحة الحالة من `v_unit_board` + عدّادات وفلاتر) • `GET/POST /units` • `GET/PATCH/DELETE /units/:id` • `POST /units/bulk` • `POST /units/bulk-status` • `PATCH /units/:id/status` (آلة حالة + سبب إلزامي + سجل) • `PATCH /units/:id/cleaning` • `GET /units/:id/history`
- **أنواع الوحدات:** `GET/POST /unit-types` • `GET/PATCH/DELETE /unit-types/:id` • `PATCH /unit-types/:id/status`
- **المباني والطوابق:** `GET/POST /buildings` • `GET/PATCH/DELETE /buildings/:id` • `GET/POST /floors` • `PATCH/DELETE /floors/:id`
- **التسعير:** `POST /pricing/quote` • `GET/POST/PATCH/DELETE /pricing/rate-plans` • `/pricing/seasons` • `/pricing/promotions` • `GET/POST/PATCH /pricing/tax-profiles`
- قواعد الحالة: الانتقالات اليدوية إلى/من `occupied` مرفوضة (`403 MANUAL_FORBIDDEN`)، و`out_of_order`/`maintenance` تتطلب سبباً ≥ 3 أحرف (`422 REASON_REQUIRED`)، والانتقال غير المسموح `422 INVALID_TRANSITION`.

### المرحلة B — الدفعة P1 (إكمال تشغيلي بلا تغيير مخطط)
- **المالية (واجهة):** إكمال شاشة `/finance` — معاينة الفاتورة (ثنائية اللغة + QR) وطباعة وإرسال بريد وإشعار دائن/مدين وإنشاء فاتورة ببنود، إنشاء/إلغاء سندات القبض والصرف وأوامر القبض والتسوية، جداول المصروفات والتأمينات، بطاقات الصناديق والورديات.
- **التقارير:**
  - `GET /reports/occupancy` — إصلاح جوهري: `occupancy_rate` = الليالي المحجوزة الفعلية المقصوصة على المدى ÷ (الوحدات × الأيام) بدل عدد الليالي، وإضافة `booked_nights`, `reservations`, `nights` لكل وحدة وبلوك `summary {days,total_units,booked_nights,available_nights,occupancy_rate}`.
  - واجهة `/reports` بتبويبات: الإشغال والإيراد (مع KPIs وأعلى الوحدات)، الملخص المالي (معاملات بنكية)، الوصول والمغادرة، الأرصدة والتأمينات — وتصدير CSV من جهة العميل (UTF-8 BOM + حماية CSV Injection).
- **التصدير الحقيقي:**
  - `GET /reservations/export` (CSV حقيقي بترميز UTF-8 BOM وحماية CSV Injection، صلاحية `reservations.view`) مع فلاتر `branchId/status/bookingType/from/to/search`.
  - زر التصدير في `/reservations` و`/audit` يستدعي نقاط النهاية الحقيقية (تنزيل ملف).
- **البحث الشامل (Ctrl+K):** لوحة أوامر حقيقية بحث في الصفحات (عربي/إنجليزي)، إجراءات سريعة، وبحث مباشر في العملاء (أول حرفين) مع الانتقال إلى `/guests?search=…`.
- **خدمة الغرف والصيانة:** `/housekeeping` بتبويبين — مهام التنظيف (إنشاء/بدء/إنهاء/فلاتر حالة وعدّادات) وبلاغات الصيانة (إنشاء/إغلاق/`out_of_order`).
- **`GET /auth/me`:** يُعيد الآن `permissions` (مرتّبة) و`all_branches` لإخفاء الإجراءات غير المصرّح بها في الواجهة.
- **إصلاح تخطيط لوحة الوحدات:** `api.unitBoard` في الواجهة يوحّد حقول `v_unit_board` (`unit_id/unit_code/board_status`) إلى `id/code/status` لتعمل صفحات `/units` و`/reservations/new`.
