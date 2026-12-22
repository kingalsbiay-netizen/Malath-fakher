-- Rollback 0024: إعادة إسناد users.manage لدور general_manager
INSERT INTO role_permissions (id, tenant_id, role_id, permission_id, created_by)
SELECT uuid_generate_v7(), r.tenant_id, r.id, p.id, NULL
  FROM roles r
  JOIN permissions p ON p.code = 'users.manage'
 WHERE r.code = 'general_manager'
   AND r.deleted_at IS NULL
ON CONFLICT (role_id, permission_id) WHERE deleted_at IS NULL DO NOTHING;
