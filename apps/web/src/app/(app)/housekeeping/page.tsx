'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Play, Plus, RefreshCw, Sparkles, Wrench, X } from 'lucide-react';
import { api } from '@/lib/api';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

const priorityTone: Record<string, string> = { urgent: 'text-rose-600', high: 'text-amber-600', medium: 'text-sky-600', normal: 'text-slate-500', low: 'text-slate-400' };
const priorityLabel: Record<string, string> = { urgent: 'عاجلة', high: 'مرتفعة', medium: 'متوسطة', normal: 'عادية', low: 'منخفضة' };
const taskLabel: Record<string, string> = {
  checkout_clean: 'تنظيف مغادرة',
  stayover_clean: 'تنظيف إقامة',
  deep_clean: 'تنظيف عميق',
  inspection: 'فحص',
  turndown: 'ترتيب مسائي',
  other: 'أخرى',
};

type TabKey = 'housekeeping' | 'maintenance';

const inputCls =
  'h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500';
const labelCls = 'mb-1 block text-xs font-medium muted';

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="card max-h-[92vh] w-full max-w-2xl overflow-y-auto p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-bold">{title}</h2>
          <button onClick={onClose} className="rounded-lg p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-label="إغلاق">
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export default function HousekeepingPage() {
  const [tab, setTab] = useState<TabKey>('housekeeping');
  const [tasks, setTasks] = useState<any[]>([]);
  const [tickets, setTickets] = useState<any[]>([]);
  const [units, setUnits] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');

  const [newTask, setNewTask] = useState(false);
  const [taskForm, setTaskForm] = useState({ unit_id: '', task_type: 'checkout_clean', priority: 'medium', notes: '' });
  const [newTicket, setNewTicket] = useState(false);
  const [ticketForm, setTicketForm] = useState({ unit_id: '', title: '', description: '', severity: 'medium', out_of_order: false });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [hk, mt] = await Promise.all([
        api.housekeeping({ pageSize: '100', status: statusFilter || undefined }),
        api.maintenance({ pageSize: '100' }),
      ]);
      setTasks(hk.rows ?? []);
      setTickets(mt.rows ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'تعذّر تحميل المهام');
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api.unitBoard().then((res) => setUnits(res.units ?? res.data ?? [])).catch(() => setUnits([]));
  }, []);

  const act = async (id: string, fn: () => Promise<any>, msg: string) => {
    setBusy(id);
    try {
      await fn();
      toast(msg, 'ok');
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تنفيذ العملية', 'err');
    } finally {
      setBusy(null);
    }
  };

  const counts = useMemo(
    () => ({
      pending: tasks.filter((t) => t.status === 'pending').length,
      in_progress: tasks.filter((t) => t.status === 'in_progress').length,
      completed: tasks.filter((t) => t.status === 'completed').length,
      openTickets: tickets.filter((t) => ['open', 'in_progress'].includes(t.status)).length,
    }),
    [tasks, tickets],
  );

  const submitTask = async () => {
    if (!taskForm.unit_id) return toast('اختر الوحدة', 'err');
    setBusy('new-task');
    try {
      await api.createHousekeeping({
        unit_id: taskForm.unit_id,
        task_type: taskForm.task_type,
        priority: taskForm.priority,
        notes: taskForm.notes.trim() || undefined,
      });
      toast('تم إنشاء مهمة التنظيف', 'ok');
      setNewTask(false);
      setTaskForm({ unit_id: '', task_type: 'checkout_clean', priority: 'medium', notes: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إنشاء المهمة', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitTicket = async () => {
    if (ticketForm.title.trim().length < 3) return toast('عنوان البلاغ مطلوب', 'err');
    setBusy('new-ticket');
    try {
      await api.createMaintenance({
        unit_id: ticketForm.unit_id || undefined,
        title: ticketForm.title.trim(),
        description: ticketForm.description.trim() || undefined,
        severity: ticketForm.severity,
        out_of_order: ticketForm.out_of_order,
      });
      toast('تم فتح بلاغ الصيانة', 'ok');
      setNewTicket(false);
      setTicketForm({ unit_id: '', title: '', description: '', severity: 'medium', out_of_order: false });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر فتح البلاغ', 'err');
    } finally {
      setBusy(null);
    }
  };

  const filteredTasks = statusFilter ? tasks.filter((t) => t.status === statusFilter) : tasks;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">خدمة الغرف والصيانة</h1>
          <p className="mt-1 text-sm muted">مهام التنظيف وتجديد الغرف وبلاغات الصيانة</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className="h-4 w-4" /> تحديث
        </Button>
      </div>

      {error && (
        <div className="card flex items-center justify-between gap-3 border-rose-200 bg-rose-50/60 p-4 text-sm text-rose-800 dark:border-rose-900/50 dark:bg-rose-900/20 dark:text-rose-200">
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={() => void load()}>إعادة المحاولة</Button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          onClick={() => setTab('housekeeping')}
          className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium cursor-pointer ${tab === 'housekeeping' ? 'bg-teal-700 text-white shadow-sm' : 'card hover:bg-slate-50 dark:hover:bg-slate-800'}`}
        >
          <Sparkles className="h-4 w-4" /> التنظيف ({tasks.length})
        </button>
        <button
          onClick={() => setTab('maintenance')}
          className={`flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-medium cursor-pointer ${tab === 'maintenance' ? 'bg-teal-700 text-white shadow-sm' : 'card hover:bg-slate-50 dark:hover:bg-slate-800'}`}
        >
          <Wrench className="h-4 w-4" /> الصيانة ({tickets.length})
        </button>
      </div>

      {tab === 'housekeeping' && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            {[
              { label: 'معلّقة', status: 'pending', value: counts.pending },
              { label: 'قيد التنفيذ', status: 'in_progress', value: counts.in_progress },
              { label: 'مكتملة', status: 'completed', value: counts.completed },
            ].map((c) => (
              <button
                key={c.status}
                onClick={() => setStatusFilter(statusFilter === c.status ? '' : c.status)}
                className={`card p-4 text-right cursor-pointer ${statusFilter === c.status ? 'ring-2 ring-teal-500' : ''}`}
              >
                <div className="flex items-center gap-2 text-xs muted"><Sparkles className="h-4 w-4 text-teal-600" /> {c.label}</div>
                <div className="mt-2 text-2xl font-bold">{c.value}</div>
              </button>
            ))}
          </div>

          <div className="flex justify-end">
            <Button size="sm" onClick={() => setNewTask(true)}>
              <Plus className="h-4 w-4" /> مهمة تنظيف جديدة
            </Button>
          </div>

          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">الوحدة</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">الأولوية</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">تاريخ الإنشاء</th>
                    <th className="px-4 py-3 text-right font-medium">إجراء</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && Array.from({ length: 4 }).map((_, i) => (
                    <tr key={i} className="border-b border-[color:var(--border)]"><td colSpan={6} className="px-4 py-3"><div className="h-5 w-full skeleton rounded" /></td></tr>
                  ))}
                  {!loading && filteredTasks.length === 0 && (
                    <tr><td colSpan={6} className="px-4 py-12 text-center text-sm muted">لا توجد مهام حالياً — تُنشأ تلقائياً عند تسجيل الخروج</td></tr>
                  )}
                  {!loading && filteredTasks.map((t: any) => (
                    <tr key={t.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3.5 font-semibold text-xs">{t.unit_code ?? t.unit_id}</td>
                      <td className="px-4 py-3.5 text-xs">{taskLabel[t.task_type] ?? t.task_type ?? '—'}</td>
                      <td className={`px-4 py-3.5 text-xs font-medium ${priorityTone[t.priority] ?? ''}`}>{priorityLabel[t.priority] ?? t.priority ?? '—'}</td>
                      <td className="px-4 py-3.5"><StatusBadge status={t.status} /></td>
                      <td className="px-4 py-3.5 text-xs">{t.created_at ? new Date(t.created_at).toLocaleString('ar-SA', { dateStyle: 'short', timeStyle: 'short' }) : '—'}</td>
                      <td className="px-4 py-3.5">
                        <div className="flex gap-1.5">
                          {t.status === 'pending' && (
                            <Button size="sm" variant="soft" disabled={busy === t.id} onClick={() => void act(t.id, () => api.hkStart(t.id), 'بدأت المهمة')}>
                              <Play className="h-3.5 w-3.5" /> بدء
                            </Button>
                          )}
                          {t.status === 'in_progress' && (
                            <Button size="sm" disabled={busy === t.id} onClick={() => void act(t.id, () => api.hkComplete(t.id), 'اكتملت المهمة')}>
                              إنهاء
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {tab === 'maintenance' && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-sm muted">بلاغات مفتوحة أو قيد التنفيذ: <span className="font-bold text-foreground">{counts.openTickets}</span></div>
            <Button size="sm" onClick={() => setNewTicket(true)}>
              <Plus className="h-4 w-4" /> بلاغ صيانة جديد
            </Button>
          </div>
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">رقم البلاغ</th>
                    <th className="px-4 py-3 text-right font-medium">الوحدة</th>
                    <th className="px-4 py-3 text-right font-medium">العنوان</th>
                    <th className="px-4 py-3 text-right font-medium">الأهمية</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">التاريخ</th>
                    <th className="px-4 py-3 text-right font-medium">إجراء</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={7} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && tickets.length === 0 && <tr><td colSpan={7} className="px-4 py-12 text-center text-sm muted">لا توجد بلاغات صيانة</td></tr>}
                  {!loading && tickets.map((t: any) => (
                    <tr key={t.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3.5 font-mono text-xs font-semibold">#{t.ticket_number}</td>
                      <td className="px-4 py-3.5 text-xs font-semibold">{t.unit_code ?? 'عام'}</td>
                      <td className="px-4 py-3.5 text-xs">{t.title}</td>
                      <td className={`px-4 py-3.5 text-xs font-medium ${priorityTone[t.severity] ?? ''}`}>{priorityLabel[t.severity] ?? t.severity ?? '—'}</td>
                      <td className="px-4 py-3.5"><StatusBadge status={t.status} /></td>
                      <td className="px-4 py-3.5 text-xs">{t.created_at ? new Date(t.created_at).toLocaleDateString('ar-SA') : '—'}</td>
                      <td className="px-4 py-3.5">
                        {['open', 'in_progress'].includes(t.status) && (
                          <Button size="sm" variant="soft" disabled={busy === t.id} onClick={() => void act(t.id, () => api.closeMaintenance(t.id, {}), 'تم إغلاق البلاغ')}>
                            <CheckCircle2 className="h-3.5 w-3.5" /> إغلاق
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {newTask && (
        <Modal title="مهمة تنظيف جديدة" onClose={() => setNewTask(false)}>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>الوحدة *</label>
              <select value={taskForm.unit_id} onChange={(e) => setTaskForm({ ...taskForm, unit_id: e.target.value })} className={inputCls}>
                <option value="">اختر الوحدة...</option>
                {units.map((u: any) => <option key={u.id} value={u.id}>{u.code} — {u.unit_type_name ?? u.unit_type ?? ''}</option>)}
              </select>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>نوع المهمة</label>
                <select value={taskForm.task_type} onChange={(e) => setTaskForm({ ...taskForm, task_type: e.target.value })} className={inputCls}>
                  <option value="checkout_clean">تنظيف مغادرة</option>
                  <option value="stayover_clean">تنظيف إقامة</option>
                  <option value="deep_clean">تنظيف عميق</option>
                  <option value="inspection">فحص</option>
                  <option value="turndown">ترتيب مسائي</option>
                  <option value="other">أخرى</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>الأولوية</label>
                <select value={taskForm.priority} onChange={(e) => setTaskForm({ ...taskForm, priority: e.target.value })} className={inputCls}>
                  <option value="low">منخفضة</option>
                  <option value="medium">متوسطة</option>
                  <option value="high">مرتفعة</option>
                  <option value="urgent">عاجلة</option>
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls}>ملاحظات</label>
              <textarea value={taskForm.notes} onChange={(e) => setTaskForm({ ...taskForm, notes: e.target.value })} rows={2} className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 text-sm outline-none focus:border-teal-500" />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewTask(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-task'} onClick={() => void submitTask()}>إنشاء المهمة</Button>
            </div>
          </div>
        </Modal>
      )}

      {newTicket && (
        <Modal title="بلاغ صيانة جديد" onClose={() => setNewTicket(false)}>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>العنوان *</label>
              <input value={ticketForm.title} onChange={(e) => setTicketForm({ ...ticketForm, title: e.target.value })} className={inputCls} placeholder="مثال: مكيّف الغرفة لا يعمل" />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>الوحدة (اختياري)</label>
                <select value={ticketForm.unit_id} onChange={(e) => setTicketForm({ ...ticketForm, unit_id: e.target.value })} className={inputCls}>
                  <option value="">بلاغ عام بلا وحدة</option>
                  {units.map((u: any) => <option key={u.id} value={u.id}>{u.code} — {u.unit_type_name ?? u.unit_type ?? ''}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>درجة الأهمية</label>
                <select value={ticketForm.severity} onChange={(e) => setTicketForm({ ...ticketForm, severity: e.target.value })} className={inputCls}>
                  <option value="low">منخفضة</option>
                  <option value="medium">متوسطة</option>
                  <option value="high">مرتفعة</option>
                  <option value="urgent">عاجلة</option>
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls}>الوصف</label>
              <textarea value={ticketForm.description} onChange={(e) => setTicketForm({ ...ticketForm, description: e.target.value })} rows={2} className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 text-sm outline-none focus:border-teal-500" />
            </div>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={ticketForm.out_of_order} onChange={(e) => setTicketForm({ ...ticketForm, out_of_order: e.target.checked })} />
              إخراج الوحدة من الخدمة (Out of order)
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewTicket(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-ticket'} onClick={() => void submitTicket()}>فتح البلاغ</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
