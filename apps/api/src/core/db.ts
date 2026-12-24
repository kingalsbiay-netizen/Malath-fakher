/**
 * طبقة قاعدة البيانات: pool مستخدم app_rw + withTenantTx (RLS context) + withSystemTx (لعمليات تسجيل الدخول)
 * قواعد إلزامية:
 *  - كل استعلام تشغيلي داخل withTenantTx يضبط app.tenant_id / app.user_id / app.branch_ids / app.bypass_branch
 *  - عمليات ما قبل الدخول (users lookup, sessions) تستخدم withSystemTx الذي يضبط tenant_id فقط
 *    مع app_user=null، لكن RLS يسمح بقراءة/كتابة السجل عبر tenant_id = app.tenant_id وليس branch.
 */
import pg from 'pg';
import { env } from './env';

export type QueryResult<T extends pg.QueryResultRow = pg.QueryResultRow> = pg.QueryResult<T>;
export type DbClient = pg.PoolClient;

export interface TenantContext {
  tenantId: string;
  userId: string | null;
  /** أسماء الفروع المسموحة — لتعبئة app.branch_ids */
  branchIds: string[];
  /** true = رؤية جميع الفروع (بلا تقييد app_has_branch) */
  bypassBranch: boolean;
}

const configuredDatabaseUrl =
  (process.env.NODE_ENV === 'test' || process.env.API_TEST_MODE === '1') && process.env.TEST_APP_DATABASE_URL
    ? process.env.TEST_APP_DATABASE_URL
    : env.APP_DATABASE_URL;
let poolConnectionString = configuredDatabaseUrl;
try {
  const url = new URL(configuredDatabaseUrl);
  url.searchParams.delete('sslmode');
  url.searchParams.delete('uselibpqcompat');
  poolConnectionString = url.toString();
} catch {
  // Leave non-URL connection strings unchanged.
}

const pool = new pg.Pool({
  // في وضع اختبار الـ API نستخدم قاعدة الاختبارات (TEST_APP_DATABASE_URL) تلقائياً
  connectionString: poolConnectionString,
  ssl:
    env.APP_DATABASE_URL?.includes('sslmode=require') ||
    env.APP_DATABASE_URL?.includes('.supabase.')
      ? { rejectUnauthorized: false }
      : undefined,
  max: process.env.VERCEL ? 2 : 20,
  idleTimeoutMillis: 30_000,
});

const CTX_SQL = `SELECT set_config('app.tenant_id', $1, true),
                        set_config('app.user_id', $2, true),
                        set_config('app.branch_ids', $3, true),
                        set_config('app.bypass_branch', $4, true)`;

/** يضبط متغيرات جلسة RLS داخل المعاملة الحالية (local = true) */
export async function applyContext(client: DbClient, ctx: TenantContext): Promise<void> {
  await client.query(CTX_SQL, [
    ctx.tenantId,
    ctx.userId ?? '',
    ctx.branchIds.join(','),
    ctx.bypassBranch ? 'on' : 'off',
  ]);
}

/** ينفذ fn داخل معاملة مع سياق RLS لمستأجر/مستخدم/فروع محدد */
export async function withTenantTx<T>(
  ctx: TenantContext,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await applyContext(client, ctx);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * معاملة نظامية (ما قبل تسجيل الدخول / بناء سياق المصادقة): تعرف tenant_id فقط.
 * - bypassBranch = true: لأن الجداول التشغيلية في قاعدة البيانات تفرض app_has_branch(branch_id)
 *   على القراءة أيضاً؛ وبناء سياق المصادقة (قراءة الأدوار/الإسنادات/الفروع، وقراءة/تحديث الجلسات)
 *   يجري قبل معرفة الفروع المسموحة. الأمان هنا من قِبل: (1) شرط tenant_id دائماً (2) الاستعلامات
 *   مقيدة بمعرّف المستخدم/الجلسة المصرّح به (3) لا تستخدم هذه الدالة لأي عملية أعمال بتوتر الفرع.
 * - للعمليات التشغيلية العادية استخدم withTenantTx(ctxFromAuth(auth)) حصراً (RLS الكامل inclusively branch).
 */
export async function withSystemTx<T>(
  tenantId: string,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  return withTenantTx(
    { tenantId, userId: null, branchIds: [], bypassBranch: true },
    fn,
  );
}

/** استعلام قراءة سريع (SELECT فقط) خارج معاملة — يُستخدم لبحث عام مثل الصلاحيات (جدول permissions بلا RLS) */
export async function queryGlobal<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(sql, params);
}

export async function shutdownDb(): Promise<void> {
  await pool.end().catch(() => undefined);
}

export { pool };
