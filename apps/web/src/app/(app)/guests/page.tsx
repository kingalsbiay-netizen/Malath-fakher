'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Search, UserRound } from 'lucide-react';
import { api } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

export default function GuestsPage() {
  return (
    <Suspense fallback={<div className="card h-64 skeleton" />}>
      <GuestsPageInner />
    </Suspense>
  );
}

function GuestsPageInner() {
  const searchParams = useSearchParams();
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState(searchParams.get('search') ?? '');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const s = searchParams.get('search');
    if (s !== null) {
      setSearch(s);
      setPage(1);
    }
  }, [searchParams]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.guests({ search: search || undefined, page: String(page), pageSize: '20' });
      setRows(res.rows ?? res.data ?? []);
      setTotal(res.total ?? 0);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل العملاء', 'err');
    } finally {
      setLoading(false);
    }
  }, [search, page]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  const totalPages = Math.max(1, Math.ceil(total / 20));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">العملاء</h1>
          <p className="mt-1 text-sm muted">ملف موحّد للنزلاء بين جميع الفروع — {total} عميل</p>
        </div>
      </div>

      <div className="card p-4">
        <div className="relative">
          <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 muted" />
          <input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            placeholder="الاسم، الجوال، البريد..."
            className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] pr-9 pl-3 text-sm outline-none focus:border-teal-500"
          />
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                <th className="px-4 py-3 text-right font-medium">العميل</th>
                <th className="px-4 py-3 text-right font-medium">الجوال</th>
                <th className="px-4 py-3 text-right font-medium">النوع</th>
                <th className="px-4 py-3 text-right font-medium">الجنسية</th>
                <th className="px-4 py-3 text-right font-medium">الحجوزات</th>
              </tr>
            </thead>
            <tbody>
              {loading && Array.from({ length: 5 }).map((_, i) => (
                <tr key={i} className="border-b border-[color:var(--border)]"><td colSpan={5} className="px-4 py-3"><div className="h-5 w-full skeleton rounded" /></td></tr>
              ))}
              {!loading && rows.length === 0 && <tr><td colSpan={5} className="px-4 py-12 text-center text-sm muted">لا يوجد عملاء مطابقون</td></tr>}
              {!loading && rows.map((g: any) => (
                <tr key={g.id} className="border-b border-[color:var(--border)] last:border-0 hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                  <td className="px-4 py-3.5">
                    <div className="flex items-center gap-2.5">
                      <div className="flex h-8 w-8 items-center justify-center rounded-full bg-teal-50 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300"><UserRound className="h-4 w-4" /></div>
                      <div>
                        <div className="text-xs font-semibold">{g.full_name_ar ?? `${g.first_name_ar ?? ''} ${g.family_name_ar ?? ''}`}</div>
                        <div className="text-[10px] muted" dir="ltr">{g.email ?? ''}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3.5 text-xs" dir="ltr">{g.phone ?? '—'}</td>
                  <td className="px-4 py-3.5 text-xs">{g.guest_type === 'citizen' ? 'مواطن' : g.guest_type === 'gcc_citizen' ? 'خليجي' : g.guest_type === 'visitor' ? 'زائر' : g.guest_type ?? '—'}</td>
                  <td className="px-4 py-3.5 text-xs">{g.nationality ?? '—'}</td>
                  <td className="px-4 py-3.5 text-xs">{g.reservations_count ?? g.reservations ?? '—'}</td>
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
    </div>
  );
}
