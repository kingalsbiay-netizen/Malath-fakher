/**
 * إدارة الفروع (Organization → Branches):
 *  - CRUD الفروع + رمز فريد لكل مستأجر + فرع افتراضي واحد
 *  - عدد الوحدات/المستخدمين لكل فرع لعرض شاشة الفروع
 *  - لا يحذف فرعاً فيه وحدات أو حجوزات
 */
import { Injectable } from '@nestjs/common';
import { AppError } from '../../core/errors';
import { withTenantTx, type DbClient } from '../../core/db';
import { writeAudit } from '../../core/audit';
import { adminCtx } from '../../core/guards';
import type { AuthContext } from './access.types';

export interface BranchInput {
  code: string;
  nameAr: string;
  nameEn?: string | null;
  branchType?: 'hotel' | 'serviced_apartments' | 'resort' | 'mixed';
  vatNumber?: string | null;
  crNumber?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  country?: string;
  timezone?: string;
  currency?: string;
  checkInTime?: string;
  checkOutTime?: string;
  isActive?: boolean;
  isDefault?: boolean;
  settings?: Record<string, unknown>;
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/;

@Injectable()
export class BranchesService {
  async list(auth: AuthContext) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const r = await c.query(
        `SELECT b.id, b.code, b.name_ar, b.name_en, b.branch_type, b.vat_number, b.cr_number, b.phone, b.email,
                b.address, b.city, b.country, b.timezone, b.currency, b.check_in_time, b.check_out_time,
                b.is_active, b.is_default, b.settings->'contract' AS contract_settings, b.created_at,
                (SELECT count(*)::int FROM units u WHERE u.branch_id = b.id AND u.deleted_at IS NULL) AS units_count,
                (SELECT count(*)::int FROM user_branch_roles x WHERE x.branch_id = b.id AND x.deleted_at IS NULL) AS users_count
           FROM branches b WHERE b.deleted_at IS NULL
          ORDER BY b.is_default DESC, b.code`,
      );
      return { data: r.rows };
    });
  }

  /** سياسات العقد لكل الفروع — قراءة لكل مستخدم مصادق (بلا صلاحية إعدادات) لعرض/طباعة عقد الحجز */
  async contracts(auth: AuthContext) {
    return withTenantTx({ tenantId: auth.user.tenantId, userId: auth.user.id, branchIds: [], bypassBranch: true }, async (c) => {
      const r = await c.query(
        `SELECT id, code, name_ar, name_en, city, address, phone, email, vat_number, cr_number,
                check_in_time, check_out_time, settings->'contract' AS contract
           FROM branches WHERE deleted_at IS NULL ORDER BY is_default DESC, code`,
      );
      return { data: r.rows };
    });
  }

  async get(auth: AuthContext, id: string) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const r = await c.query(
        `SELECT id, code, name_ar, name_en, branch_type, vat_number, cr_number, phone, email, address, city, country,
                timezone, currency, check_in_time, check_out_time, is_active, is_default, settings, created_at, updated_at, version
           FROM branches WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الفرع غير موجود');
      return r.rows[0];
    });
  }

  async create(auth: AuthContext, input: BranchInput, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    if (!CODE_RE.test(input.code)) throw new AppError('VALIDATION_ERROR', 'رمز الفرع غير صالح (حروف/أرقام/_- فقط)');
    if (input.vatNumber && !/^\d{15}$/.test(input.vatNumber)) throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
    return withTenantTx(adminCtx(auth), async (c) => {
      const dup = await c.query(`SELECT 1 FROM branches WHERE code = $1 AND deleted_at IS NULL`, [input.code]);
      if (dup.rowCount) throw new AppError('DUPLICATE_BRANCH_CODE', 'رمز الفرع مستخدم');
      if (input.isDefault) {
        await c.query(`UPDATE branches SET is_default = false WHERE is_default AND deleted_at IS NULL`);
      }
      const r = await c.query<{ id: string }>(
        `INSERT INTO branches (tenant_id, code, name_ar, name_en, branch_type, vat_number, cr_number, phone, email, address, city,
                               country, timezone, currency, check_in_time, check_out_time, is_active, is_default, settings, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $20)
         RETURNING id`,
        [
          auth.user.tenantId, input.code, input.nameAr, input.nameEn ?? null, input.branchType ?? 'hotel',
          input.vatNumber ?? null, input.crNumber ?? null, input.phone ?? null, input.email ?? null,
          input.address ?? null, input.city ?? null, input.country ?? 'SA', input.timezone ?? 'Asia/Riyadh',
          input.currency ?? 'SAR', input.checkInTime ?? '14:00', input.checkOutTime ?? '12:00',
          input.isActive ?? true, input.isDefault ?? false, JSON.stringify(input.settings ?? {}), auth.user.id,
        ],
      );
      const id = r.rows[0]!.id;
      const created = await this.fetch(c, id);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: id, userId: auth.user.id, ...meta }, { action: 'branches.create', entityType: 'branch', entityId: id, after: created });
      return created;
    });
  }

  async update(auth: AuthContext, id: string, input: Partial<BranchInput>, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    if (input.vatNumber !== undefined && input.vatNumber !== null && !/^\d{15}$/.test(input.vatNumber)) {
      throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
    }
    return withTenantTx(adminCtx(auth), async (c) => {
      const before = await this.fetch(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'الفرع غير موجود');
      if (input.isDefault) await c.query(`UPDATE branches SET is_default = false WHERE is_default AND deleted_at IS NULL AND id <> $1`, [id]);
      const map: Record<string, unknown> = {
        name_ar: input.nameAr, name_en: input.nameEn, branch_type: input.branchType, vat_number: input.vatNumber,
        cr_number: input.crNumber, phone: input.phone, email: input.email, address: input.address, city: input.city,
        country: input.country, timezone: input.timezone, currency: input.currency, check_in_time: input.checkInTime,
        check_out_time: input.checkOutTime, is_active: input.isActive, is_default: input.isDefault,
      };
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      for (const [col, val] of Object.entries(map)) {
        if (val !== undefined) sets.push(`${col} = ${push(val)}`);
      }
      if (input.settings !== undefined) sets.push(`settings = ${push(JSON.stringify(input.settings))}::jsonb`);
      if (sets.length === 0) return before;
      sets.push(`updated_by = ${push(auth.user.id)}`);
      const idp = push(id);
      await c.query(`UPDATE branches SET ${sets.join(', ')} WHERE id = ${idp}`, params);
      const after = await this.fetch(c, id);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: id, userId: auth.user.id, ...meta }, { action: 'branches.update', entityType: 'branch', entityId: id, before, after });
      return after;
    });
  }

  async remove(auth: AuthContext, id: string, meta: { ip: string | null; userAgent: string | null; requestId: string | null }) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const before = await this.fetch(c, id);
      if (!before) throw new AppError('NOT_FOUND', 'الفرع غير موجود');
      if ((before as { is_default?: boolean }).is_default) throw new AppError('CONFLICT', 'لا يمكن حذف الفرع الافتراضي — اجعل فرعاً آخر افتراضياً أولاً');
      const refs = await c.query<{ units: string; reservations: string }>(
        `SELECT (SELECT count(*)::text FROM units WHERE branch_id = $1 AND deleted_at IS NULL) AS units,
                (SELECT count(*)::text FROM reservations WHERE branch_id = $1 AND deleted_at IS NULL) AS reservations`,
        [id],
      );
      if (Number(refs.rows[0]!.units) > 0 || Number(refs.rows[0]!.reservations) > 0) {
        throw new AppError('CONFLICT', 'الفرع يحتوي وحدات أو حجوزات — عطّله بدلاً من حذفه');
      }
      await c.query(`UPDATE branches SET deleted_at = now(), updated_by = $1 WHERE id = $2`, [auth.user.id, id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: id, userId: auth.user.id, ...meta }, { action: 'branches.delete', entityType: 'branch', entityId: id, before });
      return { ok: true };
    });
  }

  private async fetch(c: DbClient, id: string) {
    const r = await c.query(
      `SELECT id, code, name_ar, name_en, branch_type, vat_number, cr_number, phone, email, address, city, country,
              timezone, currency, check_in_time, check_out_time, is_active, is_default, settings
         FROM branches WHERE id = $1 AND deleted_at IS NULL`,
      [id],
    );
    return r.rows[0] ?? null;
  }
}
