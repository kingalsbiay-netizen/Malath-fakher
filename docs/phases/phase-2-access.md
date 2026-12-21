# المرحلة 2 — المصادقة، المستأجرون والفروع، المستخدمون، الأدوار والصلاحيات، سجل التدقيق

- **الحالة:** ✅ منجزة — 2026-12-18
- **الأمر الشامل:** `npm run db:bootstrap` → 44 اختبار قاعدة بيانات + 21 اختبار API (وحدة + تكامل HTTP فوق قاعدة الاختبارات).
- **بيئات الإخراج:** قاعدة البيانات + خادم NestJS (`apps/api`)؛ واجهة Next.js تُهيَّأ اعتباراً من المرحلة 3.

## ما تم إنجازه

### 1) قاعدة البيانات (ترحيل `0013_access_phase2` ضمن أول ترحيلات المرحلة 2)
- `sessions`: أعمدة `stage` (`2fa_pending`/`active`) + `revoked_by` + قيد `revoked_reason` (قيم معتمدة: logout، password_changed، user_revoked، user_revoked_all، admin_revoked، rotated، refresh_reuse، expired، account_locked) + فهارس (`ix_sessions_user_active`، `ix_sessions_expires`، `ix_users_locked`).
- تصحيح سياسة RLS لـ `user_branch_roles` لتصبح مستوى المستأجر فقط (سببها ونتيجتها في ADR-0010)؛ بقية الجداول على سياساتها.
- `down.sql` لكل ترحيل ينجح والعودة للترحيلات كلها مُتحقَّق منها (`verify-down.mjs`).

### 2) خادم NestJS — الأساس (`apps/api/src/core`)
- `env.ts` (تحميل `.env` من جذر المستودع)، `db.ts` (`Pool` بـ `app_rw` + `withTenantTx` بسياق RLS + `withSystemTx` لبناء السياق)، `db-migrator.ts` (قراءة id/slug فقط قبل الدخول).
- `crypto.ts`: AES-256-GCM (`ENC_KEY`)، Blind Index HMAC-SHA256، تجزئة كلمة المرور Argon2id إن توفرت الحزمة وإلا `scrypt` (N=32768) — و`verifyPassword` يدعم الصيغتين (بيانات الـ Seed كانت scrypt).
- `jwt.ts` (HS256، Access 15 د)، `refresh-token.ts` (عشوائي 256-بت + SHA-256 + family_id)، `totp.ts` (RFC 6238 بلا اعتماديات + otpauth + 10 رموز استرجاع + تشفير السر)، `password-policy.ts`، `audit.ts` (writeAudit + تنقيح القيم السرية قبل التخزين)، `guards.ts` (`AuthGuard` مع `@Public` و`@AllowPending2fa` و`X-Branch-Id` والتحقق من العضوية → `BRANCH_FORBIDDEN`؛ `PermissionsGuard` مع `@RequirePermissions`)، `errors.ts` (رموز موحّدة وفق HTTP)، `http-exception.filter.ts` (شكل الخطأ الموحّد + requestId)، `main.ts` (ValidationPipe + الفلتر + request-id + Swagger على `/api/v1/docs`)، `app.module.ts` (تجميع الوحدات)، `health.controller.ts` (`GET /health` عام).

