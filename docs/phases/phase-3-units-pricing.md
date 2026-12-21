# المرحلة 3 — الوحدات وأنواعها والأسعار + لوحة حالة الوحدات

- **الحالة:** ✅ منجزة — 2026-12-19 (طبقة البيانات + خادم NestJS)
- **الأمر الشامل:** `npm run db:bootstrap` → **51 اختبار قاعدة بيانات + 30 اختبار API** (وحدات + تكامل HTTP فوق قاعدة الاختبارات) + 9 اختبارات وحدة مستقلة عبر `npm run test:unit -w @malaz/api`.
- **بيئات الإخراج:** قاعدة البيانات + خادم NestJS (`apps/api`)؛ تهيئة واجهة Next.js (`apps/web`) تبقى الخطوة التالية.

## ما تم إنجازه

### 1) قاعدة البيانات — ترحيل `0014_units_pricing_phase3` + `0015_phase3_grants`
- **`rate_plans`:** أسعار يومي/أسبوعي/شهري/سنوي/نهاية الأسبوع (`base_price`، `weekly_price`، `monthly_price`، `yearly_price`، `weekend_price`، `weekend_days`، `extra_guest_price`) + قيود عدم السالب + قيد `rate_plans_price_any` (وجود سعر واحد على الأقل). ربط اختياري بالشركة والعقد.
- **`seasons`:** `weekend_adjustment_value`، `weekend_days`، `adjustment_amount_type`، ربط اختياري بـ `unit_type_id`، مع قيود النوع والترتيب.
- **`tax_profiles`:** رسوم إضافية قابلة للضبط (`extra_fee_name`، `extra_fee_type` = `none|percent|per_night`، `extra_fee_value`، `extra_fee_taxable`، `extra_fee_min_nights`) + قيد النوع.
- **`unit_types`:** `beds`، `images` (JSONB)، `sort_order` + جدول **`unit_type_amenities`** (N×N بين أنواع الوحدات والمرافق) مع RLS وقيد فريد `uq_unit_type_amenities`.
- **`units`:** `cleaning_status` (ENUM مستقل: `clean|dirty|cleaning|inspected`)، `cleaning_updated_at`، `flags` (JSONB)، `needs_maintenance`.
- **إعادة بناء `v_unit_board`:** تعرض حالة اللوحة المشتقة `board_status` (`vacant`/`occupied`/`awaiting_checkin`/`due_out_today`/`out_of_order`/`maintenance`) مع حالة التنظيف والعلامات وحالة التفعيل ونوع الوحدة وبيانات النزيل الحالي، مع الحفاظ على RLS وأمان الفروع.
- **الصلاحيات:** منح `app_rw`/`app_ro` على `unit_type_amenities` و`v_unit_board` في 0014 (مع `down.sql`) وترحيل تصحيحي 0015 لقواعد التطوير المطبّقة مسبقاً؛ `down.sql` لكل الترحيلات.

### 2) خادم NestJS — وحدة Property (`apps/api/src/modules/property`)
- **آلة حالة الوحدة** (`unit-state.machine.ts`): حالات مخزّنة (`vacant_clean|vacant_dirty|occupied|out_of_order|maintenance`) وجدول انتقالات:
  - لا انتقال يدوي إلى `occupied` (`403 MANUAL_FORBIDDEN`) ولا من `occupied` (تُدار عبر الحجوزات/المغادرة في المرحلة 4).
  - الانتقال إلى `out_of_order` أو `maintenance` يتطلّب سبباً نصياً ≥ 3 أحرف (`422 REASON_REQUIRED`).
  - الانتقال غير الموجود في الجدول `422 INVALID_TRANSITION`.
  - `allowedTransitions(from)` يعيد الأهداف المسموحة للواجهة (عدا المشغولة).
  - آلة حالة التنظيف المستقلة (`CLEANING_STATUSES` + `canTransitionCleaning`).
