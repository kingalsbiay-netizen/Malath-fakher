'use client';

import { useCallback, useEffect, useState } from 'react';
import { Download, ScrollText, Search } from 'lucide-react';
import { api } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

export default function AuditPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [action, setAction] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.audit({ action: action || undefined, pageSize: '50' });
      setRows(res.rows ?? res.data ?? []);
      setTotal(res.meta?.total ?? res.total ?? 0);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل السجلات', 'err');
    } finally {
      setLoading(false);
    }
  }, [action]);

  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">سجل التدقيق</h1>
          <p className="mt-1 text-sm muted">تتبع كامل لكل العمليات — {total} سجل</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            api.exportAudit({ action: action || undefined })
              .then(() => toast('تم تصدير سجل التدقيق CSV', 'ok'))
              .catch((e: any) => toast(e?.message ?? 'تعذّر التصدير', 'err'));
          }}
        >
          <Download className="h-4 w-4" /> تصدير CSV
        </Button>
      </div>

      <div className="card p-4">
        <div className="relative">
          <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 muted" />
          <input
            value={action}
            onChange={(e) => setAction(e.target.value)}
            placeholder="تصفية حسب الإجراء (مثال: reservations.create، auth.login_failed)..."
            className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] pr-9 pl-3 text-sm outline-none focus:border-teal-500"
          />
        </div>
      </div>

      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                <th className="px-4 py-3 text-right font-medium">الوقت</th>
                <th className="px-4 py-3 text-right font-medium">الإجراء</th>
                <th className="px-4 py-3 text-right font-medium">الكيان</th>
                <th className="px-4 py-3 text-right font-medium">المستخدم</th>
                <th className="px-4 py-3 text-right font-medium">IP</th>
              </tr>
            </thead>
            <tbody>
              {loading && Array.from({ length: 6 }).map((_, i) => (
                <tr key={i} className="border-b border-[color:var(--border)]"><td colSpan={5} className="px-4 py-3"><div className="h-5 w-full skeleton rounded" /></td></tr>
              ))}
              {!loading && rows.length === 0 && <tr><td colSpan={5} className="px-4 py-12 text-center text-sm muted">لا سجلات مطابقة</td></tr>}
              {!loading && rows.map((r: any) => (
                <tr key={r.id} className="border-b border-[color:var(--border)] last:border-0 hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                  <td className="px-4 py-3 text-xs whitespace-nowrap">{new Date(r.created_at).toLocaleString('ar-SA', { dateStyle: 'short', timeStyle: 'medium' })}</td>
                  <td className="px-4 py-3">
                    <Badge tone={r.action?.includes('failed') ? 'rose' : r.action?.includes('delete') || r.action?.includes('cancel') ? 'amber' : 'teal'}>
                      {r.action}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-xs">{r.entity_type}</td>
                  <td className="px-4 py-3 text-xs">{r.user_email ?? r.user_name ?? (r.user_id ? r.user_id.slice(0, 8) : '—')}</td>
                  <td className="px-4 py-3 text-xs" dir="ltr">{r.ip ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
