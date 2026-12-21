/**
 * تغيير حالة الوحدة التشغيلية من داخل وحدات الأعمال (الحجوزات / الصيانة) داخل نفس المعاملة.
 * نسخة مشتركة من منطق UnitsService.applyStatusInTx:
 *   - تتحقق من الانتقال عبر آلة الحالة (origin = system أو booking)
 *   - تحدّث units.status + cleaning_status + الحقول المرتبطة بالإيقاف/الإصلاح
 *   - تضيف صفاً في unit_status_history (from/to/changed_by/reason/reference)
 * تعيد { ok, history } أو { ok:false, code, message } دون رفع استثناء (ليقرر المستدعي).
 */
import type { DbClient } from '../../core/db';
import type { ErrorCode } from '../../core/errors';
import {
  evaluateTransition,
  type CleaningStatusValue,
  type TransitionOrigin,
  type UnitStatusValue,
} from '../property/unit-state.machine';

export interface UnitRow {
  id: string;
  branch_id: string;
  code: string;
  status: string;
  cleaning_status: string;
  out_of_order_reason: string | null;
  out_of_order_until: Date | null;
  needs_maintenance: boolean;
}

export type UnitTransitionResult =
  | { ok: true; history: Record<string, unknown> }
  | { ok: false; code: ErrorCode; message: string };

export interface TransitionExtra {
  branchId?: string;
  tenantId: string;
  userId: string | null;
  origin: TransitionOrigin;
  reason?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  outOfOrderUntil?: string | null;
  /** عند الإيقاف: هل يُرفع علم needs_maintenance (افتراضي true) */
  needsMaintenance?: boolean;
  /** عند الإغلاق/الإصلاح: تحديث cleaning_status */
  cleaning?: CleaningStatusValue | null;
}

export async function transitionUnitStatus(
  c: DbClient,
  unit: UnitRow,
  to: UnitStatusValue,
  extra: TransitionExtra,
): Promise<UnitTransitionResult> {
  const rule = evaluateTransition(unit.status as UnitStatusValue, to, extra.origin, extra.reason ?? null);
  if (!rule.allowed) {
    return { ok: false, code: (rule.code ?? 'INVALID_TRANSITION') as ErrorCode, message: rule.message ?? 'انتقال غير مسموح' };
  }
  const reasonText = extra.reason && extra.reason.trim().length >= 3 ? extra.reason.trim() : null;
  const goingOut = to === 'out_of_order' || to === 'maintenance';
  const goingVacant = to === 'vacant_clean' || to === 'vacant_dirty';
  const nextCleaning: CleaningStatusValue | null =
    extra.cleaning ?? (to === 'vacant_dirty' ? 'dirty' : to === 'vacant_clean' ? 'clean' : null);

  const sets: string[] = ['status = $1::unit_status', 'updated_by = $2'];
  const params: unknown[] = [to, extra.userId];
  const push = (v: unknown): string => {
    params.push(v);
    return `$${params.length}`;
  };
  if (goingOut) {
    sets.push(`out_of_order_reason = ${push(reasonText ?? unit.out_of_order_reason ?? null)}`);
    if (extra.needsMaintenance !== false) sets.push('needs_maintenance = true');
    if (extra.outOfOrderUntil !== undefined) sets.push(`out_of_order_until = ${push(extra.outOfOrderUntil)}`);
  }
  if (goingVacant) {
    sets.push('out_of_order_reason = NULL');
    sets.push('out_of_order_until = NULL');
    sets.push('needs_maintenance = false');
  }
  if (nextCleaning) {
    sets.push(`cleaning_status = ${push(nextCleaning)}::cleaning_status`);
    sets.push('cleaning_updated_at = now()');
  }
  const idp = push(unit.id);
  await c.query(`UPDATE units SET ${sets.join(', ')} WHERE id = ${idp}`, params);
  const h = await c.query(
    `INSERT INTO unit_status_history (tenant_id, branch_id, unit_id, from_status, to_status, reason, reference_type, reference_id, changed_by)
     VALUES ($1,$2,$3,$4::unit_status,$5::unit_status,$6,$7,$8,$9) RETURNING *`,
    [
      extra.tenantId,
      unit.branch_id,
      unit.id,
      unit.status,
      to,
      reasonText,
      extra.referenceType ?? null,
      extra.referenceId ?? null,
      extra.userId,
    ],
  );
  return { ok: true, history: h.rows[0] as Record<string, unknown> };
}

export async function loadUnitRow(c: DbClient, unitId: string): Promise<UnitRow | undefined> {
  const r = await c.query(
    `SELECT id, branch_id, code, status, cleaning_status, out_of_order_reason, out_of_order_until, needs_maintenance
       FROM units WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [unitId],
  );
  return r.rows[0] as UnitRow | undefined;
}
