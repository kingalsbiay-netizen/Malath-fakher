# ADR-0010: نطاق الفروع في RBAC وسياق المعاملة النظامي (Phase 2)

- **الحالة:** مقبول — 2026-12-18
- **السياق:** المرحلة 2 (المصادقة، الفروع، المستخدمون، الأدوار، التدقيق) — واجهة REST على NestJS + PostgreSQL RLS.

## القرار

### 1. سياسة RLS لجدول `user_branch_roles`
- عندما يكون RLS لجدول **إلزامي الفرع** (`app_has_branch(branch_id)` على USING وWITH CHECK معاً)،
  فإن قراءة الإسنادات لبناء سياق المصادقة تصبح مستحيلة (الدجاجة والبيضة: لا نعرف الفروع المسموحة
  إلا من الإسنادات نفسها).
- **القرار:** `user_branch_roles` يُحمى بمستوى المستأجر فقط (`tenant_id = app_current_tenant()`)
  على غرار `users`/`roles`، والوصول له مقيّد بالصلاحيات (PermissionsGuard) لا بالفرع.
- أثره: أي مستخدم مصادق يستطيع — نظريًا — قراءة إسنادات مستأجره؛ لكن الكود لا يوصّلها إلا عبر
  `AuthGuard` (إسنادات المستخدم نفسه) و`UsersService` المحمي بـ `users.view`/`users.manage`.
- الجداول التشغيلية (وحدات، حجوزات، فواتير، …) تبقى على سياستها الإلزامية `app_has_branch(branch_id)`.

### 2. سياق المعاملة النظامي `withSystemTx(tenantId)`
- يستعمل حصراً في ما قبل المصادقة (بناء AuthContext، قراءة/تحديث الجلسات، تسجيل الدخول/التدقيق).
- يُضبط `app.bypass_branch = on` مع `tenant_id` وحده، لأنه في هذه المرحلة لا نعرف الفروع بعد.
- الأمان المتبقي:
  1. `tenant_id = app_current_tenant()` يبقى إلزامياً في كل الجداول (عزل مستأجرين كامل).
  2. كل استعلامات `withSystemTx` مقيدة صراحةً بـ `user_id`/`session_id` من الرمز الموقّع (JWT) أو من المدخل المنطّق.
  3. لا تستخدمه أي وحدة أعمال، ولا يُصدَّر خارج `core`.
- قبول الاختبار: `tests/rls.test.ts` يستمر في التحقق أن الجداول كلها مفعّلة RLS وأن base_users_التطبيق لا يملك BYPASSRLS.

### 3. دور المدير العام `general_manager` يسري على كل الفروع
- `roles.all_branches` منطقي: `owner` و`general_manager` يُعاملان كـ all-branches حتى لو أُسند
  المستخدم إلى فرع واحد (الشاشات تعرض شريط الفروع كاملاً، و`X-Branch-Id` مسموح لأي فرع).
- يُطبَّق في ثلاثة أماكن (مع اختبارات): `AuthGuard.buildAuth`، `AuthService.buildTokenResponseInTx`، و`seed.ts` (بيانات تجريبية: `all_branches = true`).
- أدوار أخرى: `all_branches` يُقرأ كما هو من جدول `user_branch_roles` (يُدار من شاشة المستخدمين).

### 4. رموز الأخطاء وHTTP
- `VALIDATION_ERROR`/`PASSWORD_POLICY` = **422**، `SYSTEM_ROLE`/`USER_IS_SELF` = **400**،
  `ROLE_IN_USE`/`LAST_OWNER`/`DUPLICATE_*` = **409**، `ACCOUNT_LOCKED` = **423**.

### 5. 2FA
- TOTP RFC 6238 مُنفّذ داخلياً (node crypto، بلا اعتماديات)؛ سر TOTP مشفّر AES-256-GCM؛
  جلسة `stage=2fa_pending` لا تفتح إلا مسارات 2FA؛ 10 رموز استرجاع تُستهلك مرة واحدة.

## التبعات
- أي وحدة جديدة تنفّذ عمليات فرع يجب أن تستدعي `withTenantTx(ctxFromAuth(auth))` لا `withSystemTx`.
- عند إضافة نظام "فرع نشط" للواجهة: يُرسَل `X-Branch-Id` في كل طلب.
