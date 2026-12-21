# وثيقة المعمارية — ملاذ فاخر (Malaz Fakher)
**الإصدار:** 1.1 — مخرجات المرحلة 1 (محدَّثة وفق حزمة التقنية المعتمدة من المالك)
**النطاق:** المعمارية الكلية، حدود الوحدات، تدفق الطلب، القرارات غير الوظيفية، خطة المراحل.

---

## 1. نظرة عامة
«ملاذ فاخر» منصة SaaS متعددة المستأجرين لإدارة المنشآت الفندقية والشقق المخدومة في السعودية.

```
┌────────────────────────────── تطبيق الويب ──────────────────────────────┐
│  apps/web — Next.js (App Router) + TypeScript + Tailwind + shadcn/ui     │
│  TanStack Query (حالة الخادم) • Zustand (حالة الواجهة) • RTL كامل        │
│  Desktop / Tablet / Mobile • عربي (RTL) / إنجليزي • وضع داكن • Ctrl+K   │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ REST /api/v1 (OpenAPI + JWT)            │ WebSocket (Socket.IO)
┌───────────────▼─────────────────────────────────────────▼───────────────┐
│                    apps/api — NestJS (Modular Monolith)                  │
│  Modules: access • property • pricing • crm • frontdesk • billing       │
│           einvoicing • operations • integrations • platform             │
│  Guards (JWT, Permissions, BranchScope) • DTO Validation • OpenAPI       │
│  Outbox Events (EventEmitter2 + domain_events) • BullMQ Producers        │
│  WebSocket Gateway (غرف tenant/branch/user)                              │
└───┬───────────────────┬────────────────────┬─────────────────────┬───────┘
    │ Prisma (app_rw)   │ Redis              │ BullMQ Workers       │ S3 API
┌───▼───────────────┐ ┌─▼──────────────────┐ ┌▼──────────────────┐ ┌▼──────────────┐
│ PostgreSQL 16+    │ │ Cache / Rate Limit │ │ notifications     │ │ S3-compatible │
│ RLS • Triggers    │ │ Queues (BullMQ)    │ │ reports           │ │ (MinIO محلياً)│
│ Partitions • Views│ └────────────────────┘ │ integrations      │ │ presigned URLs│
└───────────────────┘                        │ outbox-relay      │ └───────────────┘
                                             └───────────────────┘
```

- **النمط:** Modular Monolith قابل للاستخراج التدريجي إلى Microservices (كل وحدة نطاق مستقلة البيانات والمنطق، تتواصل عبر عقود/أحداث).
- **قاعدة البيانات:** واحدة، مخطط مشترك، عزل بـ `tenant_id` + `branch_id` + RLS (ADR-0003). Prisma للـ ORM/الترحيلات، وSQL أولاً للقيود المتقدمة (ADR-0002).

## 2. وحدات النطاق (Bounded Contexts) → وحدات NestJS

| # | الوحدة | المسؤولية | جداول رئيسية |
|---|---|---|---|
| 1 | `access` | المستأجرون، الفروع، المستخدمون، الأدوار، الصلاحيات، الجلسات، مفاتيح API، 2FA | tenants, branches, users, roles, permissions, role_permissions, user_branch_roles, sessions, api_keys |
| 2 | `property` | المباني، الطوابق، أنواع الوحدات، الوحدات، المرافق، حالة الوحدات وتاريخها | buildings, floors, unit_types, units, unit_status_history, amenities, unit_amenities |
| 3 | `pricing` | خطط الأسعار، المواسم، العروض، الملفات الضريبية | rate_plans, seasons, promotions, tax_profiles |
| 4 | `crm` | النزلاء، وثائق الهوية، الشركات، العقود، القائمة السوداء | guests, guest_identities, companies, company_contracts, blacklist |
| 5 | `frontdesk` | الحجوزات، وحدات الحجز، النزلاء، الإقامات، التمديد، التسكين/المغادرة، Timeline | reservations, reservation_units, reservation_guests, stays, stay_extensions |
| 6 | `billing` | كشوف الحساب، البنود، الفواتير، الإشعارات الدائنة/المدينة، سندات القبض/الصرف/الأمر/التصفية، التأمينات، المدفوعات، الصناديق، الورديات، المصروفات، طرق الدفع | folios, folio_items, invoices, invoice_lines, credit_notes, receipt_vouchers, payment_vouchers, order_vouchers, deposits, payment_methods, payments, cash_boxes, shifts, shift_closings, cash_box_transactions, expenses |
| 7 | `einvoicing` | ZATCA: QR (المرحلة 1)، UBL/الختم/الإرسال (المرحلة 2) عبر `EinvoiceProvider` | (invoices + integration_logs) |
| 8 | `operations` | مهام التدبير المنزلي، بلاغات الصيانة | housekeeping_tasks, maintenance_tickets |
| 9 | `integrations` | التكاملات (حكومية/أمنية، سياحية، دفع، رسائل...)، سجلاتها، قوالب الرسائل، الإشعارات، Webhooks | integrations, integration_logs, message_templates, notifications, webhooks |
| 10 | `platform` | التسلسلات، القوائم المرجعية، الإعدادات، التدقيق، المرفقات، Outbox | document_sequences, lookup_sources, lookup_purposes, audit_logs, settings, attachments, domain_events |

