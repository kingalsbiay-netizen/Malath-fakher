/**
 * وحدة العملاء (CRM) — المرحلة 4 (4.4):
 *  - عملاء (guests): اسم رباعي عربي/إنجليزي، جنس، ميلاد ميلادي+هجري، فئة، لوحة سيارة، صورة،
 *    الجنسية/نوع الضيف/نوع الهوية+رقمها (مشفّر + blind index)/رقم الإصدار/دولة الإصدار مع تحقق واقتراح تلقائي
 *  - جهات اتصال: جوال بعدد الدولة، هاتف عمل، بريد، عنوان
 *  - ملف موحّد بين الفروع (RLS مستوى المستأجر): إقامات، مدفوعات، ملاحظات، قائمة سوداء عند التسكين
 *  - دمج المكررين (crm.merge)
 *  - شركات وعقود بأسعار خاصة وحدود ائتمان + موردون (suppliers)
 *  - قوائم مرجعية (مصادر/أغراض الحجز) قابلة للإدارة (lookups.manage)
 */
import { Injectable } from '@nestjs/common';
import { withTenantTx, type DbClient } from '../../core/db';
import { AppError } from '../../core/errors';
import { adminCtx, ctxFromAuth } from '../../core/guards';
import { blindIndex, decryptSecret, encryptSecret } from '../../core/crypto';
import { writeAudit } from '../../core/audit';
import type { AuthContext } from '../access/access.types';
import {
  GUEST_TYPES,
  ID_TYPES,
  normalizePhone,
  suggestIdentity,
  validateArabicName,
  validateEnglishName,
  validateIdNumber,
  type GuestTypeValue,
  type IdTypeValue,
} from './id-validation';

