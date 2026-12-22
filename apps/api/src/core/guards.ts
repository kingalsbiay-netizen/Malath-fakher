/**
 * الحراس (Guards) والوسطاء:
 *  - AuthGuard: يتحقق من Bearer Access Token (JWT) ويبني AuthContext (مستخدم + أدوار + فروع + صلاحيات)
 *    ويقرأ هيدر X-Branch-Id ويتحقق من عضوية المستخدم في الفرع (BRANCH_FORBIDDEN عند الرفض).
 *  - PermissionsGuard: يتحقق من @RequirePermissions()
 */
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { verifyAccessToken } from './jwt';
import { AppError } from './errors';
import { withTenantTx, withSystemTx } from './db';
import type { AuthContext, AuthUser } from '../modules/access/access.types';
import { sha256Hex } from './crypto';

export const IS_PUBLIC_KEY = 'mf:isPublic';
/** مسار عام بلا مصادقة */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const PERMISSIONS_KEY = 'mf:permissions';
/** يتطلب كل الصلاحيات المذكورة */
export const RequirePermissions = (...permissions: string[]) => SetMetadata(PERMISSIONS_KEY, permissions);

export const ALLOW_PENDING_2FA_KEY = 'mf:allowPending2fa';
/** يسمح بمرحلة 2fa_pending (فقط لمسارات 2FA نفسها) */
export const AllowPending2fa = () => SetMetadata(ALLOW_PENDING_2FA_KEY, true);

export interface RequestWithContext extends Request {
  mfAuth?: AuthContext;
  mfMeta?: { ip: string | null; userAgent: string | null; requestId: string | null };
}

