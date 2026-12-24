/**
 * خدمة المصادقة: تسجيل الدخول (بكلمة المرور → 2FA إن كانت مفعلة) + تدوير Refresh Token
 * + إدارة الجلسات + 2FA (TOTP + رموز الاسترجاع) + تغيير كلمة المرور.
 *
 * تدفق الدخول:
 *  1) POST /auth/login { email, password, tenantSlug? } → يتحقق من كلمة المرور (Argon2/scrypt)
 *     - إن كان الحساب مقفلاً: ACCOUNT_LOCKED مع lockedUntil
 *     - إن كانت 2FA مفعلة: ينشئ جلسة stage=2fa_pending ويعيد pending_2fa + tempToken (Access Token مؤقت)
 *     - وإلا: ينشئ جلسة active ويعيد { accessToken, refreshToken, user, branches, permissions }
 *  2) POST /auth/2fa/verify { code } (بـ Bearer token للجلسة المعلقة) → يفعّل الجلسة ويعيد الرموز
 *  3) POST /auth/refresh { refreshToken } → تدوير (reuse → إبطال العائلة)
 */
import { Injectable } from '@nestjs/common';
import { env } from '../../core/env';
import { AppError, pgErrorToAppError } from '../../core/errors';
import { withSystemTx, withTenantTx, type DbClient } from '../../core/db';
import { hashPassword, verifyPassword, encryptSecret, decryptSecret, sha256Hex } from '../../core/crypto';
import { signAccessToken } from '../../core/jwt';
import { generateRefreshToken, hashRefreshToken, newFamilyId } from '../../core/refresh-token';
import {
  generateTotpSecret,
  verifyTotp,
  otpauthUri,
  encryptTotpSecret,
  decryptTotpSecret,
  generateRecoveryCodes,
  verifyRecoveryCode,
} from '../../core/totp';
import { validatePasswordPolicy } from '../../core/password-policy';
import { writeAudit } from '../../core/audit';
import type { AuthContext, ClientMeta } from './access.types';

export interface LoginInput {
  email: string;
  password: string;
  /** اختياري: slug المستأجر — إن لم يُمرَّر يبحث عبر tenants النشطين */
  tenantSlug?: string;
  deviceName?: string;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  user: {
    id: string;
    email: string;
    fullNameAr: string;
    fullNameEn: string | null;
    isOwner: boolean;
    twoFactorEnabled: boolean;
    mustChangePassword: boolean;
    preferredLocale: 'ar' | 'en';
  };
  branches: Array<{ id: string; code: string; nameAr: string; isDefault: boolean }>;
  activeBranchId: string | null;
  permissions: string[];
  maxDiscountPercent: number;
  maxDiscountAmount: number;
}

export interface Pending2faResponse {
  pending2fa: true;
  tempToken: string;
  expiresIn: number;
  message: string;
}

interface UserRow {
  id: string;
  tenant_id: string;
  email: string;
  password_hash: string;
  status: string;
  is_owner: boolean;
  two_factor_enabled: boolean;
  two_factor_secret_encrypted: string | null;
  two_factor_recovery_hashes: unknown;
  failed_login_attempts: number;
  locked_until: Date | null;
  full_name_ar: string;
  full_name_en: string | null;
  preferred_locale: string;
  must_change_password: boolean;
}

