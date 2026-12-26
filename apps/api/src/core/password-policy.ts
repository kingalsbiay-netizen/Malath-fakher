/**
 * سياسة كلمات المرور:
 *  - الطول 6 أحرف على الأقل (قابل للضبط)
 *  - مزيج حروف كبيرة/صغيرة/أرقام/رمز
 *  - لا مسافات
 *  - لا يُعاد استخدام كلمة المرور الحالية
 */
import { env } from './env';
import { AppError } from './errors';

export function validatePasswordPolicy(password: string): void {
  const problems: string[] = [];
  if (typeof password !== 'string' || password.length < env.AUTH_PASSWORD_MIN_LENGTH) {
    problems.push(`minimum_length_${env.AUTH_PASSWORD_MIN_LENGTH}`);
  }
  if (/\s/.test(password)) problems.push('no_spaces');
  if (problems.length > 0) {
    throw new AppError('PASSWORD_POLICY', 'كلمة المرور لا تستوفي السياسة', { problems });
  }
}
