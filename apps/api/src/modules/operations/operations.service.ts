/**
 * وحدة العمليات — المرحلة 4 (4.5 حالة الوحدات وخدمة الغرف):
 *  - التدبير المنزلي (housekeeping_tasks): إنشاء/إسناد/أولوية/بدء/إنهاء/إلغاء + تنبيهات مغادرة النزلاء
 *  - الصيانة (maintenance_tickets): بلاغات مع إيقاف الوحدة تلقائياً (out_of_order) واستعادتها عند الإغلاق
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx, type DbClient } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import type { AuthContext } from '../access/access.types';
import { loadUnitRow, transitionUnitStatus } from '../frontdesk/unit-status';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HK_TASK_TYPES = ['checkout_clean', 'stayover_clean', 'deep_clean', 'inspection', 'turndown', 'other'];
const HK_STATUSES = ['pending', 'in_progress', 'done', 'cancelled'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const MT_STATUSES = ['open', 'in_progress', 'resolved', 'closed'];

@Injectable()
export class OperationsService {
  // ═══════════════════════════ التدبير المنزلي ═══════════════════════════
  async listHousekeeping(auth: AuthContext, q: { status?: string; priority?: string; taskType?: string; unitId?: string; assignedTo?: string; date?: string; branchId?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['h.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.status) where.push(`h.status = ${add(q.status)}::housekeeping_status`);
      if (q.priority) where.push(`h.priority = ${add(q.priority)}::priority_level`);
      if (q.taskType) where.push(`h.task_type = ${add(q.taskType)}::housekeeping_task_type`);
      if (q.unitId && UUID_RE.test(q.unitId)) where.push(`h.unit_id = ${add(q.unitId)}`);
      if (q.assignedTo && UUID_RE.test(q.assignedTo)) where.push(`h.assigned_to = ${add(q.assignedTo)}`);
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`h.branch_id = ${add(q.branchId)}`);
      if (q.date) where.push(`(h.due_at AT TIME ZONE 'Asia/Riyadh')::date = ${add(q.date)}::date`);
      const r = await c.query(
        `SELECT h.id, h.branch_id, br.name_ar AS branch_name, h.unit_id, u.code AS unit_code, ut.name_ar AS unit_type_name,
                h.task_type, h.status, h.priority, h.assigned_to, usr.full_name_ar AS assigned_to_name,
                h.reservation_id, h.stay_id, h.notes, h.due_at, h.started_at, h.completed_at, h.created_at,
                u.status AS unit_status, u.cleaning_status AS unit_cleaning_status, f.floor_number
           FROM housekeeping_tasks h
           JOIN units u ON u.id = h.unit_id
           JOIN unit_types ut ON ut.id = u.unit_type_id
           JOIN floors f ON f.id = u.floor_id
           JOIN branches br ON br.id = h.branch_id
           LEFT JOIN users usr ON usr.id = h.assigned_to
          WHERE ${where.join(' AND ')}
          ORDER BY CASE h.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                   h.due_at NULLS LAST, h.created_at`,
        params,
      );
      const byStatus: Record<string, number> = {};
      const byPriority: Record<string, number> = {};
      for (const row of r.rows as Array<Record<string, any>>) {
        byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
        byPriority[row.priority] = (byPriority[row.priority] ?? 0) + 1;
      }
      return { rows: r.rows, counts: { total: r.rows.length, byStatus, byPriority } };
    });
  }

  /** تنبيهات مغادرة النزلاء: مهام تنظيف مرتبطة بمغادرة اليوم + مغادرون بلا مهمة */
  async departureAlerts(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT s.id AS stay_id, s.reservation_id, s.unit_id, u.code AS unit_code,
                s.actual_check_out, s.expected_check_out,
                NULLIF(trim(coalesce(g.first_name_ar,'') || ' ' || coalesce(g.family_name_ar,'')), '') AS guest_name,
                h.id AS task_id, h.status AS task_status, h.priority AS task_priority
           FROM stays s
           JOIN units u ON u.id = s.unit_id
           LEFT JOIN guests g ON g.id = s.guest_id
           LEFT JOIN LATERAL (
             SELECT id, status, priority FROM housekeeping_tasks
              WHERE stay_id = s.id AND deleted_at IS NULL AND status IN ('pending', 'in_progress')
              ORDER BY created_at DESC LIMIT 1
           ) h ON true
          WHERE s.deleted_at IS NULL AND s.status = 'checked_out'
            AND s.actual_check_out >= date_trunc('day', now() AT TIME ZONE 'Asia/Riyadh') AT TIME ZONE 'Asia/Riyadh'
          ORDER BY s.actual_check_out DESC`,
      );
      const pending = r.rows.filter((x: any) => !x.task_id);
      return { departures: r.rows, missingTask: pending.length, alerts: pending };
    });
  }

  async createHousekeeping(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const taskType = String(input.task_type ?? 'checkout_clean');
    if (!HK_TASK_TYPES.includes(taskType)) throw new AppError('VALIDATION_ERROR', 'نوع مهمة التنظيف غير صالح');
    const priority = String(input.priority ?? 'medium');
    if (!PRIORITIES.includes(priority)) throw new AppError('VALIDATION_ERROR', 'الأولوية غير صالحة');
    if (!input.unit_id || !UUID_RE.test(String(input.unit_id))) throw new AppError('VALIDATION_ERROR', 'الوحدة مطلوبة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const unit = await c.query<{ id: string; branch_id: string; code: string }>(`SELECT id, branch_id, code FROM units WHERE id = $1 AND deleted_at IS NULL`, [input.unit_id]);
      if (!unit.rows[0]) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
      if (input.assigned_to) {
        const u = await c.query(`SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND status = 'active'`, [input.assigned_to]);
        if (!u.rows[0]) throw new AppError('NOT_FOUND', 'المستخدم المسنَد غير موجود');
      }
      const r = await c.query(
        `INSERT INTO housekeeping_tasks (tenant_id, branch_id, unit_id, task_type, status, priority, assigned_to, reservation_id, stay_id, notes, due_at, created_by, updated_by)
         VALUES ($1,$2,$3,$4::housekeeping_task_type,'pending',$5::priority_level,$6,$7,$8,$9,$10,$11,$11)
         RETURNING id, unit_id, task_type, status, priority, assigned_to, reservation_id, stay_id, notes, due_at, created_at`,
        [
          auth.user.tenantId, unit.rows[0].branch_id, input.unit_id, taskType, priority, input.assigned_to ?? null,
          input.reservation_id ?? null, input.stay_id ?? null, input.notes ?? null, input.due_at ?? null, auth.user.id,
        ],
      );
      // عند إنشاء مهمة تنظيف: وحدة شاغرة نظيفة مع مهمة تنظيف → تصبح متسخة (vacant_dirty)
      if (taskType === 'checkout_clean' || taskType === 'deep_clean') {
        const u = await loadUnitRow(c, String(input.unit_id));
        if (u && u.status === 'vacant_clean') {
          await transitionUnitStatus(c, u, 'vacant_dirty', {
            tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system', referenceType: 'housekeeping_task',
            referenceId: (r.rows[0] as { id: string }).id, cleaning: 'dirty',
          });
        }
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: unit.rows[0].branch_id, userId: auth.user.id, ...meta }, {
        action: 'housekeeping.created', entityType: 'housekeeping_task', entityId: (r.rows[0] as { id: string }).id,
        after: { unit_id: input.unit_id, task_type: taskType, priority },
      });
      return r.rows[0];
    });
  }

  async updateHousekeeping(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM housekeeping_tasks WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'المهمة غير موجودة');
      const task = cur.rows[0] as Record<string, any>;
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.assigned_to !== undefined) {
        if (input.assigned_to) {
          const u = await c.query(`SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND status = 'active'`, [input.assigned_to]);
          if (!u.rows[0]) throw new AppError('NOT_FOUND', 'المستخدم المسنَد غير موجود');
          sets.push(`assigned_to = ${push(input.assigned_to)}`);
        } else sets.push('assigned_to = NULL');
      }
      if (input.priority !== undefined) {
        if (!PRIORITIES.includes(String(input.priority))) throw new AppError('VALIDATION_ERROR', 'الأولوية غير صالحة');
        sets.push(`priority = ${push(input.priority)}::priority_level`);
      }
      if (input.status !== undefined) {
        const st = String(input.status);
        if (!HK_STATUSES.includes(st)) throw new AppError('VALIDATION_ERROR', 'حالة المهمة غير صالحة');
        sets.push(`status = ${push(st)}::housekeeping_status`);
        if (st === 'in_progress') sets.push('started_at = COALESCE(started_at, now())');
        if (st === 'done') sets.push(`completed_at = now()`);
      }
      if (input.notes !== undefined) sets.push(`notes = ${push(input.notes)}`);
      if (input.due_at !== undefined) sets.push(`due_at = ${push(input.due_at)}`);
      if (!sets.length) throw new AppError('VALIDATION_ERROR', 'لا توجد تغييرات');
      sets.push(`updated_by = ${push(auth.user.id)}`);
      params.push(id);
      const r = await c.query(`UPDATE housekeeping_tasks SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, unit_id, status, priority, assigned_to, started_at, completed_at, notes, due_at`, params);
      // عند إتمام مهمة تنظيف: تحديث حالة تنظيف الوحدة (clean) وإن كانت شاغرة متسخة → شاغرة نظيفة
      if (String(input.status) === 'done') {
        const u = await loadUnitRow(c, task.unit_id);
        if (u && (u.status === 'vacant_dirty' || u.status === 'vacant_clean')) {
          if (u.status === 'vacant_dirty') {
            await transitionUnitStatus(c, u, 'vacant_clean', {
              tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system', referenceType: 'housekeeping_task', referenceId: id, cleaning: 'clean',
            });
          } else {
            await c.query(`UPDATE units SET cleaning_status = 'clean', cleaning_updated_at = now(), updated_by = $2 WHERE id = $1`, [task.unit_id, auth.user.id]);
          }
        }
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: task.branch_id, userId: auth.user.id, ...meta }, {
        action: 'housekeeping.updated', entityType: 'housekeeping_task', entityId: id, before: { status: task.status, priority: task.priority, assigned_to: task.assigned_to }, after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async startHousekeeping(auth: AuthContext, id: string, meta: Meta) {
    return this.updateHousekeeping(auth, id, { status: 'in_progress' }, meta);
  }

  async completeHousekeeping(auth: AuthContext, id: string, notes: string | undefined, meta: Meta) {
    return this.updateHousekeeping(auth, id, { status: 'done', ...(notes !== undefined ? { notes } : {}) }, meta);
  }

  async cancelHousekeeping(auth: AuthContext, id: string, meta: Meta) {
    return this.updateHousekeeping(auth, id, { status: 'cancelled' }, meta);
  }

  // ═══════════════════════════ الصيانة ═══════════════════════════
  async listMaintenance(auth: AuthContext, q: { status?: string; severity?: string; unitId?: string; assignedTo?: string; branchId?: string; search?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['m.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.status) where.push(`m.status = ${add(q.status)}::maintenance_status`);
      if (q.severity) where.push(`m.severity = ${add(q.severity)}::priority_level`);
      if (q.unitId && UUID_RE.test(q.unitId)) where.push(`m.unit_id = ${add(q.unitId)}`);
      if (q.assignedTo && UUID_RE.test(q.assignedTo)) where.push(`m.assigned_to = ${add(q.assignedTo)}`);
      if (q.branchId && UUID_RE.test(q.branchId)) where.push(`m.branch_id = ${add(q.branchId)}`);
      if (q.search?.trim()) {
        const p = `%${q.search.trim()}%`;
        where.push(`(m.title ILIKE ${add(p)} OR m.description ILIKE ${add(p)} OR m.ticket_number::text LIKE ${add(p)})`);
      }
      const r = await c.query(
        `SELECT m.id, m.branch_id, br.name_ar AS branch_name, m.ticket_number::text AS ticket_number, m.unit_id, u.code AS unit_code,
                ut.name_ar AS unit_type_name, u.status AS unit_status, m.title, m.description, m.category, m.severity, m.status,
                m.reported_by, rb.full_name_ar AS reported_by_name, m.assigned_to, usr.full_name_ar AS assigned_to_name,
                m.out_of_order, m.started_at, m.resolved_at, m.closed_at, m.resolution_notes, m.created_at,
                (u.status = 'out_of_order') AS unit_out_of_order
           FROM maintenance_tickets m
           JOIN branches br ON br.id = m.branch_id
           LEFT JOIN units u ON u.id = m.unit_id
           LEFT JOIN unit_types ut ON ut.id = u.unit_type_id
           LEFT JOIN users rb ON rb.id = m.reported_by
           LEFT JOIN users usr ON usr.id = m.assigned_to
          WHERE ${where.join(' AND ')}
          ORDER BY CASE m.severity WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                   CASE m.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'resolved' THEN 2 ELSE 3 END, m.created_at DESC`,
        params,
      );
      const byStatus: Record<string, number> = {};
      for (const row of r.rows as Array<Record<string, any>>) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      return { rows: r.rows, counts: { total: r.rows.length, byStatus } };
    });
  }

  async getMaintenance(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT m.*, m.ticket_number::text AS ticket_number, u.code AS unit_code, u.status AS unit_status
           FROM maintenance_tickets m LEFT JOIN units u ON u.id = m.unit_id
          WHERE m.id = $1 AND m.deleted_at IS NULL`,
        [id],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'البلاغ غير موجود');
      return r.rows[0];
    });
  }

  async createMaintenance(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const title = String(input.title ?? '').trim();
    if (title.length < 3) throw new AppError('VALIDATION_ERROR', 'عنوان البلاغ مطلوب');
    const severity = String(input.severity ?? 'medium');
    if (!PRIORITIES.includes(severity)) throw new AppError('VALIDATION_ERROR', 'درجة الأهمية غير صالحة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      let branchId: string;
      let unitCode: string | null = null;
      let unitStatus: string | null = null;
      if (input.unit_id) {
        const unit = await loadUnitRow(c, String(input.unit_id));
        if (!unit) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
        branchId = unit.branch_id;
        unitCode = unit.code;
        unitStatus = unit.status;
      } else {
        branchId = String(input.branch_id ?? auth.branchId ?? auth.allowedBranchIds[0] ?? '');
        if (!branchId) throw new AppError('BRANCH_FORBIDDEN', 'الفرع مطلوب');
      }
      if (!auth.allowedBranchIds.includes(branchId)) throw new AppError('BRANCH_FORBIDDEN', 'الفرع غير مصرّح للمستخدم');
      if (input.assigned_to) {
        const u = await c.query(`SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL`, [input.assigned_to]);
        if (!u.rows[0]) throw new AppError('NOT_FOUND', 'المسؤول غير موجود');
      }
      const num = await c.query<{ n: string }>(`SELECT next_document_number($1, 'maintenance_ticket') AS n`, [branchId]);
      const outOfOrder = Boolean(input.out_of_order);
      const r = await c.query(
        `INSERT INTO maintenance_tickets (tenant_id, branch_id, ticket_number, unit_id, title, description, category, severity, status,
                                          reported_by, assigned_to, out_of_order, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::priority_level,'open',$9,$10,$11,$12,$12)
         RETURNING id, ticket_number::text AS ticket_number, unit_id, title, severity, status, out_of_order, created_at`,
        [
          auth.user.tenantId, branchId, num.rows[0]!.n, input.unit_id ?? null, title, input.description ?? null,
          input.category ?? null, severity, auth.user.id, input.assigned_to ?? null, outOfOrder, auth.user.id,
        ],
      );
      const ticket = r.rows[0] as { id: string; ticket_number: string };
      // الإيقاف التلقائي للوحدة (out_of_order) عند البلاغ الذي يمنع الإشغال
      if (outOfOrder && input.unit_id) {
        const unit = await loadUnitRow(c, String(input.unit_id));
        if (unit && unit.status !== 'out_of_order') {
          const tr = await transitionUnitStatus(c, unit, 'out_of_order', {
            tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system',
            reason: `بلاغ صيانة #${ticket.ticket_number}: ${title}`,
            referenceType: 'maintenance_ticket', referenceId: ticket.id,
          });
          if (!tr.ok) throw new AppError(tr.code, tr.message);
        }
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, {
        action: 'maintenance.created', entityType: 'maintenance_ticket', entityId: ticket.id,
        after: { ticket_number: ticket.ticket_number, unit_id: input.unit_id ?? null, out_of_order: outOfOrder, unit_status_before: unitStatus, unit_code: unitCode },
      });
      const detail = await c.query(
        `SELECT m.*, m.ticket_number::text AS ticket_number, u.code AS unit_code, u.status AS unit_status
           FROM maintenance_tickets m LEFT JOIN units u ON u.id = m.unit_id WHERE m.id = $1`,
        [ticket.id],
      );
      return detail.rows[0];
    });
  }

  async updateMaintenance(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const cur = await c.query(`SELECT * FROM maintenance_tickets WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new AppError('NOT_FOUND', 'البلاغ غير موجود');
      const t = cur.rows[0] as Record<string, any>;
      const forwardFromResolved = t.status === 'resolved' && input.status === 'closed';
      if (['resolved', 'closed'].includes(t.status) && input.status && input.status !== t.status && !forwardFromResolved) {
        throw new AppError('INVALID_TRANSITION', 'البلاغ المغلق/المحلول لا يعود لحالة سابقة');
      }
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (input.title !== undefined) sets.push(`title = ${push(input.title)}`);
      if (input.description !== undefined) sets.push(`description = ${push(input.description)}`);
      if (input.category !== undefined) sets.push(`category = ${push(input.category)}`);
      if (input.severity !== undefined) {
        if (!PRIORITIES.includes(String(input.severity))) throw new AppError('VALIDATION_ERROR', 'درجة الأهمية غير صالحة');
        sets.push(`severity = ${push(input.severity)}::priority_level`);
      }
      if (input.assigned_to !== undefined) {
        if (input.assigned_to) {
          const u = await c.query(`SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL`, [input.assigned_to]);
          if (!u.rows[0]) throw new AppError('NOT_FOUND', 'المسؤول غير موجود');
          sets.push(`assigned_to = ${push(input.assigned_to)}`);
        } else sets.push('assigned_to = NULL');
      }
      if (input.resolution_notes !== undefined) sets.push(`resolution_notes = ${push(input.resolution_notes)}`);
      if (input.out_of_order !== undefined) sets.push(`out_of_order = ${push(Boolean(input.out_of_order))}`);
      const nextStatus = input.status !== undefined ? String(input.status) : null;
      if (nextStatus !== null) {
        if (!MT_STATUSES.includes(nextStatus)) throw new AppError('VALIDATION_ERROR', 'حالة البلاغ غير صالحة');
        sets.push(`status = ${push(nextStatus)}::maintenance_status`);
        if (nextStatus === 'in_progress') sets.push('started_at = COALESCE(started_at, now())');
        if (nextStatus === 'resolved') sets.push('resolved_at = now()');
        if (nextStatus === 'closed') sets.push('closed_at = now()');
      }
      if (!sets.length) throw new AppError('VALIDATION_ERROR', 'لا توجد تغييرات');
      sets.push(`updated_by = ${push(auth.user.id)}`);
      params.push(id);
      await c.query(`UPDATE maintenance_tickets SET ${sets.join(', ')} WHERE id = $${params.length}`, params);

      // ردّ الوحدة عند حلّ/إغلاق البلاغ (إن لم يبقَ بلاغ آخر موقف لها)
      let restoredUnit = false;
      let restoreBlocked: string | null = null;
      if (nextStatus === 'resolved' || nextStatus === 'closed') {
        const oooFlag = input.out_of_order !== undefined ? Boolean(input.out_of_order) : Boolean(t.out_of_order);
        if (t.unit_id && oooFlag) {
          const others = await c.query<{ n: string }>(
            `SELECT count(*) AS n FROM maintenance_tickets
              WHERE unit_id = $1 AND id <> $2 AND deleted_at IS NULL AND out_of_order AND status IN ('open','in_progress')`,
            [t.unit_id, id],
          );
          if (Number(others.rows[0]!.n) === 0) {
            const unit = await loadUnitRow(c, t.unit_id);
            if (unit && (unit.status === 'out_of_order' || unit.status === 'maintenance')) {
              const stays = await c.query(`SELECT 1 FROM stays WHERE unit_id = $1 AND status = 'in_house' AND deleted_at IS NULL LIMIT 1`, [t.unit_id]);
              if (stays.rows[0]) {
                restoreBlocked = 'الوحدة ما تزال مشغولة بنزيل — لا يمكن إعادة تفعيلها قبل تسجيل الخروج';
              } else {
                const tr = await transitionUnitStatus(c, unit, 'vacant_clean', {
                  tenantId: auth.user.tenantId, userId: auth.user.id, origin: 'system',
                  reason: `إغلاق بلاغ صيانة #${t.ticket_number}`, referenceType: 'maintenance_ticket', referenceId: id,
                });
                if (!tr.ok) throw new AppError(tr.code, tr.message);
                restoredUnit = true;
              }
            }
          }
        }
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: t.branch_id, userId: auth.user.id, ...meta }, {
        action: 'maintenance.updated', entityType: 'maintenance_ticket', entityId: id,
        before: { status: t.status, severity: t.severity, assigned_to: t.assigned_to },
        after: { status: nextStatus ?? t.status, restored_unit: restoredUnit },
      });
      const detail = await c.query(
        `SELECT m.*, m.ticket_number::text AS ticket_number, u.code AS unit_code, u.status AS unit_status
           FROM maintenance_tickets m LEFT JOIN units u ON u.id = m.unit_id WHERE m.id = $1`,
        [id],
      );
      return { ...(detail.rows[0] as Record<string, unknown>), restoredUnit, restoreBlocked };
    });
  }

  async closeMaintenance(auth: AuthContext, id: string, notes: string | undefined, meta: Meta) {
    return this.updateMaintenance(auth, id, { status: 'closed', ...(notes !== undefined ? { resolution_notes: notes } : {}) }, meta);
  }
}