@Injectable()
export class AuthService {
  /** يحدد المستأجر من slug أو يبحث عن المستخدم في أول مستأجر مطابق للبريد */
  private async locateUser(email: string, tenantSlug?: string): Promise<{ tenantId: string; user: UserRow } | null> {
    const run = async (client: DbClient) => {
      if (tenantSlug) {
        const tenant = await client.query<{ id: string }>(
          `SELECT id FROM tenants WHERE slug = $1 AND status <> 'suspended' AND deleted_at IS NULL`,
          [tenantSlug],
        );
        const tenantId = tenant.rows[0]?.id;
        if (!tenantId) return null;
        const u = await client.query<UserRow>(
          `SELECT id, tenant_id, email, password_hash, status, is_owner, two_factor_enabled,
                  two_factor_secret_encrypted, two_factor_recovery_hashes, failed_login_attempts, locked_until,
                  full_name_ar, full_name_en, preferred_locale, must_change_password
             FROM users WHERE tenant_id = $1 AND email = $2 AND deleted_at IS NULL`,
          [tenantId, email],
        );
        return u.rows[0] ? { tenantId, user: u.rows[0] } : null;
      }
      const r = await client.query<UserRow>(
        `SELECT id, tenant_id, email, password_hash, status, is_owner, two_factor_enabled,
                two_factor_secret_encrypted, two_factor_recovery_hashes, failed_login_attempts, locked_until,
                full_name_ar, full_name_en, preferred_locale, must_change_password
           FROM users WHERE email = $1 AND deleted_at IS NULL
          ORDER BY created_at ASC LIMIT 1`,
        [email],
      );
      return r.rows[0] ? { tenantId: r.rows[0].tenant_id, user: r.rows[0] } : null;
    };

    // بحث سريع عبر جدول المستأجرين (بلا RLS: tenants لا تُقرأ عبر app_rw إلا بمستأجر معروف)
    // للتسجيل قبل معرفة المستأجر نستخدم اتصال migrator? لا — بل نمر على tenants عبر queryGlobal ثم withSystemTx.
    if (tenantSlug) {
      const t = await withSystemTxForTenantLookup(tenantSlug);
      if (!t) return null;
      return withSystemTx(t, run);
    }
    const tenants = await findActiveTenants();
    for (const tenantId of tenants) {
      const found = await withSystemTx(tenantId, run);
      if (found) return found;
    }
    return null;
  }

  async login(input: LoginInput, meta: ClientMeta): Promise<TokenResponse | Pending2faResponse> {
    const email = input.email.trim().toLowerCase();
    const located = await this.locateUser(email, input.tenantSlug);
    // تأخير ثابت عند عدم وجود المستخدم لتقليل تسريب التوقيت
    if (!located) {
      await new Promise((r) => setTimeout(r, 120));
      throw new AppError('INVALID_CREDENTIALS', 'بيانات الدخول غير صحيحة');
    }
    const { tenantId, user } = located;

    if (user.status !== 'active') throw new AppError('ACCOUNT_DISABLED', 'الحساب غير نشط');
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      throw new AppError('ACCOUNT_LOCKED', 'الحساب مقفل مؤقتاً', {
        lockedUntil: new Date(user.locked_until).toISOString(),
        minutesRemaining: Math.ceil((new Date(user.locked_until).getTime() - Date.now()) / 60000),
      });
    }

