/**
 * خدمة التدقيق (Audit Log) — تكتب صفاً في audit_logs داخل نفس معاملة العملية
 * حتى لو تراجعت العملية يتراجع السجل معها (نزاهة السجل) — أو خارجها لأحداث مثل فشل الدخول (ctx.system).
 * ملاحظة: جدول audit_logs إضافي فقط (RLS: INSERT/SELECT) — لا تعديل/حذف.
 */
import type { DbClient } from './db';

export interface AuditContext {
  tenantId: string;
  branchId?: string | null;
  userId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string | null;
}

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
}

const REDACTED_KEYS = /password|secret|token|hash|otp|recovery/i;

/** تنقيح عميق للحقول الحسّاسة قبل التخزين */
export function redact(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACTED_KEYS.test(k) ? '[REDACTED]' : redact(v);
    }
    return out;
  }
  return value;
}

export async function writeAudit(
  client: DbClient,
  ctx: AuditContext,
  entry: AuditEntry,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (tenant_id, branch_id, user_id, action, entity_type, entity_id, before_data, after_data, ip, user_agent, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::inet, $10, $11)`,
    [
      ctx.tenantId,
      ctx.branchId ?? null,
      ctx.userId ?? null,
      entry.action,
      entry.entityType,
      entry.entityId ?? null,
      entry.before === undefined ? null : JSON.stringify(redact(entry.before)),
      entry.after === undefined ? null : JSON.stringify(redact(entry.after)),
      ctx.ip ?? null,
      ctx.userAgent ?? null,
      ctx.requestId ?? null,
    ],
  );
}
