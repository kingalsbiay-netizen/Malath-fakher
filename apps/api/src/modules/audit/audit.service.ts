/**
 * خدمة قراءة/تصدير سجل التدقيق: بحث، تصفية، ترقيم صفحات، وتصدير CSV وحزمة JSON.
 * القراءة تمرّ بـ withTenantTx(ctx من Auth) فتُطبَّق RLS (المستأجر + الفروع المسموحة).
 * الجدول إضافي فقط — لا توجد عمليات تعديل/حذف أصلاً (لا في الكود ولا في صلاحيات قاعدة البيانات).
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { ctxFromAuth } from '../../core/guards';
import type { AuthContext } from '../access/access.types';

export interface AuditFilter {
  search?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  userId?: string;
  branchId?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

@Injectable()
export class AuditService {
  private buildWhere(filter: AuditFilter, startIndex = 1): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    const where: string[] = ['1=1'];
    const push = (v: unknown): string => {
      params.push(v);
      return `$${startIndex + params.length - 1}`;
    };
    if (filter.search) {
      const like = push(`%${filter.search}%`);
      where.push(`(action ILIKE ${like} OR entity_type ILIKE ${like} OR coalesce(entity_id::text,'') LIKE ${like} OR coalesce(request_id,'') ILIKE ${like})`);
    }
    if (filter.action) where.push(`action = ${push(filter.action)}`);
    if (filter.entityType) where.push(`entity_type = ${push(filter.entityType)}`);
    if (filter.entityId) where.push(`entity_id = ${push(filter.entityId)}::uuid`);
    if (filter.userId) where.push(`user_id = ${push(filter.userId)}::uuid`);
    if (filter.branchId) where.push(`branch_id = ${push(filter.branchId)}::uuid`);
    if (filter.from) where.push(`created_at >= ${push(filter.from)}::timestamptz`);
    if (filter.to) where.push(`created_at <= ${push(filter.to)}::timestamptz`);
    return { sql: where.join(' AND '), params };
  }

  async list(auth: AuthContext, filter: AuditFilter) {
    const page = Math.max(1, filter.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filter.pageSize ?? 50));
    const offset = (page - 1) * pageSize;
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const { sql: whereSql, params } = this.buildWhere(filter);
      const total = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM audit_logs WHERE ${whereSql}`, params);
      const rows = await c.query(
        `SELECT id, tenant_id, branch_id, user_id, action, entity_type, entity_id, before_data, after_data,
                host(ip) AS ip, user_agent, request_id, created_at
           FROM audit_logs WHERE ${whereSql}
          ORDER BY created_at DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, offset],
      );
      const t = Number(total.rows[0]!.n);
      return {
        data: rows.rows,
        meta: { page, pageSize, total: t, totalPages: Math.max(1, Math.ceil(t / pageSize)) },
      };
    });
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, tenant_id, branch_id, user_id, action, entity_type, entity_id, before_data, after_data,
                host(ip) AS ip, user_agent, request_id, created_at
           FROM audit_logs WHERE id = $1 LIMIT 1`,
        [id],
      );
      return r.rows[0] ?? null;
    });
  }

  /** تصدير CSV مع ترويسة sanitization ضد CSV Injection */
  async exportCsv(auth: AuthContext, filter: AuditFilter, limit = 10_000): Promise<string> {
    const rows = await withTenantTx(ctxFromAuth(auth), async (c) => {
      const { sql: whereSql, params } = this.buildWhere(filter);
      const r = await c.query(
        `SELECT created_at, action, entity_type, entity_id, user_id, branch_id, host(ip) AS ip, user_agent, request_id,
                before_data, after_data
           FROM audit_logs WHERE ${whereSql}
          ORDER BY created_at DESC LIMIT $${params.length + 1}`,
        [...params, limit],
      );
      return r.rows as Record<string, unknown>[];
    });
    const esc = (v: unknown): string => {
      let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      // CSV injection protection: أي خلية تبدأ بـ = + - @ تُسبق بعلامة اقتباس
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
      return s;
    };
    const cols = ['created_at', 'action', 'entity_type', 'entity_id', 'user_id', 'branch_id', 'ip', 'user_agent', 'request_id', 'before_data', 'after_data'];
    const lines = [cols.join(',')];
    for (const row of rows) lines.push(cols.map((col) => esc(row[col])).join(','));
    return `\ufeff${lines.join('\r\n')}`;
  }

  async stats(auth: AuthContext, days = 30) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT action, count(*)::int AS count FROM audit_logs
          WHERE created_at >= now() - ($1 || ' days')::interval
          GROUP BY action ORDER BY count DESC LIMIT 20`,
        [String(days)],
      );
      const byUser = await c.query(
        `SELECT user_id, count(*)::int AS count FROM audit_logs
          WHERE created_at >= now() - ($1 || ' days')::interval AND user_id IS NOT NULL
          GROUP BY user_id ORDER BY count DESC LIMIT 10`,
        [String(days)],
      );
      return { topActions: r.rows, topUsers: byUser.rows };
    });
  }
}