    const ok = await verifyPassword(input.password, user.password_hash);
    if (!ok) {
      const attempts = (user.failed_login_attempts ?? 0) + 1;
      const maxAttempts = env.AUTH_LOCKOUT_MAX_ATTEMPTS;
      let lockedUntil: Date | null = null;
      if (attempts >= maxAttempts) {
        lockedUntil = new Date(Date.now() + env.AUTH_LOCKOUT_MINUTES * 60_000);
      }
      await withSystemTx(tenantId, async (c) => {
        await c.query(
          `UPDATE users SET failed_login_attempts = $1, locked_until = $2 WHERE id = $3`,
          [attempts, lockedUntil, user.id],
        );
        await writeAudit(
          c,
          { tenantId, userId: user.id, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
          { action: 'auth.login_failed', entityType: 'user', entityId: user.id, after: { attempts, locked: !!lockedUntil } },
        );
      });
      if (lockedUntil) {
        throw new AppError('ACCOUNT_LOCKED', 'تم قفل الحساب بعد محاولات فاشلة متعددة', {
          lockedUntil: lockedUntil.toISOString(),
          minutesRemaining: env.AUTH_LOCKOUT_MINUTES,
        });
      }
      throw new AppError('INVALID_CREDENTIALS', 'بيانات الدخول غير صحيحة', {
        attemptsRemaining: Math.max(0, maxAttempts - attempts),
      });
    }

    // كلمة المرور صحيحة → إعادة تصفير المحاولات + إنشاء جلسة
    const needs2fa = user.two_factor_enabled && !!user.two_factor_secret_encrypted;
    const familyId = newFamilyId();
    const refresh = generateRefreshToken(familyId);
    const expiresAt = new Date(Date.now() + env.JWT_REFRESH_TTL_DAYS * 86_400_000);
    const stage = needs2fa ? '2fa_pending' : 'active';

    const sessionId = await withSystemTx(tenantId, async (c) => {
      await c.query(
        `UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1`,
        [user.id],
      );
      const s = await c.query<{ id: string }>(
        `INSERT INTO sessions (tenant_id, user_id, refresh_token_hash, family_id, user_agent, ip, device_name, expires_at, last_used_at, stage)
         VALUES ($1, $2, $3, $4, $5, $6::inet, $7, $8, now(), $9)
         RETURNING id`,
        [tenantId, user.id, refresh.hash, familyId, meta.userAgent, meta.ip, input.deviceName ?? null, expiresAt, stage],
      );
      return s.rows[0]!.id;
    });

    if (needs2fa) {
      const { token: tempToken, expiresAt: tempExp } = signAccessToken({
        userId: user.id,
        tenantId,
        sessionId,
      });
      return {
        pending2fa: true,
        tempToken,
        expiresIn: Math.floor((tempExp.getTime() - Date.now()) / 1000),
        message: 'أدخل رمز المصادقة الثنائية',
      };
    }

    // بدون 2FA → الجلسة active فوراً
    await withSystemTx(tenantId, async (c) => {
      await c.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
    });
    return this.buildTokenResponse(tenantId, user.id, sessionId, familyId, refresh.raw);
  }

