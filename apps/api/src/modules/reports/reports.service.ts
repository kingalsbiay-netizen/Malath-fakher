import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import type { AuthContext } from '../access/access.types';

@Injectable()
export class ReportsService {
  private ctx(auth: AuthContext, branchId?: string | null) {
    const c = ctxFromAuth(auth);
    if (branchId) {
      if (!auth.allowedBranchIds.includes(branchId)) throw new AppError('BRANCH_FORBIDDEN', 'الفرع غير مصرّح للمستخدم');
      c.branchIds = [branchId];
      c.bypassBranch = false;
    }
    return c;
  }

  async occupancy(auth: AuthContext, from: string, to: string, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    const days = this.daysBetween(from, to);
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(
        `SELECT u.id AS unit_id, u.code AS unit_code, ut.name_ar AS unit_type,
                COALESCE(SUM(
                  GREATEST(0, (LEAST(ru.check_out::date, $2::date) - GREATEST(ru.check_in::date, $1::date)))
                ) FILTER (WHERE ru.status NOT IN ('cancelled','no_show')), 0)::int AS booked_nights,
                COUNT(ru.id) FILTER (WHERE ru.status NOT IN ('cancelled','no_show'))::int AS reservations,
                LEAST(100, ROUND(
                  COALESCE(SUM(
                    GREATEST(0, (LEAST(ru.check_out::date, $2::date) - GREATEST(ru.check_in::date, $1::date)))
                  ) FILTER (WHERE ru.status NOT IN ('cancelled','no_show')), 0)::numeric / $3::int * 100, 2
                ))::float8 AS occupancy_rate
           FROM units u
           LEFT JOIN unit_types ut ON ut.id = u.unit_type_id
           LEFT JOIN reservation_units ru ON ru.unit_id = u.id
                AND ru.status NOT IN ('cancelled','no_show')
                AND ru.check_in::date <= $2::date AND ru.check_out::date >= $1::date
          WHERE u.deleted_at IS NULL
          GROUP BY u.id, u.code, ut.name_ar
          ORDER BY u.code`,
        [from, to, days],
      );
      for (const row of r.rows as any[]) row.nights = row.booked_nights;
      const totalUnits = r.rows.length;
      const booked = r.rows.reduce((sum, row: any) => sum + Number(row.booked_nights ?? 0), 0);
      const availableNights = totalUnits * days;
      const summary = {
        days,
        total_units: totalUnits,
        booked_nights: booked,
        available_nights: availableNights,
        occupancy_rate: availableNights > 0 ? Math.round((booked / availableNights) * 10000) / 100 : 0,
      };
      return { rows: r.rows, summary, from, to };
    });
  }

  /** عدد الأيام بين تاريخين (شامل الطرفين) — حد أدنى يوم واحد */
  private daysBetween(from: string, to: string): number {
    const a = Date.parse(`${from}T00:00:00Z`);
    const b = Date.parse(`${to}T00:00:00Z`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 1;
    return Math.max(1, Math.round((b - a) / 86400000) + 1);
  }

  async arrivalsDepartures(auth: AuthContext, date: string, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    return withTenantTx(ctx, async (c) => {
      const arrivals = await c.query(
        `SELECT r.id, r.reservation_number, r.guest_id, r.check_in, r.check_out, r.status,
                (g.first_name_ar || ' ' || g.family_name_ar) AS guest_name
           FROM reservations r LEFT JOIN guests g ON g.id = r.guest_id
          WHERE r.deleted_at IS NULL AND r.check_in::date = $1::date ORDER BY r.check_in`,
        [date],
      );
      const departures = await c.query(
        `SELECT r.id, r.reservation_number, r.guest_id, r.check_in, r.check_out, r.status,
                (g.first_name_ar || ' ' || g.family_name_ar) AS guest_name
           FROM reservations r LEFT JOIN guests g ON g.id=r.guest_id
          WHERE r.deleted_at IS NULL AND r.check_out::date = $1::date ORDER BY r.check_out`,
        [date],
      );
      return { date, arrivals: arrivals.rows, departures: departures.rows };
    });
  }

  async revenueByUnit(auth: AuthContext, from: string, to: string, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(
        `SELECT u.code AS unit_code, ut.name_ar AS unit_type,
                COALESCE(SUM(fi.line_total),0)::numeric AS revenue,
                COALESCE(SUM(fi.tax_amount),0)::numeric AS tax
           FROM folio_items fi
           JOIN folios f ON f.id = fi.folio_id
           JOIN reservations r ON r.id = f.reservation_id
           JOIN reservation_units ru ON ru.reservation_id = r.id
           JOIN units u ON u.id = ru.unit_id
           LEFT JOIN unit_types ut ON ut.id = u.unit_type_id
          WHERE fi.deleted_at IS NULL AND fi.posted_at::date BETWEEN $1::date AND $2::date
          GROUP BY u.code, ut.name_ar ORDER BY revenue DESC`,
        [from, to],
      );
      return { rows: r.rows, from, to };
    });
  }

  async reservationBalances(auth: AuthContext, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(
        `SELECT r.id, r.reservation_number, r.status, r.total_amount, r.paid_amount, r.balance, r.check_in, r.check_out,
                (g.first_name_ar || ' ' || g.family_name_ar) AS guest_name
           FROM reservations r LEFT JOIN guests g ON g.id = r.guest_id
          WHERE r.deleted_at IS NULL AND r.balance <> 0
          ORDER BY r.balance DESC`,
      );
      return { rows: r.rows };
    });
  }

  async financialSummary(auth: AuthContext, from: string, to: string, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(
        `SELECT
           COALESCE(SUM(amount) FILTER (WHERE tx_type='receipt'),0)::numeric AS receipts,
           COALESCE(SUM(amount) FILTER (WHERE tx_type='payment'),0)::numeric AS payments,
           COALESCE(SUM(amount) FILTER (WHERE direction='in'),0)::numeric AS cash_in,
           COALESCE(SUM(amount) FILTER (WHERE direction='out'),0)::numeric AS cash_out
         FROM cash_box_transactions
        WHERE occurred_at::date BETWEEN $1::date AND $2::date`,
        [from, to],
      );
      return { ...(r.rows[0] as Record<string, unknown>), from, to };
    });
  }

  async deposits(auth: AuthContext, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(
        `SELECT d.id, d.reservation_id, d.amount, d.applied_amount, d.refunded_amount, (d.amount - d.applied_amount - d.refunded_amount) AS remaining, d.status, d.deposit_type, d.created_at
           FROM deposits d WHERE d.deleted_at IS NULL ORDER BY d.created_at DESC`,
      );
      return { rows: r.rows };
    });
  }

  async bankTransactions(auth: AuthContext, branchId?: string | null) {
    const ctx = this.ctx(auth, branchId);
    return withTenantTx(ctx, async (c) => {
      const r = await c.query(
        `SELECT ct.id, ct.tx_type, ct.direction, ct.amount, ct.balance_after, ct.occurred_at, ct.description,
                cb.code AS cash_box_code
           FROM cash_box_transactions ct
           LEFT JOIN cash_boxes cb ON cb.id = ct.cash_box_id
          ORDER BY ct.occurred_at DESC LIMIT 500`,
      );
      return { rows: r.rows };
    });
  }
}