### 3) وحدة Access (`apps/api/src/modules/access`)
- **Auth**: `POST /auth/login` (تحقق من كلمة المرور، قفل بعد 5 محاولات/15 دقيقة، إن كانت 2FA مفعلة → جلسة `2fa_pending` + `tempToken` وإلا جلسة نشطة + رموز)، `POST /auth/2fa/verify` (TOTP أو رمز استرجاع يُستهلك مرة واحدة)، `setup/enable/disable`، `POST /auth/refresh` (تدوير Refresh Token + كشف إعادة الاستخدام → إبطال العائلة + تدقيق)، `POST /auth/logout`، `POST /auth/change-password` (سياسة + منع إعادة الاستخدام + إبطال الجلسات الأخرى)، `GET /auth/me`، `GET /auth/sessions`، `sessions/:id/revoke`، `sessions/revoke-all`.
- **Users**: قائمة/بحث/تصفية بترقيم صفحات + تفاصيل؛ إنشاء (بكلمة مرور أو كلمة مؤقتة `temporaryPassword` + `must_change_password`)؛ تعديل؛ حالة (active/inactive/suspended/locked مع إبطال الجلسات + منع تغيير حالتك + حماية آخر مالك)؛ فتح القفل؛ إعادة تعيين كلمة المرور؛ إسناد الأدوار للفروع (`user_branch_roles`): إضافة/إزالة/استبدال كامل معاملاتي.
- **Roles**: CRUD للأدوار المخصصة + مصفوفة الصلاحيات (+ فهرس `/roles/permissions`) + حدود الخصم لكل دور؛ أدوار النظام لا تُحذف (`SYSTEM_ROLE`)؛ الدور المستخدم لا يُحذف (`ROLE_IN_USE`)؛ دور المالك يبقى بكل الصلاحيات.
- **Branches**: CRUD بحقول الضريبة والترخيص والأوقات والعملة والإعدادات (JSONB) + رمز فريد + فرع افتراضي واحد + فحوصات الحذف (لا يُحذف الفرع الافتراضي أو الذي فيه وحدات/حجوزات) + أعداد الوحدات/المستخدمين لكل فرع.
- **RBAC/ABAC:** الصلاحيات = اتحاد صلاحيات أدوار المستخدم (43 صلاحية تجريبية)؛ حدود الخصم (نسبة/مبلغ) تُعاد في استجابة الدخول للاستخدام لاحقاً في المالية؛ `general_manager`/`owner` يسريان على كل الفروع.

### 4) وحدة Audit (`apps/api/src/modules/audit`)
- قراءة/تصفية/بحث/ترقيم لسجل التدقيق (`GET /audit-logs`)، إحصاءات (`/stats`)، تصدير CSV محصّن ضد CSV Injection (`/export`).
- التسجيل تلقائي داخل معاملات عمليات الكتابة (المستخدم، الوقت، الفرع، الكيان، القيم قبل/بعد بعد التنقيح، IP، UA، requestId).
- الإضافية فقط مفروضة على مستوى قاعدة البيانات (SELECT+INSERT فقط لعنصر `app_rw`) وعلى مستوى الاختبارات.

### 5) الاختبارات (21 جرْب API + 44 قاعدة)
- الوحدات: crypto (hash/verify/AES/blind index)، TOTP (RFC + رموز الاسترجاع + التشفير)، JWT (توقيع/تحقق/تلاعب)، سياسة كلمات المرور، تنقيح التدقيق.
- التكامل عبر HTTP كامل فوق قاعدة الاختبارات: health، 401 بلا رمز، دخول المالك (رموز + فروع + ≥40 صلاحية)، كلمة مرور خاطئة وعدّاد المحاولات، القفل الفعلي ثم فتحه من الإدارة، تدوير Refresh + إعادة الاستخدام وإبطال العائلة، الخروج، RBAC (رفض manager للإنشاء، سماح GM)، رفض receptionist لسجل التدقيق، X-Branch-Id (مسموح RUH/مرفوض JED)، إنشاء مستخدم بأدوار ودخول التابع، كلمة مؤقتة + تغيير كلمة المرور وفرض السياسة، أدوار متعددة لفرعين (اتحاد الصلاحيات) واستبدال الإسناد، 2FA كامل (setup/enable/challenge/verify/رمز استرجاع أحادي الاستخدام)، CRUD أدوار مخصصة/نظامي/مستخدم، CRUD فروع + قيود الرمز/الضريبة/الافتراضي، تدقيق مُكتب/مقروء/تصدير CSV، حماية آخر مالك ومنع تغيير حالتك، إبطال جلسات المستخدم عند التعطيل، عزل المستأجر عبر RLS، وسلسلة كاملة تجمع الأحداث كلها في التدقيق.
- استمرار 44 اختبار قاعدة (RLS، القيود، التزامن، الفواتير، Views) بلا تراجع.

