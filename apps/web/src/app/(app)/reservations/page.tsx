'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  Building2,
  CalendarCheck2,
  CalendarX2,
  Download,
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { Badge, statusLabel, statusTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

const statuses = ['tentative', 'confirmed', 'checked_in', 'checked_out', 'cancelled', 'no_show'];

type View = 'board' | 'list';

/** تاريخ مطبعي بصيغة YYYY-MM-DD بتوقيت الرياض */
function riyadhDay(d: Date | string | null | undefined): string {
  if (!d) return '';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function fmtMoney(n: unknown) {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || Math.abs(v) < 0.005) return '0';
  return new Intl.NumberFormat('ar-SA', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(v);
}

function fmtDate(d: Date | string | null | undefined) {
  if (!d) return '—';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('ar-SA');
}

/** لون البلاطة حسب التصنيف: أخضر متاح، أحمر مؤجّر، أزرق خروج اليوم، بنفسجي بانتظار الدخول */
type TileKind = 'available' | 'rented' | 'checkout' | 'awaiting' | 'blocked';

const tileTheme: Record<TileKind, { bg: string; ring: string; text: string; sub: string; icon: string }> = {
  available: {
    bg: 'bg-emerald-600 hover:bg-emerald-700',
    ring: 'ring-emerald-300/70',
    text: 'text-white',
    sub: 'text-emerald-50/90',
    icon: 'text-white',
  },
  rented: {
    bg: 'bg-rose-600 hover:bg-rose-700',
    ring: 'ring-rose-300/70',
    text: 'text-white',
    sub: 'text-rose-50/90',
    icon: 'text-white',
  },
  checkout: {
    bg: 'bg-sky-600 hover:bg-sky-700',
    ring: 'ring-sky-300/70',
    text: 'text-white',
    sub: 'text-sky-50/90',
    icon: 'text-white',
  },
  awaiting: {
    bg: 'bg-violet-600 hover:bg-violet-700',
    ring: 'ring-violet-300/70',
    text: 'text-white',
    sub: 'text-violet-50/90',
    icon: 'text-white',
  },
  blocked: {
    bg: 'bg-slate-500 hover:bg-slate-600',
    ring: 'ring-slate-300/70',
    text: 'text-white',
    sub: 'text-slate-100/90',
    icon: 'text-white',
  },
};

export default function ReservationsPage() {
  return (
    <Suspense fallback={<div className="card h-64 skeleton" />}>
      <ReservationsPageInner />
    </Suspense>
  );
}

function ReservationsPageInner() {
  const searchParams = useSearchParams();
  const initialStatus = searchParams.get('status') ?? '';
  const initialView: View = searchParams.get('view') === 'list' || initialStatus ? 'list' : 'board';
  const [view, setView] = useState<View>(initialView);
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [search, setSearch] = useState(searchParams.get('search') ?? '');
  const [status, setStatus] = useState(initialStatus);
  const [loading, setLoading] = useState(true);

  // لوحة الوحدات
  const [units, setUnits] = useState<any[]>([]);
  const [boardLoading, setBoardLoading] = useState(true);
  const [floorFilter, setFloorFilter] = useState<number | null>(null);
  const [cleaningFilter, setCleaningFilter] = useState<'all' | 'clean' | 'dirty'>('all');
  const [kindFilter, setKindFilter] = useState<'all' | TileKind>('all');
  const [boardPage, setBoardPage] = useState(1);
  const [boardPageSize, setBoardPageSize] = useState(12);
  const [filterOpen, setFilterOpen] = useState(false);
  const [kind, setKind] = useState<Record<string, TileKind>>({});
  const [resByUnit, setResByUnit] = useState<Record<string, any>>({});

  // جدول الحجوزات
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.reservations({ search: search || undefined, status: status || undefined, page: String(page), pageSize: String(pageSize) });
      setRows(res.rows ?? []);
      setTotal(res.total ?? 0);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل الحجوزات', 'err');
    } finally {
      setLoading(false);
    }
  }, [search, status, page, pageSize]);

  useEffect(() => {
    if (view !== 'list') return;
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load, view]);

  const loadBoard = useCallback(async () => {
    setBoardLoading(true);
    try {
      const [board, fin] = await Promise.all([
        api.unitBoard({}),
        api.reportReservationBalances().catch(() => null),
      ]);
      const list: any[] = board.units ?? board.data ?? [];
      setUnits(list);

      // أرصدة الحجوزات: id = reservation_id
      const finByRes: Record<string, any> = {};
      for (const b of fin?.rows ?? []) finByRes[b.id] = b;

      // التصنيف: خروج اليوم (الأزرق) > مؤجّر (أحمر) > بانتظار الدخول (بنفسجي) > متاح (أخضر) > خارج الخدمة
      const today = riyadhDay(new Date());
      const kinds: Record<string, TileKind> = {};
      const resInfo: Record<string, any> = {};
      for (const u of list) {
        const uid = u.unit_id ?? u.id;
        const co = riyadhDay(u.expected_check_out);
        if (u.board_status === 'occupied') {
          kinds[uid] = co && co <= today ? 'checkout' : 'rented';
        } else if (u.board_status === 'awaiting_checkin') {
          kinds[uid] = 'awaiting';
        } else if (u.board_status === 'out_of_order' || u.board_status === 'maintenance') {
          kinds[uid] = 'blocked';
        } else {
          kinds[uid] = 'available';
        }
        if (u.current_reservation_id) {
          resInfo[uid] = { id: u.current_reservation_id, guest_name: u.current_guest_name ?? '', computed_balance: finByRes[u.current_reservation_id]?.balance ?? null };
        }
      }
      setKind(kinds);
      setResByUnit(resInfo);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل لوحة الوحدات', 'err');
    } finally {
      setBoardLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  const floors = useMemo(() => {
    const m = new Map<number, number>();
    for (const u of units) {
      const f = Number(u.floor_number ?? 0);
      m.set(f, (m.get(f) ?? 0) + 1);
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0]);
  }, [units]);

  const counts = useMemo(() => {
    let available = 0;
    let rented = 0;
    let checkout = 0;
    let awaiting = 0;
    let blocked = 0;
    for (const u of units) {
      const k = kind[u.unit_id ?? u.id] ?? 'available';
      if (k === 'available') available++;
      else if (k === 'rented') rented++;
      else if (k === 'checkout') checkout++;
      else if (k === 'awaiting') awaiting++;
      else blocked++;
    }
    const totalUnits = units.length;
    const occupied = rented + checkout;
    const occupancy = totalUnits ? Math.round((occupied / totalUnits) * 1000) / 10 : 0;
    return { available, rented, checkout, awaiting, blocked, totalUnits, occupied, occupancy };
  }, [units, kind]);

  const boardFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return units.filter((u) => {
      const uid = u.unit_id ?? u.id;
      const k = kind[uid] ?? 'available';
      if (floorFilter !== null && Number(u.floor_number ?? 0) !== floorFilter) return false;
      if (cleaningFilter === 'clean' && u.cleaning_status !== 'clean') return false;
      if (cleaningFilter === 'dirty' && u.cleaning_status === 'clean') return false;
      if (kindFilter !== 'all' && k !== kindFilter) return false;
      if (q) {
        const hay = `${u.unit_code ?? u.code ?? ''} ${u.unit_type_name ?? ''} ${u.current_guest_name ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [units, kind, floorFilter, cleaningFilter, kindFilter, search]);

  const boardTotal = boardFiltered.length;
  const boardPages = Math.max(1, Math.ceil(boardTotal / boardPageSize));
  const boardSlice = boardFiltered.slice((boardPage - 1) * boardPageSize, boardPage * boardPageSize);

  useEffect(() => {
    setBoardPage(1);
  }, [floorFilter, cleaningFilter, kindFilter, search, boardPageSize]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const kindLabel: Record<TileKind, string> = {
    available: 'متاح',
    rented: 'مؤجّر',
    checkout: 'خروج اليوم',
    awaiting: 'بانتظار الدخول',
    blocked: 'خارج الخدمة',
  };

  return (
    <div className="space-y-4">
      {/* الرأس */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">الحجوزات</h1>
          <p className="mt-1 text-sm muted">يمكنك رؤية وإدارة حجوزاتك</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void (view === 'board' ? loadBoard() : load())}>
            <RefreshCw className="h-4 w-4" /> تحديث
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              api.exportReservations({ status: status || undefined, search: search || undefined })
                .then(() => toast('تم تصدير الحجوزات CSV', 'ok'))
                .catch((e: any) => toast(e?.message ?? 'تعذّر التصدير', 'err'));
            }}
          >
            <Download className="h-4 w-4" /> تصدير CSV
          </Button>
          <Link href="/reservations/new">
            <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700">
              <Plus className="h-4 w-4" /> حجز جديد
            </Button>
          </Link>
        </div>
      </div>

      {/* أدوات اللوحة */}
      <div className="card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="soft" size="sm" onClick={() => setFilterOpen((v) => !v)}>
              <SlidersHorizontal className="h-4 w-4" /> تصفية
            </Button>
            <div className="relative min-w-[200px] flex-1">
              <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 muted" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="رقم الوحدة، النوع، اسم النزيل..."
                className="h-9 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] pr-9 pl-3 text-sm outline-none focus:border-teal-500"
              />
            </div>
            <div className="flex rounded-xl border border-[color:var(--border)] p-0.5">
              <button
                onClick={() => setView('board')}
                title="عرض اللوحة"
                className={`flex h-8 w-8 items-center justify-center rounded-lg cursor-pointer ${view === 'board' ? 'bg-teal-700 text-white' : 'muted hover:bg-slate-100 dark:hover:bg-slate-800'}`}
              >
                <LayoutGrid className="h-4 w-4" />
              </button>
              <button
                onClick={() => setView('list')}
                title="عرض القائمة"
                className={`flex h-8 w-8 items-center justify-center rounded-lg cursor-pointer ${view === 'list' ? 'bg-teal-700 text-white' : 'muted hover:bg-slate-100 dark:hover:bg-slate-800'}`}
              >
                <List className="h-4 w-4" />
              </button>
            </div>
          </div>
          <div className="flex items-center gap-3 text-xs">
            <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-medium dark:bg-slate-800">نسبة الإشغال {counts.occupancy}%</span>
          </div>
        </div>

        {filterOpen && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[color:var(--border)] pt-3">
            <span className="text-xs muted">الحالة التشغيلية:</span>
            {([
              { k: 'available' as TileKind, c: 'bg-emerald-600', l: 'متاح' },
              { k: 'rented' as TileKind, c: 'bg-rose-600', l: 'مؤجّر' },
              { k: 'checkout' as TileKind, c: 'bg-sky-600', l: 'خروج اليوم' },
              { k: 'awaiting' as TileKind, c: 'bg-violet-600', l: 'بانتظار الدخول' },
              { k: 'blocked' as TileKind, c: 'bg-slate-500', l: 'خارج الخدمة' },
            ]).map((x) => (
              <button
                key={x.k}
                onClick={() => setKindFilter(kindFilter === x.k ? 'all' : x.k)}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium cursor-pointer ${kindFilter === x.k ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
              >
                <span className={`h-2.5 w-2.5 rounded-full ${x.c}`} /> {x.l}
              </button>
            ))}
            <span className="ms-2 text-xs muted">التنظيف:</span>
            {([
              { v: 'all' as const, l: 'الكل' },
              { v: 'clean' as const, l: 'نظيف' },
              { v: 'dirty' as const, l: 'غير نظيف' },
            ]).map((x) => (
              <button
                key={x.v}
                onClick={() => setCleaningFilter(x.v)}
                className={`rounded-full px-3 py-1.5 text-xs font-medium cursor-pointer ${cleaningFilter === x.v ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
              >
                {x.l}
              </button>
            ))}
            {(floorFilter !== null || kindFilter !== 'all' || cleaningFilter !== 'all' || search) && (
              <button
                onClick={() => { setFloorFilter(null); setKindFilter('all'); setCleaningFilter('all'); setSearch(''); }}
                className="flex h-8 items-center gap-1 rounded-xl px-2.5 text-xs text-rose-600 hover:bg-rose-50 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" /> مسح الفلاتر
              </button>
            )}
          </div>
        )}
      </div>

      {view === 'board' && (
        <>
          {/* بطاقات العدّادات */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setKindFilter(kindFilter === 'available' ? 'all' : 'available')}
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors cursor-pointer ${kindFilter === 'available' ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-900/30' : 'border-[color:var(--border)] bg-[color:var(--surface)]'}`}
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-emerald-600 text-white"><Building2 className="h-4 w-4" /></span>
              <span>شاغرة</span>
              <span className="rounded-md bg-emerald-100 px-1.5 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200">{counts.available}</span>
            </button>
            <button
              onClick={() => setKindFilter(kindFilter === 'rented' ? 'all' : 'rented')}
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors cursor-pointer ${kindFilter === 'rented' ? 'border-rose-500 bg-rose-50 dark:bg-rose-900/30' : 'border-[color:var(--border)] bg-[color:var(--surface)]'}`}
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-rose-600 text-white"><Building2 className="h-4 w-4" /></span>
              <span>مؤجّرة</span>
              <span className="rounded-md bg-rose-100 px-1.5 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200">{counts.rented}</span>
            </button>
            <button
              onClick={() => setKindFilter(kindFilter === 'checkout' ? 'all' : 'checkout')}
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors cursor-pointer ${kindFilter === 'checkout' ? 'border-sky-500 bg-sky-50 dark:bg-sky-900/30' : 'border-[color:var(--border)] bg-[color:var(--surface)]'}`}
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-sky-600 text-white"><CalendarX2 className="h-4 w-4" /></span>
              <span>خروج اليوم</span>
              <span className="rounded-md bg-sky-100 px-1.5 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200">{counts.checkout}</span>
            </button>
            <button
              onClick={() => setKindFilter(kindFilter === 'awaiting' ? 'all' : 'awaiting')}
              className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors cursor-pointer ${kindFilter === 'awaiting' ? 'border-violet-500 bg-violet-50 dark:bg-violet-900/30' : 'border-[color:var(--border)] bg-[color:var(--surface)]'}`}
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-600 text-white"><CalendarCheck2 className="h-4 w-4" /></span>
              <span>بانتظار الدخول</span>
              <span className="rounded-md bg-violet-100 px-1.5 text-violet-800 dark:bg-violet-900/50 dark:text-violet-200">{counts.awaiting}</span>
            </button>
            <span className="text-xs muted">الإجمالي {counts.totalUnits} وحدة</span>
          </div>

          {/* تبويبات الطوابق */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setFloorFilter(null)}
              className={`rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer ${floorFilter === null ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
            >
              الكل
            </button>
            {floors.map(([f, n]) => (
              <button
                key={f}
                onClick={() => setFloorFilter(floorFilter === f ? null : f)}
                className={`rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer ${floorFilter === f ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
              >
                الدور {f} <span className="opacity-70">({n})</span>
              </button>
            ))}
            <div className="ms-auto flex items-center gap-1.5 text-xs muted">
              <span>الصفوف</span>
              <select
                value={boardPageSize}
                onChange={(e) => setBoardPageSize(Number(e.target.value))}
                className="h-8 rounded-lg border border-[color:var(--border)] bg-[color:var(--surface)] px-2 text-xs cursor-pointer"
              >
                {[6, 12, 18, 24, 48].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
          </div>

          {/* شبكة البلاطات */}
          {boardLoading ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
              {Array.from({ length: 12 }).map((_, i) => <div key={i} className="card h-28 skeleton" />)}
            </div>
          ) : boardTotal === 0 ? (
            <div className="card p-12 text-center text-sm muted">لا توجد وحدات مطابقة</div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
              {boardSlice.map((u) => {
                const uid = u.unit_id ?? u.id;
                const k = kind[uid] ?? 'available';
                const th = tileTheme[k];
                const r = resByUnit[uid];
                const resId = r?.id ?? u.current_reservation_id;
                const guest = r?.guest_name ?? u.current_guest_name ?? '';
                const balance = r?.computed_balance ?? r?.balance ?? null;
                const href = resId ? `/reservations/detail?id=${resId}` : k === 'awaiting' ? '/reservations?status=confirmed' : `/reservations/new?unit=${uid}`;
                return (
                  <Link
                    key={uid}
                    href={href}
                    className={`group relative flex flex-col justify-between rounded-2xl p-3 text-right shadow-sm ring-2 ring-transparent transition-all hover:-translate-y-0.5 hover:shadow-md ${th.bg} ${th.ring} ${th.text}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xl font-extrabold leading-tight">{u.unit_code ?? u.code}</div>
                        <div className={`mt-0.5 truncate text-[11px] font-medium ${th.sub}`}>{u.unit_type_name ?? u.unit_type ?? ''}</div>
                      </div>
                      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/15 ${th.icon}`}>
                        <Building2 className="h-5 w-5" />
                      </span>
                    </div>
                    <div className="mt-2 min-h-[34px]">
                      {guest ? (
                        <div className="truncate text-[11px] font-semibold">{guest}</div>
                      ) : (
                        <div className={`text-[11px] ${th.sub}`}>{kindLabel[k]}</div>
                      )}
                      {k === 'checkout' && (
                        <div className="truncate text-[10px] opacity-90">
                          <CalendarX2 className="me-1 inline h-3 w-3" /> خروج اليوم
                        </div>
                      )}
                    </div>
                    <div className="mt-1 flex items-center justify-between">
                      <span className="text-[10px] font-semibold">
                        {balance !== null && balance !== undefined && Number(balance) !== 0
                          ? <span className={Number(balance) > 0 ? 'text-white' : 'text-white/80'}>{fmtMoney(balance)}</span>
                          : <span className="opacity-70">{u.cleaning_status === 'clean' ? 'نظيف' : u.cleaning_status === 'dirty' ? 'يحتاج تنظيف' : statusLabel(u.cleaning_status)}</span>}
                      </span>
                      <span className="rounded-md bg-black/15 px-1.5 py-0.5 text-[10px] font-medium">
                        {k === 'awaiting' ? 'وصول اليوم' : kindLabel[k]}
                      </span>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}

          {/* ترقيم اللوحة */}
          {boardTotal > 0 && (
            <div className="flex items-center justify-between text-xs muted">
              <span>
                {(boardPage - 1) * boardPageSize + 1}–{Math.min(boardPage * boardPageSize, boardTotal)} من {boardTotal}
              </span>
              <div className="flex items-center gap-1">
                <button
                  disabled={boardPage <= 1}
                  onClick={() => setBoardPage((p) => Math.max(1, p - 1))}
                  className="flex h-8 items-center rounded-lg border border-[color:var(--border)] px-3 disabled:opacity-40 cursor-pointer"
                >
                  السابق
                </button>
                <span className="px-2">صفحة {boardPage} من {boardPages}</span>
                <button
                  disabled={boardPage >= boardPages}
                  onClick={() => setBoardPage((p) => Math.min(boardPages, p + 1))}
                  className="flex h-8 items-center rounded-lg border border-[color:var(--border)] px-3 disabled:opacity-40 cursor-pointer"
                >
                  التالي
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {view === 'list' && (
        <>
          <div className="card p-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap gap-1.5">
                <button
                  onClick={() => { setStatus(''); setPage(1); }}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${!status ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
                >
                  الكل
                </button>
                {statuses.map((s) => (
                  <button
                    key={s}
                    onClick={() => { setStatus(s); setPage(1); }}
                    className={`rounded-full px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${status === s ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
                  >
                    {statusLabel(s)}
                  </button>
                ))}
              </div>
              {(search || status) && (
                <button onClick={() => { setSearch(''); setStatus(''); setPage(1); }} className="flex h-9 items-center gap-1 rounded-xl px-3 text-xs text-rose-600 hover:bg-rose-50 cursor-pointer">
                  <X className="h-3.5 w-3.5" /> مسح
                </button>
              )}
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500 dark:text-slate-400">
                    <th className="px-4 py-3 text-right font-medium">رقم الحجز</th>
                    <th className="px-4 py-3 text-right font-medium">النزيل</th>
                    <th className="px-4 py-3 text-right font-medium">الوحدات</th>
                    <th className="px-4 py-3 text-right font-medium">الدخول</th>
                    <th className="px-4 py-3 text-right font-medium">الخروج</th>
                    <th className="px-4 py-3 text-right font-medium">الليالي</th>
                    <th className="px-4 py-3 text-right font-medium">الإجمالي</th>
                    <th className="px-4 py-3 text-right font-medium">المدفوع</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                  </tr>
                </thead>
                <tbody>
                  {loading &&
                    Array.from({ length: 5 }).map((_, i) => (
                      <tr key={i} className="border-b border-[color:var(--border)]">
                        <td colSpan={9} className="px-4 py-4">
                          <div className="h-5 w-full skeleton rounded" />
                        </td>
                      </tr>
                    ))}
                  {!loading && rows.length === 0 && (
                    <tr>
                      <td colSpan={9} className="px-4 py-12 text-center text-sm muted">لا توجد حجوزات مطابقة</td>
                    </tr>
                  )}
                  {!loading &&
                    rows.map((r: any) => (
                      <tr key={r.id} className="border-b border-[color:var(--border)] last:border-0 hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3.5">
                          <Link href={`/reservations/detail?id=${r.id}`} className="font-mono text-xs font-semibold text-teal-700 hover:underline dark:text-teal-300">
                            #{r.reservation_number}
                          </Link>
                          {r.guest_blacklisted && <Badge tone="rose" className="ms-2">قائمة سوداء</Badge>}
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="text-xs font-medium">{r.guest_name ?? '—'}</div>
                          <div className="text-[11px] muted" dir="ltr">{r.guest_phone ?? ''}</div>
                        </td>
                        <td className="px-4 py-3.5 text-xs">{r.units_summary ?? '—'}</td>
                        <td className="px-4 py-3.5 text-xs">{fmtDate(r.check_in)}</td>
                        <td className="px-4 py-3.5 text-xs">{fmtDate(r.check_out)}</td>
                        <td className="px-4 py-3.5 text-xs">{r.nights}</td>
                        <td className="px-4 py-3.5 text-xs font-semibold">{Number(r.total_amount).toLocaleString('ar-SA')}</td>
                        <td className="px-4 py-3.5 text-xs">{Number(r.paid_amount).toLocaleString('ar-SA')}</td>
                        <td className="px-4 py-3.5">
                          <Badge tone={statusTone(r.status)}>{statusLabel(r.status)}</Badge>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            {totalPages > 1 && (
              <div className="flex items-center justify-between border-t border-[color:var(--border)] px-4 py-3">
                <span className="text-xs muted">صفحة {page} من {totalPages}</span>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>السابق</Button>
                  <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>التالي</Button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
