/**
 * التشفير: AES-256-GCM للحقول الحساسة + Blind Index HMAC-SHA256
 * + تجزئة كلمات المرور: Argon2id إن توفرت الحزمة، وإلا scrypt (N=32768,r=8,p=1) القياسية في Node.
 *
 * ملاحظة توافق: صيغة الـ Seed هي scrypt$N$r$p$salt$hash، والتحقق يدعم كلتيهما،
 * فيمكن تشغيل النظام بلا أي اعتماد أصلي (native) — كما تتطلب بيئة التطوير الحالية.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { env } from './env';

type ScryptOpts = { N?: number; r?: number; p?: number; maxmem?: number };
const scryptAsync = (password: string, salt: Buffer, keylen: number, opts: ScryptOpts): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, opts, (err, derivedKey) => (err ? reject(err) : resolve(derivedKey)));
  });

/** Argon2id اختياري: يُحمَّل ديناميكياً عند توفره */
type Argon2Like = {
  hash(pw: string, opts: Record<string, unknown>): Promise<string>;
  verify(hash: string, pw: string): Promise<boolean>;
  argon2id: number;
};
let argon2Mod: Argon2Like | null | undefined;

async function loadArgon2(): Promise<Argon2Like | null> {
  if (argon2Mod !== undefined) return argon2Mod;
  try {
    const mod = (await import('argon2')) as unknown as { default?: Argon2Like } & Argon2Like;
    argon2Mod = mod.default ?? mod;
  } catch {
    argon2Mod = null;
  }
  return argon2Mod;
}

function deriveKey(secret: string): Buffer {
  // يسمح بتمرير base64 32 بايت مباشرة، وإلا يشتق مفتاح 32 بايت بـ SHA-256
  try {
    const buf = Buffer.from(secret, 'base64');
    if (buf.length === 32) return buf;
  } catch {
    /* fallthrough */
  }
  return createHash('sha256').update(secret, 'utf8').digest();
}

const SECRET_KEY = deriveKey(env.ENCRYPTION_KEY);

/** AES-256-GCM → صيغة iv_b64:tag_b64:cipher_b64 المتوافقة مع ما يستخدمه الـ Seed */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', SECRET_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

export function decryptSecret(payload: string): string {
  const [ivB64, tagB64, cipherB64] = payload.split(':');
  if (!ivB64 || !tagB64 || !cipherB64) throw new Error('INVALID_ENCRYPTED_PAYLOAD');
  const decipher = createDecipheriv('aes-256-gcm', SECRET_KEY, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(cipherB64, 'base64')), decipher.final()]).toString('utf8');
}

/** Blind Index للبحث التطابقي الآمن (لأرقام الهوية) */
export function blindIndex(value: string): string {
  return createHmac('sha256', env.BLIND_INDEX_KEY)
    .update(value.replace(/\s+/g, '').toUpperCase())
    .digest('hex');
}

/**
 * تجزئة كلمة المرور:
 *  - Argon2id (المفضّل) إن توفرت الحزمة الأصلية
 *  - وإلا scrypt$32768$8$1$salt$hash (متوافقة مع الـ Seed وتُقرأ بنفس الصيغة)
 */
export async function hashPassword(password: string): Promise<string> {
  const a = await loadArgon2();
  if (a) {
    return a.hash(password, { type: a.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
  }
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * التحقق من كلمة المرور — يدعم صيغتين:
 *  - argon2id (لاستيراد تجزئات argon2 عند توفر الحزمة)
 *  - scrypt$N$r$p$saltB64$hashB64 (صيغة الـ Seed وكل التجزئات الافتراضية)
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (!stored) return false;
  if (stored.startsWith('$argon2')) {
    const a = await loadArgon2();
    if (!a) return false;
    try {
      return await a.verify(stored, password);
    } catch {
      return false;
    }
  }
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4] ?? '', 'base64');
    const expected = Buffer.from(parts[5] ?? '', 'base64');
    try {
      const actual = scryptSync(password, salt, expected.length, { N, r, p, maxmem: 128 * 1024 * 1024 });
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }
  return false;
}

/** SHA-256 hex (لمقارنة التجزئة أو بصمة المفاتيح) */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** مقارنة آمنة ضد هجوم الوقت */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
