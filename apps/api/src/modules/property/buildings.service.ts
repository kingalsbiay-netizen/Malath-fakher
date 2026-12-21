/**
 * المباني والطوابق (Buildings, Floors):
 *  - CRUD كامل + ترتيب العرض (sort_order على الوحدات/الطوابق) + ربط كل طابق بمبنى وفرع
 *  - لا يُحذف مبنى/طابق فيه وحدات غير محذوفة (يُعطَّل is_active بدلاً من الحذف)
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx, type DbClient } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import type { AuthContext } from '../access/access.types';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

@Injectable()
export class BuildingsService {
  async list(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const b = await c.query(
        `SELECT b.id, b.code, b.name_ar, b.name_en, b.description, b.floors_count, b.is_active, b.branch_id, br.name_ar AS branch_name,
                (SELECT count(*)::int FROM floors f WHERE f.building_id = b.id AND f.deleted_at IS NULL) AS floors_actual,
                (SELECT count(*)::int FROM units u WHERE u.building_id = b.id AND u.deleted_at IS NULL) AS units_count
           FROM buildings b JOIN branches br ON br.id = b.branch_id
          WHERE b.deleted_at IS NULL ORDER BY br.code, b.code`,
      );
      const floors = await c.query(
        `SELECT f.id, f.building_id, f.floor_number, f.name, f.description, f.is_active,
                (SELECT count(*)::int FROM units u WHERE u.floor_id = f.id AND u.deleted_at IS NULL) AS units_count
           FROM floors f WHERE f.deleted_at IS NULL ORDER BY f.building_id, f.floor_number`,
      );
      const byBuilding = new Map<string, any[]>();
      for (const f of floors.rows) {
        const key = (f as { building_id: string }).building_id;
        if (!byBuilding.has(key)) byBuilding.set(key, []);
        byBuilding.get(key)!.push(f);
      }
      return { data: b.rows.map((x: any) => ({ ...x, floors: byBuilding.get(x.id) ?? [] })) };
    });
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const b = await c.query(`SELECT * FROM buildings WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!b.rows[0]) throw new AppError('NOT_FOUND', 'المبنى غير موجود');
      const f = await c.query(`SELECT * FROM floors WHERE building_id = $1 AND deleted_at IS NULL ORDER BY floor_number`, [id]);
      return { ...(b.rows[0] as Record<string, unknown>), floors: f.rows };
    });
  }

  async create(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const branchId = String(input.branch_id ?? auth.branchId ?? auth.allowedBranchIds[0] ?? '');
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const dup = await c.query(`SELECT 1 FROM buildings WHERE branch_id = $1 AND code = $2 AND deleted_at IS NULL`, [branchId, input.code]);
      if (dup.rowCount) throw new AppError('CONFLICT', 'رمز المبنى مستخدم في هذا الفرع');
      const r = await c.query<{ id: string }>(
        `INSERT INTO buildings (tenant_id, branch_id, name_ar, name_en, code, floors_count, description, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING id`,
        [auth.user.tenantId, branchId, input.name_ar, input.name_en ?? null, input.code, input.floors_count ?? 1, input.description ?? null, input.is_active ?? true, auth.user.id],
      );
      const id = r.rows[0]!.id;
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, { action: 'buildings.create', entityType: 'building', entityId: id, after: input });
      return { id };
    });
  }

  async update(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM buildings WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'المبنى غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      for (const [col, key] of [['name_ar', 'name_ar'], ['name_en', 'name_en'], ['description', 'description'], ['floors_count', 'floors_count'], ['is_active', 'is_active']] as const) {
        if (input[key] !== undefined) sets.push(`${col} = ${push(input[key])}`);
      }
      if (sets.length === 0) return before.rows[0];
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idp = push(id);
      await c.query(`UPDATE buildings SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      const after = await c.query(`SELECT * FROM buildings WHERE id = $1`, [id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: (before.rows[0] as { branch_id: string }).branch_id, userId: auth.user.id, ...meta }, { action: 'buildings.update', entityType: 'building', entityId: id, before: before.rows[0], after: after.rows[0] });
      return after.rows[0];
    });
  }

  async remove(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM buildings WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'المبنى غير موجود');
      const units = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM units WHERE building_id = $1 AND deleted_at IS NULL`, [id]);
      if (Number(units.rows[0]!.n) > 0) throw new AppError('CONFLICT', 'المبنى يحتوي وحدات — عطّله بدلاً من حذفه');
      await c.query(`UPDATE floors SET deleted_at = now(), updated_by = $1 WHERE building_id = $2 AND deleted_at IS NULL`, [auth.user.id, id]);
      await c.query(`UPDATE buildings SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action: 'buildings.delete', entityType: 'building', entityId: id, before: before.rows[0] });
      return { ok: true };
    });
  }

  // ── الطوابق ──
  async listFloors(auth: AuthContext, buildingId?: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT f.id, f.building_id, b.name_ar AS building_name, f.floor_number, f.name, f.description, f.is_active,
                (SELECT count(*)::int FROM units u WHERE u.floor_id = f.id AND u.deleted_at IS NULL) AS units_count
           FROM floors f JOIN buildings b ON b.id = f.building_id
          WHERE f.deleted_at IS NULL ${buildingId ? 'AND f.building_id = $1' : ''} ORDER BY f.building_id, f.floor_number`,
        buildingId ? [buildingId] : [],
      );
      return { data: r.rows };
    });
  }

  async createFloor(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const b = await c.query<{ id: string; branch_id: string }>(`SELECT id, branch_id FROM buildings WHERE id = $1 AND deleted_at IS NULL`, [input.building_id]);
      if (!b.rows[0]) throw new AppError('NOT_FOUND', 'المبنى غير موجود');
      const dup = await c.query(`SELECT 1 FROM floors WHERE building_id = $1 AND floor_number = $2 AND deleted_at IS NULL`, [input.building_id, input.floor_number]);
      if (dup.rowCount) throw new AppError('CONFLICT', 'رقم الطابق مستخدم في هذا المبنى');
      const r = await c.query<{ id: string }>(
        `INSERT INTO floors (tenant_id, branch_id, building_id, floor_number, name, description, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
        [auth.user.tenantId, b.rows[0].branch_id, input.building_id, input.floor_number, input.name ?? `الطابق ${input.floor_number}`, input.description ?? null, input.is_active ?? true, auth.user.id],
      );
      await c.query(`UPDATE buildings SET floors_count = (SELECT count(*) FROM floors WHERE building_id = $1 AND deleted_at IS NULL) WHERE id = $1`, [input.building_id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: b.rows[0].branch_id, userId: auth.user.id, ...meta }, { action: 'floors.create', entityType: 'floor', entityId: r.rows[0]!.id, after: input });
      return { id: r.rows[0]!.id };
    });
  }

  async updateFloor(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM floors WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'الطابق غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      for (const [col, key] of [['floor_number', 'floor_number'], ['name', 'name'], ['description', 'description'], ['is_active', 'is_active']] as const) {
        if (input[key] !== undefined) sets.push(`${col} = ${push(input[key])}`);
      }
      if (sets.length === 0) return before.rows[0];
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idp = push(id);
      await c.query(`UPDATE floors SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      const after = await c.query(`SELECT * FROM floors WHERE id = $1`, [id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action: 'floors.update', entityType: 'floor', entityId: id, before: before.rows[0], after: after.rows[0] });
      return after.rows[0];
    });
  }

  async removeFloor(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query<{ id: string; building_id: string }>(`SELECT id, building_id FROM floors WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'الطابق غير موجود');
      const units = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM units WHERE floor_id = $1 AND deleted_at IS NULL`, [id]);
      if (Number(units.rows[0]!.n) > 0) throw new AppError('CONFLICT', 'الطابق يحتوي وحدات — عطّله بدلاً من حذفه');
      await c.query(`UPDATE floors SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await c.query(`UPDATE buildings SET floors_count = (SELECT count(*) FROM floors WHERE building_id = $1 AND deleted_at IS NULL) WHERE id = $1`, [before.rows[0].building_id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, userId: auth.user.id, ...meta }, { action: 'floors.delete', entityType: 'floor', entityId: id });
      return { ok: true };
    });
  }
}
