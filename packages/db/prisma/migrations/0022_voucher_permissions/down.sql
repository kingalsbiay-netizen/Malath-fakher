-- Rollback 0022: إزالة الصلاحيتين وإسناداتهما
-- ملاحظة: role_permissions.permission_id عليه ON DELETE RESTRICT، لذا تُحذف الإسنادات أولاً.
DELETE FROM role_permissions rp
 USING permissions p
 WHERE rp.permission_id = p.id AND p.code IN ('finance.vouchers.update', 'finance.vouchers.refund');

DELETE FROM permissions WHERE code IN ('finance.vouchers.update', 'finance.vouchers.refund');
