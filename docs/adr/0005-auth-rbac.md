# ADR-0005: مصادقة JWT (Access/Refresh) + 2FA + إدارة جلسات + RBAC

- **الحالة:** معتمد (محدَّث وفق حزمة المالك)
- **التاريخ:** المرحلة 1 — مراجعة بناءً على قرار المالك

## القرار
- **الرموز:**
  - **Access Token:** JWT موقّع (RS256 أو HS256 بمفتاح مُدار)، عمر قصير (15 دقيقة)، يحمل: `sub` (user_id), `tid` (tenant_id), `bid` (branch_ids أو `all`), `roles`, `jti`, `sid` (session_id).
  - **Refresh Token:** رمز عشوائي 256-bit (وليس JWT) يُخزَّن كـ SHA-256 في `sessions.refresh_token_hash`، عمر 30 يوماً، **يدور عند كل استخدام** (Rotation) مع كشف إعادة الاستخدام (Reuse Detection → إبطال العائلة).
  - التخزين في كوكي `HttpOnly; Secure; SameSite` (مع CSRF Token للطلبات المُغيّرة) أو ترويسة Authorization للتطبيقات الخارجية (API Keys).
- **الجلسات:** جدول `sessions` (الجهاز، IP، User-Agent، آخر نشاط، تاريخ الانتهاء، حالة الإبطال) — يمكن للمستخدم عرض جلساته وإنهاء أي منها، وللمدير إنهاء جلسات مستخدم.
- **2FA:** TOTP (RFC 6238) عبر تطبيقات المصادقة + رموز احتياطية مُجزَّأة (Hasher)، إلزامي للأدوار الإدارية (owner / general_manager / accountant) وقابل للفرض على مستوى المستأجر في `settings`.
- **كلمات المرور:** `scrypt` المدمج في Node.js (N=2^15, r=8, p=1, مفتاح 64 بايت) — تجنّب اعتماديات أصلية؛ سياسة قوة + منع إعادة الاستخدام + تغيير إلزامي عند أول دخول.
- **تحديد المحاولات:** Rate Limiting على الدخول/OTP عبر Redis (BullMQ/Throttler).
- **RBAC:** صلاحيات `resource.action`؛ أدوار نظامية افتراضية (owner, general_manager, branch_manager, receptionist, cashier, accountant, housekeeping, maintenance, auditor) + أدوار مخصّصة؛ إسناد (فرع + دور) عبر `user_branch_roles` مع «كل الفروع»؛ حد خصم لكل دور (`max_discount_percent`, `max_discount_amount`).
- **التفويض:** Guard في NestJS (JWT + Permissions + BranchScope) + RLS كخط دفاع ثانٍ.
- **API Keys:** للاستهلاك الخارجي (تكاملات) — تُخزَّن مُجزَّأة مع نطاقات وصلاحيات.

## التبعات
- (+) قابلية التوسع الأفقي (JWT بلا حالة للتحقق + Redis لقائمة الإبطال عند الحاجة) ودعم الجوال/باب النزلاء.
- (−) الحاجة لتدوير مفاتيح التوقيع وخطة إبطال فوري (قائمة `jti` المبطلة في Redis + إصدار الجلسة).
