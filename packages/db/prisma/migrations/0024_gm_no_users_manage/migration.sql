-- ============================================================
-- 0024: حصر إدارة المستخدمين والأدوار بالمالك (سحب users.manage من المدير العام)
-- التبرير:
--   * المدير العام يدير كل الفروع والعمليات، لكن إدارة المستخدمين والأدوار تبقى للمالك فقط
--     (اختبار access-flows: "GM can view users but cannot manage them").
--   * الـ seed السابق كان يمنح general_manager كل الصلاحيات ('*') بما فيها users.manage،
--     وهذه الترحيل تسحب الإسناد من قواعد البيانات القائمة (soft delete) دون حذف الصلاحية نفسها.
--   * المدير العام يحتفظ بـ users.view وبقية الصلاحيات التشغيلية.
--   * Rollback: down.sql يعيد إسناد users.manage لدور general_manager.
-- ============================================================

UPDATE role_permissions rp
   SET deleted_at = now(),
       updated_at = now(),
       version    = rp.version + 1
  FROM roles r, permissions p
 WHERE rp.role_id = r.id
   AND rp.permission_id = p.id
   AND r.code = 'general_manager'
   AND p.code = 'users.manage'
   AND rp.deleted_at IS NULL
   AND r.deleted_at IS NULL;