### 2.1 حدود الوحدات
- التنفيذ: `Controller → Use Case/Service → Domain → Repository (Prisma)`؛ لا تستدعي وحدة جداول وحدة أخرى مباشرة، بل عبر واجهة عامة أو حدث Outbox.
- التقارير تقرأ عبر Views/Materialized Views معتمدة (`security_invoker` لاحترام RLS).
- الاعتماديات المسموحة: `access ← الجميع`؛ `frontdesk → property, pricing, crm, billing`؛ `billing → frontdesk, pricing, einvoicing`؛ `operations → property`؛ `integrations → مستهلك أحداث`.

## 3. هيكل المستودع (Monorepo — npm workspaces)

```
malaz-fakher/
├─ apps/
│  ├─ web/                     # Next.js + Tailwind + shadcn/ui + TanStack Query + Zustand
│  │  ├─ src/app/              # المسارات (RSC) — RTL أولاً
│  │  ├─ src/components/       # Design System (shadcn/ui مخصّص)
│  │  ├─ src/features/<mod>/   # hooks (TanStack Query) + stores (Zustand) + واجهات
│  │  ├─ src/lib/              # عميل API، socket، i18n، auth
│  │  └─ messages/{ar,en}.json
│  └─ api/                     # NestJS
│     ├─ src/main.ts           # bootstrap + Swagger + Helmet + CORS + ValidationPipe
│     ├─ src/app.module.ts
│     ├─ src/common/           # Guards, Interceptors, Filters, Decorators, Context
│     ├─ src/modules/<module>/ # controller / service / dto / domain / repository / events
│     └─ src/infra/            # prisma, redis, queue (BullMQ), websocket, storage (S3)
├─ packages/
│  ├─ db/                      # Prisma schema متعدد الملفات + migrations (SQL + down.sql) + seed + tests
│  └─ core/                    # Shared Kernel: Money, IDs (UUIDv7), Clock, Result, Hijri, TLV/QR
├─ infra/
│  ├─ postgres/init/           # تهيئة الأدوار والقواعد (Docker)
│  └─ pgadmin/                 # servers.json
├─ docs/                       # الرؤية، المعمارية، ADRs، قاعدة البيانات
├─ docker-compose.yml          # postgres + pgadmin + redis + minio
├─ .github/workflows/ci.yml    # CI: DB tests + (لاحقاً) build/test للـ api وweb
├─ .env.example
└─ package.json                # workspaces + أوامر موحّدة
```

## 4. تدفق الطلب (API)

