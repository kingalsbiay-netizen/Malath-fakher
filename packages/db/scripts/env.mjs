// تحميل متغيرات البيئة من جذر المستودع + مسارات مشتركة
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
export const dbRoot = path.resolve(here, '..');
export const repoRoot = path.resolve(dbRoot, '..', '..');

const envFile = path.join(repoRoot, '.env');
if (fs.existsSync(envFile)) dotenv.config({ path: envFile });
else dotenv.config();

export const env = process.env;

/** يبني رابط اتصال من أجزاء مع ترميز كلمة المرور */
export function buildUrl({ user, password, host = 'localhost', port = '5432', database }) {
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

/** يستبدل اسم القاعدة في رابط اتصال موجود */
export function withDatabase(url, database) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}
