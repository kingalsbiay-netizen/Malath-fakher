/**
 * إعدادات البيئة المشتركة لخادم ملاذ فاخر
 * تحميل .env من جذر المستودع (apps/api/../../.env)
 */
import fs from 'node:fs';
import path from 'node:path';

function loadDotEnv(): void {
  // __dirname في CommonJS: dist/core → ../../.. = جذر المستودع؛ في src/core كذلك ../../..
  const here = __dirname;
  const candidates = [
    path.resolve(here, '..', '..', '..', '..', '.env'),
    path.resolve(here, '..', '..', '..', '.env'),
    path.resolve(process.cwd(), '.env'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const key = m[1]!;
      let value = m[2]!.trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
    break;
  }
}
loadDotEnv();

if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') {
  const required = [
    'APP_DATABASE_URL',
    'MIGRATOR_DATABASE_URL',
    'JWT_ACCESS_SECRET',
    'ENCRYPTION_KEY',
    'BLIND_INDEX_KEY',
    'FIELD_ENCRYPTION_KEY',
  ];
  const invalid = required.filter((key) => {
    const value = process.env[key]?.trim();
    return !value || /change-me|malaz-dev/i.test(value);
  });
  if (invalid.length > 0) {
    throw new Error(`Missing or unsafe production environment variables: ${invalid.join(', ')}`);
  }
}

const num = (v: string | undefined, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const env = {
  NODE_ENV: process.env.NODE_ENV ?? 'development',
  API_PORT: num(process.env.API_PORT, 4000),
  API_PREFIX: process.env.API_PREFIX ?? 'api/v1',

  APP_DATABASE_URL:
    process.env.APP_DATABASE_URL ??
    'postgresql://app_rw:change-me-app-rw@localhost:5432/malaz_fakher',
  MIGRATOR_DATABASE_URL:
    process.env.MIGRATOR_DATABASE_URL ??
    'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher',

  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET ?? 'change-me-access-secret-min-32-bytes-dev',
  JWT_ACCESS_TTL: process.env.JWT_ACCESS_TTL ?? '15m',
  JWT_REFRESH_TTL_DAYS: num(process.env.JWT_REFRESH_TTL_DAYS, 30),

  // تشفير أسرار TOTP وحقول التكاملات (AES-256-GCM) — 32 بايت base64 أو نص يُشتق منه مفتاح
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY ?? 'change-me-32-bytes-base64-dev',
  BLIND_INDEX_KEY: process.env.BLIND_INDEX_KEY ?? 'change-me-blind-index-key-dev',
  FIELD_ENCRYPTION_KEY: process.env.FIELD_ENCRYPTION_KEY ?? 'malaz-dev-field-encryption-key',

  AUTH_LOCKOUT_MAX_ATTEMPTS: num(process.env.AUTH_LOCKOUT_MAX_ATTEMPTS, 5),
  AUTH_LOCKOUT_MINUTES: num(process.env.AUTH_LOCKOUT_MINUTES, 15),
  AUTH_PASSWORD_MIN_LENGTH: num(process.env.AUTH_PASSWORD_MIN_LENGTH, 10),
  AUTH_2FA_ISSUER: process.env.AUTH_2FA_ISSUER ?? 'Malaz Fakher',
  AUTH_TOTP_WINDOW: num(process.env.AUTH_TOTP_WINDOW, 1),
} as const;

export type AppEnv = typeof env;