```
1) الطلب → Helmet/CORS → Throttler (Redis)
2) JwtAuthGuard: التحقق من Access Token (توقيع/انتهاء/jti غير مُبطل/session فعّالة)
3) PermissionsGuard: هل يملك المستخدم resource.action؟
4) BranchScopeInterceptor: يحدد الفروع المسموحة ويبني RequestContext
   { requestId, tenantId, userId, branchIds, bypassBranch, locale, timezone, ip }
5) ValidationPipe (DTO) → Controller → Service (Use Case)
6) داخل معاملة Prisma: withTenantTx(ctx, tx) →
   SET LOCAL app.tenant_id / app.user_id / app.branch_ids / app.bypass_branch
   → استعلامات Prisma (RLS مفعّل على اتصال app_rw)
   → كتابة Outbox Event (domain_events) → Commit
7) بعد الالتزام: نشر الحدث (WebSocket + BullMQ)
8) الاستجابة الموحّدة: { data, meta } أو { error: { code, message, details, requestId } }
```

**قواعد إلزامية:**
- `tenant_id` و`branch_id` لا يُؤخذان أبداً من الجسم؛ يُشتقّان من الجلسة/المسار المُتحقَّق منه.
- كل استعلام تشغيلي يمر عبر `withTenantTx` (معاملة تضبط متغيرات RLS).
- ممنوع استخدام `prisma.$queryRawUnsafe` أو تجاوز طبقة `PrismaService` في الخادم.
- الأخطاء لا تُسرّب تفاصيل قاعدة البيانات.

## 5. المصادقة والصلاحيات (ملخص ADR-0005)
- Access JWT (15 دقيقة) + Refresh عشوائي 256-bit مُجزَّأ في `sessions` مع تدوير واكتشاف إعادة الاستخدام.
- 2FA (TOTP) + رموز احتياطية؛ كلمات المرور scrypt (Node مدمج).
- RBAC بصلاحيات `resource.action`، أدوار نظامية + مخصصة، إسناد (فرع + دور) عبر `user_branch_roles`، حد خصم لكل دور.
- RLS كخط دفاع ثانٍ عبر أدوار قاعدة `app_rw` (بلا BYPASSRLS) / `app_ro` / `migrator` / `backup`.

## 6. نموذج المجالات الرئيسية

### 6.1 الحجز والتسكين
- `reservations` (رأس الحجز) ← `reservation_units` (وحدة × فترة + حالة الوحدة في الحجز) ← `reservation_guests`.
- **منع الحجز المزدوج** في القاعدة:
  `EXCLUDE USING gist (unit_id WITH =, tstzrange(check_in, check_out, '[)') WITH &&) WHERE (status NOT IN ('cancelled','no_show'))`
- `stays` = الإقامة الفعلية (تسكين/مغادرة) مرتبطة بـ `reservation_units`؛ `stay_extensions` للتمديد.
- حالات الحجز: `tentative, confirmed, checked_in, checked_out, cancelled, no_show`؛ أنماط الإيجار: `daily, monthly, yearly`.
- لوحة الوحدات تشتق الحالات: شاغرة نظيفة، متسخة، مؤجرة، بانتظار الدخول، خروج اليوم، موقوفة، صيانة.

### 6.2 المالية
- `folios` ← `folio_items` (رسوم، خدمات، خصومات، غرامات، ضرائب، تسويات).
- `invoices` ← `invoice_lines`؛ بعد الإصدار: **لا تعديل ولا حذف** (Trigger) — التصحيح عبر `credit_notes` (دائن/مدين) فقط.
- `payments` + سندات (`receipt_vouchers`, `payment_vouchers`, `order_vouchers`) + `deposits` + `cash_boxes`/`cash_box_transactions` + `shifts`/`shift_closings` + `expenses` + `payment_methods`.
- **الترقيم:** `document_sequences(tenant_id, branch_id, doc_type, period_key)` مع `SELECT ... FOR UPDATE` داخل معاملة المستند عبر الدالة `next_document_number()` + `UNIQUE(branch_id, doc_type, number)`.
- الخصم: نسبة أو مبلغ، بحد أقصى لكل دور (`roles.max_discount_percent`, `roles.max_discount_amount`).

