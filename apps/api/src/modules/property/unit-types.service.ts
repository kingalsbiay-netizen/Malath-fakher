/**
 * أنواع الوحدات (UnitTypes):
 *  - الاسم عربي/إنجليزي، الوصف، السعة (بالغون/أطفال → base_guests/max_guests)، المساحة، الأسرّة، الصور، المرافق (N×N)
 *  - تفعيل/تعطيل بدل الحذف إن وُجدت وحدات مرتبطة
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import { writeAudit } from '../../core/audit';
import type { AuthContext } from '../access/access.types';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

const COLS = [
  'code', 'name_ar', 'name_en', 'description', 'area_sqm', 'bedrooms', 'bathrooms', 'max_guests', 'base_guests',
  'base_price_daily', 'base_price_monthly', 'base_price_yearly', 'extra_guest_price', 'beds', 'images', 'sort_order', 'is_active',
] as const;

@Injectable()
export class UnitTypesService {
  async list(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT ut.id, ut.branch_id, br.name_ar AS branch_name, ut.code, ut.name_ar, ut.name_en, ut.description,
                ut.area_sqm::float8 AS area_sqm, ut.bedrooms, ut.bathrooms, ut.max_guests, ut.base_guests, ut.beds,
                ut.base_price_daily::float8 AS base_price_daily, ut.base_price_monthly::float8 AS base_price_monthly,
                ut.base_price_yearly::float8 AS base_price_yearly, ut.extra_guest_price::float8 AS extra_guest_price,
                ut.sort_order, ut.is_active, ut.images,
                (SELECT count(*)::int FROM units u WHERE u.unit_type_id = ut.id AND u.deleted_at IS NULL) AS units_count,
                COALESCE((SELECT json_agg(json_build_object('id', a.id, 'code', a.code, 'name_ar', a.name_ar, 'icon', a.icon) ORDER BY a.name_ar)
                            FROM unit_type_amenities uta JOIN amenities a ON a.id = uta.amenity_id AND a.deleted_at IS NULL
                           WHERE uta.unit_type_id = ut.id AND uta.deleted_at IS NULL), '[]'::json) AS amenities
           FROM unit_types ut JOIN branches br ON br.id = ut.branch_id
          WHERE ut.deleted_at IS NULL ORDER BY ut.sort_order, ut.code`,
      );
      const amenities = await c.query(`SELECT id, code, name_ar, name_en, icon FROM amenities WHERE deleted_at IS NULL AND is_active ORDER BY name_ar`);
      return { data: r.rows, amenities: amenities.rows };
    });
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(`SELECT * FROM unit_types WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'نوع الوحدة غير موجود');
      const am = await c.query(
        `SELECT a.id, a.code, a.name_ar, a.name_en, a.icon FROM unit_type_amenities uta JOIN amenities a ON a.id = uta.amenity_id
          WHERE uta.unit_type_id = $1 AND uta.deleted_at IS NULL ORDER BY a.name_ar`,
        [id],
      );
      const plans = await c.query(`SELECT * FROM rate_plans WHERE unit_type_id = $1 AND deleted_at IS NULL ORDER BY rental_mode`, [id]);
      return { ...(r.rows[0] as Record<string, unknown>), amenities: am.rows, ratePlans: plans.rows };
    });
  }

  private async syncAmenities(c: any, auth: AuthContext, branchId: string, typeId: string, amenityIds: string[]): Promise<void> {
    const ids = [...new Set(amenityIds)];
    await c.query(
      `UPDATE unit_type_amenities SET deleted_at = now(), updated_by = $1
        WHERE unit_type_id = $2 AND deleted_at IS NULL AND NOT (amenity_id = ANY($3::uuid[]))`,
      [auth.user.id, typeId, ids],
    );
    for (const aid of ids) {
      const ex = await c.query(`SELECT id, deleted_at FROM unit_type_amenities WHERE unit_type_id = $1 AND amenity_id = $2 ORDER BY (deleted_at IS NULL) DESC LIMIT 1`, [typeId, aid]);
      if (ex.rows[0]) {
        if (ex.rows[0].deleted_at) await c.query(`UPDATE unit_type_amenities SET deleted_at = NULL, updated_by = $1 WHERE id = $2`, [auth.user.id, ex.rows[0].id]);
      } else {
        await c.query(
          `INSERT INTO unit_type_amenities (tenant_id, branch_id, unit_type_id, amenity_id, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$5)`,
          [auth.user.tenantId, branchId, typeId, aid, auth.user.id],
        );
      }
    }
  }

  async create(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const branchId = String(input.branch_id ?? auth.branchId ?? auth.allowedBranchIds[0] ?? '');
    return withTenantTx({ ...ctxFromAuth(auth), branchIds: [branchId], bypassBranch: false }, async (c) => {
      const dup = await c.query(`SELECT 1 FROM unit_types WHERE branch_id = $1 AND code = $2 AND deleted_at IS NULL`, [branchId, input.code]);
      if (dup.rowCount) throw new AppError('CONFLICT', 'رمز نوع الوحدة مستخدم في هذا الفرع');
      const base = Number(input.base_guests ?? 1);
      const max = Number(input.max_guests ?? 2);
      if (base > max) throw new AppError('VALIDATION_ERROR', 'عدد الضيوف الأساسي يجب ألا يتجاوز الحد الأقصى');
      const r = await c.query<{ id: string }>(
        `INSERT INTO unit_types (tenant_id, branch_id, code, name_ar, name_en, description, area_sqm, bedrooms, bathrooms, max_guests,
                                 base_guests, beds, base_price_daily, base_price_monthly, base_price_yearly, extra_guest_price,
                                 images, sort_order, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20,$20) RETURNING id`,
        [auth.user.tenantId, branchId, input.code, input.name_ar, input.name_en ?? null, input.description ?? null,
          input.area_sqm ?? null, input.bedrooms ?? 1, input.bathrooms ?? 1, max, base, input.beds ?? 1,
          input.base_price_daily ?? 0, input.base_price_monthly ?? null, input.base_price_yearly ?? null, input.extra_guest_price ?? 0,
          JSON.stringify(input.images ?? []), input.sort_order ?? 0, input.is_active ?? true, auth.user.id],
      );
      const id = r.rows[0]!.id;
      if (Array.isArray(input.amenity_ids)) await this.syncAmenities(c, auth, branchId, id, input.amenity_ids as string[]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId, userId: auth.user.id, ...meta }, { action: 'unit_types.create', entityType: 'unit_type', entityId: id, after: input });
      return { id };
    });
  }

  async update(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query<{ id: string; branch_id: string }>(`SELECT * FROM unit_types WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'نوع الوحدة غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      for (const col of COLS) {
        if (input[col] !== undefined) {
          if (col === 'images') sets.push(`${col} = ${push(JSON.stringify(input[col]))}::jsonb`);
          else sets.push(`${col} = ${push(input[col])}`);
        }
      }
      if (input.base_guests !== undefined || input.max_guests !== undefined) {
        const cur = await c.query<{ base_guests: number; max_guests: number }>(`SELECT base_guests, max_guests FROM unit_types WHERE id = $1`, [id]);
        const base = Number(input.base_guests ?? cur.rows[0]!.base_guests);
        const max = Number(input.max_guests ?? cur.rows[0]!.max_guests);
        if (base > max) throw new AppError('VALIDATION_ERROR', 'عدد الضيوف الأساسي يجب ألا يتجاوز الحد الأقصى');
      }
      if (sets.length > 0) {
        sets.push(`updated_by = ${push(auth.user.id)}`);
        const idp = push(id);
        await c.query(`UPDATE unit_types SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      }
      if (Array.isArray(input.amenity_ids)) await this.syncAmenities(c, auth, before.rows[0].branch_id, id, input.amenity_ids as string[]);
      const after = await c.query(`SELECT * FROM unit_types WHERE id = $1`, [id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: before.rows[0].branch_id, userId: auth.user.id, ...meta }, { action: 'unit_types.update', entityType: 'unit_type', entityId: id, before: before.rows[0], after: after.rows[0] });
      return after.rows[0];
    });
  }

  /** تفعيل/تعطيل — الحذف الحقيقي (soft) مسموح فقط إن لم تكن هناك وحدات مرتبطة */
  async setActive(auth: AuthContext, id: string, active: boolean, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query<{ id: string; branch_id: string; is_active: boolean }>(`SELECT id, branch_id, is_active FROM unit_types WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'نوع الوحدة غير موجود');
      await c.query(`UPDATE unit_types SET is_active = $1, updated_by = $2 WHERE id = $3`, [active, auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: before.rows[0].branch_id, userId: auth.user.id, ...meta }, { action: active ? 'unit_types.activate' : 'unit_types.deactivate', entityType: 'unit_type', entityId: id, before: { is_active: before.rows[0].is_active }, after: { is_active: active } });
      return { id, is_active: active };
    });
  }

  async remove(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query<{ id: string; branch_id: string; is_active: boolean }>(`SELECT id, branch_id, is_active FROM unit_types WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'نوع الوحدة غير موجود');
      const units = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM units WHERE unit_type_id = $1 AND deleted_at IS NULL`, [id]);
      if (Number(units.rows[0]!.n) > 0) throw new AppError('CONFLICT', 'النوع مرتبط بوحدات — عطّله (is_active=false) بدلاً من الحذف');
      await c.query(`UPDATE unit_types SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: before.rows[0].branch_id, userId: auth.user.id, ...meta }, { action: 'unit_types.delete', entityType: 'unit_type', entityId: id, before: before.rows[0] });
      return { ok: true };
    });
  }
}
