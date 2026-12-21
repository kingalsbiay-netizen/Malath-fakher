/**
 * إدارة الأدوار والصلاحيات (RBAC):
 *  - CRUD للأدوار (custom roles) + حدود الخصم
 *  - مصفوفة permissions × role (role_permissions)
 *  - أدوار النظام (is_system) لا تُحذف ولا يُعدّل رمزها
 */
import { Injectable } from '@nestjs/common';
import { AppError } from '../../core/errors';
import { withTenantTx, type DbClient } from '../../core/db';
import { writeAudit } from '../../core/audit';
import { adminCtx } from '../../core/guards';
import type { AuthContext } from './access.types';

export interface RoleInput {
  code: string;
  nameAr: string;
  nameEn?: string | null;
  description?: string | null;
  maxDiscountPercent?: number;
  maxDiscountAmount?: number;
  permissions?: string[];
}

export interface RoleUpdate {
  nameAr?: string;
  nameEn?: string | null;
  description?: string | null;
  maxDiscountPercent?: number;
  maxDiscountAmount?: number;
  permissions?: string[];
}

const CODE_RE = /^[a-z][a-z0-9_]{1,49}$/;

@Injectable()
export class RolesService {
  async list(auth: AuthContext) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const roles = await c.query(
        `SELECT r.id, r.code, r.name_ar, r.name_en, r.description, r.is_system,
                r.max_discount_percent, r.max_discount_amount, r.created_at,
                (SELECT count(*)::int FROM role_permissions rp WHERE rp.role_id = r.id AND rp.deleted_at IS NULL) AS permissions_count,
                (SELECT count(*)::int FROM user_branch_roles ubr WHERE ubr.role_id = r.id AND ubr.deleted_at IS NULL) AS users_count,
                (SELECT COALESCE(json_agg(p.code ORDER BY p.code), '[]'::json)
                   FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
                  WHERE rp.role_id = r.id AND rp.deleted_at IS NULL) AS permissions
           FROM roles r WHERE r.deleted_at IS NULL ORDER BY r.is_system DESC, r.code`,
      );
      return { data: roles.rows };
    });
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const r = await c.query(
        `SELECT id, code, name_ar, name_en, description, is_system, max_discount_percent, max_discount_amount, created_at, updated_at, version
           FROM roles WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الدور غير موجود');
      const perms = await c.query<{ code: string }>(
        `SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
          WHERE rp.role_id = $1 AND rp.deleted_at IS NULL ORDER BY p.code`,
        [id],
      );
      return { ...(r.rows[0] as Record<string, unknown>), permissions: perms.rows.map((p) => p.code) };
    });
  }

  async create(auth: AuthContext, input: RoleInput, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    if (!CODE_RE.test(input.code)) throw new AppError('VALIDATION_ERROR', 'رمز الدور يجب أن يكون a-z0-9_ و يبدأ بحرف');
    return withTenantTx(adminCtx(auth), async (c) => {
      const dup = await c.query(`SELECT 1 FROM roles WHERE code = $1 AND deleted_at IS NULL`, [input.code]);
      if (dup.rowCount) throw new AppError('DUPLICATE_ROLE_CODE', 'رمز الدور مستخدم');
      const r = await c.query<{ id: string }>(
        `INSERT INTO roles (tenant_id, code, name_ar, name_en, description, is_system, max_discount_percent, max_discount_amount, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, false, $6, $7, $8, $8) RETURNING id`,
        [auth.user.tenantId, input.code, input.nameAr, input.nameEn ?? null, input.description ?? null, input.maxDiscountPercent ?? 0, input.maxDiscountAmount ?? 0, auth.user.id],
      );
      const roleId = r.rows[0]!.id;
      await this.syncPermissions(c, auth.user.tenantId, roleId, auth.user.id, input.permissions ?? []);
      const created = await this.fetchRole(c, roleId);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action: 'roles.create', entityType: 'role', entityId: roleId, after: created });
      return created;
    });
  }

  async update(auth: AuthContext, id: string, input: RoleUpdate, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const before = await this.fetchRole(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'الدور غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.nameAr !== undefined) sets.push(`name_ar = ${push(input.nameAr)}`);
      if (input.nameEn !== undefined) sets.push(`name_en = ${push(input.nameEn)}`);
      if (input.description !== undefined) sets.push(`description = ${push(input.description)}`);
      if (input.maxDiscountPercent !== undefined) sets.push(`max_discount_percent = ${push(input.maxDiscountPercent)}`);
      if (input.maxDiscountAmount !== undefined) sets.push(`max_discount_amount = ${push(input.maxDiscountAmount)}`);
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idp = push(id);
      await c.query(`UPDATE roles SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      if (input.permissions !== undefined) {
        if (((before as { is_system?: boolean }).is_system) && ((before as { code?: string }).code === 'owner')) {
          // دور المالك يحتفظ بكل الصلاحيات — نسمح بالتعديل شكلياً لكن نعيد كل الصلاحيات
          await this.syncPermissions(c, auth.user.tenantId, id, auth.user.id, await this.allPermissionCodes(c));
        } else {
          await this.syncPermissions(c, auth.user.tenantId, id, auth.user.id, input.permissions);
        }
      }
      const after = await this.fetchRole(c, id);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action: 'roles.update', entityType: 'role', entityId: id, before, after });
      return after;
    });
  }

  async remove(auth: AuthContext, id: string, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const before = await this.fetchRole(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'الدور غير موجود');
      if ((before as { is_system?: boolean }).is_system) throw new AppError('SYSTEM_ROLE', 'لا يمكن حذف دور نظامي');
      const used = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM user_branch_roles WHERE role_id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (Number(used.rows[0]!.n) > 0) throw new AppError('ROLE_IN_USE', 'الدور مسند لمستخدمين — أزله أولاً');
      await c.query(`UPDATE roles SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action: 'roles.delete', entityType: 'role', entityId: id, before });
      return { ok: true };
    });
  }

  async permissionsCatalog() {
    // permissions جدول مرجعي عام: سياسة permissions_read USING(true) تسمح بالقراءة لأي سياق
    return withTenantTx({ tenantId: '00000000-0000-7000-8000-000000000000', userId: null, branchIds: [], bypassBranch: false }, async (c) => {
      const r = await c.query(
        `SELECT id, code, module, resource, action, name_ar, name_en, description FROM permissions ORDER BY module, code`,
      );
      return { data: r.rows };
    });
  }

  private async fetchRole(c: DbClient, id: string) {
    const r = await c.query(
      `SELECT id, code, name_ar, name_en, description, is_system, max_discount_percent, max_discount_amount, created_at, updated_at, version
         FROM roles WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    if (!r.rows[0]) return null;
    const perms = await c.query<{ code: string }>(
      `SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = $1 AND rp.deleted_at IS NULL ORDER BY p.code`,
      [id],
    );
    return { ...(r.rows[0] as Record<string, unknown>), permissions: perms.rows.map((p) => p.code) };
  }

  private async allPermissionCodes(c: DbClient): Promise<string[]> {
    const r = await c.query<{ code: string }>(`SELECT code FROM permissions ORDER BY code`);
    return r.rows.map((x) => x.code);
  }

  /** مزامنة صلاحيات الدور: soft-delete الخارجة + upsert الداخلة */
  private async syncPermissions(c: DbClient, tenantId: string, roleId: string, actorId: string, codes: string[]): Promise<void> {
    const unique = [...new Set(codes)];
    let permIdByCode = new Map<string, string>();
    if (unique.length > 0) {
      const found = await c.query<{ id: string; code: string }>(`SELECT id, code FROM permissions WHERE code = ANY($1::text[])`, [unique]);
      permIdByCode = new Map(found.rows.map((p) => [p.code, p.id]));
      const missing = unique.filter((x) => !permIdByCode.has(x));
      if (missing.length > 0) throw new AppError('VALIDATION_ERROR', 'صلاحيات غير معروفة', { missing });
    }
    const ids = [...permIdByCode.values()];
    await c.query(
      `UPDATE role_permissions SET deleted_at = now(), updated_by = $1
        WHERE role_id = $2 AND deleted_at IS NULL AND NOT (permission_id = ANY($3::uuid[]))`,
      [actorId, roleId, ids],
    );
    for (const pid of ids) {
      const existing = await c.query<{ id: string; deleted_at: Date | null }>(
        `SELECT id, deleted_at FROM role_permissions WHERE role_id = $1 AND permission_id = $2 AND (deleted_at IS NULL OR deleted_at IS NOT NULL) ORDER BY (deleted_at IS NULL) DESC LIMIT 1`,
        [roleId, pid],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].deleted_at !== null) {
          await c.query(`UPDATE role_permissions SET deleted_at = NULL, updated_by = $1 WHERE id = $2`, [actorId, existing.rows[0].id]);
        }
      } else {
        await c.query(
          `INSERT INTO role_permissions (tenant_id, role_id, permission_id, created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
          [tenantId, roleId, pid, actorId],
        );
      }
    }
  }
}
