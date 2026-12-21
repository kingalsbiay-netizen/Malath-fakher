# @malaz/api — خادم ملاذ فاخر (المرحلة 3)

NestJS Modular Monolith + REST موثّق بـ OpenAPI (Swagger على `/api/v1/docs`).

## التشغيل
```bash
npm install                # من جذر المستودع (workspaces)
npm run db:bootstrap       # ينشئ القاعدة + البيانات التجريبية + 51 اختبار قاعدة + 30 اختبار API
```
بيئة تطوير محلية (بدون Docker):
```bash
npm run db:embedded:start -w @malaz/db    # PostgreSQL المضمّن على 54329 (نافذة مستقلة)
DB_MODE=embedded npm run db:migrate
DB_MODE=embedded npm run db:seed
DB_MODE=embedded npm run api:dev          # http://localhost:4000/api/v1
```
مع Docker: `docker compose up -d` ثم `npm run db:migrate && npm run db:seed && npm run api:dev`.

## الاختبارات
```bash
npm run api:test    # يعيد بناء dist ثم يشغّل التطبيق على قاعدة الاختبارات (TEST_APP_DATABASE_URL)
```
- في البيئات العادية يستخدم `vitest` (`tests/access-flows.test.ts` + `tests/phase3-flows.test.ts`)؛ و`npm run test:unit -w @malaz/api` يشغّل `tests/unit/units.test.ts` (9 اختبارات Pricing engine + Unit state machine).
- في البيئات التي تحجب `child_process` (EPERM/esbuild) يتحول تلقائياً إلى `scripts/run-flow.mjs` (تدفق HTTP كامل فوق `dist` المترجم + فحوص وحدات للـ crypto/jwt/totp/audit/pricing/state-machine) — نفس التغطية (30 جرْباً).
- `db:bootstrap` يشغّل المجموعتين (51 + 30).

## بنية الكود
```
src/
  core/                 env, db (Pool app_rw + withTenantTx/withSystemTx), db-migrator (فقط بحث المستأجر قبل الدخول),
                        crypto (AES-GCM/Blind Index/Argon2→scrypt), jwt (HS256), refresh-token, totp (RFC 6238),
                        password-policy, audit (redact + writeAudit), guards (AuthGuard/PermissionsGuard/X-Branch-Id), errors, http-exception.filter
  modules/access/       auth.service/controller (login/refresh/logout/2FA/change-password/me/sessions)
                        users.service/controller (CRUD + status/unlock/reset-password + role assignments)
                        roles.service/controller (CRUD + permission matrix + limits)
                        branches.service/controller (CRUD + VAT/branch settings)
  modules/audit/        audit.service/controller (list/filter/export CSV/stats)
  modules/property/     units.service/controller (board/list/CRUD/bulk/status/cleaning/history)
                        unit-types.service/controller (CRUD + amenities N×N + capacity validation)
                        buildings.service/controller (buildings + floors CRUD)
                        unit-state.machine (transition rules + cleaning state machine)
  modules/pricing/      pricing.engine (pure calculator), pricing.service/controller (quote + rate plans/seasons/promotions/tax profiles)
  modules/platform/     health.controller
  app.module.ts         تجميع الوحدات (Modular Monolith)
  main.ts               bootstrap + ValidationPipe + Filter + request-id + Swagger
tests/                  setup.ts (توجيه قاعدة الاختبار) + access-flows.test.ts + phase3-flows.test.ts + unit/units.test.ts
scripts/                test-runner.mjs (vitest → run-flow) + run-flow.mjs
```