  async verify2fa(
    session: { tenantId: string; userId: string; sessionId: string; familyId: string },
    code: string,
    meta: ClientMeta,
  ): Promise<TokenResponse> {
    return withSystemTx(session.tenantId, async (c) => {
      const r = await c.query<{
        stage: string;
        two_factor_secret_encrypted: string | null;
        two_factor_recovery_hashes: unknown;
        two_factor_enabled: boolean;
        full_name_ar: string;
        email: string;
      }>(
        `SELECT s.stage, u.two_factor_secret_encrypted, u.two_factor_recovery_hashes, u.two_factor_enabled, u.full_name_ar, u.email
           FROM sessions s JOIN users u ON u.id = s.user_id
          WHERE s.id = $1 AND s.user_id = $2`,
        [session.sessionId, session.userId],
      );
      const row = r.rows[0];
      if (!row) throw new AppError('SESSION_REVOKED', 'الجلسة غير صالحة');
      if (row.stage === 'active') throw new AppError('TWO_FACTOR_REQUIRED', 'الجلسة مفعّلة بالفعل');
      if (!row.two_factor_secret_encrypted) throw new AppError('TWO_FACTOR_NOT_ENROLLED', 'لم تُفعّل المصادقة الثنائية');

      let valid = false;
      const secret = decryptTotpSecret(row.two_factor_secret_encrypted);
      if (/^\d{6}$/.test(code)) valid = verifyTotp(secret, code, env.AUTH_TOTP_WINDOW);
      if (!valid) {
        const hashes = Array.isArray(row.two_factor_recovery_hashes)
          ? (row.two_factor_recovery_hashes as string[])
          : [];
        if (verifyRecoveryCode(code, hashes)) {
          valid = true;
          // استهلاك رمز الاسترجاع
          const remaining = hashes.filter((h) => h !== sha256Hex(code.replace(/-/g, '').trim().toUpperCase()));
          await c.query(`UPDATE users SET two_factor_recovery_hashes = $1::jsonb WHERE id = $2`, [
            JSON.stringify(remaining),
            session.userId,
          ]);
        }
      }
      if (!valid) {
        await writeAudit(
          c,
          { tenantId: session.tenantId, userId: session.userId, ip: meta.ip, userAgent: meta.userAgent },
          { action: 'auth.2fa_failed', entityType: 'session', entityId: session.sessionId },
        );
        throw new AppError('TWO_FACTOR_INVALID', 'رمز التحقق غير صحيح');
      }

      // ترقية الجلسة إلى active + إنشاء refresh token جديد
      const refresh = generateRefreshToken(session.familyId);
      const expiresAt = new Date(Date.now() + env.JWT_REFRESH_TTL_DAYS * 86_400_000);
      await c.query(
        `UPDATE sessions SET stage = 'active', refresh_token_hash = $1, expires_at = $2, last_used_at = now() WHERE id = $3`,
        [refresh.hash, expiresAt, session.sessionId],
      );
      await c.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [session.userId]);
      const tokens = await this.buildTokenResponseInTx(c, session.tenantId, session.userId, session.sessionId, session.familyId, refresh.raw);
      return tokens;
    });
  }

  /** تدوير Refresh Token مع كشف إعادة الاستخدام */
  async refresh(rawToken: string): Promise<TokenResponse> {
    const hash = hashRefreshToken(rawToken);
    // ابحث عن الجلسة بالبصمة عبر كل المستأجرين (استعلام واحد عبر migrator الجدول؟ لا — عبر tenants)
    const tenants = await findActiveTenants();
    for (const tenantId of tenants) {
      const found = await withSystemTx(tenantId, async (c) => {
        const r = await c.query<{
          id: string;
          user_id: string;
          family_id: string;
          stage: string;
          expires_at: Date;
          revoked_at: Date | null;
        }>(
          `SELECT id, user_id, family_id, stage, expires_at, revoked_at FROM sessions
            WHERE refresh_token_hash = $1 AND deleted_at IS NULL`,
          [hash],
        );
        return r.rows[0] ?? null;
      });
      if (!found) continue;

      if (found.revoked_at) {
        // الرمز لعائلة ملغاة/مُدوّرة سابقاً → كشف إعادة استخدام: اقضِ على كامل العائلة
        await withSystemTx(tenantId, async (c) => {
          await c.query(
            `UPDATE sessions SET revoked_at = now(), revoked_reason = 'refresh_reuse' WHERE family_id = $1 AND revoked_at IS NULL`,
            [found.family_id],
          );
          await writeAudit(
            c,
            { tenantId, userId: found.user_id },
            { action: 'auth.refresh_reuse_detected', entityType: 'session', entityId: found.id, after: { familyId: found.family_id } },
          );
        });
        throw new AppError('REFRESH_TOKEN_REUSED', 'أُبطلت الجلسة لكشف إعادة استخدام الرمز');
      }
      if (new Date(found.expires_at).getTime() < Date.now()) {
        throw new AppError('REFRESH_TOKEN_INVALID', 'انتهت صلاحية الجلسة');
      }
      if (found.stage !== 'active') throw new AppError('TWO_FACTOR_REQUIRED', 'أكمل التحقق بخطوتين');

      const next = generateRefreshToken(found.family_id);
      const expiresAt = new Date(Date.now() + env.JWT_REFRESH_TTL_DAYS * 86_400_000);
      return withSystemTx(tenantId, async (c) => {
        // إبطال السجل القديم + إنشاء سجل جديد بنفس العائلة (سجل تدقيق للتدوير)
        const oldRevoked = await c.query(
          `UPDATE sessions SET revoked_at = now(), revoked_reason = 'rotated'
            WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
          [found.id],
        );
        if (oldRevoked.rowCount === 0) {
          // سباق: استُخدم الرمز مرتين في نفس اللحظة → أعد استخدام
          await c.query(
            `UPDATE sessions SET revoked_at = now(), revoked_reason = 'refresh_reuse' WHERE family_id = $1 AND revoked_at IS NULL`,
            [found.family_id],
          );
          throw new AppError('REFRESH_TOKEN_REUSED', 'أُبطلت الجلسة لكشف إعادة استخدام الرمز');
        }
        const ins = await c.query<{ id: string }>(
          `INSERT INTO sessions (tenant_id, user_id, refresh_token_hash, family_id, expires_at, last_used_at, stage)
           VALUES ($1, $2, $3, $4, $5, now(), 'active') RETURNING id`,
          [tenantId, found.user_id, next.hash, found.family_id, expiresAt],
        );
        return this.buildTokenResponseInTx(c, tenantId, found.user_id, ins.rows[0]!.id, found.family_id, next.raw);
      });
    }
    throw new AppError('REFRESH_TOKEN_INVALID', 'رمز التحديث غير صالح');
  }

  async logout(session: { tenantId: string; userId: string; sessionId: string; familyId: string }, meta: ClientMeta): Promise<void> {
    await withSystemTx(session.tenantId, async (c) => {
      await c.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'logout', revoked_by = $1
          WHERE family_id = $2 AND revoked_at IS NULL`,
        [session.userId, session.familyId],
      );
      await writeAudit(
        c,
        { tenantId: session.tenantId, userId: session.userId, ip: meta.ip, userAgent: meta.userAgent, requestId: meta.requestId },
        { action: 'auth.logout', entityType: 'session', entityId: session.sessionId },
      );
    });
  }

  /** قائمة جلسات المستخدم النشطة (إدارة الجلسات) */
  async listSessions(tenantId: string, userId: string) {
    return withSystemTx(tenantId, async (c) => {
      const r = await c.query(
        `SELECT id, family_id, stage, device_name, user_agent, host(ip) AS ip, created_at, last_used_at, expires_at, revoked_at
           FROM sessions WHERE user_id = $1 AND deleted_at IS NULL
          ORDER BY created_at DESC LIMIT 50`,
        [userId],
      );
      return r.rows;
    });
  }

  async revokeSession(tenantId: string, userId: string, sessionId: string, meta: ClientMeta): Promise<void> {
    await withSystemTx(tenantId, async (c) => {
      const r = await c.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'user_revoked', revoked_by = $1
          WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL`,
        [userId, sessionId, userId],
      );
      if (r.rowCount === 0) throw new AppError('NOT_FOUND', 'الجلسة غير موجودة');
      await writeAudit(
        c,
        { tenantId, userId, ip: meta.ip, userAgent: meta.userAgent },
        { action: 'auth.session_revoked', entityType: 'session', entityId: sessionId },
      );
    });
  }

  async revokeAllSessions(tenantId: string, userId: string, meta: ClientMeta, reason = 'user_revoked_all'): Promise<number> {
    return withSystemTx(tenantId, async (c) => {
      const r = await c.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = $1, revoked_by = $2
          WHERE user_id = $3 AND revoked_at IS NULL`,
        [reason, userId, userId],
      );
      await writeAudit(
        c,
        { tenantId, userId, ip: meta.ip, userAgent: meta.userAgent },
        { action: 'auth.sessions_revoked_all', entityType: 'user', entityId: userId, after: { count: r.rowCount } },
      );
      return r.rowCount ?? 0;
    });
  }

  // ───────────────────────── 2FA Enrollment ─────────────────────────

  async setup2fa(tenantId: string, userId: string): Promise<{ secret: string; otpauthUri: string; recoveryCodes: string[] }> {
    return withSystemTx(tenantId, async (c) => {
      const u = await c.query<{ email: string; two_factor_enabled: boolean }>(
        `SELECT email, two_factor_enabled FROM users WHERE id = $1`,
        [userId],
      );
      const row = u.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      if (row.two_factor_enabled) throw new AppError('TWO_FACTOR_ALREADY_ENABLED', 'المصادقة الثنائية مفعّلة مسبقاً');

      const secret = generateTotpSecret();
      const encrypted = encryptTotpSecret(secret);
      const { plain, hashes } = generateRecoveryCodes(10);
      await c.query(
        `UPDATE users SET two_factor_secret_encrypted = $1, two_factor_recovery_hashes = $2::jsonb WHERE id = $3`,
        [encrypted, JSON.stringify(hashes), userId],
      );
      return {
        secret,
        otpauthUri: otpauthUri({ issuer: env.AUTH_2FA_ISSUER, account: row.email, secret }),
        recoveryCodes: plain,
      };
    });
  }

  async enable2fa(tenantId: string, userId: string, code: string, meta: ClientMeta): Promise<{ enabled: true }> {
    return withSystemTx(tenantId, async (c) => {
      const u = await c.query<{ two_factor_secret_encrypted: string | null; two_factor_enabled: boolean }>(
        `SELECT two_factor_secret_encrypted, two_factor_enabled FROM users WHERE id = $1`,
        [userId],
      );
      const row = u.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      if (row.two_factor_enabled) throw new AppError('TWO_FACTOR_ALREADY_ENABLED', 'المصادقة الثنائية مفعّلة مسبقاً');
      if (!row.two_factor_secret_encrypted) throw new AppError('TWO_FACTOR_SETUP_EXPIRED', 'ابدأ إعداد المصادقة الثنائية أولاً');
      const secret = decryptTotpSecret(row.two_factor_secret_encrypted);
      if (!verifyTotp(secret, code, env.AUTH_TOTP_WINDOW)) throw new AppError('TWO_FACTOR_INVALID', 'رمز التحقق غير صحيح');
      await c.query(`UPDATE users SET two_factor_enabled = true WHERE id = $1`, [userId]);
      await writeAudit(
        c,
        { tenantId, userId, ip: meta.ip, userAgent: meta.userAgent },
        { action: 'auth.2fa_enabled', entityType: 'user', entityId: userId },
      );
      return { enabled: true };
    });
  }

  async disable2fa(tenantId: string, userId: string, password: string, code: string, meta: ClientMeta): Promise<{ enabled: false }> {
    return withSystemTx(tenantId, async (c) => {
      const u = await c.query<{ password_hash: string; two_factor_enabled: boolean; two_factor_secret_encrypted: string | null }>(
        `SELECT password_hash, two_factor_enabled, two_factor_secret_encrypted FROM users WHERE id = $1`,
        [userId],
      );
      const row = u.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      if (!row.two_factor_enabled) throw new AppError('TWO_FACTOR_NOT_ENROLLED', 'المصادقة الثنائية غير مفعّلة');
      const pwOk = await verifyPassword(password, row.password_hash);
      if (!pwOk) throw new AppError('INVALID_CREDENTIALS', 'كلمة المرور غير صحيحة');
      const secret = row.two_factor_secret_encrypted ? decryptTotpSecret(row.two_factor_secret_encrypted) : '';
      if (!secret || !verifyTotp(secret, code, env.AUTH_TOTP_WINDOW)) throw new AppError('TWO_FACTOR_INVALID', 'رمز التحقق غير صحيح');
      await c.query(
        `UPDATE users SET two_factor_enabled = false, two_factor_secret_encrypted = NULL, two_factor_recovery_hashes = '[]'::jsonb WHERE id = $1`,
        [userId],
      );
      await writeAudit(
        c,
        { tenantId, userId, ip: meta.ip, userAgent: meta.userAgent },
        { action: 'auth.2fa_disabled', entityType: 'user', entityId: userId },
      );
      return { enabled: false };
    });
  }

  // ───────────────────────── Password change ─────────────────────────

  async changePassword(
    auth: AuthContext,
    input: { currentPassword: string; newPassword: string },
    meta: ClientMeta,
  ): Promise<void> {
    validatePasswordPolicy(input.newPassword);
    const tenantId = auth.user.tenantId;
    const userId = auth.user.id;
    const currentSessionId = auth.sessionId;
    await withSystemTx(tenantId, async (c) => {
      const u = await c.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [userId]);
      const row = u.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      if (!(await verifyPassword(input.currentPassword, row.password_hash))) {
        throw new AppError('INVALID_CREDENTIALS', 'كلمة المرور الحالية غير صحيحة');
      }
      if (await verifyPassword(input.newPassword, row.password_hash)) {
        throw new AppError('PASSWORD_REUSE', 'لا يمكن إعادة استخدام كلمة المرور الحالية');
      }
      const hash = await hashPassword(input.newPassword);
      await c.query(
        `UPDATE users SET password_hash = $1, must_change_password = false WHERE id = $2`,
        [hash, userId],
      );
      // إبطال كل الجلسات الأخرى فقط (نبقي جلسة المستخدم الحالية نشطة — أفضل ممارسة مع تحديث الواجهة)
      await c.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'password_changed'
          WHERE user_id = $1 AND revoked_at IS NULL AND id <> $2`,
        [userId, currentSessionId],
      );
      await writeAudit(
        c,
        { tenantId, userId, ip: meta.ip, userAgent: meta.userAgent },
        { action: 'auth.password_changed', entityType: 'user', entityId: userId },
      );
    });
  }

  async me(auth: { user: { id: string; tenantId: string } }) {
    return this.loadProfile(auth.user.tenantId, auth.user.id);
  }

  private async loadProfile(tenantId: string, userId: string) {
    return withSystemTx(tenantId, async (c) => {
      const u = await c.query(
        `SELECT id, email, full_name_ar, full_name_en, preferred_locale, preferred_theme, is_owner, two_factor_enabled, must_change_password, last_login_at
           FROM users WHERE id = $1`,
        [userId],
      );
      const user = u.rows[0] as Record<string, unknown> | undefined;
      if (!user) throw new AppError('NOT_FOUND', 'المستخدم غير موجود');
      const roles = await c.query(
        `SELECT ubr.branch_id, b.name_ar AS branch_name, b.code AS branch_code, r.id AS role_id, r.code AS role_code, r.name_ar AS role_name, ubr.all_branches
           FROM user_branch_roles ubr
           JOIN branches b ON b.id = ubr.branch_id
           JOIN roles r ON r.id = ubr.role_id
          WHERE ubr.user_id = $1 AND ubr.deleted_at IS NULL AND r.deleted_at IS NULL`,
        [userId],
      );
      return { user, assignments: roles.rows };
    });
  }

  // ───────────────────────── helpers ─────────────────────────

  private async buildTokenResponse(
    tenantId: string,
    userId: string,
    sessionId: string,
    familyId: string,
    refreshRaw: string,
  ): Promise<TokenResponse> {
    return withSystemTx(tenantId, (c) => this.buildTokenResponseInTx(c, tenantId, userId, sessionId, familyId, refreshRaw));
  }

  private async buildTokenResponseInTx(
    c: DbClient,
    tenantId: string,
    userId: string,
    sessionId: string,
    _familyId: string,
    refreshRaw: string,
  ): Promise<TokenResponse> {
    const signed = signAccessToken({ userId, tenantId, sessionId });
    void _familyId;
    const u = await c.query<{
      id: string;
      email: string;
      full_name_ar: string;
      full_name_en: string | null;
      is_owner: boolean;
      two_factor_enabled: boolean;
      must_change_password: boolean;
      preferred_locale: string;
      is_owner_flag?: boolean;
    }>(
      `SELECT id, email, full_name_ar, full_name_en, is_owner, two_factor_enabled, must_change_password, preferred_locale
         FROM users WHERE id = $1`,
      [userId],
    );
    const user = u.rows[0]!;

    const roles = await c.query<{
      branch_id: string;
      role_id: string;
      role_code: string;
      branch_code: string;
      branch_name: string;
      is_default: boolean;
      all_branches: boolean;
      max_discount_percent: string;
      max_discount_amount: string;
    }>(
      `SELECT ubr.branch_id, ubr.role_id, r.code AS role_code, b.code AS branch_code, b.name_ar AS branch_name, b.is_default,
              ubr.all_branches, r.max_discount_percent, r.max_discount_amount
         FROM user_branch_roles ubr
         JOIN branches b ON b.id = ubr.branch_id AND b.deleted_at IS NULL
         JOIN roles r ON r.id = ubr.role_id AND r.deleted_at IS NULL
        WHERE ubr.user_id = $1 AND ubr.deleted_at IS NULL
        ORDER BY ubr.is_primary DESC, ubr.all_branches DESC`,
      [userId],
    );

    // نفس قاعدة الحارس: general_manager/owner يسري دورهما على كل الفروع (ADR-0010)
    const allBranches =
      user.is_owner ||
      roles.rows.some((r) => r.all_branches || r.role_code === 'general_manager' || r.role_code === 'owner');
    let branches: Array<{ id: string; code: string; nameAr: string; isDefault: boolean }>;
    if (allBranches) {
      const b = await c.query<{ id: string; code: string; name_ar: string; is_default: boolean }>(
        `SELECT id, code, name_ar, is_default FROM branches WHERE deleted_at IS NULL ORDER BY is_default DESC, code`,
      );
      branches = b.rows.map((x) => ({ id: x.id, code: x.code, nameAr: x.name_ar, isDefault: x.is_default }));
    } else {
      const seen = new Map<string, { id: string; code: string; nameAr: string; isDefault: boolean }>();
      for (const r of roles.rows) {
        if (!seen.has(r.branch_id)) {
          seen.set(r.branch_id, { id: r.branch_id, code: r.branch_code, nameAr: r.branch_name, isDefault: false });
        }
      }
      branches = [...seen.values()];
    }

    const roleIds = [...new Set(roles.rows.map((r) => r.role_id))];
    let permissions: string[] = [];
    if (roleIds.length > 0) {
      const p = await c.query<{ code: string }>(
        `SELECT DISTINCT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
          WHERE rp.role_id = ANY($1::uuid[]) AND rp.deleted_at IS NULL
          ORDER BY p.code`,
        [roleIds],
      );
      permissions = p.rows.map((x) => x.code);
    }

    const activeBranchId = branches.find((b) => b.isDefault)?.id ?? branches[0]?.id ?? null;
    return {
      accessToken: signed.token,
      refreshToken: refreshRaw,
      tokenType: 'Bearer',
      expiresIn: Math.floor((signed.expiresAt.getTime() - Date.now()) / 1000),
      user: {
        id: user.id,
        email: user.email,
        fullNameAr: user.full_name_ar,
        fullNameEn: user.full_name_en,
        isOwner: user.is_owner,
        twoFactorEnabled: user.two_factor_enabled,
        mustChangePassword: user.must_change_password,
        preferredLocale: (user.preferred_locale as 'ar' | 'en') ?? 'ar',
      },
      branches,
      activeBranchId,
      permissions,
      maxDiscountPercent: roles.rows.reduce((m, r) => Math.max(m, Number(r.max_discount_percent)), 0),
      maxDiscountAmount: roles.rows.reduce((m, r) => Math.max(m, Number(r.max_discount_amount)), 0),
    };
  }
}

// ───────────────────────── helper تنقيب المستأجر ─────────────────────────

async function findActiveTenants(): Promise<string[]> {
  // tenants محمي بـ RLS بمستوى id = app_current_tenant()؛ لاستعلام قائمة المستأجرين نستخدم migrateD
  // الاتصال أحادي المستأجر غير متاح هنا، لذا نستخدم pool migrator للاستعلام الوحيد (بلا تعديل).
  // ملاحظة أمنية: الاستعلام يُرتّب فقط slug/id ولا يُرجع أي بيانات شخصية.
  const { pool: _pool } = await import('../../core/db');
  void _pool;
  const { queryAsMigrator } = await import('../../core/db-migrator');
  const r = await queryAsMigrator<{ id: string }>(
    `SELECT id FROM tenants WHERE status <> 'suspended' AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 50`,
  );
  return r.rows.map((x) => x.id);
}

async function withSystemTxForTenantLookup(slug: string): Promise<string | null> {
  const { queryAsMigrator } = await import('../../core/db-migrator');
  const r = await queryAsMigrator<{ id: string }>(
    `SELECT id FROM tenants WHERE slug = $1 AND status <> 'suspended' AND deleted_at IS NULL`,
    [slug],
  );
  return r.rows[0]?.id ?? null;
}