### 6.3 الفوترة الإلكترونية (ZATCA — ADR-0006)
- `EinvoiceProvider`: QR (TLV/Base64 للحقول 1–5) للمرحلة الأولى، ثم UBL 2.1 + ختم + إرسال (Clearance/Reporting) للمرحلة الثانية، مع حالات `einvoice_status` وسجل في `integration_logs` وإعادة المحاولة عبر BullMQ.
- الفاتورة الصادرة غير قابلة للتعديل/الحذف؛ ترقيم تسلسلي لكل فرع؛ حفظ `qr_code` و`xml_hash` و`uuid` (UUIDv7) في الفاتورة.

### 6.4 العملاء (CRM)
- `guests` (ملف موحّد بين الفروع): الاسم بأربعة أجزاء (عربي/إنجليزي)، الجنس، الميلاد الميلادي والهجري، التصنيف، لوحة المركبة، الصورة، النوع (مواطن/مقيم/خليجي/زائر)، الجنسية، التواصل.
- `guest_identities`: نوع الهوية (وطنية/إقامة/جواز/خليجية)، الرقم **مشفّر** (`id_number_encrypted`)، بصمة بحث آمنة (`id_number_hash` Blind Index HMAC-SHA256)، آخر 4 أرقام، النسخة، بلد الإصدار، تاريخ الإصدار/الانتهاء (ميلادي + هجري)، `is_primary`.
- فهرس فريد جزئي على `(tenant_id, id_type, id_number_hash) WHERE deleted_at IS NULL AND is_primary` لمنع تكرار الهوية الفعّالة.
- `blacklist`: سبب، مستوى (تحذير/منع)، مرتبط بالنزيل/الهوية/الجوال — يُفحص عند التسكين.
- `companies` + `company_contracts` (أسعار خاصة، حد ائتمان، شروط دفع).

### 6.5 التشغيل
- `housekeeping_tasks` (وحدة، نوع المهمة، الأولوية، الحالة، المُسنَد إليه، أوقات البدء/الانتهاء) و`maintenance_tickets` (وحدة، الخطورة، الحالة، إيقاف الوحدة تلقائياً عبر `out_of_order`) — ربطهما بـ `unit_status_history` و`domain_events`.

## 7. القرارات العرضية

| المجال | القرار |
|---|---|
| **المعرّفات** | UUIDv7 تُولَّد في التطبيق (أو DEFAULT `uuid_generate_v7()` في القاعدة للطوارئ/Seed). |
| **أعمدة التدقيق** | `tenant_id, branch_id (حيث ينطبق), created_at, updated_at, created_by, updated_by, deleted_at, version` لكل جدول تشغيلي؛ `version` يزداد بـ Trigger ويتحقق التطبيق منه (Optimistic Locking). |
| **التدقيق** | `audit_logs` إضافية فقط (Trigger يمنع UPDATE/DELETE + صلاحيات INSERT/SELECT فقط)، JSONB before/after، مقسّمة شهرياً. |
| **Soft Delete** | `deleted_at` + فهارس فريدة جزئية `WHERE deleted_at IS NULL`؛ الحذف الفعلي ممنوع افتراضياً (RESTRICT). |
| **المال** | `NUMERIC(14,2)` للمبالغ، `NUMERIC(5,2)` للنسب، `currency CHAR(3)`؛ `Money` في `packages/core` (decimal.js)؛ تقريب HALF_UP. |
| **الوقت** | UTC `TIMESTAMPTZ`؛ العرض بتوقيت الفرع (`branches.timezone`، افتراضياً `Asia/Riyadh`)؛ الهجري يُحفظ بجانب الميلادي حيث يلزم. |
| **اللغة/الثيم** | ar افتراضي + en؛ تبديل فوري بلا إعادة تحميل؛ خصائص CSS منطقية؛ وضع داكن بـ `class` + متغيرات CSS. |
| **البحث/الاختصارات** | `Ctrl/⌘+K` (حجوزات، عملاء، وحدات، فواتير) + pg_trgm GIN + سجل اختصارات موحّد. |
| **الخصوصية (PDPL)** | تشفير حقول الهوية/الجوال (AES-256-GCM في التطبيق بمفتاح مُدار) + Blind Index للبحث التطابقي + صلاحيات مقيّدة + تدقيق وصول + سياسة احتفاظ. |
| **المرفقات** | S3-compatible + جدول `attachments` (المالك، النوع، الحجم، MIME، hash، مفتاح التخزين). |
| **المراقبة** | `request_id` موحّد، سجلات JSON، Health checks (`/health`, `/health/ready`)، مقاييس زمن الاستجابة. |
| **النسخ الاحتياطي** | pg_dump يومي + WAL archiving/PITR، RPO ≤ 5 دقائق، RTO ≤ ساعة. |

