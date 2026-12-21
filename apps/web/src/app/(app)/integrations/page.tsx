'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, Plug, XCircle } from 'lucide-react';
import { request } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/components/toaster';

export default function IntegrationsPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const res = await request<any>('/integrations');
        setRows(res.rows ?? []);
      } catch (e: any) {
        toast(e?.message ?? 'تعذّر تحميل التكاملات', 'err');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold">التكاملات</h1>
        <p className="mt-1 text-sm muted">مزودو الخدمات: رسائل، دفع، حكومي، قنوات الحجز</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {loading && Array.from({ length: 6 }).map((_, i) => <div key={i} className="card h-36 skeleton" />)}
        {!loading && rows.map((i: any) => (
          <div key={i.id} className="card p-5">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-teal-50 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300">
                  <Plug className="h-5 w-5" />
                </div>
                <div>
                  <div className="text-sm font-bold">{i.name_ar ?? i.provider}</div>
                  <div className="text-[11px] muted">{i.category}</div>
                </div>
              </div>
              <Badge tone={i.status === 'connected' ? 'emerald' : i.status === 'disabled' ? 'slate' : i.status === 'error' ? 'rose' : 'amber'}>
                {i.status === 'connected' ? 'متصل' : i.status === 'disabled' ? 'معطّل' : i.status === 'error' ? 'خطأ' : i.status}
              </Badge>
            </div>
            <div className="mt-4 flex items-center gap-2 text-[11px] muted">
              {i.last_status === 'success' ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" /> : <XCircle className="h-3.5 w-3.5 text-slate-400" />}
              {i.is_active ? 'نشط' : 'غير نشط'}
              {i.last_sync_at && <span>• آخر مزامنة {new Date(i.last_sync_at).toLocaleDateString('ar-SA')}</span>}
            </div>
          </div>
        ))}
        {!loading && rows.length === 0 && <div className="col-span-full py-16 text-center text-sm muted">لا توجد تكاملات</div>}
      </div>
    </div>
  );
}