### 6) التوثيق
- `docs/adr/0010-rbac-branch-scope-and-system-context.md` (سياق RLS و withSystemTx و general_manager و رموز الأخطاء).
- تحديث `README.md` (الترقيم 1–9 الجديد، أوامر API، نقاط النهاية، بيانات الدخول) و`apps/api/README.md` (التشغيل، البنية، القرارات، النقاط).

## كيف تشغّل
```bash
npm install
npm run db:bootstrap        # يشغّل: migrate → seed → اختبارات قاعدة (44) → اختبارات API (21)
npm run api:test            # اختبارات API وحدها (على قاعدة الاختبارات)
npm run api:dev             # تشغيل الخادم على http://localhost:4000/api/v1 (Docs: /api/v1/docs)
```
> إن كنت على بيئة بلا Docker: `db:bootstrap` يبدأ PostgreSQL المضمّن ويعيد إيقافه تلقائياً. للتشغيل اليدوي: `npm run db:embedded:start` في نافذة ثم `DB_MODE=embedded npm run db:migrate && DB_MODE=embedded npm run db:seed && npm run api:dev`.

## ملاحظات صريحة (حدود وقيود)
- **Argon2:** الحزمة الأصلية `argon2` لم تُبنَ بسبب تعطيل سكربتات التثبيت في بيئة التطوير (`--ignore-scripts`)؛ التطبيق يستخدم Argon2id عند توفرها تلقائياً وإلا scrypt (N=32768, r=8, p=1) — وكلاهما مقبول أمنياً. `verifyPassword` يقرأ `$argon2...` و`scrypt$...`.
- **vitest:** في البيئة الحالية فشل تحميل esbuild (EPERM) فتُستخدم `scripts/run-flow.mjs` (تطبيق حقيقي فوق `dist` + فحوص وحدات JS) — نفس عدد الجرْب (21)؛ في بيئات CI العادية يعمل vitest على `tests/access-flows.test.ts` (الملف موجود ومحدّث).
- **النواقص المقصودة في المرحلة 2 (تُستكمل في مراحل لاحقة):** قائمة IP المسموحة لكل مستخدم/فرع (تظهر عند الحاجة التشغيلية — الحقل `IP_NOT_ALLOWED` جاهز)، الجلسات في Redis (تهيئة later)، Rate limiting عام، 2FA إلزامي لبعض الأدوار، إشعارات أمنية (بريد)، تسجيل الدخول بـ SSO.
- **الواجهة (Next.js) لم تبدأ بعد** — شاشات الدخول/الفروع/المستخدمين/الأدوار/التدقيق تُبنى ضمن المراحل التالية.

## المتبقّي (حسب الترقيم المعتمد)
- **المرحلة 3:** الوحدات وأنواعها والأسعار + لوحة حالة الوحدات (مع شاشة الويب الأولى).
- **المرحلة 4:** العملاء والشركات + الحجوزات + التسكين + Timeline + منع التعارض (RLS/exclusion).
- **المرحلة 5:** المالية (سندات، فواتير، صندوق، ورديات، تأمينات) + ZATCA.
- **المرحلة 6:** خدمة الغرف والصيانة.
- **المرحلة 7:** لوحة المعلومات والتقارير + Report Builder + تصدير/جدولة.
- **المرحلة 8:** التكاملات (Odoo/رسائل/دفع/حكومي/Channel Manager) + Public API + Webhooks + API keys + Rate limit.
- **المرحلة 9:** اختبارات شاملة + أمان + Docker/CI + بيانات تجريبية + توثيق.

**توقفنا هنا وفق قاعدة العمل «توقف بعد كل مرحلة» — بانتظار إشارتك للبدء بالمرحلة 3.**