## قرارات مهمة (انظر docs/adr)
- **ADR-0004** المصادقة: Argon2id (أو scrypt إن لم تتوفر الحزمة الأصلية)؛ JWT Access HS256 (15د)؛ Refresh دوّار مخزّن SHA-256 مع family_id وكشف إعادة الاستخدام (إبطال العائلة)؛ TOTP داخلي مشفّر AES-256-GCM + 10 رموز استرجاع؛ قفل بعد 5 محاولات/15 د؛ سياسة كلمة مرور؛ جلسات stage=2fa_pending/active.
- **ADR-0010** نطاق الفروع: `user_branch_roles` بمستوى مستأجر (RLS tenant-only)؛ `withSystemTx` لبناء السياق فقط؛ `general_manager`/`owner` يسريان على كل الفروع (all_branches منطقياً)؛ رموز أخطاء 422/400/409/423.
- RLS: كل استعلامات الأعمال عبر `withTenantTx(ctxFromAuth(auth))`؛ لا `BYPASSRLS` لمستخدم التطبيق.
- الأخطاء: `{ error: { code, message, details?, requestId } }` — الجدول في `src/core/errors.ts`؛ أخطاء DTO تُرجع `422 VALIDATION_ERROR` عبر `ValidationPipe.exceptionFactory`.
- **آلة حالة الوحدة (المرحلة 3):** لا انتقال يدوي إلى/من `occupied` (`403 MANUAL_FORBIDDEN`)، و`out_of_order`/`maintenance` يتطلبان سبباً ≥ 3 أحرف (`422 REASON_REQUIRED`)، وغير المسموح `422 INVALID_TRANSITION`؛ لوحة الحالة من `v_unit_board` مع حالة تنظيف مستقلة.
- جميع عمليات الكتابة الحسّاسة تُسجَّل في `audit_logs` داخل نفس المعاملة (القيم قبل/بعد + IP + UA + requestId، مع تنقيح الحقول السرّية).

## نقاط النهاية
- Auth: `POST /auth/login` • `POST /auth/refresh` • `POST /auth/logout` • `POST /auth/2fa/{verify,setup,enable,disable}` • `POST /auth/change-password` • `GET /auth/me` • `GET /auth/sessions` • `POST /auth/sessions/:id/revoke` • `POST /auth/sessions/revoke-all`
- Users: `GET /users` • `GET /users/:id` • `POST /users` • `PATCH /users/:id` • `PATCH /users/:id/status` • `POST /users/:id/{unlock,reset-password}` • `POST /users/:id/roles` • `POST /users/:id/roles/replace` • `POST /users/:id/roles/:assignmentId/remove`
- Roles: `GET /roles` • `GET /roles/permissions` • `GET /roles/:id` • `POST /roles` • `PATCH /roles/:id` • `DELETE /roles/:id`
- Branches: `GET /branches` • `GET /branches/:id` • `POST /branches` • `PATCH /branches/:id` • `DELETE /branches/:id`
- Audit: `GET /audit-logs` • `GET /audit-logs/stats` • `GET /audit-logs/export` (CSV) • `GET /audit-logs/:id`
- Units: `GET /units/board` • `GET/POST /units` • `GET/PATCH/DELETE /units/:id` • `POST /units/bulk` • `POST /units/bulk-status` • `PATCH /units/:id/status` • `PATCH /units/:id/cleaning` • `GET /units/:id/history`
- Unit types: `GET/POST /unit-types` • `GET/PATCH/DELETE /unit-types/:id` • `PATCH /unit-types/:id/status`
- Buildings & floors: `GET/POST /buildings` • `GET/PATCH/DELETE /buildings/:id` • `GET/POST /floors` • `PATCH/DELETE /floors/:id`
- Pricing: `POST /pricing/quote` • `GET/POST/PATCH/DELETE /pricing/rate-plans` • `GET/POST/PATCH/DELETE /pricing/seasons` • `GET/POST/PATCH/DELETE /pricing/promotions` • `GET/POST/PATCH /pricing/tax-profiles`
- Health: `GET /health` (عام)

## ملاحظات تشغيل
- هيدر `X-Branch-Id` اختياري لكل طلب: يقيّد السياق على فرع واحد؛ إن لم يكن ضمن فروع المستخدم → `403 BRANCH_FORBIDDEN`.
- كلمات مرور Seed بصيغة `scrypt$...` — تم قبولها في `verifyPassword`؛ التجزئات الجديدة Argon2id عند توفر الحزمة وإلا scrypt.
- المشروع يمرّر `DB_MODE=embedded` تلقائياً في السكربتات (عبر `packages/db/scripts/env.mjs`).
