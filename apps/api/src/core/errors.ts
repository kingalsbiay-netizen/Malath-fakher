/**
 * نظام الأخطاء الموحّد: { error: { code, message, details?, requestId } }
 * رمز HTTP يشتق من код الخطأ.
 */
import { HttpException, HttpStatus } from '@nestjs/common';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_LOCKED'
  | 'ACCOUNT_DISABLED'
  | 'ACCOUNT_PENDING_2FA'
  | 'TWO_FACTOR_REQUIRED'
  | 'TWO_FACTOR_INVALID'
  | 'TWO_FACTOR_NOT_ENROLLED'
  | 'TWO_FACTOR_ALREADY_ENABLED'
  | 'TWO_FACTOR_SETUP_EXPIRED'
  | 'REFRESH_TOKEN_INVALID'
  | 'REFRESH_TOKEN_REUSED'
  | 'SESSION_REVOKED'
  | 'TOKEN_EXPIRED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'BRANCH_FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_TRANSITION'
  | 'MANUAL_FORBIDDEN'
  | 'REASON_REQUIRED'
  | 'DUPLICATE_EMAIL'
  | 'DUPLICATE_ROLE_CODE'
  | 'DUPLICATE_BRANCH_CODE'
  | 'ROLE_IN_USE'
  | 'SYSTEM_ROLE'
  | 'USER_IS_SELF'
  | 'LAST_OWNER'
  | 'PASSWORD_POLICY'
  | 'PASSWORD_REUSE'
  | 'IP_NOT_ALLOWED'
  | 'INTERNAL_ERROR';

const HTTP: Record<ErrorCode, number> = {
  VALIDATION_ERROR: HttpStatus.UNPROCESSABLE_ENTITY,
  INVALID_CREDENTIALS: HttpStatus.UNAUTHORIZED,
  ACCOUNT_LOCKED: HttpStatus.LOCKED,
  ACCOUNT_DISABLED: HttpStatus.FORBIDDEN,
  ACCOUNT_PENDING_2FA: HttpStatus.ACCEPTED,
  TWO_FACTOR_REQUIRED: HttpStatus.UNAUTHORIZED,
  TWO_FACTOR_INVALID: HttpStatus.UNAUTHORIZED,
  TWO_FACTOR_NOT_ENROLLED: HttpStatus.BAD_REQUEST,
  TWO_FACTOR_ALREADY_ENABLED: HttpStatus.CONFLICT,
  TWO_FACTOR_SETUP_EXPIRED: HttpStatus.BAD_REQUEST,
  REFRESH_TOKEN_INVALID: HttpStatus.UNAUTHORIZED,
  REFRESH_TOKEN_REUSED: HttpStatus.UNAUTHORIZED,
  SESSION_REVOKED: HttpStatus.UNAUTHORIZED,
  TOKEN_EXPIRED: HttpStatus.UNAUTHORIZED,
  UNAUTHENTICATED: HttpStatus.UNAUTHORIZED,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  BRANCH_FORBIDDEN: HttpStatus.FORBIDDEN,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  CONFLICT: HttpStatus.CONFLICT,
  INVALID_TRANSITION: HttpStatus.UNPROCESSABLE_ENTITY,
  MANUAL_FORBIDDEN: HttpStatus.FORBIDDEN,
  REASON_REQUIRED: HttpStatus.UNPROCESSABLE_ENTITY,
  DUPLICATE_EMAIL: HttpStatus.CONFLICT,
  DUPLICATE_ROLE_CODE: HttpStatus.CONFLICT,
  DUPLICATE_BRANCH_CODE: HttpStatus.CONFLICT,
  ROLE_IN_USE: HttpStatus.CONFLICT,
  SYSTEM_ROLE: HttpStatus.BAD_REQUEST,
  USER_IS_SELF: HttpStatus.BAD_REQUEST,
  LAST_OWNER: HttpStatus.CONFLICT,
  PASSWORD_POLICY: HttpStatus.UNPROCESSABLE_ENTITY,
  PASSWORD_REUSE: HttpStatus.UNPROCESSABLE_ENTITY,
  IP_NOT_ALLOWED: HttpStatus.FORBIDDEN,
  INTERNAL_ERROR: HttpStatus.INTERNAL_SERVER_ERROR,
};

export class AppError extends HttpException {
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown> | unknown[]) {
    const status = HTTP[code] ?? HttpStatus.INTERNAL_SERVER_ERROR;
    super({ code, message, details }, status);
    this.code = code;
    this.details = details as Record<string, unknown> | undefined;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/** رمز PostgreSQL → AppError */
export function pgErrorToAppError(err: any): AppError {
  const code = err?.code;
  if (code === '23505') {
    // unique violation — نرفع تفصيلاً حتى يترجمه المتحكم لجواب دقيق
    const constraint = String(err?.constraint ?? '');
    return new AppError('CONFLICT', 'قيمة مكررة', { constraint });
  }
  if (code === '42501') {
    return new AppError('FORBIDDEN', 'صلاحية قاعدة البيانات غير كافية');
  }
  if (code === 'P0001') {
    return new AppError('FORBIDDEN', err?.message ?? 'العملية ممنوعة على هذا الكيان');
  }
  return new AppError('INTERNAL_ERROR', 'خطأ داخلي', { pgCode: code, message: err?.message });
}
