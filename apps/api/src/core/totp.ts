/**
 * TOTP (RFC 6238) لخطوة التحقق بخطوتين — بـ node crypto فقط (HMAC-SHA1) بلا اعتماديات خارجية.
 * التخزين: سر TOTP مشفّر AES-256-GCM (crypto.encryptSecret) + 10 رموز استرجاع (hash بـ SHA-256).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { encryptSecret, decryptSecret, sha256Hex } from './crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(bytes = 20): string {
  const buf = randomBytes(bytes);
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out; // 32 حرفاً (20 بايت)
}

export function base32Decode(secret: string): Buffer {
  const clean = secret.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('INVALID_BASE32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpCode(secretBase32: string, timeStep: number, digits = 6): string {
  const key = base32Decode(secretBase32);
  const counter = Buffer.alloc(8);
  const big = BigInt(timeStep);
  counter.writeBigUInt64BE(big, 0);
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    (hmac[offset + 1]! << 16) |
    (hmac[offset + 2]! << 8) |
    hmac[offset + 3]!;
  const code = String(binary % 10 ** digits).padStart(digits, '0');
  return code;
}

/** يتحقق مع نافذة انحراف زمني (خطوات 30 ثانية) */
export function verifyTotp(secretBase32: string, token: string, window = 1, nowMs = Date.now()): boolean {
  if (!/^\d{6}$/.test(token)) return false;
  const step = Math.floor(nowMs / 30_000);
  for (let i = -window; i <= window; i++) {
    const expected = totpCode(secretBase32, step + i);
    if (expected.length === token.length && timingSafeEqual(Buffer.from(expected), Buffer.from(token))) {
      return true;
    }
  }
  return false;
}

/** رابط otpauth للعرض في تطبيقات المصادقة (QR) */
export function otpauthUri(params: { issuer: string; account: string; secret: string }): string {
  const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.account)}`;
  return `otpauth://totp/${label}?secret=${params.secret}&issuer=${encodeURIComponent(params.issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export const encryptTotpSecret = encryptSecret;
export const decryptTotpSecret = decryptSecret;

/** 10 رموز استرجاع — تُعرض مرة واحدة فقط ويُخزَّن تجزئتها */
export function generateRecoveryCodes(count = 10): { plain: string[]; hashes: string[] } {
  const plain: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = randomBytes(5).toString('hex').toUpperCase(); // 10 chars
    plain.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return { plain, hashes: plain.map((c) => sha256Hex(c.replace(/-/g, ''))) };
}

export function verifyRecoveryCode(code: string, storedHashes: string[]): boolean {
  const hash = sha256Hex(code.replace(/-/g, '').trim().toUpperCase());
  return storedHashes.includes(hash);
}
