import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { config as loadEnv } from 'dotenv';
import { Client, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { T } from '../src/seed-ids.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.resolve(here, '../../../.env') });
loadEnv();

export { T, Client, Pool };
export type { PoolClient };

export const MIG_URL =
  process.env.TEST_MIGRATOR_DATABASE_URL ??
  process.env.MIGRATOR_DATABASE_URL ??
  'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher_test';
export const APP_URL =
  process.env.TEST_APP_DATABASE_URL ??
  process.env.APP_DATABASE_URL ??
  'postgresql://app_rw:change-me-app-rw@localhost:5432/malaz_fakher_test';

export type Ctx = { tenantId: string; userId?: string; branchIds?: readonly string[]; bypass?: boolean };

export const CTX_SQL = `SELECT set_config('app.tenant_id', $1, true),
                        set_config('app.user_id', $2, true),
                        set_config('app.branch_ids', $3, true),
                        set_config('app.bypass_branch', $4, true)`;

export const ctxParams = (ctx: Ctx): string[] => [
  ctx.tenantId,
  ctx.userId ?? '',
  (ctx.branchIds ?? []).join(','),
  ctx.bypass ? 'on' : 'off',
];

/** ينفّذ fn داخل معاملة واحدة على اتصال app_rw مع ضبط متغيرات RLS (ثم COMMIT) */
export async function withCtx<T>(pool: Pool, ctx: Ctx, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(CTX_SQL, ctxParams(ctx));
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/** ينفّذ fn داخل معاملة على اتصال migrator ثم يتراجع دائماً (لا يترك أثراً) */
export async function withRollback<T>(client: Client, fn: (c: Client) => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
  }
}

export function pgCode(err: unknown): string | undefined {
  return (err as { code?: string } | null)?.code;
}

/** توقع فشل عبارة برمز SQLSTATE محدد مع الحفاظ على المعاملة (Savepoint) */
export async function expectPgError(
  c: Client | PoolClient,
  sql: string,
  params: unknown[],
  code: string,
): Promise<void> {
  const sp = `sp_${Math.random().toString(36).slice(2, 10)}`;
  await c.query(`SAVEPOINT ${sp}`);
  try {
    await c.query(sql, params);
  } catch (err) {
    await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
    if (pgCode(err) !== code) {
      throw new Error(`توقع رمز ${code} لكن وصل ${pgCode(err)}: ${(err as Error).message}`);
    }
    return;
  }
  await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
  throw new Error(`توقع فشل العبارة برمز ${code} لكنها نجحت`);
}

const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Riyadh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** يوم بتوقيت الرياض بإزاحة أيام (YYYY-MM-DD) */
export function riyadhDay(offset = 0): string {
  const base = Date.parse(`${dayFmt.format(new Date())}T00:00:00+03:00`);
  return dayFmt.format(new Date(base + offset * 86_400_000));
}
/** لحظة بتوقيت الرياض بصيغة ISO */
export const at = (offset: number, time = '14:00'): string => `${riyadhDay(offset)}T${time}:00+03:00`;

/** ينشئ حجزاً بسيطاً (للتجهيزات) ويعيد معرفه ورقمه */
export async function newReservation(
  c: Client | PoolClient,
  opts: { branchId?: string; tenantId?: string; checkIn: string; checkOut: string; status?: string; id?: string },
): Promise<{ id: string; number: string }> {
  const id = opts.id ?? randomUUID();
  const tenantId = opts.tenantId ?? T.TENANT;
  const branchId = opts.branchId ?? T.BRANCH_RUH;
  const n = await c.query<{ n: string }>('SELECT next_document_number($1, $2) AS n', [branchId, 'reservation']);
  const nights = Math.max(1, Math.round((Date.parse(opts.checkOut) - Date.parse(opts.checkIn)) / 86_400_000));
  await c.query(
    `INSERT INTO reservations (id, tenant_id, branch_id, reservation_number, booking_type, status, rental_mode, check_in, check_out, nights)
     VALUES ($1, $2, $3, $4, 'individual', $5, 'daily', $6, $7, $8)`,
    [id, tenantId, branchId, n.rows[0]!.n, opts.status ?? 'confirmed', opts.checkIn, opts.checkOut, nights],
  );
  return { id, number: n.rows[0]!.n };
}

/** ينشئ وحدة حجز (يرمي الخطأ إن وُجد) */
export async function insertReservationUnit(
  c: Client | PoolClient,
  opts: {
    tenantId?: string;
    branchId?: string;
    reservationId: string;
    unitId: string;
    checkIn: string;
    checkOut: string;
    status?: string;
    id?: string;
  },
): Promise<string> {
  const id = opts.id ?? randomUUID();
  await c.query(
    `INSERT INTO reservation_units (id, tenant_id, branch_id, reservation_id, unit_id, status, check_in, check_out, nights, rate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 450)`,
    [
      id,
      opts.tenantId ?? T.TENANT,
      opts.branchId ?? T.BRANCH_RUH,
      opts.reservationId,
      opts.unitId,
      opts.status ?? 'reserved',
      opts.checkIn,
      opts.checkOut,
    ],
  );
  return id;
}
