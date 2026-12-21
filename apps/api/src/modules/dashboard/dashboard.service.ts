import { Injectable } from '@nestjs/common';
import { withTenantTx } from '../../core/db';
import { AppError } from '../../core/errors';
import { ctxFromAuth } from '../../core/guards';
import type { AuthContext } from '../access/access.types';

@Injectable()
export class DashboardService {
  async summary(auth: AuthContext, branchId?: string | null) {
    const ctx = ctxFromAuth(auth);
    if (branchId) {
      if (!auth.allowedBranchIds.includes(branchId)) throw new AppError('BRANCH_FORBIDDEN', 'الفرع غير مصرّح للمستخدم');
      ctx.branchIds = [branchId];
      ctx.bypassBranch = false;
    }
    return withTenantTx(ctx, async (c) => {
      const kpi = await c.query(
        `SELECT * FROM v_dashboard_daily ${branchId ? 'WHERE branch_id = $1' : ''} ORDER BY metric_date DESC`,
        branchId ? [branchId] : [],
      );
      const agg = (key: string) => kpi.rows.reduce((a: number, r: any) => a + Number(r[key] ?? 0), 0);
      const row = (kpi.rows[0] ?? {}) as Record<string, any>;
      const totalUnits = branchId ? Number(row.total_units ?? 0) : agg('total_units');
      const occupiedUnits = branchId ? Number(row.occupied_units ?? 0) : agg('occupied_units');
      const vacantUnits = branchId ? Number(row.vacant_units ?? 0) : agg('vacant_units');
      const oooUnits = branchId ? Number(row.out_of_order_units ?? 0) : agg('out_of_order_units');
      const occupancyRate = totalUnits ? Math.round((occupiedUnits / totalUnits) * 10000) / 100 : 0;
      const revenueToday = branchId ? Number(row.revenue_today ?? 0) : agg('revenue_today');
      const collectionsToday = branchId ? Number(row.collections_today ?? 0) : agg('collections_today');
      const payoutsToday = branchId ? Number(row.payouts_today ?? 0) : agg('payouts_today');
      const adr = branchId ? Number(row.adr ?? 0) : (kpi.rows.length ? kpi.rows.reduce((a: number, r: any) => a + Number(r.adr ?? 0), 0) / kpi.rows.length : 0);
      const revpar = branchId ? Number(row.revpar ?? 0) : (kpi.rows.length ? kpi.rows.reduce((a: number, r: any) => a + Number(r.revpar ?? 0), 0) / kpi.rows.length : 0);

      const box = await c.query(`SELECT coalesce(sum(current_balance),0)::numeric AS total FROM cash_boxes WHERE deleted_at IS NULL AND is_active`);
      const resBal = await c.query(`SELECT coalesce(sum(balance),0)::numeric AS total FROM reservations WHERE deleted_at IS NULL AND status NOT IN ('cancelled','no_show')`);
      const statuses = await c.query(
        `SELECT
           count(*) FILTER (WHERE status IN ('tentative','confirmed') AND check_in::date = current_date)::int AS arrivals,
           count(*) FILTER (WHERE status = 'checked_in')::int AS in_house,
           count(*) FILTER (WHERE status IN ('tentative','confirmed') AND check_out::date = current_date)::int AS departures,
           count(*) FILTER (WHERE status = 'checked_out' AND check_out::date = current_date)::int AS checked_out
         FROM reservations WHERE deleted_at IS NULL`,
      );
      const st = statuses.rows[0] as Record<string, any>;
      const alerts = await c.query(
        `SELECT
           (SELECT count(*)::int FROM reservations WHERE deleted_at IS NULL AND status='checked_in' AND check_out < now()) AS overdue_checkout,
           (SELECT count(*)::int FROM reservations WHERE deleted_at IS NULL AND balance > 0) AS outstanding_balance,
           (SELECT count(*)::int FROM units WHERE deleted_at IS NULL AND status='vacant_dirty') AS dirty_units`,
      );
      const al = alerts.rows[0] as Record<string, any>;

      return {
        kpis: {
          revenue_today: revenueToday,
          collections_today: collectionsToday,
          payouts_today: payoutsToday,
          cash_balance: Number(box.rows[0].total),
          reservation_balance: Number(resBal.rows[0].total),
          occupancy_rate: occupancyRate,
          total_units: totalUnits,
          occupied_units: occupiedUnits,
          vacant_units: vacantUnits,
          out_of_order_units: oooUnits,
          adr: Math.round(adr * 100) / 100,
          revpar: Math.round(revpar * 100) / 100,
        },
        reservations_today: {
          arrivals: Number(st.arrivals ?? 0),
          in_house: Number(st.in_house ?? 0),
          departures: Number(st.departures ?? 0),
          checked_out: Number(st.checked_out ?? 0),
        },
        alerts: {
          overdue_checkout: Number(al.overdue_checkout ?? 0),
          outstanding_balance: Number(al.outstanding_balance ?? 0),
          dirty_units: Number(al.dirty_units ?? 0),
        },
      };
    });
  }

  async branches(auth: AuthContext) {
    return withTenantTx(ctxFromAuth(auth), async (c) => {
      const r = await c.query(
        `SELECT m.branch_id, b.name_ar AS branch_name, m.metric_date,
                m.total_units, m.occupied_units, m.vacant_units, m.out_of_order_units,
                m.occupancy_rate, m.revenue_today, m.collections_today, m.payouts_today,
                m.adr, m.revpar, m.arrivals_today, m.departures_today
           FROM v_dashboard_daily m JOIN branches b ON b.id = m.branch_id
          ORDER BY b.name_ar`,
      );
      const rows = r.rows as Record<string, any>[];
      const sum = (k: string) => rows.reduce((a, x) => a + Number(x[k] ?? 0), 0);
      const totalUnits = sum('total_units');
      const occupied = sum('occupied_units');
      return {
        rows,
        totals: {
          branches: rows.length,
          total_units: totalUnits,
          occupied_units: occupied,
          vacant_units: sum('vacant_units'),
          out_of_order_units: sum('out_of_order_units'),
          occupancy_rate: totalUnits ? Math.round((occupied / totalUnits) * 10000) / 100 : 0,
          revenue_today: sum('revenue_today'),
          collections_today: sum('collections_today'),
          payouts_today: sum('payouts_today'),
          arrivals_today: sum('arrivals_today'),
          departures_today: sum('departures_today'),
        },
      };
    });
  }
}
