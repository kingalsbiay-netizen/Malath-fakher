-- 0015_phase3_grants: منح صلاحيات الجدول والـ View المُنشأين في 0014 لأدوار التطبيق
-- (0014 أُعيد إنشاء v_unit_board بعد ترحيل الصلاحيات 0012، وأنشأ جدول unit_type_amenities بعد 0011)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE unit_type_amenities TO app_rw;
GRANT SELECT ON TABLE unit_type_amenities TO app_ro;
GRANT SELECT ON v_unit_board TO app_rw, app_ro;
