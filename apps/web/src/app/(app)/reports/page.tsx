'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { BarChart3, CalendarDays, Download, Landmark, PiggyBank, Printer, Receipt, TrendingUp, Wallet } from 'lucide-react';
import { api, getActiveBranchId } from '@/lib/api';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

type TabKey = 'occupancy' | 'financial' | 'operations' | 'balances' | 'vouchers';

const tabs: Array<{ key: TabKey; label: string; icon: typeof BarChart3 }> = [
  { key: 'occupancy', label: 'الإشغال والإيراد', icon: BarChart3 },
  { key: 'financial', label: 'الملخص المالي', icon: TrendingUp },
  { key: 'operations', label: 'الوصول والمغادرة', icon: CalendarDays },
  { key: 'balances', label: 'الأرصدة والتأمينات', icon: Wallet },
  { key: 'vouchers', label: 'السندات (قبض وصرف)', icon: Receipt },
];

function fmtDate(d: Date) {
  return d.toISOString().slice(0, 10);
}

function csvEscape(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function downloadCsv(name: string, columns: string[], rows: Array<Record<string, unknown>>) {
  const lines = [columns.join(','), ...rows.map((r) => columns.map((c) => csvEscape(r[c])).join(','))];
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function ReportsPage() {
  const [tab, setTab] = useState<TabKey>('occupancy');
  const [from, setFrom] = useState(fmtDate(new Date(Date.now() - 14 * 86400000)));
  const [to, setTo] = useState(fmtDate(new Date()));
  const [date, setDate] = useState(fmtDate(new Date()));
  const [branchId, setBranchId] = useState('');
  const [branches, setBranches] = useState<any[]>([]);

  const [occupancy, setOccupancy] = useState<any>(null);
  const [revenue, setRevenue] = useState<any>(null);
  const [financial, setFinancial] = useState<any>(null);
  const [arrivals, setArrivals] = useState<any>(null);
  const [balances, setBalances] = useState<any[]>([]);
  const [deposits, setDeposits] = useState<any[]>([]);
  const [bank, setBank] = useState<any[]>([]);
  const [vouchers, setVouchers] = useState<any[]>([]);
  const [vouchersLoading, setVouchersLoading] = useState(false);
  const [voucherType, setVoucherType] = useState<'all' | 'receipt' | 'payment'>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.branches().then((b) => setBranches(b.data ?? [])).catch(() => setBranches([]));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // الفلتر الصريح يقدَّم على الفرع النشط (X-Branch-Id)، والفارغ = كل الفروع المسموحة
    const bid = branchId || getActiveBranchId() || undefined;
    try {
      const [occ, rev, fin, arr, bal, dep, bnk] = await Promise.all([
        api.reportOccupancy(from, to, bid),
        api.reportRevenueByUnit(from, to, bid),
        api.reportsFinancial(from, to, bid),
        api.reportsArrivals(date, bid),
        api.reportReservationBalances(bid),
        api.reportDeposits(bid),
        api.reportBankTransactions(bid),
      ]);
      setOccupancy(occ);
      setRevenue(rev);
      setFinancial(fin);
      setArrivals(arr);
      setBalances(bal.rows ?? []);
      setDeposits(dep.rows ?? []);
      setBank(bnk.rows ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'تعذّر تحميل التقارير');
    } finally {
      setLoading(false);
    }
  }, [from, to, date, branchId]);

  useEffect(() => {
    void load();
  }, [load]);

  const money = (n: any) => Number(n ?? 0).toLocaleString('ar-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const top = useMemo(
    () => [...(occupancy?.rows ?? [])].sort((a, b) => Number(b.booked_nights ?? 0) - Number(a.booked_nights ?? 0)).slice(0, 15),
    [occupancy],
  );
  const summary = occupancy?.summary;

  const exportOccupancy = () => {
    downloadCsv(`occupancy-${from}_${to}.csv`, ['unit_code', 'unit_type', 'booked_nights', 'reservations', 'occupancy_rate'], occupancy?.rows ?? []);
  };
  const exportRevenue = () => {
    downloadCsv(`revenue-by-unit-${from}_${to}.csv`, ['unit_code', 'unit_type', 'revenue', 'tax'], revenue?.rows ?? []);
  };

  // ───────── تقرير السندات (قبض وصرف) ─────────
  const loadVouchers = useCallback(async () => {
    setVouchersLoading(true);
    try {
      const bid = branchId || getActiveBranchId() || undefined;
      const fromTs = `${from}T00:00:00+03:00`;
      const toTs = `${to}T23:59:59+03:00`;
      const [rc, pc] = await Promise.all([
        api.receiptVouchers({ branchId: bid, from: fromTs, to: toTs, pageSize: '100' }).catch(() => ({ rows: [] })),
        api.paymentVouchers({ branchId: bid, from: fromTs, to: toTs, pageSize: '100' }).catch(() => ({ rows: [] })),
      ]);
      const receipts = (rc?.rows ?? rc?.data ?? []).map((v: any) => ({ ...v, kind: 'قبض', party: v.payer_name }));
      const payments = (pc?.rows ?? pc?.data ?? []).map((v: any) => ({ ...v, kind: 'صرف', party: v.payee_name }));
      const merged = [...receipts, ...payments].sort(
        (a: any, b: any) => new Date(b.payment_time ?? b.created_at ?? 0).getTime() - new Date(a.payment_time ?? a.created_at ?? 0).getTime(),
      );
      setVouchers(merged);
    } finally {
      setVouchersLoading(false);
    }
  }, [from, to, branchId]);

  const filteredVouchers = useMemo(
    () => vouchers.filter((v: any) =>
      voucherType === 'all' || (voucherType === 'receipt' ? v.kind === 'قبض' : v.kind === 'صرف'),
    ),
    [vouchers, voucherType],
  );

  const vouchersTotals = useMemo(() => {
    const inSum = vouchers.filter((v: any) => v.status === 'issued' && v.kind === 'قبض').reduce((s: number, v: any) => s + Number(v.amount ?? 0), 0);
    const outSum = vouchers.filter((v: any) => v.status === 'issued' && v.kind === 'صرف').reduce((s: number, v: any) => s + Number(v.amount ?? 0), 0);
    return { inSum, outSum, net: inSum - outSum };
  }, [vouchers]);

  const exportVouchersCsv = () => {
    downloadCsv(
      `vouchers-${from}_${to}.csv`,
      ['kind', 'display_number', 'payment_time', 'party', 'purpose', 'payment_method', 'amount', 'currency', 'status'],
      filteredVouchers.map((v: any) => ({ ...v, payment_time: v.payment_time ? new Date(v.payment_time).toLocaleString('ar-SA') : '' })),
    );
  };

  const printVouchers = () => {
    const w = window.open('', '_blank');
    if (!w) return toast('اسمح بالنوافذ المنبثقة للطباعة', 'err');
    const rows = filteredVouchers.map((v: any) => `
      <tr>
        <td>${v.kind === 'قبض' ? 'سند قبض' : 'سند صرف'}</td>
        <td>${v.display_number ?? v.voucher_number ?? ''}</td>
        <td>${v.payment_time ? new Date(v.payment_time).toLocaleString('ar-SA') : ''}</td>
        <td>${v.party ?? ''}</td>
        <td>${v.purpose ?? ''}</td>
        <td>${v.payment_method ?? ''}</td>
        <td style="direction:ltr;text-align:left">${Number(v.amount ?? 0).toLocaleString('en')} ${v.currency ?? 'SAR'}</td>
        <td>${v.status === 'issued' ? 'صادر' : v.status === 'cancelled' ? 'ملغى' : v.status}</td>
      </tr>`).join('');
    w.document.write(`<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>تقرير السندات ${from} — ${to}</title>
      <style>
        body { font-family: 'Segoe UI', Tahoma, Arial, sans-serif; padding: 24px; color: #111; }
        h1 { font-size: 20px; margin-bottom: 4px; }
        .meta { color: #666; font-size: 12px; margin-bottom: 16px; }
        .totals { display: flex; gap: 12px; margin-bottom: 16px; }
        .totals div { border: 1px solid #ddd; border-radius: 10px; padding: 10px 16px; font-size: 13px; }
        table { width: 100%; border-collapse: collapse; font-size: 12px; }
        th, td { border: 1px solid #ccc; padding: 6px 8px; text-align: right; }
        th { background: #f0fdfa; }
        tr:nth-child(even) td { background: #fafafa; }
        @media print { button { display: none; } }
      </style></head><body>
      <h1>ملاذ فاخر — تقرير السندات (قبض وصرف)</h1>
      <div class="meta">الفترة: ${from} إلى ${to} — عدد السندات: ${filteredVouchers.length}</div>
      <div class="totals">
        <div>إجمالي المقبوضات: <b>${vouchersTotals.inSum.toLocaleString('en')}</b></div>
        <div>إجمالي المدفوعات: <b>${vouchersTotals.outSum.toLocaleString('en')}</b></div>
        <div>الصافي: <b>${vouchersTotals.net.toLocaleString('en')}</b></div>
      </div>
      <table>
        <thead><tr><th>النوع</th><th>السند</th><th>التاريخ</th><th>${'المستلم/المستفيد'}</th><th>الغرض</th><th>طريقة الدفع</th><th>المبلغ</th><th>الحالة</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="8" style="text-align:center">لا توجد سندات</td></tr>'}</tbody>
      </table>
      <script>window.onload = () => window.print();<\/script>
      </body></html>`);
    w.document.close();
  };

  useEffect(() => {
    if (tab === 'vouchers') void loadVouchers();
  }, [tab, loadVouchers]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">التقارير</h1>
          <p className="mt-1 text-sm muted">الإشغال والأداء المالي والوصول والمغادرة والأرصدة</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={branchId}
            onChange={(e) => setBranchId(e.target.value)}
            className="h-9 rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3 text-xs outline-none focus:border-teal-500"
          >
            <option value="">كل الفروع</option>
            {branches.map((b: any) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
          </select>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3 text-xs outline-none focus:border-teal-500" />
          <span className="text-xs muted">إلى</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3 text-xs outline-none focus:border-teal-500" />
        </div>
      </div>

      {error && (
        <div className="card flex items-center justify-between gap-3 border-rose-200 bg-rose-50/60 p-4 text-sm text-rose-800 dark:border-rose-900/50 dark:bg-rose-900/20 dark:text-rose-200">
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={() => void load()}>إعادة المحاولة</Button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {tabs.map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                tab === t.key ? 'bg-teal-700 text-white shadow-sm' : 'card hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="h-4 w-4" /> {t.label}
            </button>
          );
        })}
      </div>

      {/* ───────── الإشغال والإيراد ───────── */}
      {tab === 'occupancy' && (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-4">
            <div className="card p-5">
              <div className="flex items-center gap-2 text-xs muted"><BarChart3 className="h-4 w-4 text-teal-600" /> نسبة الإشغال</div>
              <div className="mt-2 text-2xl font-bold">{summary ? `${Number(summary.occupancy_rate).toLocaleString('ar-SA')}%` : '—'}</div>
              <div className="mt-1 text-[11px] muted">{summary ? `${summary.booked_nights} ليلة محجوزة / ${summary.available_nights} متاحة (${summary.days} يوم)` : ''}</div>
            </div>
            <div className="card p-5">
              <div className="flex items-center gap-2 text-xs muted"><BarChart3 className="h-4 w-4 text-sky-600" /> الوحدات</div>
              <div className="mt-2 text-2xl font-bold">{summary?.total_units ?? occupancy?.rows?.length ?? 0}</div>
            </div>
            <div className="card p-5">
              <div className="flex items-center gap-2 text-xs muted"><TrendingUp className="h-4 w-4 text-emerald-600" /> إجمالي التحصيل</div>
              <div className="mt-2 text-2xl font-bold">{money(financial?.totals?.receipts ?? financial?.receipts ?? 0)} ر.س</div>
            </div>
            <div className="card p-5">
              <div className="flex items-center gap-2 text-xs muted"><CalendarDays className="h-4 w-4 text-amber-600" /> حجوزات اليوم</div>
              <div className="mt-2 text-2xl font-bold">{arrivals?.arrivals?.length ?? 0} / {arrivals?.departures?.length ?? 0}</div>
              <div className="mt-1 text-[10px] muted">وصول / مغادرة</div>
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--border)] px-5 py-4">
              <h2 className="text-sm font-bold">أعلى الوحدات إشغالاً ({from} — {to})</h2>
              <Button size="sm" variant="outline" onClick={exportOccupancy} disabled={!occupancy?.rows?.length}>
                <Download className="h-3.5 w-3.5" /> تصدير CSV
              </Button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-5 py-3 text-right font-medium">الوحدة</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">نسبة الإشغال</th>
                    <th className="px-4 py-3 text-right font-medium">الليالي المحجوزة</th>
                    <th className="px-4 py-3 text-right font-medium">الحجوزات</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={5} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && top.map((r: any, i: number) => (
                    <tr key={r.unit_id ?? i} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-5 py-3 text-xs font-semibold">{r.unit_code}</td>
                      <td className="px-4 py-3 text-xs">{r.unit_type ?? '—'}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <div className="h-2 w-24 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                            <div className="h-full rounded-full bg-teal-600" style={{ width: `${Math.min(100, Number(r.occupancy_rate ?? 0))}%` }} />
                          </div>
                          <span className="text-xs">{Number(r.occupancy_rate ?? 0).toLocaleString('ar-SA')}%</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs">{r.booked_nights ?? 0}</td>
                      <td className="px-4 py-3 text-xs">{r.reservations ?? 0}</td>
                    </tr>
                  ))}
                  {!loading && top.length === 0 && <tr><td colSpan={5} className="px-4 py-12 text-center text-sm muted">لا بيانات في الفترة المحددة</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--border)] px-5 py-4">
              <h2 className="text-sm font-bold">الإيراد حسب الوحدة ({from} — {to})</h2>
              <Button size="sm" variant="outline" onClick={exportRevenue} disabled={!revenue?.rows?.length}>
                <Download className="h-3.5 w-3.5" /> تصدير CSV
              </Button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-5 py-3 text-right font-medium">الوحدة</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">الإيراد</th>
                    <th className="px-4 py-3 text-right font-medium">الضريبة</th>
                  </tr>
                </thead>
                <tbody>
                  {!loading && (revenue?.rows ?? []).length === 0 && <tr><td colSpan={4} className="px-4 py-10 text-center text-sm muted">لا إيرادات مسجلة في الفترة</td></tr>}
                  {!loading && (revenue?.rows ?? []).map((r: any, i: number) => (
                    <tr key={i} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-5 py-3 text-xs font-semibold">{r.unit_code}</td>
                      <td className="px-4 py-3 text-xs">{r.unit_type ?? '—'}</td>
                      <td className="px-4 py-3 text-xs font-semibold">{money(r.revenue)}</td>
                      <td className="px-4 py-3 text-xs">{money(r.tax)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── الملخص المالي ───────── */}
      {tab === 'financial' && (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {[
              { label: 'إجمالي المقبوضات', value: financial?.totals?.receipts ?? financial?.receipts, icon: TrendingUp, tone: 'text-emerald-600' },
              { label: 'إجمالي المدفوعات', value: financial?.totals?.payments ?? financial?.payments, icon: PiggyBank, tone: 'text-rose-600' },
              { label: 'إجمالي الداخل (نقداً)', value: financial?.totals?.cash_in ?? financial?.cash_in, icon: Landmark, tone: 'text-teal-600' },
              { label: 'إجمالي الخارج (نقداً)', value: financial?.totals?.cash_out ?? financial?.cash_out, icon: Landmark, tone: 'text-amber-600' },
            ].map((c) => {
              const Icon = c.icon;
              return (
                <div key={c.label} className="card p-5">
                  <div className="flex items-center gap-2 text-xs muted"><Icon className={`h-4 w-4 ${c.tone}`} /> {c.label}</div>
                  <div className="mt-2 text-2xl font-bold">{money(c.value)} <span className="text-xs font-normal muted">ر.س</span></div>
                </div>
              );
            })}
          </div>

          <div className="card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--border)] px-5 py-4">
              <h2 className="text-sm font-bold">حركات الصندوق ({bank.length})</h2>
              <Button
                size="sm"
                variant="outline"
                onClick={() => downloadCsv(`bank-transactions-${from}_${to}.csv`, ['occurred_at', 'cash_box_code', 'tx_type', 'direction', 'amount', 'balance_after', 'description'], bank)}
                disabled={!bank.length}
              >
                <Download className="h-3.5 w-3.5" /> تصدير CSV
              </Button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">التاريخ</th>
                    <th className="px-4 py-3 text-right font-medium">الصندوق</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">الاتجاه</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">الرصيد بعدها</th>
                    <th className="px-4 py-3 text-right font-medium">الوصف</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={7} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && bank.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-sm muted">لا حركات صندوق</td></tr>}
                  {!loading && bank.map((t: any) => (
                    <tr key={t.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs">{new Date(t.occurred_at).toLocaleString('ar-SA', { dateStyle: 'short', timeStyle: 'short' })}</td>
                      <td className="px-4 py-3 text-xs font-mono">{t.cash_box_code ?? '—'}</td>
                      <td className="px-4 py-3 text-xs">{t.tx_type}</td>
                      <td className="px-4 py-3 text-xs">{t.direction === 'in' ? 'داخل' : 'خارج'}</td>
                      <td className={`px-4 py-3 text-xs font-semibold ${t.direction === 'in' ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-600'}`}>{money(t.amount)}</td>
                      <td className="px-4 py-3 text-xs">{money(t.balance_after)}</td>
                      <td className="px-4 py-3 text-xs">{t.description ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── الوصول والمغادرة ───────── */}
      {tab === 'operations' && (
        <div className="space-y-4">
          <div className="card flex flex-wrap items-center gap-2 p-3">
            <span className="text-xs muted">التاريخ:</span>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-9 rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3 text-xs outline-none focus:border-teal-500" />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            {[
              { title: 'الوصول اليوم', rows: arrivals?.arrivals ?? [], empty: 'لا وصول في هذا التاريخ' },
              { title: 'المغادرة اليوم', rows: arrivals?.departures ?? [], empty: 'لا مغادرة في هذا التاريخ' },
            ].map((sec) => (
              <div key={sec.title} className="card overflow-hidden">
                <div className="border-b border-[color:var(--border)] px-5 py-3.5 text-sm font-bold">{sec.title} ({sec.rows.length})</div>
                <div className="divide-y divide-[color:var(--border)]">
                  {loading && <div className="p-4 text-center text-xs muted">جارٍ التحميل...</div>}
                  {!loading && sec.rows.length === 0 && <div className="p-8 text-center text-sm muted">{sec.empty}</div>}
                  {!loading && sec.rows.map((r: any) => (
                    <div key={r.id} className="flex items-center justify-between px-5 py-3">
                      <div>
                        <div className="text-xs font-semibold">{r.guest_name ?? '—'}</div>
                        <div className="text-[11px] muted">حجز #{r.reservation_number}</div>
                      </div>
                      <StatusBadge status={r.status} />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ───────── الأرصدة والتأمينات ───────── */}
      {tab === 'balances' && (
        <div className="space-y-4">
          <div className="card overflow-hidden">
            <div className="border-b border-[color:var(--border)] px-5 py-4 text-sm font-bold">أرصدة الحجوزات المستحقة ({balances.length})</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">الحجز</th>
                    <th className="px-4 py-3 text-right font-medium">النزيل</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">الإجمالي</th>
                    <th className="px-4 py-3 text-right font-medium">المدفوع</th>
                    <th className="px-4 py-3 text-right font-medium">المتبقي</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={6} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && balances.length === 0 && <tr><td colSpan={6} className="px-4 py-10 text-center text-sm muted">لا أرصدة مستحقة</td></tr>}
                  {!loading && balances.map((r: any) => (
                    <tr key={r.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs font-mono">#{r.reservation_number}</td>
                      <td className="px-4 py-3 text-xs">{r.guest_name ?? '—'}</td>
                      <td className="px-4 py-3"><StatusBadge status={r.status} /></td>
                      <td className="px-4 py-3 text-xs">{money(r.total_amount)}</td>
                      <td className="px-4 py-3 text-xs">{money(r.paid_amount)}</td>
                      <td className="px-4 py-3 text-xs font-semibold text-rose-600">{money(r.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="border-b border-[color:var(--border)] px-5 py-4 text-sm font-bold">التأمينات ({deposits.length})</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">المطبّق</th>
                    <th className="px-4 py-3 text-right font-medium">المسترد</th>
                    <th className="px-4 py-3 text-right font-medium">المتبقي</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                  </tr>
                </thead>
                <tbody>
                  {!loading && deposits.length === 0 && <tr><td colSpan={6} className="px-4 py-10 text-center text-sm muted">لا تأمينات</td></tr>}
                  {!loading && deposits.map((d: any) => (
                    <tr key={d.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs">{d.deposit_type ?? '—'}</td>
                      <td className="px-4 py-3 text-xs font-semibold">{money(d.amount)}</td>
                      <td className="px-4 py-3 text-xs">{money(d.applied_amount)}</td>
                      <td className="px-4 py-3 text-xs">{money(d.refunded_amount)}</td>
                      <td className="px-4 py-3 text-xs font-semibold">{money(d.remaining)}</td>
                      <td className="px-4 py-3"><Badge tone={d.status === 'refunded' ? 'slate' : 'amber'}>{d.status}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── السندات (قبض وصرف) ───────── */}
      {tab === 'vouchers' && (
        <div className="space-y-4">
          {/* بطاقات الملخص — كما في التصميم */}
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="card border-emerald-200 bg-emerald-50/60 p-4 dark:border-emerald-900/50 dark:bg-emerald-900/15">
              <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">المقبوضات (سندات القبض)</div>
              <div className="mt-2 text-2xl font-bold text-emerald-700 dark:text-emerald-300" dir="ltr">{vouchersTotals.inSum.toLocaleString('en')} SAR</div>
              <div className="mt-1 text-[11px] muted">{vouchers.filter((v: any) => v.kind === 'قبض' && v.status === 'issued').length} سند</div>
            </div>
            <div className="card border-rose-200 bg-rose-50/60 p-4 dark:border-rose-900/50 dark:bg-rose-900/15">
              <div className="text-xs font-semibold text-rose-700 dark:text-rose-300">المدفوعات (سندات الصرف)</div>
              <div className="mt-2 text-2xl font-bold text-rose-700 dark:text-rose-300" dir="ltr">{vouchersTotals.outSum.toLocaleString('en')} SAR</div>
              <div className="mt-1 text-[11px] muted">{vouchers.filter((v: any) => v.kind === 'صرف' && v.status === 'issued').length} سند</div>
            </div>
            <div className="card border-sky-200 bg-sky-50/60 p-4 dark:border-sky-900/50 dark:bg-sky-900/15">
              <div className="text-xs font-semibold text-sky-700 dark:text-sky-300">الصافي (مقبوضات − مدفوعات)</div>
              <div className="mt-2 text-2xl font-bold text-sky-700 dark:text-sky-300" dir="ltr">{vouchersTotals.net.toLocaleString('en')} SAR</div>
              <div className="mt-1 text-[11px] muted">خلال الفترة المحددة</div>
            </div>
          </div>

          {/* أدوات التقرير */}
          <div className="card flex flex-wrap items-center gap-2 p-3">
            <div className="flex overflow-hidden rounded-xl border border-[color:var(--border)]">
              {([['all', 'الكل'], ['receipt', 'قبض'], ['payment', 'صرف']] as const).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setVoucherType(k)}
                  className={`px-4 py-2 text-xs font-medium cursor-pointer ${voucherType === k ? 'bg-teal-700 text-white' : 'muted hover:bg-slate-50 dark:hover:bg-slate-800'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <Button size="sm" variant="outline" onClick={() => void loadVouchers()}>
              <Download className="h-3.5 w-3.5" /> تحديث
            </Button>
            <Button size="sm" variant="outline" onClick={printVouchers}>
              <Printer className="h-3.5 w-3.5" /> طباعة / PDF
            </Button>
            <Button size="sm" variant="outline" onClick={exportVouchersCsv}>
              <Download className="h-3.5 w-3.5" /> تحميل Excel (CSV)
            </Button>
            <span className="text-[11px] muted">الفترة: {from} → {to}</span>
          </div>

          {/* الجدول التفصيلي */}
          <div className="card overflow-hidden">
            <div className="border-b border-[color:var(--border)] px-5 py-4 text-sm font-bold">تفاصيل السندات ({filteredVouchers.length})</div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">رقم السند</th>
                    <th className="px-4 py-3 text-right font-medium">التاريخ والوقت</th>
                    <th className="px-4 py-3 text-right font-medium">المستلم / المستفيد</th>
                    <th className="px-4 py-3 text-right font-medium">الغرض</th>
                    <th className="px-4 py-3 text-right font-medium">طريقة الدفع</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                  </tr>
                </thead>
                <tbody>
                  {vouchersLoading && <tr><td colSpan={8} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!vouchersLoading && filteredVouchers.length === 0 && <tr><td colSpan={8} className="px-4 py-10 text-center text-sm muted">لا توجد سندات في هذه الفترة</td></tr>}
                  {!vouchersLoading && filteredVouchers.map((v: any) => (
                    <tr key={v.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs">
                        <Badge tone={v.kind === 'قبض' ? 'emerald' : 'rose'}>{v.kind}</Badge>
                      </td>
                      <td className="px-4 py-3 text-xs font-mono">{v.display_number ?? v.voucher_number}</td>
                      <td className="px-4 py-3 text-xs">{v.payment_time ? new Date(v.payment_time).toLocaleString('ar-SA') : '—'}</td>
                      <td className="px-4 py-3 text-xs">{v.party ?? '—'}</td>
                      <td className="px-4 py-3 text-xs">{v.purpose ?? '—'}</td>
                      <td className="px-4 py-3 text-xs">{v.payment_method ?? '—'}</td>
                      <td className={`px-4 py-3 text-xs font-semibold ${v.kind === 'قبض' ? 'text-emerald-600' : 'text-rose-600'}`}>{money(v.amount)} {v.currency ?? ''}</td>
                      <td className="px-4 py-3 text-xs">
                        <Badge tone={v.status === 'issued' ? 'emerald' : v.status === 'cancelled' ? 'slate' : 'amber'}>
                          {v.status === 'issued' ? 'صادر' : v.status === 'cancelled' ? 'ملغى' : v.status}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
