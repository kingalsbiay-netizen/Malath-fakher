/**
 * اتصال قراءة محدود جداً عبر migrator:
 *  - يُستخدم فقط لعمليات ما قبل المصادقة التي يجهل فيها المستأجر:
 *    (1) إيجاد المستأجرين النشطين عند login بلا tenantSlug/refresh token
 *  - لم يُستخدم لأي كتابة أو قراءة بيانات شخصية: فقط id/slug/status من tenants
 *  - راجع ADR-0003: التطبيق يعمل بـ app_rw (RLS)؛ هذا استثناء موثّق ومحدود.
 */
import pg from 'pg';
import { env } from './env';

const migPool = new pg.Pool({
  connectionString:
    (process.env.NODE_ENV === 'test' || process.env.API_TEST_MODE === '1') && process.env.TEST_MIGRATOR_DATABASE_URL
      ? process.env.TEST_MIGRATOR_DATABASE_URL
      : env.MIGRATOR_DATABASE_URL,
  max: 2,
  idleTimeoutMillis: 30_000,
});

export function queryAsMigrator<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return migPool.query<T>(sql, params);
}

export async function shutdownMigratorPool(): Promise<void> {
  await migPool.end().catch(() => undefined);
}
