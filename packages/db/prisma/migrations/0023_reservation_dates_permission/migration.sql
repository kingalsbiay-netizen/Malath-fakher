-- ============================================================
-- 0023: صلاحية تعديل تواريخ الحجز (reservations.dates.update)
-- التبرير:
--   * نافذة العقد التي تُفتح من لوحة الوحدات عند الضغط على وحدة مؤجّرة تسمح بتعديل تواريخ
--     الدخول/الخروج (وما يرتبط بها: نوع الإيجار، المدة، تمديد تلقائي، تاريخ الانتهاء).
--   * تعديل التواريخ على حجز قائم (وخاصة المسجّل الدخول) عملية حسّاسة تُغيّر أسعار الإقامة
--     وبنود كشف الحساب وتواريخ الإقامات، لذا يجب أن تكون بصلاحية المالك أو المدير فقط
--     (وليست ضمن صلاحية reservations.update العامة الممنوحة لموظف الاستقبال).
--   * الإضافة بيانات فقط (صف في permissions + إسناده لأدوار المالك/المدير) — لا تغيير على الجداول أو الأعمدة.
--   * Rollback: down.sql يحذف الإسنادات ثم الصلاحية.
-- ============================================================

INSERT INTO permissions (id, code, name_ar, name_en, module, resource, action)
VALUES
  (uuid_generate_v7(), 'reservations.dates.update', 'تعديل تواريخ الحجز', 'Edit reservation dates', 'reservations', 'reservations', 'dates.update')
ON CONFLICT (code) DO NOTHING;

-- إسناد الصلاحية لأدوار المالك والمدير فقط (المالك/المدير العام/مدير الفرع/مدير الاستقبال)
INSERT INTO role_permissions (id, tenant_id, role_id, permission_id, created_by)
SELECT uuid_generate_v7(), r.tenant_id, r.id, p.id, NULL
  FROM roles r
  JOIN permissions p ON p.code = 'reservations.dates.update'
 WHERE r.code IN ('owner', 'general_manager', 'branch_manager', 'reception_manager')
   AND r.deleted_at IS NULL
ON CONFLICT (role_id, permission_id) WHERE deleted_at IS NULL DO NOTHING;
