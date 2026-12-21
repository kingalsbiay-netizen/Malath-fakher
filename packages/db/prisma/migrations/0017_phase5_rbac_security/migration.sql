-- 0017_phase5_rbac_security: IP allowlist + إعداد وردية مفتوحة + أدوار جديدة (مُعرّفة في Seed)
ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_ips inet[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN users.allowed_ips IS 'قائمة IP مسموحة (اختيارية) — إن لم تكن فارغة يُرفض الدخول من عناوين أخرى';