- **الوحدات** (`units.service.ts` + `units.controller.ts`):
  - `GET /units/board` من `v_unit_board` مع فلاتر (`branchId`، `status`/`board_status`، `cleaningStatus`، `buildingId`، `floorId`، `unitTypeId`، بحث) وعدّادات `counts.total`، `counts.byBoardStatus`، `counts.byCleaningStatus`.
  - `GET /units` قائمة مرقّمة + بحث وفلاتر؛ `GET/POST/PATCH/DELETE /units` CRUD مع تحقق من تطابق الطابق/المبنى/الفرع، ومنع تكرار الرمز (`409 CONFLICT`)، وحماية الحذف عند وجود إقامة داخلية أو حجز مستقبلي.
  - `POST /units/bulk` إنشاء جماعي (نطاق رموز أو قائمة رموز، كشف المكرر في `details.duplicates`)، `POST /units/bulk-status` تغيير جماعي يعيد نتيجة لكل وحدة (`applied/skipped` + رمز السبب) ويتخطى غير المسموح.
  - `PATCH /units/:id/status` يطبّق آلة الحالة داخل معاملة، يحدّث `out_of_order_reason`/`needs_maintenance`/`out_of_order_until`، يزامن حالة التنظيف (`vacant_dirty`→`dirty`، `vacant_clean`→`clean`)، ويسجّل في `unit_status_history` + `audit_logs` (`unit_status.change`).
  - `PATCH /units/:id/cleaning` تحديث مستقل لحالة التنظيف مع تدقيق؛ `GET /units/:id/history` سجل التغييرات مرقّماً مع اسم المنفّذ.
  - الصلاحيات: `units.view`، `units.create`، `units.update`، `units.delete`، `units.bulk`، `units.status.update`، `unit_status.change`، `unit_status.history.view`.
- **أنواع الوحدات** (`unit-types.service.ts` + `unit-types.controller.ts`): قائمة مع المرافق المتاحة وأعداد الوحدات لكل نوع، تفاصيل مع المرافق وخطط الأسعار، CRUD، تفعيل/تعطيل، منع حذف نوع مستخدم (`409 CONFLICT`)، تحقق السعة (`base_guests ≤ max_guests`) وتطابق المرافق مع الفرع.
- **المباني والطوابق** (`buildings.service.ts` + `buildings.controller.ts`): `GET/POST/PATCH/DELETE /buildings` مع `floors_count` وفحوصات الحذف، و`GET/POST/PATCH/DELETE /floors` مع فلترة `buildingId` ومنع التكرار (`409`). القراءة بصلاحية `units.view` والكتابة بـ `buildings.manage`.
- **`unit-types.controller` / `buildings.controller`** مسجّلان في `AppModule` مع `UnitsController` و`PricingController`.

### 3) خادم NestJS — وحدة Pricing (`apps/api/src/modules/pricing`)
- **محرّك التسعير النقي** (`pricing.engine.ts`):
  - حساب الليالي بتواريخ `YYYY-MM-DD`، سعر كل ليلة حسب الخطة اليومية/الأسبوعية/الشهرية/السنوية/نهاية الأسبوع (`weekend_days`).
  - المواسم بنسبة أو مبلغ ثابت (+ تعديل نهاية الأسبوع) حسب الأولوية والارتباط بنوع الوحدة، والعروض بنسبة/مبلغ مع `min_nights` و`max_discount` ونافذة الصلاحية و`promoCode` اختياري (كود غير مطابق → خصم 0 + تحذير).
  - الشركات وعقودها (خصم/أسعار خاصة) عند تمرير `companyId`، الضريبة 15% مع `prices_include_vat` والرسوم الإضافية (`extra_fee_type`) والتقريب حسب `rounding_mode`.
  - تفصيل ليلي `nightsBreakdown`، `roomSubtotal`، `seasonAdjustmentTotal`، `promotionDiscount`، `subtotalBeforeTax`، `extraFee`، `taxableBase`، `vatAmount`، `grandTotal`، `averagePerNight`، `warnings`.
- **الحاسبة والخدمة** (`pricing.service.ts` + `pricing.controller.ts`):
  - `POST /pricing/quote` بصلاحية `rates.view`.
  - CRUD كامل لـ `/pricing/rate-plans`، `/pricing/seasons`، `/pricing/promotions`، `/pricing/tax-profiles` (قراءة/كتابة بصلاحيات `rates.*`، `promotions.*`، `tax_profiles.*`).
  - تحققات: ترتيب تواريخ الصلاحية/الموسم/العرض، نسبة الخصم ≤ 100، الرقم الضريبي 15 رقماً، منع تكرار رموز خطط الأسعار والعروض.
  - تسجيل التدقيق لكل عملية كتابة داخل نفس المعاملة.

