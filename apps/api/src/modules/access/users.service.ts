/**
 * إدارة المستخدمين: إنشاء/تعديل/تعطيل + إسناد الأدوار للفروع (user_branch_roles)
 * قواعد:
 *  - لا يحذف المستخدم نفسه
 *  - لا يُزال/يُعطّل آخر مالك نشط
 *  - الكلمات تُخزّن Argon2id
 *  - الإسناد: مستخدم × فرع × دور (كل فرع بدور مختلف مسموح)
 */
import { Injectable } from '@nestjs/common';
import { AppError, pgErrorToAppError } from '../../core/errors';
import { withTenantTx, withSystemTx, type DbClient } from '../../core/db';
import { hashPassword } from '../../core/crypto';
import { validatePasswordPolicy } from '../../core/password-policy';
import { writeAudit } from '../../core/audit';
import { adminCtx } from '../../core/guards';
import type { AuthContext } from './access.types';

export interface CreateUserInput {
  email: string;
  fullNameAr: string;
  fullNameEn?: string | null;
  phone?: string | null;
  password?: string | null; // إن لم يُعطَ → كلمة عشوائية + must_change_password
  preferredLocale?: 'ar' | 'en';
  roleAssignments?: Array<{ branchId: string; roleId: string; allBranches?: boolean; isPrimary?: boolean }>;
}

export interface UpdateUserInput {
  fullNameAr?: string;
  fullNameEn?: string | null;
  phone?: string | null;
  preferredLocale?: 'ar' | 'en';
  preferredTheme?: 'light' | 'dark' | 'system';
  mustChangePassword?: boolean;
  allowedIps?: string[];
}

export interface AssignRoleInput {
  branchId: string;
  roleId: string;
  allBranches?: boolean;
  isPrimary?: boolean;
}

export interface UserListFilter {
  search?: string;
  status?: string;
  branchId?: string;
  roleId?: string;
  page?: number;
  pageSize?: number;
}

