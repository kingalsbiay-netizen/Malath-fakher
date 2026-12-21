/**
 * رواتب Refresh Token (Opaque) — عائلة تدوير + كشف إعادة الاستخدام:
 *   - الرمز الخام: 32 بايت عشوائية (base64url)
 *   - المخزَّن: SHA-256 hex فقط
 *   - كل جلسة لها family_id؛ عند كل تدوير يُستبدل الرمز، وإذا استُخدم رمز مُستبدل سابقاً
 *     (token reuse) تُبطَل العائلة كلها فوراً.
 */
import { randomBytes, createHash, randomUUID } from 'node:crypto';

export interface RefreshTokenPair {
  raw: string;
  hash: string;
  familyId: string;
}

export const newFamilyId = (): string => randomUUID();

export function generateRefreshToken(familyId?: string): RefreshTokenPair {
  const raw = randomBytes(32).toString('base64url');
  return { raw, hash: hashRefreshToken(raw), familyId: familyId ?? newFamilyId() };
}

export function hashRefreshToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}
