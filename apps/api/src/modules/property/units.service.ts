/**
 * الوحدات (Units):
 *  - CRUD كامل + إنشاء جماعي (نطاق أرقام) + فلترة/بحث/ترقيم صفحات
 *  - لوحة حالة الوحدات (v_unit_board) مع عدّادات مشتقة (board_status × cleaning_status)
 *  - آلة حالة الحالة التشغيلية: تغيير فردي/جماعي عبر unit-state.machine + سجل unit_status_history
 *  - حالة التنظيف المستقلة (clean/dirty/cleaning/inspected) + العلامات/التفعيل
 * جميع الاستعلامات داخل withTenantTx(ctxFromAuth(auth)) لاحترام RLS (tenant + branch).
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { AppError, type ErrorCode } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import type { AuthContext } from '../access/access.types';
import {
  UNIT_STATUSES,
  CLEANING_STATUSES,
  allowedTransitions,
  canTransitionCleaning,
  evaluateTransition,
  type UnitStatusValue,
  type CleaningStatusValue,
} from './unit-state.machine';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

export interface UnitsListQuery {
  branchId?: string;
  status?: string;
  cleaningStatus?: string;
  unitTypeId?: string;
  buildingId?: string;
  floorId?: string;
  isActive?: string;
  search?: string;
  page?: string;
  pageSize?: string;
}

export interface BoardQuery {
  branchId?: string;
  buildingId?: string;
  floorId?: string;
  unitTypeId?: string;
  status?: string;
  cleaningStatus?: string;
  housekeepingStatus?: string;
  search?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class UnitsService {
  // ───────────────────────── قائمة الوحدات ─────────────────────────
  async list(auth: AuthContext, q: UnitsListQuery) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 50) || 50));
      const where: string[] = ['u.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (sql: (p: string) => string, value: unknown): void => {
        params.push(value);
        where.push(sql(`$${params.length}`));
      };
      if (q.branchId && UUID_RE.test(q.branchId)) add((p) => `u.branch_id = ${p}`, q.branchId);
      if (q.status) add((p) => `u.status = ${p}::unit_status`, q.status);
      if (q.cleaningStatus) add((p) => `u.cleaning_status = ${p}::cleaning_status`, q.cleaningStatus);
      if (q.unitTypeId && UUID_RE.test(q.unitTypeId)) add((p) => `u.unit_type_id = ${p}`, q.unitTypeId);
      if (q.buildingId && UUID_RE.test(q.buildingId)) add((p) => `u.building_id = ${p}`, q.buildingId);
      if (q.floorId && UUID_RE.test(q.floorId)) add((p) => `u.floor_id = ${p}`, q.floorId);
      if (q.isActive === 'true' || q.isActive === 'false') add((p) => `u.is_active = ${p}::boolean`, q.isActive === 'true');
      if (q.search && q.search.trim()) {
        add((p) => `(u.code ILIKE '%' || ${p} || '%' OR COALESCE(u.name, '') ILIKE '%' || ${p} || '%')`, q.search.trim());
      }
      const whereSql = where.join(' AND ');
      const totalR = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM units u WHERE ${whereSql}`, params);
      const total = Number(totalR.rows[0]!.n);
      const listParams = [...params, pageSize, (page - 1) * pageSize];
      const r = await c.query(
        `SELECT u.id, u.branch_id, br.name_ar AS branch_name, u.building_id, b.name_ar AS building_name,
                u.floor_id, f.floor_number, f.name AS floor_name, u.unit_type_id, ut.code AS unit_type_code, ut.name_ar AS unit_type_name,
                u.code, u.name, u.status, u.cleaning_status, u.cleaning_updated_at, u.flags, u.needs_maintenance,
                u.is_active, u.is_smoking, u.max_guests, u.notes, u.sort_order, u.out_of_order_reason, u.out_of_order_until,
                u.created_at, u.updated_at, u.version
           FROM units u
           JOIN branches br ON br.id = u.branch_id
           JOIN buildings b ON b.id = u.building_id
           JOIN floors f ON f.id = u.floor_id
           JOIN unit_types ut ON ut.id = u.unit_type_id
          WHERE ${whereSql}
          ORDER BY br.code, b.code, f.floor_number, u.sort_order, u.code
          LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams,
      );
      return { data: r.rows, meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
    });
  }

  // ───────────────────────── تفاصيل وحدة ─────────────────────────
  private async readUnit(
    c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> },
    id: string,
  ) {
    const r = await c.query(
      `SELECT u.id, u.branch_id, br.name_ar AS branch_name, u.building_id, b.name_ar AS building_name,
              u.floor_id, f.floor_number, f.name AS floor_name, u.unit_type_id, ut.code AS unit_type_code, ut.name_ar AS unit_type_name,
              u.code, u.name, u.status, u.cleaning_status, u.cleaning_updated_at, u.flags, u.needs_maintenance,
              u.is_active, u.is_smoking, u.max_guests, u.notes, u.sort_order, u.out_of_order_reason, u.out_of_order_until,
              u.created_at, u.updated_at, u.version,
              COALESCE((SELECT json_agg(json_build_object('id', a.id, 'code', a.code, 'name_ar', a.name_ar, 'name_en', a.name_en, 'icon', a.icon) ORDER BY a.name_ar)
                          FROM unit_amenities ua JOIN amenities a ON a.id = ua.amenity_id AND a.deleted_at IS NULL
                         WHERE ua.unit_id = u.id AND ua.deleted_at IS NULL), '[]'::json) AS amenities
         FROM units u
         JOIN branches br ON br.id = u.branch_id
         JOIN buildings b ON b.id = u.building_id
         JOIN floors f ON f.id = u.floor_id
         JOIN unit_types ut ON ut.id = u.unit_type_id
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [id],
    );
    const row = r.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
    return { ...row, allowedTransitions: allowedTransitions(row.status as UnitStatusValue, 'manual') };
  }

  async get(auth: AuthContext, id: string) {
    if (!UUID_RE.test(id)) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
    return withTenantTx(ctxFromAuth(auth), async (c) => this.readUnit(c, id));
  }

  // ───────────────────────── مساعدات التحقق ─────────────────────────
  private async resolvePlacement(
    c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> },
    floorId: string,
    unitTypeId: string,
    buildingId?: string | null,
  ): Promise<{ branch_id: string; building_id: string; floor_id: string; unit_type_id: string }> {
    const f = await c.query(
      `SELECT f.id, f.building_id, f.branch_id, b.name_ar AS building_name
         FROM floors f JOIN buildings b ON b.id = f.building_id
        WHERE f.id = $1 AND f.deleted_at IS NULL AND b.deleted_at IS NULL`,
      [floorId],
    );
    const floor = f.rows[0];
    if (!floor) throw new AppError('VALIDATION_ERROR', 'الطابق غير موجود');
    if (buildingId && buildingId !== floor.building_id) {
      throw new AppError('VALIDATION_ERROR', 'الطابق لا يتبع المبنى المحدد');
    }
    const ut = await c.query(`SELECT id, branch_id FROM unit_types WHERE id = $1 AND deleted_at IS NULL`, [unitTypeId]);
    const type = ut.rows[0];
    if (!type) throw new AppError('VALIDATION_ERROR', 'نوع الوحدة غير موجود');
    if (type.branch_id !== floor.branch_id) {
      throw new AppError('VALIDATION_ERROR', 'نوع الوحدة ينتمي لفرع مختلف عن الطابق');
    }
    return { branch_id: floor.branch_id, building_id: floor.building_id, floor_id: floor.id, unit_type_id: type.id };
  }

  // ───────────────────────── إنشاء وحدة ─────────────────────────
  async create(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const placement = await this.resolvePlacement(
        c,
        String(input.floor_id ?? ''),
        String(input.unit_type_id ?? ''),
        input.building_id ? String(input.building_id) : null,
      );
      if (input.branch_id && String(input.branch_id) !== placement.branch_id) {
        throw new AppError('VALIDATION_ERROR', 'الفرع المحدد لا يطابق فرع الطابق');
      }
      const cleaning = String(input.cleaning_status ?? 'clean') as CleaningStatusValue;
      if (!CLEANING_STATUSES.includes(cleaning)) throw new AppError('VALIDATION_ERROR', 'حالة التنظيف غير صالحة');
      const code = String(input.code ?? '').trim();
      if (!code) throw new AppError('VALIDATION_ERROR', 'رمز الوحدة مطلوب');
      const dup = await c.query(`SELECT 1 FROM units WHERE branch_id = $1 AND code = $2 AND deleted_at IS NULL`, [placement.branch_id, code]);
      if (dup.rowCount) throw new AppError('CONFLICT', 'رمز الوحدة مستخدم في هذا الفرع');
      const r = await c.query<{ id: string }>(
        `INSERT INTO units (tenant_id, branch_id, building_id, floor_id, unit_type_id, code, name, status, cleaning_status,
                            cleaning_updated_at, flags, needs_maintenance, is_active, is_smoking, max_guests, notes, sort_order,
                            created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'vacant_clean',$8::cleaning_status,
                 CASE WHEN $8::text = 'clean' THEN NULL ELSE now() END,
                 $9::jsonb,$10,$11,$12,$13,$14,$15,$16,$16) RETURNING id`,
        [
          auth.user.tenantId, placement.branch_id, placement.building_id, placement.floor_id, placement.unit_type_id,
          code, input.name ?? null, cleaning, JSON.stringify(input.flags ?? {}), Boolean(input.needs_maintenance ?? false),
          input.is_active ?? true, input.is_smoking ?? false, input.max_guests ?? null, input.notes ?? null,
          input.sort_order ?? 0, auth.user.id,
        ],
      );
      const id = r.rows[0]!.id;
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: placement.branch_id, userId: auth.user.id, ...meta }, {
        action: 'units.create', entityType: 'unit', entityId: id, after: { ...input, id, ...placement, code },
      });
      return this.readUnit(c, id);
    });
  }

  // ───────────────────────── إنشاء جماعي ─────────────────────────
  async bulkCreate(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const placement = await this.resolvePlacement(
        c,
        String(input.floor_id ?? ''),
        String(input.unit_type_id ?? ''),
        input.building_id ? String(input.building_id) : null,
      );
      const cleaning = String(input.cleaning_status ?? 'clean') as CleaningStatusValue;
      if (!CLEANING_STATUSES.includes(cleaning)) throw new AppError('VALIDATION_ERROR', 'حالة التنظيف غير صالحة');
      let codes: string[];
      if (Array.isArray(input.codes) && input.codes.length > 0) {
        codes = (input.codes as unknown[]).map((x) => String(x).trim());
      } else {
        const count = Number(input.count ?? 0);
        if (!Number.isInteger(count) || count < 1 || count > 500) {
          throw new AppError('VALIDATION_ERROR', 'حدد codes أو count بين 1 و500');
        }
        const prefix = String(input.prefix ?? '');
        const start = Number(input.start ?? 1);
        const digits = Math.min(6, Math.max(1, Number(input.digits ?? 2)));
        codes = Array.from({ length: count }, (_, i) => `${prefix}${String(start + i).padStart(digits, '0')}`);
      }
      if (codes.length === 0 || codes.length > 500) throw new AppError('VALIDATION_ERROR', 'عدد الوحدات يجب أن يكون بين 1 و500');
      if (codes.some((x) => !x)) throw new AppError('VALIDATION_ERROR', 'رمز وحدة فارغ غير مسموح');
      const unique = [...new Set(codes)];
      if (unique.length !== codes.length) throw new AppError('VALIDATION_ERROR', 'رموز وحدات مكررة في الطلب');
      const exist = await c.query<{ code: string }>(
        `SELECT code FROM units WHERE branch_id = $1 AND code = ANY($2::text[]) AND deleted_at IS NULL`,
        [placement.branch_id, unique],
      );
      if (exist.rowCount) {
        throw new AppError('CONFLICT', 'بعض رموز الوحدات مستخدمة في هذا الفرع', { duplicates: exist.rows.map((x) => x.code) });
      }
      const ids: string[] = [];
      const namePrefix = input.name_prefix ? String(input.name_prefix) : null;
      for (const code of unique) {
        const r = await c.query<{ id: string }>(
          `INSERT INTO units (tenant_id, branch_id, building_id, floor_id, unit_type_id, code, name, status, cleaning_status,
                              cleaning_updated_at, flags, is_active, is_smoking, max_guests, notes, sort_order, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'vacant_clean',$8::cleaning_status,
                   CASE WHEN $8::text = 'clean' THEN NULL ELSE now() END, '{}'::jsonb, $9, $10, $11, $12, $13, $14, $14) RETURNING id`,
          [
            auth.user.tenantId, placement.branch_id, placement.building_id, placement.floor_id, placement.unit_type_id,
            code, namePrefix ? `${namePrefix} ${code}` : null, cleaning, input.is_active ?? true,
            input.is_smoking ?? false, input.max_guests ?? null, input.notes ?? null, input.sort_order ?? 0, auth.user.id,
          ],
        );
        ids.push(r.rows[0]!.id);
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: placement.branch_id, userId: auth.user.id, ...meta }, {
        action: 'units.bulk_create', entityType: 'unit', entityId: null,
        after: { count: ids.length, ids, codes: unique, ...placement, cleaning_status: cleaning },
      });
      return { created: ids.length, ids, codes: unique };
    });
  }

  // ───────────────────────── تعديل وحدة ─────────────────────────
  async update(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const beforeR = await c.query(`SELECT * FROM units WHERE id = $1 AND deleted_at IS NULL`, [id]);
      const before = beforeR.rows[0] as Record<string, any> | undefined;
      if (!before) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      // إعادة التوزيع (مبنى/طابق/نوع) مع التحقق من الاتساق
      if (input.floor_id !== undefined || input.building_id !== undefined || input.unit_type_id !== undefined) {
        const floorId = String(input.floor_id ?? before.floor_id);
        const typeId = String(input.unit_type_id ?? before.unit_type_id);
        const buildingId = input.building_id !== undefined ? String(input.building_id) : null;
        const placement = await this.resolvePlacement(c, floorId, typeId, buildingId);
        if (placement.branch_id !== before.branch_id) {
          throw new AppError('VALIDATION_ERROR', 'لا يمكن نقل الوحدة إلى فرع آخر');
        }
        if (placement.floor_id !== before.floor_id) { sets.push(`floor_id = ${push(placement.floor_id)}`); sets.push(`building_id = ${push(placement.building_id)}`); }
        else if (placement.building_id !== before.building_id) sets.push(`building_id = ${push(placement.building_id)}`);
        if (placement.unit_type_id !== before.unit_type_id) sets.push(`unit_type_id = ${push(placement.unit_type_id)}`);
      }
      for (const col of ['name', 'is_active', 'is_smoking', 'max_guests', 'notes', 'sort_order', 'needs_maintenance', 'out_of_order_reason'] as const) {
        if (input[col] !== undefined) sets.push(`${col} = ${push(input[col])}`);
      }
      if (input.out_of_order_until !== undefined) {
        sets.push(`out_of_order_until = ${push(input.out_of_order_until)}`);
      }
      if (input.flags !== undefined) sets.push(`flags = ${push(JSON.stringify(input.flags))}::jsonb`);
      if (sets.length === 0) return this.readUnit(c, id);
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idp = push(id);
      await c.query(`UPDATE units SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      const after = await c.query(`SELECT * FROM units WHERE id = $1`, [id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: before.branch_id, userId: auth.user.id, ...meta }, {
        action: 'units.update', entityType: 'unit', entityId: id, before, after: after.rows[0],
      });
      return this.readUnit(c, id);
    });
  }

  // ───────────────────────── حذف ناعم ─────────────────────────
  async remove(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const beforeR = await c.query(`SELECT id, branch_id, code, status FROM units WHERE id = $1 AND deleted_at IS NULL`, [id]);
      const before = beforeR.rows[0] as { id: string; branch_id: string; code: string; status: string } | undefined;
      if (!before) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
      const stay = await c.query(`SELECT 1 FROM stays WHERE unit_id = $1 AND status = 'in_house' AND deleted_at IS NULL`, [id]);
      if (stay.rowCount) throw new AppError('CONFLICT', 'لا يمكن حذف وحدة يوجد بها نزيل مقيم حالياً');
      const reserved = await c.query(
        `SELECT 1 FROM reservation_units ru
           JOIN reservations r ON r.id = ru.reservation_id AND r.deleted_at IS NULL
          WHERE ru.unit_id = $1 AND ru.deleted_at IS NULL AND ru.status = 'reserved'
            AND r.status IN ('tentative', 'confirmed') AND ru.check_out >= now()
          LIMIT 1`,
        [id],
      );
      if (reserved.rowCount) throw new AppError('CONFLICT', 'الوحدة مرتبطة بحجز قادم نشط — ألغِ/انقل الحجز أولاً');
      await c.query(`UPDATE units SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: before.branch_id, userId: auth.user.id, ...meta }, {
        action: 'units.delete', entityType: 'unit', entityId: id, before,
      });
      return { ok: true };
    });
  }

  // ───────────────────────── لوحة حالة الوحدات ─────────────────────────
  async board(auth: AuthContext, q: BoardQuery) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = [];
      const params: unknown[] = [];
      const add = (sql: (p: string) => string, value: unknown): void => {
        params.push(value);
        where.push(sql(`$${params.length}`));
      };
      if (q.branchId && UUID_RE.test(q.branchId)) add((p) => `branch_id = ${p}`, q.branchId);
      if (q.buildingId && UUID_RE.test(q.buildingId)) add((p) => `building_id = ${p}`, q.buildingId);
      if (q.floorId && UUID_RE.test(q.floorId)) add((p) => `floor_id = ${p}`, q.floorId);
      if (q.unitTypeId && UUID_RE.test(q.unitTypeId)) add((p) => `unit_type_id = ${p}`, q.unitTypeId);
      if (q.status) add((p) => `board_status = ${p}`, q.status);
      if (q.cleaningStatus) add((p) => `cleaning_status = ${p}::cleaning_status`, q.cleaningStatus);
      if (q.housekeepingStatus) add((p) => `housekeeping_status = ${p}::text`, q.housekeepingStatus);
      if (q.search && q.search.trim()) {
        add((p) => `(unit_code ILIKE '%' || ${p} || '%' OR COALESCE(unit_name, '') ILIKE '%' || ${p} || '%' OR COALESCE(current_guest_name, '') ILIKE '%' || ${p} || '%')`, q.search.trim());
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const r = await c.query(
        `SELECT unit_id, tenant_id, branch_id, unit_code, unit_name, unit_type_id, unit_type_name, unit_type_code,
                building_id, building_name, floor_id, floor_number, housekeeping_status, cleaning_status,
                is_active, flags, board_status, current_stay_id, current_reservation_id, current_guest_id,
                current_guest_name, actual_check_in, expected_check_out
           FROM v_unit_board
          ${whereSql}
          ORDER BY building_name, floor_number, unit_code`,
        params,
      );
      const byBoardStatus: Record<string, number> = {};
      const byCleaningStatus: Record<string, number> = {};
      const byHousekeepingStatus: Record<string, number> = {};
      let active = 0;
      for (const row of r.rows as Array<Record<string, any>>) {
        const bs = String(row.board_status);
        const cs = String(row.cleaning_status);
        const hs = String(row.housekeeping_status);
        byBoardStatus[bs] = (byBoardStatus[bs] ?? 0) + 1;
        byCleaningStatus[cs] = (byCleaningStatus[cs] ?? 0) + 1;
        byHousekeepingStatus[hs] = (byHousekeepingStatus[hs] ?? 0) + 1;
        if (row.is_active) active++;
      }
      return {
        units: r.rows,
        counts: {
          total: r.rows.length,
          active,
          byBoardStatus,
          byCleaningStatus,
          byHousekeepingStatus,
        },
        generatedAt: new Date().toISOString(),
      };
    });
  }

  // ───────────────────────── تغيير الحالة التشغيلية (آلة الحالة) ─────────────────────────
  private async applyStatusInTx(
    c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> },
    auth: AuthContext,
    unit: { id: string; branch_id: string; status: string; cleaning_status: string; out_of_order_reason: string | null; out_of_order_until: Date | null; needs_maintenance: boolean },
    to: UnitStatusValue,
    reason: string | null | undefined,
    extra: { reference_type?: string | null; reference_id?: string | null; out_of_order_until?: string | null },
  ) {
    const rule = evaluateTransition(unit.status as UnitStatusValue, to, 'manual', reason ?? null);
    if (!rule.allowed) {
      return { ok: false as const, code: (rule.code ?? 'INVALID_TRANSITION') as ErrorCode, message: rule.message ?? 'انتقال غير مسموح' };
    }
    const reasonText = reason && reason.trim().length >= 3 ? reason.trim() : null;
    const goingOut = to === 'out_of_order' || to === 'maintenance';
    const goingVacant = to === 'vacant_clean' || to === 'vacant_dirty';
    const nextCleaning: CleaningStatusValue | null =
      to === 'vacant_dirty' ? 'dirty' : to === 'vacant_clean' ? 'clean' : null;
    const sets: string[] = ['status = $1::unit_status', 'updated_by = $2'];
    const params: unknown[] = [to, auth.user.id];
    const push = (v: unknown): string => {
      params.push(v);
      return `$${params.length}`;
    };
    if (goingOut) {
      sets.push(`out_of_order_reason = ${push(reasonText ?? unit.out_of_order_reason ?? null)}`);
      sets.push(`needs_maintenance = true`);
      if (extra.out_of_order_until !== undefined) sets.push(`out_of_order_until = ${push(extra.out_of_order_until)}`);
    }
    if (goingVacant) {
      sets.push(`out_of_order_reason = NULL`);
      sets.push(`out_of_order_until = NULL`);
      sets.push(`needs_maintenance = false`);
    }
    if (nextCleaning) {
      sets.push(`cleaning_status = ${push(nextCleaning)}::cleaning_status`);
      sets.push(`cleaning_updated_at = now()`);
    }
    const idp = push(unit.id);
    await c.query(`UPDATE units SET ${sets.join(', ')} WHERE id = ${idp}`, params);
    const h = await c.query(
      `INSERT INTO unit_status_history (tenant_id, branch_id, unit_id, from_status, to_status, reason, reference_type, reference_id, changed_by)
       VALUES ($1,$2,$3,$4::unit_status,$5::unit_status,$6,$7,$8,$9) RETURNING *`,
      [
        auth.user.tenantId, unit.branch_id, unit.id, unit.status, to, reasonText,
        extra.reference_type ?? null, extra.reference_id ?? null, auth.user.id,
      ],
    );
    return { ok: true as const, history: h.rows[0] };
  }

  private async loadUnitForStatus(c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }, id: string) {
    const r = await c.query(
      `SELECT id, branch_id, code, status, cleaning_status, out_of_order_reason, out_of_order_until, needs_maintenance
         FROM units WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return r.rows[0] as
      | { id: string; branch_id: string; code: string; status: string; cleaning_status: string; out_of_order_reason: string | null; out_of_order_until: Date | null; needs_maintenance: boolean }
      | undefined;
  }

  async changeStatus(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    const to = String(input.status ?? '') as UnitStatusValue;
    if (!UNIT_STATUSES.includes(to)) throw new AppError('VALIDATION_ERROR', 'حالة الوحدة غير صالحة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const unit = await this.loadUnitForStatus(c, id);
      if (!unit) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
      const res = await this.applyStatusInTx(c, auth, unit, to, input.reason ? String(input.reason) : null, {
        reference_type: input.reference_type ? String(input.reference_type) : null,
        reference_id: input.reference_id ? String(input.reference_id) : null,
        out_of_order_until: input.out_of_order_until ? String(input.out_of_order_until) : undefined,
      });
      if (!res.ok) throw new AppError(res.code, res.message);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: unit.branch_id, userId: auth.user.id, ...meta }, {
        action: 'unit_status.change', entityType: 'unit', entityId: unit.id,
        before: { status: unit.status, cleaning_status: unit.cleaning_status },
        after: { status: to, reason: input.reason ?? null },
      });
      const updated = await c.query(`SELECT * FROM units WHERE id = $1`, [id]);
      return { ...(updated.rows[0] as Record<string, unknown>), history: res.history, allowedTransitions: allowedTransitions(to, 'manual') };
    });
  }

  async bulkStatus(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const to = String(input.status ?? '') as UnitStatusValue;
    if (!UNIT_STATUSES.includes(to)) throw new AppError('VALIDATION_ERROR', 'حالة الوحدة غير صالحة');
    const ids = [...new Set(((input.unitIds as unknown[]) ?? []).map((x) => String(x)))];
    if (ids.length === 0) throw new AppError('VALIDATION_ERROR', 'حدد وحدة واحدة على الأقل');
    if (ids.length > 200) throw new AppError('VALIDATION_ERROR', 'الحد الأقصى 200 وحدة في العملية الواحدة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const results: Array<{ unitId: string; applied: boolean; code?: string; message?: string }> = [];
      let appliedCount = 0;
      for (const unitId of ids) {
        if (!UUID_RE.test(unitId)) {
          results.push({ unitId, applied: false, code: 'NOT_FOUND', message: 'معرّف غير صالح' });
          continue;
        }
        const unit = await this.loadUnitForStatus(c, unitId);
        if (!unit) {
          results.push({ unitId, applied: false, code: 'NOT_FOUND', message: 'الوحدة غير موجودة' });
          continue;
        }
        const res = await this.applyStatusInTx(c, auth, unit, to, input.reason ? String(input.reason) : null, {
          out_of_order_until: input.out_of_order_until ? String(input.out_of_order_until) : undefined,
        });
        if (!res.ok) {
          results.push({ unitId, applied: false, code: res.code, message: res.message });
          continue;
        }
        await writeAudit(c, { tenantId: auth.user.tenantId, branchId: unit.branch_id, userId: auth.user.id, ...meta }, {
          action: 'unit_status.bulk_change', entityType: 'unit', entityId: unit.id,
          before: { status: unit.status }, after: { status: to, reason: input.reason ?? null },
        });
        appliedCount++;
        results.push({ unitId, applied: true });
      }
      return { results, appliedCount, skippedCount: results.length - appliedCount };
    });
  }

  // ───────────────────────── تحديث حالة التنظيف ─────────────────────────
  async changeCleaning(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    const to = String(input.cleaning_status ?? '') as CleaningStatusValue;
    if (!CLEANING_STATUSES.includes(to)) throw new AppError('VALIDATION_ERROR', 'حالة التنظيف غير صالحة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const unit = await this.loadUnitForStatus(c, id);
      if (!unit) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
      if (!canTransitionCleaning(unit.cleaning_status as CleaningStatusValue, to)) {
        throw new AppError('INVALID_TRANSITION', 'انتقال حالة التنظيف غير مسموح');
      }
      const r = await c.query(
        `UPDATE units SET cleaning_status = $1::cleaning_status, cleaning_updated_at = now(), updated_by = $2
          WHERE id = $3 RETURNING id, code, status, cleaning_status, cleaning_updated_at, updated_at`,
        [to, auth.user.id, id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: unit.branch_id, userId: auth.user.id, ...meta }, {
        action: 'units.cleaning_update', entityType: 'unit', entityId: id,
        before: { cleaning_status: unit.cleaning_status }, after: { cleaning_status: to, note: input.note ?? null },
      });
      return r.rows[0];
    });
  }

  // ───────────────────────── سجل تغيّر الحالة ─────────────────────────
  async history(auth: AuthContext, unitId: string, q: { page?: string; pageSize?: string }) {
    if (!UUID_RE.test(unitId)) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const unit = await c.query(`SELECT id, code FROM units WHERE id = $1 AND deleted_at IS NULL`, [unitId]);
      if (!unit.rows[0]) throw new AppError('NOT_FOUND', 'الوحدة غير موجودة');
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(q.pageSize ?? 50) || 50));
      const totalR = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM unit_status_history WHERE unit_id = $1 AND deleted_at IS NULL`,
        [unitId],
      );
      const total = Number(totalR.rows[0]!.n);
      const r = await c.query(
        `SELECT h.id, h.unit_id, h.from_status, h.to_status, h.reason, h.reference_type, h.reference_id,
                h.changed_by, u.full_name_ar AS changed_by_name, h.changed_at
           FROM unit_status_history h
           LEFT JOIN users u ON u.id = h.changed_by
          WHERE h.unit_id = $1 AND h.deleted_at IS NULL
          ORDER BY h.changed_at DESC
          LIMIT $2 OFFSET $3`,
        [unitId, pageSize, (page - 1) * pageSize],
      );
      return { data: r.rows, meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
    });
  }
}
