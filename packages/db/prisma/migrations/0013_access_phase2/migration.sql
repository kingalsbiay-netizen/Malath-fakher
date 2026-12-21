-- 0013_access_phase2: هيكل الجلسات لدورة المصادقة الكاملة (مع/بدون 2FA)
-- stage: 2fa_pending (بعد كلمة المرور الصحيحة، ينتظر OTP) → active (بعد التحقق الكامل)
-- revoked_by: من قام بإبطال الجلسة (المستخدم نفسه / أدمن / إعادة استخدام الرمز)

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT '2fa_pending'
    CHECK (stage IN ('2fa_pending', 'active')),
  ADD COLUMN IF NOT EXISTS revoked_by uuid;

-- revoked_reason (موجود من 0002 كـ text بلا قيد) — نضيف قيد القيم المعتمدة (مُدرج لاعتبارات الاستعلام والتقارير)
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_revoked_reason_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_revoked_reason_check
  CHECK (revoked_reason IS NULL OR revoked_reason IN (
    'logout', 'password_changed', 'user_revoked', 'user_revoked_all', 'admin_revoked',
    'rotated', 'refresh_reuse', 'expired', 'account_locked'
  ));

CREATE INDEX IF NOT EXISTS ix_sessions_user_active ON sessions (user_id) WHERE revoked_at IS NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions (expires_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_users_locked ON users (tenant_id) WHERE locked_until IS NOT NULL AND deleted_at IS NULL;