/** يقرأ الهيدر أو الـ user من الطلب */
export function extractMeta(req: Request): { ip: string | null; userAgent: string | null; requestId: string | null } {
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' && forwarded.split(',')[0]?.trim()) ||
    req.ip ||
    (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress ||
    null;
  const userAgent = (req.headers['user-agent'] as string | undefined) ?? null;
  const requestId = (req.headers['x-request-id'] as string | undefined) ?? null;
  return { ip, userAgent, requestId };
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]);
    const allowPending = this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_2FA_KEY, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<RequestWithContext>();
    const header = req.headers['authorization'];
    const bearer = typeof header === 'string' && header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : null;
    if (!bearer) throw new AppError('UNAUTHENTICATED', 'مطلوب رمز مصادقة');

    let payload;
    try {
      payload = verifyAccessToken(bearer);
    } catch (e) {
      const msg = (e as Error).message;
      throw new AppError(msg === 'EXPIRED' ? 'TOKEN_EXPIRED' : 'UNAUTHENTICATED', 'رمز المصادقة غير صالح');
    }

    // تحقق أن الجلسة ما زالت نشطة + ستايج 2FA
    const session = await this.loadSession(payload.tid, payload.sid, payload.sub);
    if (!session) throw new AppError('SESSION_REVOKED', 'انتهت الجلسة');
    if (session.stage === '2fa_pending' && !allowPending) {
      throw new AppError('TWO_FACTOR_REQUIRED', 'يجب إكمال خطوة التحقق بخطوتين');
    }

    const auth = await this.buildAuth(payload.tid, payload.sub, session.sessionId, session.familyId, req);
    req.mfAuth = auth;
    req.mfMeta = extractMeta(req);
    return true;
  }

  private async loadSession(tenantId: string, sessionId: string, userId: string) {
    return withSystemTx(tenantId, async (c) => {
      const r = await c.query<{ id: string; family_id: string; stage: string; expires_at: Date; revoked_at: Date | null }>(
        `SELECT id, family_id, stage, expires_at, revoked_at FROM sessions WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
        [sessionId, userId],
      );
      const row = r.rows[0];
      if (!row) return null;
      if (row.revoked_at) return null;
      if (new Date(row.expires_at).getTime() < Date.now()) return null;
      return { sessionId: row.id, familyId: row.family_id, stage: row.stage as '2fa_pending' | 'active' };
    });
  }

  private async buildAuth(
    tenantId: string,
    userId: string,
    sessionId: string,
    familyId: string,
    req: Request,
  ): Promise<AuthContext> {
    return withSystemTx(tenantId, async (c) => {
      const u = await c.query<{
        id: string;
        tenant_id: string;
        email: string;
        full_name_ar: string;
        full_name_en: string | null;
        preferred_locale: string;
        is_owner: boolean;
        two_factor_enabled: boolean;
        must_change_password: boolean;
        status: string;
      }>(
        `SELECT id, tenant_id, email, full_name_ar, full_name_en, preferred_locale, is_owner, two_factor_enabled, must_change_password, status
           FROM users WHERE id = $1 AND deleted_at IS NULL`,
        [userId],
      );
      const userRow = u.rows[0];
      if (!userRow) throw new AppError('UNAUTHENTICATED', 'المستخدم غير موجود');
      if (userRow.status !== 'active') throw new AppError('ACCOUNT_DISABLED', 'الحساب غير نشط');

       const allowedIps = (userRow as { allowed_ips?: string[] }).allowed_ips ?? [];
       if (Array.isArray(allowedIps) && allowedIps.length > 0) {
         const forwarded = req.headers['x-forwarded-for'];
         const clientIp = (typeof forwarded === 'string' && forwarded.split(',')[0]?.trim()) || req.ip || null;
         if (!clientIp || !allowedIps.includes(clientIp)) throw new AppError('FORBIDDEN', 'عنوان IP غير مسموح');
       }

      const roles = await c.query<{
        branch_id: string;
        role_id: string;
        role_code: string;
        all_branches: boolean;
        max_discount_percent: string;
        max_discount_amount: string;
      }>(
        `SELECT ubr.branch_id, ubr.role_id, r.code AS role_code, ubr.all_branches,
                r.max_discount_percent, r.max_discount_amount
           FROM user_branch_roles ubr
           JOIN roles r ON r.id = ubr.role_id AND r.deleted_at IS NULL
          WHERE ubr.user_id = $1 AND ubr.deleted_at IS NULL`,
        [userId],
      );
      // ملاحظة RBAC: دور general_manager يسري على كل الفروع تلقائياً (حتى لو أُسند على فرع واحد):
      // نعتبر all_branches = true له ولدور owner. انظر ADR-0010.

      const roleIds = [...new Set(roles.rows.map((r) => r.role_id))];
      let permissions = new Set<string>();
      if (roleIds.length > 0) {
        const perms = await c.query<{ code: string }>(
          `SELECT p.code
             FROM role_permissions rp
             JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.role_id = ANY($1::uuid[]) AND rp.deleted_at IS NULL`,
          [roleIds],
        );
        permissions = new Set(perms.rows.map((p) => p.code));
      }
      const allBranches =
        userRow.is_owner ||
        roles.rows.some((r) => r.all_branches || r.role_code === 'general_manager' || r.role_code === 'owner');
      let allowedBranchIds: string[];
      if (allBranches) {
        const all = await c.query<{ id: string }>(`SELECT id FROM branches WHERE deleted_at IS NULL`);
        allowedBranchIds = all.rows.map((b) => b.id);
      } else {
        allowedBranchIds = [...new Set(roles.rows.map((r) => r.branch_id))];
      }

      const maxDiscountPercent = roles.rows.reduce((m, r) => Math.max(m, Number(r.max_discount_percent)), 0);
      const maxDiscountAmount = roles.rows.reduce((m, r) => Math.max(m, Number(r.max_discount_amount)), 0);

      // الفرع المختار: هيدر X-Branch-Id (وإلا null = "كل الفروع المسموحة")
      const headerBranch = (req.headers['x-branch-id'] as string | undefined) ?? null;
      let branchId: string | null = headerBranch;
      if (branchId && !allowedBranchIds.includes(branchId)) {
        throw new AppError('BRANCH_FORBIDDEN', 'الفرع المختار غير مصرّح للمستخدم');
      }

      const user: AuthUser = {
        id: userRow.id,
        tenantId: userRow.tenant_id,
        email: userRow.email,
        fullNameAr: userRow.full_name_ar,
        fullNameEn: userRow.full_name_en,
        preferredLocale: (userRow.preferred_locale as 'ar' | 'en') ?? 'ar',
        isOwner: userRow.is_owner,
        twoFactorEnabled: userRow.two_factor_enabled,
        mustChangePassword: userRow.must_change_password,
      };

      return {
        user,
        allowedBranchIds,
        allBranches,
        permissions,
        maxDiscountPercent,
        maxDiscountAmount,
        branchId,
        sessionId,
        familyId,
      };
    });
  }
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [context.getHandler(), context.getClass()]);
    if (!required || required.length === 0) return true;
    const req = context.switchToHttp().getRequest<RequestWithContext>();
    const auth = req.mfAuth;
    if (!auth) throw new AppError('UNAUTHENTICATED', 'مطلوب مصادقة');
    for (const p of required) {
      if (!auth.permissions.has(p)) {
        throw new AppError('FORBIDDEN', `لا تملك الصلاحية المطلوبة: ${p}`);
      }
    }
    return true;
  }
}

/** يقرأ AuthContext من الطلب داخل المتحكمات */
export const Auth = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthContext => {
  const req = ctx.switchToHttp().getRequest<RequestWithContext>();
  if (!req.mfAuth) throw new AppError('UNAUTHENTICATED', 'مطلوب مصادقة');
  return req.mfAuth;
});

export const Meta = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  const req = ctx.switchToHttp().getRequest<RequestWithContext>();
  return req.mfMeta ?? { ip: null, userAgent: null, requestId: null };
});

/** يشتق سياق RLS من AuthContext */
export function ctxFromAuth(auth: AuthContext) {
  return {
    tenantId: auth.user.tenantId,
    userId: auth.user.id,
    branchIds: auth.branchId ? [auth.branchId] : auth.allowedBranchIds,
    bypassBranch: auth.branchId ? false : auth.allBranches,
  };
}

/**
 * سياق إداري (tenant-only) لجداول مستوى المستأجر (users/roles/role_permissions/user_branch_roles)
 * يضبط bypass_branch=on حتى يُسمح بالكتابة على roles (مستوى المستأجر) بلا تقييد فرع.
 * يستخدم فقط داخل وحدات الإدارة بعد اجتياز PermissionsGuard.
 */
export function adminCtx(auth: AuthContext) {
  return {
    tenantId: auth.user.tenantId,
    userId: auth.user.id,
    branchIds: auth.allowedBranchIds,
    bypassBranch: true,
  };
}

/** بصمة طلب للتدقيق */
export const auditMeta = (meta: { ip: string | null; userAgent: string | null; requestId: string | null }) => ({
  ip: meta.ip,
  userAgent: meta.userAgent,
  requestId: meta.requestId,
});

export { withTenantTx, sha256Hex };