type Meta = { ip: string | null; userAgent: string | null; requestId: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATE_RE = /^[A-Za-z0-9\u0600-\u06FF ]{2,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface IdentityInput {
  idType: IdTypeValue;
  idNumber: string;
  idVersion?: string | null;
  issuingCountry?: string | null;
  issueDate?: string | null;
  issueDateHijri?: string | null;
  expiryDate?: string | null;
  expiryDateHijri?: string | null;
  isPrimary?: boolean;
}

export interface GuestInput {
  firstNameAr: string;
  fatherNameAr?: string | null;
  grandfatherNameAr?: string | null;
  familyNameAr: string;
  firstNameEn?: string | null;
  fatherNameEn?: string | null;
  grandfatherNameEn?: string | null;
  familyNameEn?: string | null;
  gender?: 'male' | 'female' | null;
  birthDate?: string | null;
  birthDateHijri?: string | null;
  guestClass?: string;
  nationality?: string | null;
  guestType?: GuestTypeValue;
  phoneCountryCode?: string;
  phone?: string | null;
  workPhone?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  country?: string;
  plateNumber?: string | null;
  photoUrl?: string | null;
  notes?: string | null;
  tags?: string[];
  identity?: IdentityInput | null;
  companyId?: string | null;
}

export interface GuestListQuery {
  search?: string;
  guestType?: string;
  guestClass?: string;
  nationality?: string;
  hasBlacklist?: string;
  page?: string;
  pageSize?: string;
}

const GUEST_COLS = `g.id, g.first_name_ar, g.father_name_ar, g.grandfather_name_ar, g.family_name_ar,
  g.first_name_en, g.father_name_en, g.grandfather_name_en, g.family_name_en, g.gender,
  g.birth_date::text AS birth_date, g.birth_date_hijri, g.guest_class, g.nationality, g.guest_type,
  g.phone_country_code, g.phone, g.work_phone, g.email, g.address, g.city, g.country, g.plate_number,
  g.photo_url, g.notes, g.tags, g.created_at, g.updated_at,
  (g.first_name_ar || ' ' || coalesce(g.father_name_ar || ' ', '') || coalesce(g.grandfather_name_ar || ' ', '') || g.family_name_ar) AS full_name_ar`;

@Injectable()
export class CrmService {
  // ───────────────────────── العملاء ─────────────────────────
  async listGuests(auth: AuthContext, q: GuestListQuery) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20) || 20));
      const params: unknown[] = [];
      const where: string[] = ['g.deleted_at IS NULL'];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.search && q.search.trim()) {
        const p = `%${q.search.trim()}%`;
        const i1 = add(p);
        const i2 = add(p);
        const i3 = add(p);
        const i4 = add(p);
        const i5 = add(p);
        where.push(`(g.first_name_ar ILIKE ${i1} OR g.family_name_ar ILIKE ${i2} OR g.phone ILIKE ${i3}
          OR g.email::text ILIKE ${i4} OR g.plate_number ILIKE ${i5}
          OR (g.first_name_en || ' ' || coalesce(g.family_name_en,'')) ILIKE ${i5})`);
      }
      if (q.guestType) where.push(`g.guest_type = ${add(q.guestType)}::guest_type`);
      if (q.guestClass) where.push(`g.guest_class = ${add(q.guestClass)}`);
      if (q.nationality) where.push(`g.nationality = ${add(String(q.nationality).toUpperCase())}`);
      if (q.hasBlacklist === 'true') where.push(`EXISTS (SELECT 1 FROM blacklist b WHERE b.guest_id = g.id AND b.is_active AND b.deleted_at IS NULL)`);
      const whereSql = where.join(' AND ');
      const total = await c.query<{ n: string }>(`SELECT count(*) AS n FROM guests g WHERE ${whereSql}`, params);
      const rows = await c.query(
        `SELECT ${GUEST_COLS},
                (SELECT count(*)::int FROM stays s WHERE s.guest_id = g.id AND s.deleted_at IS NULL) AS stays_count,
                (SELECT COALESCE(SUM(p.amount),0)::float8 FROM payments p WHERE p.reservation_id IN (SELECT r.id FROM reservations r WHERE r.guest_id = g.id)) AS total_paid,
                EXISTS (SELECT 1 FROM blacklist b WHERE b.guest_id = g.id AND b.is_active AND b.deleted_at IS NULL) AS blacklisted
           FROM guests g WHERE ${whereSql}
          ORDER BY g.created_at DESC, g.first_name_ar
          LIMIT ${add(pageSize)} OFFSET ${add((page - 1) * pageSize)}`,
        params,
      );
      return { total: Number(total.rows[0]!.n), page, pageSize, rows: rows.rows };
    });
  }

  async searchGuests(auth: AuthContext, q: { query?: string; idNumber?: string; phone?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['g.deleted_at IS NULL'];
      const params: unknown[] = [];
      const add = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (q.idNumber) {
        const hash = blindIndex(q.idNumber);
        where.push(`EXISTS (SELECT 1 FROM guest_identities gi WHERE gi.guest_id = g.id AND gi.id_number_hash = ${add(hash)} AND gi.deleted_at IS NULL)`);
      }
      if (q.phone) {
        const clean = String(q.phone).replace(/[\s-]+/g, '');
        where.push(`(g.phone LIKE ${add(`%${clean}%`)} OR g.work_phone LIKE ${add(`%${clean}%`)})`);
      }
      if (q.query && q.query.trim()) {
        const p = `%${q.query.trim()}%`;
        where.push(`(g.first_name_ar ILIKE ${add(p)} OR g.family_name_ar ILIKE ${add(p)} OR g.phone ILIKE ${add(p)} OR g.plate_number ILIKE ${add(p)} OR g.email::text ILIKE ${add(p)})`);
      }
      const rows = await c.query(
        `SELECT ${GUEST_COLS} FROM guests g WHERE ${where.join(' AND ')} ORDER BY g.created_at DESC LIMIT 25`,
        params,
      );
      return { rows: rows.rows };
    });
  }

  private async loadGuestRow(c: DbClient, id: string) {
    if (!UUID_RE.test(id)) throw new AppError('NOT_FOUND', 'العميل غير موجود');
    const r = await c.query(`SELECT ${GUEST_COLS} FROM guests g WHERE g.id = $1 AND g.deleted_at IS NULL`, [id]);
    if (!r.rows[0]) throw new AppError('NOT_FOUND', 'العميل غير موجود');
    return r.rows[0] as Record<string, unknown>;
  }

  private async identityView(c: DbClient, guestId: string) {
    const r = await c.query(
      `SELECT id, id_type, id_number_last4, id_version, issuing_country, issue_date::text AS issue_date, issue_date_hijri,
              expiry_date::text AS expiry_date, expiry_date_hijri, is_primary, id_number_encrypted
         FROM guest_identities WHERE guest_id = $1 AND deleted_at IS NULL ORDER BY is_primary DESC, created_at`,
      [guestId],
    );
    return r.rows.map((row) => {
      const { id_number_encrypted, ...rest } = row as Record<string, unknown>;
      let idNumberMasked = `******${String(rest.id_number_last4 ?? '')}`;
      try {
        const plain = decryptSecret(String(id_number_encrypted));
        idNumberMasked = `${'*'.repeat(Math.max(0, plain.length - 4))}${plain.slice(-4)}`;
      } catch {
        /* يبقى القناع */
      }
      return { ...rest, id_number_masked: idNumberMasked };
    });
  }

  private async blacklistFor(c: DbClient, guestId: string, idHashes: string[], phone: string | null) {
    const r = await c.query(
      `SELECT id, reason, level, starts_at, ends_at, is_active, guest_id, phone, full_name
         FROM blacklist
        WHERE deleted_at IS NULL AND is_active
          AND (guest_id = $1 OR ($2::text[] IS NOT NULL AND id_number_hash = ANY($2::text[])) OR ($3::text IS NOT NULL AND phone = $3))
        ORDER BY created_at DESC`,
      [guestId, idHashes.length ? idHashes : null, phone],
    );
    return r.rows;
  }

  async getGuest(auth: AuthContext, id: string) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const guest = await this.loadGuestRow(c, id);
      const identities = await this.identityView(c, id);
      const hashes = await c.query<{ h: string }>(`SELECT id_number_hash AS h FROM guest_identities WHERE guest_id = $1 AND deleted_at IS NULL`, [id]);
      const blacklist = await this.blacklistFor(c, id, hashes.rows.map((x) => x.h), (guest.phone as string | null) ?? null);
      const stays = await c.query(
        `SELECT s.id, s.branch_id, b.name_ar AS branch_name, s.reservation_id, s.unit_id, u.code AS unit_code,
                s.status, s.actual_check_in, s.expected_check_out, s.actual_check_out
           FROM stays s JOIN units u ON u.id = s.unit_id JOIN branches b ON b.id = s.branch_id
          WHERE s.guest_id = $1 AND s.deleted_at IS NULL ORDER BY s.actual_check_in DESC LIMIT 50`,
        [id],
      );
      const reservations = await c.query(
        `SELECT r.id, r.reservation_number::text AS reservation_number, r.branch_id, r.status, r.check_in, r.check_out,
                r.nights, r.total_amount::float8 AS total_amount, r.paid_amount::float8 AS paid_amount, r.balance::float8 AS balance
           FROM reservations r WHERE r.guest_id = $1 AND r.deleted_at IS NULL ORDER BY r.check_in DESC LIMIT 50`,
        [id],
      );
      const payments = await c.query(
        `SELECT p.id, p.payment_number::text AS payment_number, p.amount::float8 AS amount, p.direction, p.paid_at,
                p.payment_method_id, pm.name_ar AS payment_method
           FROM payments p LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
          WHERE p.reservation_id IN (SELECT r.id FROM reservations r WHERE r.guest_id = $1) AND p.deleted_at IS NULL
          ORDER BY p.paid_at DESC LIMIT 50`,
        [id],
      );
      const notes = await c.query(
        `SELECT n.id, n.guest_id, n.note, n.created_at, u.full_name_ar AS author
           FROM guest_notes n LEFT JOIN users u ON u.id = n.created_by
          WHERE n.guest_id = $1 AND n.deleted_at IS NULL ORDER BY n.created_at DESC LIMIT 50`,
        [id],
      );
      const balance = payments.rows.reduce((s, p) => s + Number(p.amount), 0);
      return {
        ...guest,
        identities,
        blacklist,
        blacklisted: blacklist.length > 0,
        stays: stays.rows,
        reservations: reservations.rows,
        payments: payments.rows,
        notes: notes.rows,
        summary: {
          staysCount: stays.rows.length,
          reservationsCount: reservations.rows.length,
          paymentsTotal: Math.round(balance * 100) / 100,
        },
      };
    });
  }

  async createGuest(auth: AuthContext, input: GuestInput, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => this.createGuestInTx(c, auth, input, meta));
  }

  /** إنشاء عميل داخل معاملة قائمة (يُستخدم من شاشة الحجز للـ quick-add) */
  async createGuestInTx(c: DbClient, auth: AuthContext, input: GuestInput, meta: Meta) {
    // التحقق من الاسم الرباعي
    const errs: string[] = [];
    const e1 = validateArabicName(input.firstNameAr, 'الاسم الأول');
    const e2 = validateArabicName(input.familyNameAr, 'اسم العائلة');
    const e3 = validateEnglishName(input.firstNameEn, 'الاسم الأول بالإنجليزية');
    const e4 = validateEnglishName(input.familyNameEn, 'اسم العائلة بالإنجليزية');
    if (e1) errs.push(e1);
    if (e2) errs.push(e2);
    if (e3) errs.push(e3);
    if (e4) errs.push(e4);
    if (input.gender && !['male', 'female'].includes(input.gender)) errs.push('الجنس غير صالح');
    if (input.guestType && !GUEST_TYPES.includes(input.guestType)) errs.push('نوع الضيف غير صالح');
    if (input.email && !EMAIL_RE.test(input.email)) errs.push('البريد الإلكتروني غير صالح');
    if (input.plateNumber && !PLATE_RE.test(input.plateNumber)) errs.push('رقم لوحة السيارة غير صالح');
    if (input.country && !/^[A-Z]{2}$/i.test(input.country)) errs.push('الدولة يجب أن تكون رمزاً من حرفين');
    if (input.nationality && !/^[A-Z]{2}$/i.test(input.nationality)) errs.push('الجنسية يجب أن تكون رمزاً من حرفين');
    if (errs.length) throw new AppError('VALIDATION_ERROR', 'بيانات العميل غير صالحة', { validation: errs });

    {
      const nationality = input.nationality ? input.nationality.toUpperCase() : null;
      const suggested = suggestIdentity(nationality);
      const guestType = input.guestType ?? suggested.guestType;

      // التحقق من الهوية إن وُجدت
      let identity: { type: IdTypeValue; normalized: string; version: string | null; issuingCountry: string | null } | null = null;
      if (input.identity) {
        const idType = input.identity.idType;
        if (!ID_TYPES.includes(idType)) throw new AppError('VALIDATION_ERROR', 'نوع الهوية غير صالح');
        const issuingCountry = input.identity.issuingCountry ? input.identity.issuingCountry.toUpperCase() : suggested.issuingCountry;
        const v = validateIdNumber(idType, input.identity.idNumber, issuingCountry);
        if (!v.valid) throw new AppError('VALIDATION_ERROR', v.message ?? 'رقم الهوية غير صالح', { field: 'identity.idNumber' });
        identity = {
          type: idType,
          normalized: v.normalized,
          version: input.identity.idVersion?.trim() ?? null,
          issuingCountry: issuingCountry ?? null,
        };
        // منع التكرار ببصمة الهوية (سجل نشط أساسي)
        const dup = await c.query(
          `SELECT gi.guest_id, g.first_name_ar, g.family_name_ar FROM guest_identities gi JOIN guests g ON g.id = gi.guest_id
            WHERE gi.id_number_hash = $1 AND gi.id_type = $2::id_type AND gi.is_primary AND gi.deleted_at IS NULL AND g.deleted_at IS NULL LIMIT 1`,
          [blindIndex(identity.normalized), identity.type],
        );
        if (dup.rows[0]) {
          throw new AppError('CONFLICT', 'رقم الهوية مسجّل لعميل آخر', {
            constraint: 'uq_guest_identities_active',
            guestId: (dup.rows[0] as { guest_id: string }).guest_id,
          });
        }
      }

      const phone = input.phone ? normalizePhone(input.phoneCountryCode ?? '+966', input.phone) : null;
      const r = await c.query(
        `INSERT INTO guests (tenant_id, first_name_ar, father_name_ar, grandfather_name_ar, family_name_ar,
                             first_name_en, father_name_en, grandfather_name_en, family_name_en, gender,
                             birth_date, birth_date_hijri, guest_class, nationality, guest_type,
                             phone_country_code, phone, work_phone, email, address, city, country,
                             plate_number, photo_url, notes, tags, company_id, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::gender,$11::date,$12,$13,$14,$15::guest_type,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
         RETURNING ${GUEST_COLS.replace(/g\./g, '')}`,
        [
          auth.user.tenantId, input.firstNameAr.trim(), input.fatherNameAr?.trim() || null, input.grandfatherNameAr?.trim() || null, input.familyNameAr.trim(),
          input.firstNameEn?.trim() || null, input.fatherNameEn?.trim() || null, input.grandfatherNameEn?.trim() || null, input.familyNameEn?.trim() || null,
          input.gender ?? null, input.birthDate ?? null, input.birthDateHijri ?? null, input.guestClass ?? 'regular', nationality, guestType,
          phone?.countryCode ?? (input.phoneCountryCode ?? '+966'), phone?.phone ?? null, input.workPhone ?? null, input.email?.toLowerCase() ?? null,
          input.address ?? null, input.city ?? null, (input.country ?? 'SA').toUpperCase(), input.plateNumber?.trim() ?? null, input.photoUrl ?? null,
          input.notes ?? null, input.tags ?? [], input.companyId ?? null, auth.user.id, auth.user.id,
        ],
      );
      const guest = r.rows[0] as Record<string, unknown>;
      if (identity) await this.insertIdentity(c, auth, guest.id as string, identity, true);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'guest.created', entityType: 'guest', entityId: guest.id as string, after: { guestType, nationality, hasIdentity: !!identity },
      });
      const identities = await this.identityView(c, guest.id as string);
      return { ...guest, identities, suggested: suggested };
    }
  }

  private async insertIdentity(
    c: DbClient,
    auth: AuthContext,
    guestId: string,
    identity: { type: IdTypeValue; normalized: string; version: string | null; issuingCountry: string | null },
    primary: boolean,
  ) {
    if (primary) {
      await c.query(`UPDATE guest_identities SET is_primary = false WHERE guest_id = $1 AND is_primary AND deleted_at IS NULL`, [guestId]);
    }
    const r = await c.query(
      `INSERT INTO guest_identities (tenant_id, guest_id, id_type, id_number_encrypted, id_number_hash, id_number_last4,
                                     id_version, issuing_country, is_primary, created_by, updated_by)
       VALUES ($1,$2,$3::id_type,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id`,
      [
        auth.user.tenantId, guestId, identity.type, encryptSecret(identity.normalized), blindIndex(identity.normalized),
        identity.normalized.slice(-4), identity.version, identity.issuingCountry, primary, auth.user.id,
      ],
    );
    return r.rows[0] as { id: string };
  }

  async updateGuest(auth: AuthContext, id: string, input: Partial<GuestInput>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await this.loadGuestRow(c, id);
      const sets: string[] = [];
      const params: unknown[] = [];
      const push = (v: unknown) => {
        params.push(v);
        return `$${params.length}`;
      };
      const setIf = (col: string, val: unknown) => sets.push(`${col} = ${push(val)}`);
      const map: Array<[keyof GuestInput, string]> = [
        ['firstNameAr', 'first_name_ar'], ['fatherNameAr', 'father_name_ar'], ['grandfatherNameAr', 'grandfather_name_ar'],
        ['familyNameAr', 'family_name_ar'], ['firstNameEn', 'first_name_en'], ['fatherNameEn', 'father_name_en'],
        ['grandfatherNameEn', 'grandfather_name_en'], ['familyNameEn', 'family_name_en'], ['gender', 'gender'],
        ['birthDate', 'birth_date'], ['birthDateHijri', 'birth_date_hijri'], ['guestClass', 'guest_class'],
        ['nationality', 'nationality'], ['guestType', 'guest_type'], ['workPhone', 'work_phone'], ['email', 'email'],
        ['address', 'address'], ['city', 'city'], ['country', 'country'], ['plateNumber', 'plate_number'],
        ['photoUrl', 'photo_url'], ['notes', 'notes'], ['tags', 'tags'], ['companyId', 'company_id'],
      ];
      const errs: string[] = [];
      for (const [key, col] of map) {
        if (input[key] === undefined) continue;
        let v = input[key] as unknown;
        let cast = '';
        if (key === 'firstNameAr' || key === 'familyNameAr' || key === 'fatherNameAr' || key === 'grandfatherNameAr') {
          const e = validateArabicName(String(v ?? ''), col);
          if (e) errs.push(e);
          v = v ? String(v).trim() : null;
        } else if (key === 'firstNameEn' || key === 'familyNameEn' || key === 'fatherNameEn' || key === 'grandfatherNameEn') {
          const e = validateEnglishName(v as string | null, col);
          if (e) errs.push(e);
          v = v ? String(v).trim() : null;
        } else if (key === 'gender') {
          cast = '::gender';
        } else if (key === 'guestType') {
          cast = '::guest_type';
        } else if (key === 'nationality' || key === 'country') {
          v = v ? String(v).toUpperCase() : null;
        } else if (key === 'email') {
          if (v && !EMAIL_RE.test(String(v))) errs.push('البريد الإلكتروني غير صالح');
          v = v ? String(v).toLowerCase() : null;
        } else if (key === 'birthDate') {
          cast = '::date';
        }
        if (v === null || v === undefined) sets.push(`${col} = NULL`);
        else sets.push(`${col} = ${push(v)}${cast}`);
      }
      if (input.phoneCountryCode !== undefined || input.phone !== undefined) {
        const cur = before as Record<string, unknown>;
        const cc = input.phoneCountryCode ?? String(cur.phone_country_code ?? '+966');
        const ph = input.phone === undefined ? String(cur.phone ?? '') : String(input.phone ?? '');
        if (ph) {
          const norm = normalizePhone(cc, ph);
          setIf('phone_country_code', norm.countryCode);
          setIf('phone', norm.phone);
        } else {
          setIf('phone_country_code', cc);
          sets.push('phone = NULL');
        }
      }
      if (errs.length) throw new AppError('VALIDATION_ERROR', 'بيانات العميل غير صالحة', { validation: errs });
      if (input.guestType && !GUEST_TYPES.includes(input.guestType)) throw new AppError('VALIDATION_ERROR', 'نوع الضيف غير صالح');
      if (input.plateNumber && !PLATE_RE.test(input.plateNumber)) throw new AppError('VALIDATION_ERROR', 'رقم لوحة السيارة غير صالح');

      sets.push(`updated_by = ${push(auth.user.id)}`);
      params.push(id);
      const idp = `$${params.length}`;
      const r = await c.query(`UPDATE guests SET ${sets.join(', ')} WHERE id = ${idp} AND deleted_at IS NULL RETURNING ${GUEST_COLS.replace(/g\./g, '')}`, params);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'العميل غير موجود');

      // إضافة/تعديل هوية
      if (input.identity) {
        const idType = input.identity.idType;
        if (!ID_TYPES.includes(idType)) throw new AppError('VALIDATION_ERROR', 'نوع الهوية غير صالح');
        const v = validateIdNumber(idType, input.identity.idNumber, input.identity.issuingCountry);
        if (!v.valid) throw new AppError('VALIDATION_ERROR', v.message ?? 'رقم الهوية غير صالح');
        const dup = await c.query(
          `SELECT guest_id FROM guest_identities WHERE id_number_hash = $1 AND id_type = $2::id_type AND is_primary AND deleted_at IS NULL AND guest_id <> $3 LIMIT 1`,
          [blindIndex(v.normalized), idType, id],
        );
        if (dup.rows[0]) throw new AppError('CONFLICT', 'رقم الهوية مسجّل لعميل آخر', { constraint: 'uq_guest_identities_active' });
        await this.insertIdentity(c, auth, id, {
          type: idType,
          normalized: v.normalized,
          version: input.identity.idVersion?.trim() ?? null,
          issuingCountry: input.identity.issuingCountry ? input.identity.issuingCountry.toUpperCase() : null,
        }, input.identity.isPrimary ?? true);
      }
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'guest.updated', entityType: 'guest', entityId: id, before, after: r.rows[0],
      });
      const identities = await this.identityView(c, id);
      return { ...(r.rows[0] as Record<string, unknown>), identities };
    });
  }

  async addGuestNote(auth: AuthContext, guestId: string, note: string, meta: Meta) {
    if (!note || note.trim().length < 2) throw new AppError('VALIDATION_ERROR', 'الملاحظة مطلوبة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      await this.loadGuestRow(c, guestId);
      const r = await c.query(
        `INSERT INTO guest_notes (tenant_id, guest_id, note, created_by, updated_by) VALUES ($1,$2,$3,$4,$4)
         RETURNING id, guest_id, note, created_at`,
        [auth.user.tenantId, guestId, note.trim(), auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'guest.note_added', entityType: 'guest', entityId: guestId, after: { note: note.trim() },
      });
      return r.rows[0];
    });
  }

  async deleteGuest(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await this.loadGuestRow(c, id);
      const refs = await c.query(
        `SELECT (SELECT count(*)::int FROM reservations WHERE guest_id = $1 AND deleted_at IS NULL) AS reservations,
                (SELECT count(*)::int FROM stays WHERE guest_id = $1 AND deleted_at IS NULL) AS stays`,
        [id],
      );
      const ref = refs.rows[0] as { reservations: number; stays: number };
      if (ref.reservations > 0 || ref.stays > 0) {
        throw new AppError('CONFLICT', 'لا يمكن حذف عميل له حجوزات أو إقامات — يمكن تعطيله فقط');
      }
      await c.query(`UPDATE guests SET deleted_at = now(), updated_by = $2 WHERE id = $1`, [id, auth.user.id]);
      await c.query(`UPDATE guest_identities SET deleted_at = now(), is_primary = false WHERE guest_id = $1 AND deleted_at IS NULL`, [id]);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'guest.deleted', entityType: 'guest', entityId: id, before,
      });
      return { deleted: true, id };
    });
  }

  /** الاقتراح التلقائي لنوع الهوية/الضيف من الجنسية (واجهة شاشة الحجز) */
  suggest(nationality?: string | null) {
    return suggestIdentity(nationality);
  }

  /** بيانات شاشة العملاء: الخيارات (نوع الضيف/أنواع الهوية/الجنسيات/الفئات) */
  guestOptions() {
    return {
      guestTypes: GUEST_TYPES,
      idTypes: ID_TYPES,
      guestClasses: ['regular', 'silver', 'gold', 'platinum', 'vip'],
      nationalities: ['SA', 'AE', 'KW', 'QA', 'BH', 'OM', 'EG', 'JO', 'SY', 'YE', 'SD', 'IN', 'PK', 'PH', 'US', 'GB', 'FR', 'DE', 'TR', 'CN'],
    };
  }

  // ───────────────────────── دمج المكررين ─────────────────────────
  async duplicates(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      // مجموعات المكررين: بنفس الهاتف أو بنفس بصمة الهوية
      const byPhone = await c.query(
        `SELECT g.phone AS key, count(*)::int AS n, json_agg(json_build_object('id', g.id, 'full_name_ar', ${'g.first_name_ar || \' \' || g.family_name_ar'}, 'phone', g.phone) ORDER BY g.created_at) AS guests
           FROM guests g WHERE g.deleted_at IS NULL AND g.phone IS NOT NULL GROUP BY g.phone HAVING count(*) > 1 ORDER BY count(*) DESC LIMIT 50`,
      );
      const byId = await c.query(
        `SELECT gi.id_number_hash AS key, gi.id_type::text AS id_type, count(DISTINCT gi.guest_id)::int AS n,
                json_agg(DISTINCT jsonb_build_object('id', gi.guest_id, 'full_name_ar', g.first_name_ar || ' ' || g.family_name_ar)) AS guests
           FROM guest_identities gi JOIN guests g ON g.id = gi.guest_id AND g.deleted_at IS NULL
          WHERE gi.deleted_at IS NULL GROUP BY gi.id_number_hash, gi.id_type HAVING count(DISTINCT gi.guest_id) > 1 LIMIT 50`,
      );
      return { byPhone: byPhone.rows, byIdentity: byId.rows };
    });
  }

  /**
   * دمج عميلين مكررين: ينقل الحجوزات/الإقامات/الملاحظات/الوثائق إلى العميل الأساسي ثم يعطّل المكرر.
   * يُتطلب صلاحية crm.merge.
   */
  async mergeGuests(auth: AuthContext, primaryId: string, duplicateId: string, meta: Meta) {
    if (primaryId === duplicateId) throw new AppError('VALIDATION_ERROR', 'لا يمكن دمج العميل مع نفسه');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const primary = await this.loadGuestRow(c, primaryId);
      const duplicate = await this.loadGuestRow(c, duplicateId);
      if (primaryId < duplicateId) {
        // توحيد اتجاه الدمج: الأقدم (created_at) هو الأساسي
        const a = await c.query<{ created_at: Date }>(`SELECT created_at FROM guests WHERE id = $1`, [primaryId]);
        const b = await c.query<{ created_at: Date }>(`SELECT created_at FROM guests WHERE id = $1`, [duplicateId]);
        if (new Date(b.rows[0]!.created_at) < new Date(a.rows[0]!.created_at)) {
          return this.mergeGuestsTx(c, auth, duplicateId, primaryId, meta, duplicate, primary);
        }
      }
      return this.mergeGuestsTx(c, auth, primaryId, duplicateId, meta, primary, duplicate);
    });
  }

  private async mergeGuestsTx(
    c: DbClient,
    auth: AuthContext,
    primaryId: string,
    duplicateId: string,
    meta: Meta,
    primary: Record<string, unknown>,
    duplicate: Record<string, unknown>,
  ) {
    // 1) نقل المراجع
    await c.query(`UPDATE reservations SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE stays SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE reservation_units SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE reservation_guests SET guest_id = $1 WHERE guest_id = $2 AND NOT EXISTS (SELECT 1 FROM reservation_guests x WHERE x.reservation_id = reservation_guests.reservation_id AND x.guest_id = $1 AND x.deleted_at IS NULL)`, [primaryId, duplicateId]);
    await c.query(`UPDATE reservation_guests SET deleted_at = now() WHERE guest_id = $2 AND EXISTS (SELECT 1 FROM reservation_guests x WHERE x.reservation_id = reservation_guests.reservation_id AND x.guest_id = $1 AND x.deleted_at IS NULL)`, [primaryId, duplicateId]);
    await c.query(`UPDATE invoices SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE folios SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE deposits SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE blacklist SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    await c.query(`UPDATE guest_notes SET guest_id = $1 WHERE guest_id = $2`, [primaryId, duplicateId]);
    // 2) نقل الوثائق غير الأساسية
    await c.query(`UPDATE guest_identities SET guest_id = $1, is_primary = false WHERE guest_id = $2 AND deleted_at IS NULL`, [primaryId, duplicateId]);
    // 3) تعطيل المكرر
    await c.query(`UPDATE guests SET deleted_at = now(), updated_by = $2 WHERE id = $1`, [duplicateId, auth.user.id]);
    // 4) دمج الحقول الفارغة من المكرر إلى الأساسي
    const merged = {
      email: primary.email ?? duplicate.email,
      phone: primary.phone ?? duplicate.phone,
      plate_number: primary.plate_number ?? duplicate.plate_number,
      photo_url: primary.photo_url ?? duplicate.photo_url,
      birth_date: primary.birth_date ?? duplicate.birth_date,
      notes: [primary.notes, duplicate.notes].filter(Boolean).join(' | ') || null,
    };
    await c.query(`UPDATE guests SET email = $2, phone = $3, plate_number = $4, photo_url = $5, birth_date = $6, notes = $7, updated_by = $8 WHERE id = $1`, [
      primaryId, merged.email, merged.phone, merged.plate_number, merged.photo_url, merged.birth_date, merged.notes, auth.user.id,
    ]);
    await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
      action: 'guest.merged', entityType: 'guest', entityId: primaryId, before: { duplicateId }, after: { primaryId },
    });
    const updated = await this.loadGuestRow(c, primaryId);
    return { primary: updated, mergedDuplicateId: duplicateId };
  }

  // ───────────────────────── القائمة السوداء ─────────────────────────
  async blacklist(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT b.id, b.guest_id, b.branch_id, b.full_name, b.phone, b.reason, b.level, b.starts_at, b.ends_at,
                b.is_active, b.created_at, g.first_name_ar, g.family_name_ar
           FROM blacklist b LEFT JOIN guests g ON g.id = b.guest_id
          WHERE b.deleted_at IS NULL ORDER BY b.is_active DESC, b.created_at DESC`,
      );
      return { rows: r.rows };
    });
  }

  async addBlacklist(auth: AuthContext, input: { guestId?: string; fullName?: string; phone?: string; idNumber?: string; reason: string; level?: 'warning' | 'block'; branchId?: string; endsAt?: string }, meta: Meta) {
    if (!input.reason || input.reason.trim().length < 3) throw new AppError('VALIDATION_ERROR', 'سبب الإدراج في القائمة السوداء مطلوب');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      let guest: Record<string, unknown> | null = null;
      if (input.guestId) {
        const g = await this.loadGuestRow(c, input.guestId);
        guest = g;
      }
      const hash = input.idNumber ? blindIndex(input.idNumber) : null;
      const r = await c.query(
        `INSERT INTO blacklist (tenant_id, branch_id, guest_id, id_number_hash, phone, full_name, reason, level, ends_at, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10,$10)
         RETURNING id, guest_id, reason, level, phone, full_name, is_active, created_at`,
        [
          auth.user.tenantId, input.branchId ?? null, input.guestId ?? null, hash,
          input.phone ?? (guest?.phone as string | null) ?? null,
          input.fullName ?? (guest ? `${guest.first_name_ar} ${guest.family_name_ar}` : null) ?? null,
          input.reason.trim(), input.level ?? 'warning', input.endsAt ?? null, auth.user.id,
        ],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: input.branchId ?? auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'blacklist.created', entityType: 'blacklist', entityId: (r.rows[0] as { id: string }).id, after: { guestId: input.guestId ?? null, level: input.level ?? 'warning' },
      });
      return r.rows[0];
    });
  }

  async removeBlacklist(auth: AuthContext, id: string, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(`UPDATE blacklist SET is_active = false, updated_by = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [id, auth.user.id]);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'القيد غير موجود');
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'blacklist.removed', entityType: 'blacklist', entityId: id,
      });
      return { removed: true, id };
    });
  }

  /** فحص القائمة السوداء للعميل (يُستخدم قبل التسكين) */
  async checkBlacklist(auth: AuthContext, input: { guestId?: string; idNumber?: string; phone?: string }) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['deleted_at IS NULL', 'is_active'];
      const params: unknown[] = [];
      const ors: string[] = [];
      if (input.guestId && UUID_RE.test(input.guestId)) {
        params.push(input.guestId);
        ors.push(`guest_id = $${params.length}`);
      }
      if (input.idNumber) {
        params.push(blindIndex(input.idNumber));
        ors.push(`id_number_hash = $${params.length}`);
      }
      if (input.phone) {
        params.push(normalizePhone('+966', input.phone).phone);
        ors.push(`phone = $${params.length}`);
      }
      if (!ors.length) return { blacklisted: false, level: null, entries: [] };
      const r = await c.query(
        `SELECT id, guest_id, reason, level, starts_at, ends_at, phone, full_name FROM blacklist WHERE ${where.join(' AND ')} AND (${ors.join(' OR ')}) ORDER BY created_at DESC`,
        params,
      );
      const highest = r.rows.some((x) => x.level === 'block') ? 'block' : r.rows.length ? 'warning' : null;
      return { blacklisted: r.rows.length > 0, level: highest, entries: r.rows };
    });
  }

  // ───────────────────────── الشركات والعقود ─────────────────────────
  async listCompanies(auth: AuthContext, q: { search?: string; status?: string } = {}) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['co.deleted_at IS NULL'];
      const params: unknown[] = [];
      if (q.search?.trim()) {
        params.push(`%${q.search.trim()}%`);
        where.push(`(co.name_ar ILIKE $${params.length} OR co.name_en ILIKE $${params.length} OR co.code ILIKE $${params.length})`);
      }
      if (q.status) {
        params.push(q.status);
        where.push(`co.status = $${params.length}`);
      }
      const r = await c.query(
        `SELECT co.id, co.code, co.name_ar, co.name_en, co.cr_number, co.vat_number, co.contact_person, co.phone, co.email,
                co.address, co.credit_limit::float8 AS credit_limit, co.payment_terms_days, co.status, co.notes, co.created_at,
                (SELECT count(*)::int FROM company_contracts ct WHERE ct.company_id = co.id AND ct.deleted_at IS NULL AND ct.status = 'active') AS active_contracts,
                (SELECT count(*)::int FROM reservations r WHERE r.company_id = co.id AND r.deleted_at IS NULL) AS reservations_count,
                COALESCE((SELECT SUM(r.balance) FROM reservations r WHERE r.company_id = co.id AND r.deleted_at IS NULL AND r.status IN ('confirmed','checked_in','checked_out')),0)::float8 AS outstanding_balance
           FROM companies co WHERE ${where.join(' AND ')} ORDER BY co.name_ar`,
        params,
      );
      return { rows: r.rows };
    });
  }

  async getCompany(auth: AuthContext, id: string) {
    if (!UUID_RE.test(id)) throw new AppError('NOT_FOUND', 'الشركة غير موجودة');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT id, code, name_ar, name_en, cr_number, vat_number, contact_person, phone, email, address,
                credit_limit::float8 AS credit_limit, payment_terms_days, status, notes, created_at, updated_at
           FROM companies WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      );
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'الشركة غير موجودة');
      const contracts = await c.query(
        `SELECT ct.id, ct.contract_number, ct.title, ct.branch_id, b.name_ar AS branch_name, ct.start_date::text AS start_date,
                ct.end_date::text AS end_date, ct.discount_type, ct.discount_value::float8 AS discount_value, ct.special_rates,
                ct.credit_limit::float8 AS credit_limit, ct.payment_terms_days, ct.status, ct.notes
           FROM company_contracts ct LEFT JOIN branches b ON b.id = ct.branch_id
          WHERE ct.company_id = $1 AND ct.deleted_at IS NULL ORDER BY ct.start_date DESC`,
        [id],
      );
      const reservations = await c.query(
        `SELECT r.id, r.reservation_number::text AS reservation_number, r.branch_id, r.status, r.check_in, r.check_out, r.total_amount::float8 AS total_amount, r.balance::float8 AS balance
           FROM reservations r WHERE r.company_id = $1 AND r.deleted_at IS NULL ORDER BY r.check_in DESC LIMIT 50`,
        [id],
      );
      const usage = await c.query(
        `SELECT COALESCE(SUM(balance),0)::float8 AS outstanding, count(*)::int AS reservations FROM reservations WHERE company_id = $1 AND deleted_at IS NULL AND status IN ('confirmed','checked_in','checked_out')`,
        [id],
      );
      return { ...(r.rows[0] as Record<string, unknown>), contracts: contracts.rows, reservations: reservations.rows, outstanding: usage.rows[0] };
    });
  }

  async createCompany(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const code = String(input.code ?? '').trim().toUpperCase();
    const nameAr = String(input.name_ar ?? '').trim();
    if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) throw new AppError('VALIDATION_ERROR', 'رمز الشركة غير صالح (حروف/أرقام/_- فقط)');
    if (!nameAr) throw new AppError('VALIDATION_ERROR', 'اسم الشركة مطلوب');
    if (input.vat_number && !/^\d{15}$/.test(String(input.vat_number))) throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `INSERT INTO companies (tenant_id, code, name_ar, name_en, cr_number, vat_number, contact_person, phone, email, address, credit_limit, payment_terms_days, status, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
         RETURNING id, code, name_ar, name_en, credit_limit::float8 AS credit_limit, payment_terms_days, status, created_at`,
        [
          auth.user.tenantId, code, nameAr, input.name_en ?? null, input.cr_number ?? null, input.vat_number ?? null,
          input.contact_person ?? null, input.phone ?? null, input.email ?? null, input.address ?? null,
          Number(input.credit_limit ?? 0), Number(input.payment_terms_days ?? 0), String(input.status ?? 'active'), input.notes ?? null, auth.user.id,
        ],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'company.created', entityType: 'company', entityId: (r.rows[0] as { id: string }).id, after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async updateCompany(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM companies WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'الشركة غير موجودة');
      const allowed: Array<[string, string]> = [
        ['name_ar', 'name_ar'], ['name_en', 'name_en'], ['cr_number', 'cr_number'], ['vat_number', 'vat_number'],
        ['contact_person', 'contact_person'], ['phone', 'phone'], ['email', 'email'], ['address', 'address'],
        ['credit_limit', 'credit_limit'], ['payment_terms_days', 'payment_terms_days'], ['status', 'status'], ['notes', 'notes'],
      ];
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const [key, col] of allowed) {
        if (input[key] !== undefined) {
          params.push(input[key]);
          sets.push(`${col} = $${params.length}`);
        }
      }
      if (input.vat_number && !/^\d{15}$/.test(String(input.vat_number))) throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
      params.push(auth.user.id);
      sets.push(`updated_by = $${params.length}`);
      params.push(id);
      const r = await c.query(`UPDATE companies SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, code, name_ar, name_en, credit_limit::float8 AS credit_limit, payment_terms_days, status, updated_at`, params);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'company.updated', entityType: 'company', entityId: id, before: before.rows[0], after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async createContract(auth: AuthContext, companyId: string, input: Record<string, unknown>, meta: Meta) {
    const number = String(input.contract_number ?? '').trim();
    if (!number) throw new AppError('VALIDATION_ERROR', 'رقم العقد مطلوب');
    if (!input.start_date || !input.end_date) throw new AppError('VALIDATION_ERROR', 'تاريخا بداية العقد ونهايته مطلوبان');
    if (String(input.end_date) < String(input.start_date)) throw new AppError('VALIDATION_ERROR', 'تاريخ نهاية العقد قبل بدايته');
    const discountType = input.discount_type || null;
    const discountValue = input.discount_value !== undefined && input.discount_value !== null ? Number(input.discount_value) : null;
    if (discountType && !['percent', 'amount'].includes(String(discountType))) throw new AppError('VALIDATION_ERROR', 'نوع الخصم غير صالح');
    if (discountType === 'percent' && discountValue !== null && (discountValue < 0 || discountValue > 100)) throw new AppError('VALIDATION_ERROR', 'نسبة الخصم يجب أن تكون بين 0 و100');
    const specialRates = (input.special_rates && typeof input.special_rates === 'object' ? input.special_rates : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(specialRates)) {
      if (typeof v !== 'number' || v < 0) throw new AppError('VALIDATION_ERROR', `سعر خاص غير صالح للنوع ${k}`);
    }
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const co = await c.query(`SELECT id FROM companies WHERE id = $1 AND deleted_at IS NULL`, [companyId]);
      if (!co.rows[0]) throw new AppError('NOT_FOUND', 'الشركة غير موجودة');
      const r = await c.query(
        `INSERT INTO company_contracts (tenant_id, branch_id, company_id, contract_number, title, start_date, end_date, discount_type, discount_value, special_rates, credit_limit, payment_terms_days, status, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6::date,$7::date,$8::discount_type,$9,$10::jsonb,$11,$12,$13,$14,$15,$15)
         RETURNING id, contract_number, title, branch_id, start_date::text AS start_date, end_date::text AS end_date, discount_type, discount_value::float8 AS discount_value, special_rates, credit_limit::float8 AS credit_limit, payment_terms_days, status`,
        [
          auth.user.tenantId, input.branch_id ?? null, companyId, number, input.title ?? null, input.start_date, input.end_date,
          discountType, discountValue, JSON.stringify(specialRates),
          input.credit_limit !== undefined && input.credit_limit !== null ? Number(input.credit_limit) : null,
          input.payment_terms_days !== undefined && input.payment_terms_days !== null ? Number(input.payment_terms_days) : null,
          String(input.status ?? 'active'), input.notes ?? null, auth.user.id,
        ],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: (input.branch_id as string | undefined) ?? auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'company_contract.created', entityType: 'company_contract', entityId: (r.rows[0] as { id: string }).id, after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async updateContract(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const before = await c.query(`SELECT * FROM company_contracts WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'العقد غير موجود');
      const sets: string[] = [];
      const params: unknown[] = [];
      const allowed = ['title', 'start_date', 'end_date', 'discount_type', 'discount_value', 'credit_limit', 'payment_terms_days', 'status', 'notes'];
      for (const key of allowed) {
        if (input[key] !== undefined) {
          params.push(input[key]);
          sets.push(`${key} = $${params.length}`);
        }
      }
      if (input.special_rates !== undefined) {
        params.push(JSON.stringify(input.special_rates));
        sets.push(`special_rates = $${params.length}::jsonb`);
      }
      if (input.branch_id !== undefined) {
        params.push(input.branch_id);
        sets.push(`branch_id = $${params.length}`);
      }
      params.push(auth.user.id);
      sets.push(`updated_by = $${params.length}`);
      params.push(id);
      const r = await c.query(`UPDATE company_contracts SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, contract_number, title, branch_id, start_date::text AS start_date, end_date::text AS end_date, discount_type, discount_value::float8 AS discount_value, special_rates, status`, params);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'company_contract.updated', entityType: 'company_contract', entityId: id, before: before.rows[0], after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  // ───────────────────────── الموردون ─────────────────────────
  async listSuppliers(auth: AuthContext, q: { search?: string; status?: string } = {}) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const where: string[] = ['deleted_at IS NULL'];
      const params: unknown[] = [];
      if (q.search?.trim()) {
        params.push(`%${q.search.trim()}%`);
        where.push(`(name_ar ILIKE $${params.length} OR name_en ILIKE $${params.length} OR code ILIKE $${params.length})`);
      }
      if (q.status) {
        params.push(q.status);
        where.push(`status = $${params.length}`);
      }
      const r = await c.query(
        `SELECT id, code, name_ar, name_en, category, contact_person, phone, email, address, vat_number, cr_number, payment_terms_days, status, notes, created_at
           FROM suppliers WHERE ${where.join(' AND ')} ORDER BY name_ar`,
        params,
      );
      return { rows: r.rows };
    });
  }

  async createSupplier(auth: AuthContext, input: Record<string, unknown>, meta: Meta) {
    const code = String(input.code ?? '').trim().toUpperCase();
    const nameAr = String(input.name_ar ?? '').trim();
    if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) throw new AppError('VALIDATION_ERROR', 'رمز المورد غير صالح');
    if (!nameAr) throw new AppError('VALIDATION_ERROR', 'اسم المورد مطلوب');
    if (input.vat_number && !/^\d{15}$/.test(String(input.vat_number))) throw new AppError('VALIDATION_ERROR', 'الرقم الضريبي يجب أن يكون 15 رقماً');
    return withTenantTx(adminCtx(auth), async (c) => {
      const r = await c.query(
        `INSERT INTO suppliers (tenant_id, code, name_ar, name_en, category, contact_person, phone, email, address, vat_number, cr_number, payment_terms_days, status, notes, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15)
         RETURNING id, code, name_ar, name_en, category, contact_person, phone, email, vat_number, payment_terms_days, status, created_at`,
        [
          auth.user.tenantId, code, nameAr, input.name_en ?? null, input.category ?? null, input.contact_person ?? null,
          input.phone ?? null, input.email ?? null, input.address ?? null, input.vat_number ?? null, input.cr_number ?? null,
          Number(input.payment_terms_days ?? 0), String(input.status ?? 'active'), input.notes ?? null, auth.user.id,
        ],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'supplier.created', entityType: 'supplier', entityId: (r.rows[0] as { id: string }).id, after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async updateSupplier(auth: AuthContext, id: string, input: Record<string, unknown>, meta: Meta) {
    return withTenantTx(adminCtx(auth), async (c) => {
      const before = await c.query(`SELECT * FROM suppliers WHERE id = $1 AND deleted_at IS NULL`, [id]);
      if (!before.rows[0]) throw new AppError('NOT_FOUND', 'المورد غير موجود');
      const allowed = ['name_ar', 'name_en', 'category', 'contact_person', 'phone', 'email', 'address', 'vat_number', 'cr_number', 'payment_terms_days', 'status', 'notes'];
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const key of allowed) {
        if (input[key] !== undefined) {
          params.push(input[key]);
          sets.push(`${key} = $${params.length}`);
        }
      }
      params.push(auth.user.id);
      sets.push(`updated_by = $${params.length}`);
      params.push(id);
      const r = await c.query(`UPDATE suppliers SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING id, code, name_ar, name_en, category, contact_person, phone, email, status, updated_at`, params);
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: 'supplier.updated', entityType: 'supplier', entityId: id, before: before.rows[0], after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  // ───────────────────────── القوائم المرجعية (مصادر/أغراض) ─────────────────────────
  async listLookups(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const sources = await c.query(
        `SELECT id, code, name_ar, name_en, sort_order, is_active FROM lookup_sources WHERE deleted_at IS NULL ORDER BY sort_order, code`,
      );
      const purposes = await c.query(
        `SELECT id, code, name_ar, name_en, sort_order, is_active FROM lookup_purposes WHERE deleted_at IS NULL ORDER BY sort_order, code`,
      );
      return { sources: sources.rows, purposes: purposes.rows };
    });
  }

  async createLookup(auth: AuthContext, type: 'sources' | 'purposes', input: { code?: string; name_ar?: string; name_en?: string; sort_order?: number }, meta: Meta) {
    if (type !== 'sources' && type !== 'purposes') throw new AppError('VALIDATION_ERROR', 'نوع القائمة غير صالح');
    const code = String(input.code ?? '').trim().toLowerCase();
    const nameAr = String(input.name_ar ?? '').trim();
    if (!/^[a-z0-9_]{2,30}$/.test(code)) throw new AppError('VALIDATION_ERROR', 'رمز القائمة غير صالح (a-z0-9_)');
    if (!nameAr) throw new AppError('VALIDATION_ERROR', 'الاسم العربي مطلوب');
    const table = type === 'sources' ? 'lookup_sources' : 'lookup_purposes';
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const dup = await c.query(`SELECT 1 FROM ${table} WHERE code = $1 AND deleted_at IS NULL LIMIT 1`, [code]);
      if (dup.rows[0]) throw new AppError('CONFLICT', 'الرمز مستخدم مسبقاً', { constraint: `uq_${table}_tenant_code` });
      const r = await c.query(
        `INSERT INTO ${table} (tenant_id, code, name_ar, name_en, sort_order, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,true,$6,$6)
         RETURNING id, code, name_ar, name_en, sort_order, is_active`,
        [auth.user.tenantId, code, nameAr, input.name_en ?? null, Number(input.sort_order ?? 100), auth.user.id],
      );
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: `${type === 'sources' ? 'lookup_source' : 'lookup_purpose'}.created`, entityType: 'lookup', entityId: (r.rows[0] as { id: string }).id, after: r.rows[0],
      });
      return r.rows[0];
    });
  }

  async updateLookup(auth: AuthContext, type: 'sources' | 'purposes', id: string, input: { name_ar?: string; name_en?: string; sort_order?: number; is_active?: boolean }, meta: Meta) {
    if (type !== 'sources' && type !== 'purposes') throw new AppError('VALIDATION_ERROR', 'نوع القائمة غير صالح');
    const table = type === 'sources' ? 'lookup_sources' : 'lookup_purposes';
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const key of ['name_ar', 'name_en', 'sort_order', 'is_active'] as const) {
        if (input[key] !== undefined) {
          params.push(input[key]);
          sets.push(`${key} = $${params.length}`);
        }
      }
      if (!sets.length) throw new AppError('VALIDATION_ERROR', 'لا توجد تغييرات');
      params.push(auth.user.id);
      sets.push(`updated_by = $${params.length}`);
      params.push(id);
      const r = await c.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = $${params.length} AND deleted_at IS NULL RETURNING id, code, name_ar, name_en, sort_order, is_active`, params);
      if (!r.rows[0]) throw new AppError('NOT_FOUND', 'القائمة غير موجودة');
      await writeAudit(c, { tenantId: auth.user.tenantId, branchId: auth.branchId, userId: auth.user.id, ...meta }, {
        action: `${type === 'sources' ? 'lookup_source' : 'lookup_purpose'}.updated`, entityType: 'lookup', entityId: id, after: r.rows[0],
      });
      return r.rows[0];
    });
  }
}
