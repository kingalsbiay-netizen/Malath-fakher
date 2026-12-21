-- Rollback 0023: إزالة صلاحية تعديل تواريخ الحجز وإسناداتها
-- ملاحظة: role_permissions.permission_id عليه ON DELETE RESTRICT، لذا تُحذف الإسنادات أولاً.
DELETE FROM role_permissions rp
 USING permissions p
 WHERE rp.permission_id = p.id AND p.code = 'reservations.dates.update';

DELETE FROM permissions WHERE code = 'reservations.dates.update';