### 4) الاختبارات
- **قاعدة البيانات (`packages/db/tests/phase3.test.ts`):** 7 اختبارات جديدة — أعمدة وقيود `rate_plans`/`seasons`/`tax_profiles`، مرافق أنواع الوحدات مع RLS وقيد التكرار، حالة التنظيف/العلامات وإعادة بناء `v_unit_board`، الصلاحيات بعد 0014/0015، و`unit_status_history` ضمن RLS الفرع. الإجمالي مع الاختبارات السابقة **51 ناجح / 0 فاشل**.
- **API (`apps/api/scripts/run-flow.mjs` + `tests/unit/units.test.ts` + `tests/phase3-flows.test.ts`):**
  - فحوص وحدات لمحرّك التسعير وآلة الحالة (أسعار، مواسم، عروض، سقف الخصم، شهري، ضريبة شاملة، انتقالات).
  - 9 اختبارات تكامل جديدة: لوحة الوحدات و60 وحدة والعدّادات والفلاتر؛ عزل الفروع وRBAC؛ CRUD الوحدات؛ آلة الحالة والسبب الإلزامي ومنع اليدوي وسجل التغيير والتنظيف والتدقيق؛ الإنشاء والتغيير الجماعي؛ أنواع الوحدات والمرافق؛ المباني والطوابق؛ حاسبة السعر (ليلي/عرض/موسم/شهري/تحقق)؛ CRUD خطط الأسعار والمواسم والعروض والملفات الضريبية (بما فيها الرسوم الإضافية في الحاسبة). الإجمالي **30 ناجح / 0 فاشل**.
  - `npm run test:unit -w @malaz/api` → 9 اختبارات وحدة ناجحة (Pricing engine + Unit state machine).
- **إصلاحات مسجّلة:** توحيد أخطاء DTO ValidationPipe إلى `422 VALIDATION_ERROR` عبر `exceptionFactory`، دمج قيم PATCH بشكل صحيح في تحقق خدمات التسعير، تحويل `PricingInputError` لصيغة TS قابلة للتشغيل المباشر (بلا parameter properties)، إضافة منح الصلاحيات في 0014/0015.

### 5) التوثيق
- تحديث `README.md` (حالة المرحلة 3، نقاط النهاية، أعداد الاختبارات، روابط التوثيق).
- تحديث `apps/api/README.md` (بنية الوحدات الجديدة، النقاط، الاختبارات).
- تحديث Swagger إلى `0.3.0` بعنوان المرحلة 3.

## كيف تشغّل
```bash
npm install
npm run db:bootstrap        # 51 اختبار قاعدة + 30 اختبار API
npm run test:unit -w @malaz/api   # 9 اختبارات وحدة إضافية
npm run api:dev             # http://localhost:4000/api/v1 — Docs: /api/v1/docs
```

## ملاحظات صريحة (حدود وقيود)
- **واجهة Next.js (`apps/web`):** لم تُبنَ شاشاتها بعد؛ لم تُثبَّت حزم Next/React/Tailwind (تُهيَّأ في الخطوة التالية). جميع واجهات المرحلة 3 جاهزة عبر REST + Swagger لتستهلكها الواجهة.
- **الإشغال (`occupied`) والتسكين:** انتقالات `occupied` و`awaiting_checkin` تُدار عبر الحجوزات في المرحلة 4، وآلة الحالة هنا تمنع تغييرها يدوياً كما هو مطلوب.
- **vitest:** في هذه البيئة فشل تحميل esbuild (EPERM) فيُستخدم `run-flow.mjs` (تطبيق حقيقي فوق `dist`) و`minitest`؛ الملفات `tests/phase3-flows.test.ts` و`tests/unit/units.test.ts` جاهزة لـ vitest في بيئات CI العادية.
- **الأسعار المطابقة للعقد/الشركة:** يدعم المحرّك خصم العقد والأسعار الخاصة عند تمرير `companyId`؛ إدارة عقود الشركات الكاملة (CRUD) ضمن المرحلة 4 (العملاء والشركات).
- **الصور:** حقل `images` روابط JSONB؛ رفع الملفات إلى S3/MinIO ضمن مرحلة التكاملات.

## المتبقّي (حسب الترقيم المعتمد)
- **المرحلة 4:** العملاء والشركات + الحجوزات + التسكين + منع التعارض + Timeline (مع ربط `occupied`/`awaiting_checkin` بحالة الوحدة).
- **المرحلة 5:** المالية (سندات، فواتير، صندوق، ورديات، تأمينات) + ZATCA.
- **المرحلة 6:** خدمة الغرف والصيانة.
- **المرحلة 7:** لوحة المعلومات والتقارير + Report Builder + تصدير/جدولة.
- **المرحلة 8:** التكاملات + Public API + Webhooks + API keys + Rate limit.
- **المرحلة 9:** اختبارات شاملة + أمان + Docker/CI + توثيق.

**توقفنا هنا وفق قاعدة العمل «توقف بعد كل مرحلة» — بانتظار مراجعة المالك للانتقال إلى المرحلة 4.**
