-- 0020_phase5_self_checkin: طلب تسجيل دخول/خروج ذاتي من بوابة النزيل (يؤكده الاستقبال)
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS self_checkin_requested_at timestamptz;
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS self_checkout_requested_at timestamptz;
COMMENT ON COLUMN reservations.self_checkin_requested_at IS 'وقت طلب النزيل تسجيل الدخول ذاتياً عبر البوابة — يحتاج تأكيد الاستقبال';
COMMENT ON COLUMN reservations.self_checkout_requested_at IS 'وقت طلب النزيل تسجيل الخروج ذاتياً عبر البوابة — يحتاج تأكيد الاستقبال';
