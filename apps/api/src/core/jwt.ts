/**
 * JWT صغير مبني على node crypto (HS256) — بلا تبعيات خارجية:
 *   alg=HS256 ، sub=userId ، tid=tenantId ، sid=sessionId (عائلة الجلسة) ، iat/exp
 * سبب عدم استخدام @nestjs/jwt: تقليل الاعتماديات، ونفس البنية عند الحاجة.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from './env';

export interface AccessTokenPayload {
  sub: string;
  tid: string;
  sid: string;
  iat: number;
  exp: number;
  typ: 'access';
}

const b64url = (input: Buffer | string): string =>
  Buffer.from(input)
    .toString('base64')
    .replace(/=+$/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

const b64urlDecode = (input: string): Buffer =>
  Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function sign(payload: Record<string, unknown>, secret: string): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest();
  return `${header}.${body}.${b64url(sig)}`;
}

function verify(token: string, secret: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('MALFORMED');
  const [h, b, s] = parts as [string, string, string];
  const expected = b64url(createHmac('sha256', secret).update(`${h}.${b}`).digest());
  if (expected.length !== s.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(s))) {
    throw new Error('BAD_SIGNATURE');
  }
  const json = JSON.parse(b64urlDecode(b).toString('utf8')) as Record<string, unknown>;
  return json;
}

export function parseDuration(duration: string): number {
  const m = /^(\d+)([smhd])$/.exec(duration.trim());
  if (!m) return 900; // 15m
  const n = Number(m[1]);
  return n * ({ s: 1, m: 60, h: 3600, d: 86400 }[m[2]!] ?? 1);
}

export function signAccessToken(params: { userId: string; tenantId: string; sessionId: string }): {
  token: string;
  expiresAt: Date;
} {
  const now = Math.floor(Date.now() / 1000);
  const ttl = parseDuration(env.JWT_ACCESS_TTL);
  const payload = {
    sub: params.userId,
    tid: params.tenantId,
    sid: params.sessionId,
    iat: now,
    exp: now + ttl,
    typ: 'access',
  };
  const token = sign(payload, env.JWT_ACCESS_SECRET);
  return { token, expiresAt: new Date((now + ttl) * 1000) };
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const raw = verify(token, env.JWT_ACCESS_SECRET) as unknown as AccessTokenPayload;
  if (raw.typ !== 'access') throw new Error('BAD_TYPE');
  if (typeof raw.exp !== 'number' || raw.exp * 1000 < Date.now()) throw new Error('EXPIRED');
  return raw;
}