@Injectable()
export class UsersService {
  async list(auth: AuthContext, filter: UserListFilter) {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
    const offset = (page - 1) * pageSize;
    const params: unknown[] = [];
    const where: string[] = ['u.deleted_at IS NULL'];
    const push = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    if (filter.search) {
      const like = push(`%${filter.search.toLowerCase()}%`);
      where.push(`(lower(u.email::text) LIKE ${like} OR lower(u.full_name_ar) LIKE ${like} OR lower(coalesce(u.full_name_en,'')) LIKE ${like} OR u.phone LIKE ${like})`);
    }
    if (filter.status) where.push(`u.status = ${push(filter.status)}`);
    if (filter.branchId) where.push(`EXISTS (SELECT 1 FROM user_branch_roles x WHERE x.user_id = u.id AND x.branch_id = ${push(filter.branchId)} AND x.deleted_at IS NULL)`);
    if (filter.roleId) where.push(`EXISTS (SELECT 1 FROM user_branch_roles x WHERE x.user_id = u.id AND x.role_id = ${push(filter.roleId)} AND x.deleted_at IS NULL)`);
    const whereSql = where.join(' AND ');

    const res = await withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const total = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM users u WHERE ${whereSql}`, params);
      const rows = await c.query(
        `SELECT u.id, u.email, u.full_name_ar, u.full_name_en, u.phone, u.status, u.is_owner, u.two_factor_enabled,
                u.must_change_password, u.preferred_locale, u.last_login_at, u.locked_until, u.created_at,
                (SELECT json_agg(json_build_object(
                          'assignmentId', ubr.id, 'branchId', b.id, 'branchCode', b.code, 'branchName', b.name_ar,
                          'roleId', r.id, 'roleCode', r.code, 'roleName', r.name_ar, 'allBranches', ubr.all_branches, 'isPrimary', ubr.is_primary))
                   FROM user_branch_roles ubr
                   JOIN branches b ON b.id = ubr.branch_id
                   JOIN roles r ON r.id = ubr.role_id
                  WHERE ubr.user_id = u.id AND ubr.deleted_at IS NULL AND r.deleted_at IS NULL) AS assignments
           FROM users u
          WHERE ${whereSql}
          ORDER BY u.created_at DESC
          LIMIT ${push(pageSize)} OFFSET ${push(offset)}`,
        params,
      );
      return { total: Number(total.rows[0]!.n), rows: rows.rows };
    });
    return {
      data: res.rows,
      meta: { page, pageSize, total: res.total, totalPages: Math.max(1, Math.ceil(res.total / pageSize)) },
    };
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const u = await c.query(
        `SELECT id, email, full_name_ar, full_name_en, phone, status, is_owner, two_factor_enabled, must_change_password,
                preferred_locale, preferred_theme, last_login_at, locked_until, created_at, updated_at, version
           FROM users WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!u.rows[0]) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      const a = await c.query(
        `SELECT ubr.id, ubr.branch_id, b.code AS branch_code, b.name_ar AS branch_name, ubr.role_id, r.code AS role_code,
                r.name_ar AS role_name, ubr.all_branches, ubr.is_primary
           FROM user_branch_roles ubr JOIN branches b ON b.id = ubr.branch_id JOIN roles r ON r.id = ubr.role_id
          WHERE ubr.user_id = $1 AND ubr.deleted_at IS NULL ORDER BY ubr.is_primary DESC, b.code`,
        [id],
      );
      // ملاحظة: sessions يُقرأ/يُدار عبر withSystemTx (مستوى المستأجر فقط، لا فرع) — راجع AuthService.listSessions
      const sessions = await withSystemTx(auth.user.tenantId, async (sc) => {
        const r = await sc.query(
          `SELECT id, stage, device_name, created_at, last_used_at, expires_at, revoked_at FROM sessions
            WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
          [id],
        );
        return r.rows;
      });
      return { ...u.rows[0], assignments: a.rows, activeSessions: sessions };
    });
  }

  async create(auth: AuthContext, input: CreateUserInput, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      // تحقق أن البريد غير مكرر
      const dup = await c.query(`SELECT 1 FROM users WHERE email = $1 AND deleted_at IS NULL`, [input.email.toLowerCase()]);
      if (dup.rowCount) throw new AppError('DUPLICATE_EMAIL', 'البريد مستخدم مسبقاً');
      if (input.roleAssignments && input.roleAssignments.length > 0) {
        for (const ra of input.roleAssignments) {
          const rr = await c.query(`SELECT 1 FROM roles WHERE id = $1 AND deleted_at IS NULL`, [ra.roleId]);
          if (!rr.rowCount) throw new AppError('NOT_FOUND', `الدور غير موجود: ${ra.roleId}`);
          const bb = await c.query(`SELECT 1 FROM branches WHERE id = $1 AND deleted_at IS NULL`, [ra.branchId]);
          if (!bb.rowCount) throw new AppError('NOT_FOUND', `الفرع غير موجود: ${ra.branchId}`);
        }
      }
      const mustChange = !input.password;
      let passwordHash: string;
      let generatedPassword: string | null = null;
      if (input.password) {
        validatePasswordPolicy(input.password);
        passwordHash = await hashPassword(input.password);
      } else {
        generatedPassword = generateTemporaryPassword();
        passwordHash = await hashPassword(generatedPassword);
      }
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO users (tenant_id, email, password_hash, full_name_ar, full_name_en, phone, status, preferred_locale,
                            must_change_password, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $9)
         RETURNING id`,
        [
          auth.user.tenantId,
          input.email.toLowerCase(),
          passwordHash,
          input.fullNameAr,
          input.fullNameEn ?? null,
          input.phone ?? null,
          input.preferredLocale ?? 'ar',
          mustChange,
          auth.user.id,
        ],
      );
      const newId = inserted.rows[0]!.id;

      for (const ra of input.roleAssignments ?? []) {
        await c.query(
          `INSERT INTO user_branch_roles (tenant_id, user_id, branch_id, role_id, all_branches, is_primary, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
          [auth.user.tenantId, newId, ra.branchId, ra.roleId, !!ra.allBranches, !!ra.isPrimary, auth.user.id],
        );
      }
      const created = await this.fetchUserById(c, newId);
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.create', entityType: 'user', entityId: newId, after: created },
      );
      return { ...created, ...(generatedPassword ? { temporaryPassword: generatedPassword } : {}) };
    });
  }

  async update(auth: AuthContext, id: string, input: UpdateUserInput, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const before = await this.fetchUserById(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.fullNameAr !== undefined) sets.push(`full_name_ar = ${push(input.fullNameAr)}`);
      if (input.fullNameEn !== undefined) sets.push(`full_name_en = ${push(input.fullNameEn)}`);
      if (input.phone !== undefined) sets.push(`phone = ${push(input.phone)}`);
      if (input.preferredLocale !== undefined) sets.push(`preferred_locale = ${push(input.preferredLocale)}`);
      if (input.preferredTheme !== undefined) sets.push(`preferred_theme = ${push(input.preferredTheme)}`);
      if (input.mustChangePassword !== undefined) sets.push(`must_change_password = ${push(input.mustChangePassword)}`);
  if (input.allowedIps !== undefined) sets.push(`allowed_ips = ${push(input.allowedIps)}::inet[]`);
      if (sets.length === 0) return before;
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idParam = push(id);
      await c.query(`UPDATE users SET ${sets.join(', ')} WHERE id = ${idParam}`, params);
      const after = await this.fetchUserById(c, id);
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.update', entityType: 'user', entityId: id, before, after },
      );
      return after;
    });
  }

  async setStatus(auth: AuthContext, id: string, status: 'active' | 'inactive' | 'suspended' | 'locked', meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    if (id === auth.user.id) throw new AppError('USER_IS_SELF', 'لا يمكنك تغيير حالة حسابك');
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const before = await this.fetchUserById(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      if (status !== 'active' && (before as { is_owner?: boolean }).is_owner) {
        const owners = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM users WHERE is_owner AND status = 'active' AND deleted_at IS NULL AND id <> $1`,
          [id],
        );
        if (Number(owners.rows[0]!.n) === 0) throw new AppError('LAST_OWNER', 'لا يمكن تعطيل آخر مالك نشط');
      }
      await c.query(`UPDATE users SET status = $1::user_status, updated_by = $2 WHERE id = $3`, [status, auth.user.id, id]);
      if (status !== 'active') {
        // sessions بمستوى المستأجر ولا يخضع لفرع — يُحدَّث عبر withSystemTx
        await withSystemTx(auth.user.tenantId, (sc) =>
          sc.query(
            `UPDATE sessions SET revoked_at = now(), revoked_reason = 'account_locked' WHERE user_id = $1 AND revoked_at IS NULL`,
            [id],
          ),
        );
      }
      const after = await this.fetchUserById(c, id);
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.status_change', entityType: 'user', entityId: id, before: { status: (before as { status?: string }).status }, after: { status } },
      );
      return after;
    });
  }

  async unlock(auth: AuthContext, id: string, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      await c.query(
        `UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_by = $1 WHERE id = $2`,
        [auth.user.id, id],
      );
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.unlock', entityType: 'user', entityId: id },
      );
      return { ok: true };
    });
  }

  async resetPassword(auth: AuthContext, id: string, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const before = await this.fetchUserById(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      const temp = generateTemporaryPassword();
      const hash = await hashPassword(temp);
      await c.query(
        `UPDATE users SET password_hash = $1, must_change_password = true, failed_login_attempts = 0, locked_until = NULL, updated_by = $2 WHERE id = $3`,
        [hash, auth.user.id, id],
      );
      await withSystemTx(auth.user.tenantId, (sc) =>
        sc.query(
          `UPDATE sessions SET revoked_at = now(), revoked_reason = 'admin_revoked', revoked_by = $1 WHERE user_id = $2 AND revoked_at IS NULL AND id <> $3`,
          [auth.user.id, id, auth.sessionId],
        ),
      );
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.reset_password', entityType: 'user', entityId: id },
      );
      return { temporaryPassword: temp };
    });
  }

  async assignRole(auth: AuthContext, userId: string, input: AssignRoleInput, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const u = await c.query(`SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId]);
      if (!u.rowCount) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      const r = await c.query(`SELECT 1 FROM roles WHERE id = $1 AND deleted_at IS NULL`, [input.roleId]);
      if (!r.rowCount) throw new AppError('NOT_FOUND', 'الدور غير موجود');
      const b = await c.query(`SELECT 1 FROM branches WHERE id = $1 AND deleted_at IS NULL`, [input.branchId]);
      if (!b.rowCount) throw new AppError('NOT_FOUND', 'الفرع غير موجود');
      try {
        const ins = await c.query<{ id: string }>(
          `INSERT INTO user_branch_roles (tenant_id, user_id, branch_id, role_id, all_branches, is_primary, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
          [auth.user.tenantId, userId, input.branchId, input.roleId, !!input.allBranches, !!input.isPrimary, auth.user.id],
        );
        await writeAudit(
          c,
          { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
          { action: 'users.assign_role', entityType: 'user', entityId: userId, after: { assignmentId: ins.rows[0]!.id, ...input } },
        );
        return { id: ins.rows[0]!.id, ...input };
      } catch (e) {
        const app = pgErrorToAppError(e);
        if (app.code === 'CONFLICT') throw new AppError('CONFLICT', 'الإسناد موجود مسبقاً (مستخدم × فرع × دور)');
        throw app;
      }
    });
  }

  async removeAssignment(auth: AuthContext, userId: string, assignmentId: string, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const row = await c.query<{ branch_id: string; role_id: string }>(
        `UPDATE user_branch_roles SET deleted_at = now(), updated_by = $1 WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL RETURNING branch_id, role_id`,
        [auth.user.id, assignmentId, userId],
      );
      if (!row.rowCount) throw new AppError('NOT_FOUND', 'الإسناد غير موجود');
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.remove_role', entityType: 'user', entityId: userId, before: row.rows[0] },
      );
      return { ok: true };
    });
  }

  /** إسناد مريح: استبدال كل إسنادات المستخدم بمجموعة جديدة (معاملاتية) */
  async replaceAssignments(auth: AuthContext, userId: string, assignments: AssignRoleInput[], meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(ctxFromAuthSafe(auth), async (c) => {
      const before = await c.query(`SELECT branch_id, role_id, all_branches, is_primary FROM user_branch_roles WHERE user_id = $1 AND deleted_at IS NULL`, [userId]);
      await c.query(`UPDATE user_branch_roles SET deleted_at = now(), updated_by = $1 WHERE user_id = $2 AND deleted_at IS NULL`, [auth.user.id, userId]);
      for (const a of assignments) {
        await c.query(
          `INSERT INTO user_branch_roles (tenant_id, user_id, branch_id, role_id, all_branches, is_primary, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
          [auth.user.tenantId, userId, a.branchId, a.roleId, !!a.allBranches, !!a.isPrimary, auth.user.id],
        );
      }
      await writeAudit(
        c,
        { tenantId: auth.user.tenantId, userId: auth.user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'users.replace_roles', entityType: 'user', entityId: userId, before: before.rows, after: assignments },
      );
      return { ok: true, count: assignments.length };
    });
  }

  private async fetchUserById(c: DbClient, id: string) {
    const r = await c.query(
      `SELECT id, email, full_name_ar, full_name_en, phone, status, is_owner, two_factor_enabled, must_change_password,
              preferred_locale, preferred_theme, created_at, updated_at, version
         FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return r.rows[0] ?? null;
  }
}

function generateTemporaryPassword(): string {
  // 16 حرفاً عشوائياً ينطبق على السياسة (A-z0-9 + رمز)
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 12; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `Mf!${out}9`;
}

function ctxFromAuthSafe(auth: AuthContext) {
  return adminCtx(auth);
}