## 8. الأهداف غير الوظيفية (NFRs)
| الهدف | القيمة المستهدفة |
|---|---|
| زمن استجابة API (p95) | < 300ms للعمليات التشغيلية |
| زمن فتح شاشة التسكين | < 1.5s على 4G |
| زمن البحث `Ctrl+K` | < 300ms p95 |
| التوفر | 99.9% شهرياً |
| RPO / RTO | ≤ 5 دقائق / ≤ 60 دقيقة |
| التزامن | 50+ عملية ترقيم/حجز متزامنة بلا تعارض أو ثغرات |
| إمكانية الوصول | WCAG 2.1 AA |
| المتصفحات | أحدث إصدارين Chrome/Edge/Safari/Firefox + الجوال |

## 9. استراتيجية الاختبار (ADR-0007)
| المستوى | الأداة | التغطية |
|---|---|---|
| وحدات | Vitest (core + api) | Money/الضريبة، TLV/QR، التقويم الهجري، قواعد النطاق، Guards |
| تكامل قاعدة البيانات | Vitest + PostgreSQL حقيقي (`packages/db/tests`) | القيود، Triggers، RLS، الترقيم تحت 50 طلباً متوازياً، منع الحجز المزدوج، ثبات الفاتورة، Views |
| تكامل API | Supertest + Nest Testing | الحجز، الفوترة، الصلاحيات (المراحل 3+) |
| E2E | Playwright | مسار التسكين الكامل، اللغة/الثيم، Ctrl+K |

## 10. DevOps
- **Docker:** Dockerfile للـ api (لاحقاً) وweb (لاحقاً) + `docker-compose.yml` للبنية التحتية (postgres, pgadmin, redis, minio).
- **CI:** GitHub Actions — وظيفة DB tests (خدمة postgres:16) فوراً، ثم build/lint/test للـ api وweb عند إنشائهما.
- **البيئات:** local → staging → production، الترحيلات تُنفَّذ بـ `prisma migrate deploy` بصلاحية migrator.
- **Health checks:** `/health` (Liveness) و`/health/ready` (اتصال DB/Redis/S3).

## 11. المخاطر والقرارات المؤجلة
| المخاطرة | التخفيف |
|---|---|
| تعقيد RLS وسهولة الخطأ في السياسات | دوال مساعدة مركزية + اختبار عزل آلي لكل جدول تشغيلي |
| ازدواجية Prisma schema مع SQL المتقدم | اختبار انحراف + مراجعة SQL داخل نفس الترحيل |
| الترقيم التسلسلي عنق زفاف | قفل صف قصير داخل معاملة المستند؛ مراقبة الانتظار |
| عدم توفر Docker محلياً | PostgreSQL المضمّن (ADR-0008) |
| ZATCA المرحلة 2 تتطلب اعتماداً وتوقيعاً | عزل المحوّل خلف واجهة + Sandbox + إطلاق تدريجي |
| اتساع نطاق الوحدات | تسليم على مراحل مع توقف للمراجعة بعد كل مرحلة |

## 12. خطة المراحل
1. ✅ المعمارية + الهيكل + ADRs (v1.1).
2. ⏳ قاعدة البيانات PostgreSQL (المخرجات التسعة كاملة).
3. المصادقة (JWT/Refresh/2FA/جلسات)، الفروع، المستخدمون، الأدوار، Audit Log.
4. الوحدات وأنواعها والأسعار + لوحة حالة الوحدات.
5. العملاء والشركات + الحجوزات (المعالج الكامل) + التسكين + Timeline.
6. المالية: السندات، الفواتير، الصندوق، الورديات، التأمينات + ZATCA.
7. خدمة الغرف والصيانة.
8+. تُستكمل عند تزويد بقية المراحل.
