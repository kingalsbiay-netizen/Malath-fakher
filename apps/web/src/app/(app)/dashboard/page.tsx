'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  BedDouble,
  CalendarCheck2,
  CalendarX2,
  Wallet,
  TrendingUp,
  AlertTriangle,
  CircleDollarSign,
  Users,
  Headset,
} from 'lucide-react';
import { api, getActiveBranchId } from '@/lib/api';
import { Badge, statusLabel } from '@/components/ui/badge';
import { toast } from '@/components/toaster';

type Summary = {
  kpis: Record<string, number>;
  reservations_today: { arrivals: number; in_house: number; departures: number; checked_out: number };
  alerts: { overdue_checkout: number; outstanding_balance: number; dirty_units: number };
};

function fmt(n: number) {
  return new Intl.NumberFormat('ar-SA', { maximumFractionDigits: 0 }).format(n || 0);
}

export default function DashboardPage() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [branches, setBranches] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const bid = getActiveBranchId() ?? undefined;
        const [s, b] = await Promise.all([api.dashboardSummary(bid), api.dashboardBranches()]);
        if (!alive) return;
        setSummary(s);
        setBranches(b.rows ?? []);
        // إعادة جلب اللوحة عند تغيير الفرع النشط (X-Branch-Id)
      } catch (e: any) {
        toast(e?.message ?? 'تعذّر تحميل لوحة المعلومات', 'err');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const k = summary?.kpis ?? {};
  const rt = summary?.reservations_today;
  const al = summary?.alerts;

  const kpis = [
    {
      title: 'نسبة الإشغال',
      value: `${k.occupancy_rate ?? 0}%`,
      sub: `${fmt(k.occupied_units ?? 0)} من ${fmt(k.total_units ?? 0)} وحدة`,
      icon: BedDouble,
      tone: 'bg-teal-50 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300',
    },
    {
      title: 'إيراد اليوم',
      value: `${fmt(k.revenue_today ?? 0)} ر.س`,
      sub: `تحصيل ${fmt(k.collections_today ?? 0)} • مدفوعات ${fmt(k.payouts_today ?? 0)}`,
      icon: TrendingUp,
      tone: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    },
    {
      title: 'ADR / RevPAR',
      value: `${fmt(k.adr ?? 0)} / ${fmt(k.revpar ?? 0)}`,
      sub: 'متوسط سعر الغرفة / الإيراد لكل غرفة متاحة',
      icon: CircleDollarSign,
      tone: 'bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300',
    },
    {
      title: 'رصيد الصناديق',
      value: `${fmt(k.cash_balance ?? 0)} ر.س`,
      sub: `أرصدة الحجوزات ${fmt(k.reservation_balance ?? 0)} ر.س`,
      icon: Wallet,
      tone: 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">لوحة المعلومات</h1>
          <p className="mt-1 text-sm muted">نظرة لحظية على أداء المنشأة عبر جميع الفروع</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone="teal">مباشر</Badge>
          <span className="text-xs muted">{new Date().toLocaleDateString('ar-SA', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</span>
        </div>
      </div>

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="card h-32 skeleton" />
          ))}
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {kpis.map((c) => {
              const Icon = c.icon;
              return (
                <div key={c.title} className="card p-5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium muted">{c.title}</span>
                    <span className={`flex h-9 w-9 items-center justify-center rounded-xl ${c.tone}`}>
                      <Icon className="h-[18px] w-[18px]" />
                    </span>
                  </div>
                  <div className="mt-3 text-2xl font-bold tracking-tight">{c.value}</div>
                  <div className="mt-1 text-[11px] muted">{c.sub}</div>
                </div>
              );
            })}
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            {/* حجوزات اليوم */}
            <div className="card p-5 lg:col-span-2">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-sm font-bold">حجوزات اليوم</h2>
                <Link href="/reservations" className="text-xs font-medium text-teal-700 hover:underline dark:text-teal-300">
                  كل الحجوزات
                </Link>
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  { label: 'وصول اليوم', value: rt?.arrivals ?? 0, icon: CalendarCheck2, tone: 'text-teal-600' },
                  { label: 'نزلاء حالياً', value: rt?.in_house ?? 0, icon: Headset, tone: 'text-sky-600' },
                  { label: 'مغادرة اليوم', value: rt?.departures ?? 0, icon: CalendarX2, tone: 'text-amber-600' },
                  { label: 'تسجيل خروج', value: rt?.checked_out ?? 0, icon: Users, tone: 'text-emerald-600' },
                ].map((x) => {
                  const Icon = x.icon;
                  return (
                    <div key={x.label} className="rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3.5">
                      <div className="flex items-center gap-2 text-xs muted">
                        <Icon className={`h-4 w-4 ${x.tone}`} />
                        {x.label}
                      </div>
                      <div className="mt-2 text-2xl font-bold">{fmt(x.value)}</div>
                    </div>
                  );
                })}
              </div>

              <div className="mt-5 grid gap-3 sm:grid-cols-2">
                {[
                  { label: 'وحدات متاحة ونظيفة', value: k.vacant_units ?? 0, status: 'vacant_clean' },
                  { label: 'وحدات مشغولة', value: k.occupied_units ?? 0, status: 'occupied' },
                  { label: 'وحدات خارج الخدمة', value: k.out_of_order_units ?? 0, status: 'out_of_order' },
                ].map((u) => (
                  <div key={u.label} className="flex items-center justify-between rounded-xl border border-[color:var(--border)] px-4 py-3">
                    <span className="text-xs text-slate-600 dark:text-slate-300">{u.label}</span>
                    <span className="text-sm font-bold">{fmt(u.value)}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* التنبيهات */}
            <div className="card p-5">
              <h2 className="mb-4 flex items-center gap-2 text-sm font-bold">
                <AlertTriangle className="h-4 w-4 text-amber-500" />
                تنبيهات تحتاج انتباهك
              </h2>
              <div className="space-y-3">
                {[
                  { label: 'تأخر تسجيل الخروج', value: al?.overdue_checkout ?? 0, hint: 'حجوزات تجاوزت وقت المغادرة' },
                  { label: 'أرصدة مستحقة', value: al?.outstanding_balance ?? 0, hint: 'حجوزات عليها رصيد غير مسدّد' },
                  { label: 'وحدات تحتاج تنظيف', value: al?.dirty_units ?? 0, hint: 'في انتظار خدمة الغرف' },
                ].map((t) => (
                  <div key={t.label} className="flex items-center justify-between rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-4 py-3">
                    <div>
                      <div className="text-xs font-semibold">{t.label}</div>
                      <div className="text-[10px] muted">{t.hint}</div>
                    </div>
                    <span className={`text-lg font-bold ${t.value > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmt(t.value)}</span>
                  </div>
                ))}
              </div>
              <Link href="/housekeeping" className="mt-4 block rounded-xl bg-teal-50 py-2.5 text-center text-xs font-semibold text-teal-800 hover:bg-teal-100 dark:bg-teal-900/30 dark:text-teal-200">
                الانتقال إلى خدمة الغرف
              </Link>
            </div>
          </div>

          {/* الفروع */}
          <div className="card overflow-hidden">
            <div className="flex items-center justify-between border-b border-[color:var(--border)] px-5 py-4">
              <h2 className="text-sm font-bold">مقارنة الفروع</h2>
              <span className="text-[11px] muted">{branches.length} فرع</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500 dark:text-slate-400">
                    <th className="px-5 py-3 text-right font-medium">الفرع</th>
                    <th className="px-4 py-3 text-right font-medium">الإشغال</th>
                    <th className="px-4 py-3 text-right font-medium">الوحدات</th>
                    <th className="px-4 py-3 text-right font-medium">إيراد اليوم</th>
                    <th className="px-4 py-3 text-right font-medium">تحصيل</th>
                    <th className="px-4 py-3 text-right font-medium">ADR</th>
                    <th className="px-4 py-3 text-right font-medium">RevPAR</th>
                  </tr>
                </thead>
                <tbody>
                  {branches.map((b: any) => (
                    <tr key={b.branch_id} className="border-b border-[color:var(--border)] last:border-0 hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                      <td className="px-5 py-3.5 font-medium">{b.branch_name}</td>
                      <td className="px-4 py-3.5">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-16 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                            <div className="h-full rounded-full bg-teal-600" style={{ width: `${Math.min(100, Number(b.occupancy_rate ?? 0))}%` }} />
                          </div>
                          <span className="text-xs font-semibold">{b.occupancy_rate ?? 0}%</span>
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-xs">{b.occupied_units ?? 0} / {b.total_units ?? 0}</td>
                      <td className="px-4 py-3.5 text-xs font-semibold">{fmt(b.revenue_today ?? 0)}</td>
                      <td className="px-4 py-3.5 text-xs">{fmt(b.collections_today ?? 0)}</td>
                      <td className="px-4 py-3.5 text-xs">{fmt(b.adr ?? 0)}</td>
                      <td className="px-4 py-3.5 text-xs">{fmt(b.revpar ?? 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
