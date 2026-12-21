-- ============================================================
-- 0022: صلاحيتا تعديل واسترداد السندات (finance.vouchers.update / finance.vouchers.refund)
-- التبرير:
--   * شاشة «المالية والمدفوعات» في الحجز تعرض السندات وتحتاج إجراءات: تعديل بيانات السند
--     (المستلم منه/الغرض/المرجع/الملاحظات) وإنشاء سند استرداد — مع التحكم بها بحسب صلاحية المستخدم.
--   * لم تكن هناك صلاحيتان مخصصتان: التعديل والاسترداد عمليتان حسّاستان (تعديل بيانات مستند مالي، وصرف نقدي)
--     ولا يصح ربطهما بصلاحية الإلغاء أو الإنشاء.
--   * الإضافة بيانات فقط (صفوف في permissions + إسنادها لأدوار النظام الحالية) — لا تغيير على الجداول أو الأعمدة.
--   * Rollback: down.sql يحذف الإسنادات والصلاحيتين (fail آمن إن كانتا مستخدمتين في أدوار مخصصة — يُرفض الحذف بالاعتماديات).
-- ============================================================

INSERT INTO permissions (id, code, name_ar, name_en, module, resource, action)
VALUES
  (uuid_generate_v7(), 'finance.vouchers.update', 'تعديل السندات', 'Update vouchers', 'finance', 'finance', 'vouchers.update'),
  (uuid_generate_v7(), 'finance.vouchers.refund', 'استرداد السندات', 'Refund vouchers', 'finance', 'finance', 'vouchers.refund')
ON CONFLICT (code) DO NOTHING;

-- إسناد الصلاحيتين للأدوار النظامية التي تدير المالية (نفس سياسة الإلغاء الحالية)
INSERT INTO role_permissions (id, tenant_id, role_id, permission_id, created_by)
SELECT uuid_generate_v7(), rp.tenant_id, rp.role_id, p_new.id, NULL
  FROM role_permissions rp
  JOIN permissions p_old ON p_old.id = rp.permission_id AND p_old.code = 'finance.vouchers.cancel'
  JOIN permissions p_new ON p_new.code IN ('finance.vouchers.update', 'finance.vouchers.refund')
 WHERE rp.deleted_at IS NULL
ON CONFLICT (role_id, permission_id) WHERE deleted_at IS NULL DO NOTHING;
