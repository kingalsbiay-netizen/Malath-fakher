'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { api, hasPermission } from '@/lib/api';
import { useAuth } from '@/app/providers';
import { Badge, statusLabel, statusTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="card max-h-[85vh] w-full max-w-lg overflow-y-auto p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-bold">{title}</h2>
          <button onClick={onClose} className="rounded-lg p-1 hover:bg-[color:var(--surface)] cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const statusFilters = [
  { value: '', label: 'الكل' },
  { value: 'vacant_clean', label: 'متاحة نظيفة' },
  { value: 'vacant_dirty', label: 'تحتاج تنظيف' },
  { value: 'occupied', label: 'مشغولة' },
  { value: 'out_of_order', label: 'خارج الخدمة' },
  { value: 'maintenance', label: 'تحت الصيانة' },
];

const toneCard: Record<string, string> = {
  vacant_clean: 'border-emerald-200 bg-emerald-50/70 hover:bg-emerald-100 dark:border-emerald-900/50 dark:bg-emerald-900/20',
  vacant_dirty: 'border-amber-200 bg-amber-50/70 hover:bg-amber-100 dark:border-amber-900/50 dark:bg-amber-900/20',
  occupied: 'border-teal-300 bg-teal-50/80 hover:bg-teal-100 dark:border-teal-800 dark:bg-teal-900/30',
  out_of_order: 'border-rose-200 bg-rose-50/70 hover:bg-rose-100 dark:border-rose-900/50 dark:bg-rose-900/20',
  maintenance: 'border-sky-200 bg-sky-50/70 hover:bg-sky-100 dark:border-sky-900/50 dark:bg-sky-900/20',
};

const dot: Record<string, string> = {
  vacant_clean: 'bg-emerald-500',
  vacant_dirty: 'bg-amber-500',
  occupied: 'bg-teal-600',
  out_of_order: 'bg-rose-500',
  maintenance: 'bg-sky-500',
};

export default function UnitsBoardPage() {
  const { user } = useAuth();
  const canCreate = hasPermission(user, 'units.create');
  const canDelete = hasPermission(user, 'units.delete');
  const [units, setUnits] = useState<any[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  // إضافة/حذف وحدة
  const [addOpen, setAddOpen] = useState(false);
  const [floors, setFloors] = useState<any[]>([]);
  const [unitTypes, setUnitTypes] = useState<any[]>([]);
  const [form, setForm] = useState({ floor_id: '', unit_type_id: '', code: '', name: '', max_guests: '', cleaning_status: 'clean' });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.unitBoard({ status: status || undefined });
      const rows = res.units ?? res.data ?? [];
      setUnits(rows);
      if (res.counts) setCounts(res.counts);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل الوحدات', 'err');
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(
    () =>
      units.filter((u) => {
        const q = search.trim().toLowerCase();
        if (!q) return true;
        return `${u.code ?? ''} ${u.name ?? ''} ${u.unit_type_name ?? ''}`.toLowerCase().includes(q);
      }),
    [units, search],
  );

  const openAdd = async () => {
    setAddOpen(true);
    setForm({ floor_id: '', unit_type_id: '', code: '', name: '', max_guests: '', cleaning_status: 'clean' });
    try {
      const [f, t] = await Promise.all([api.floors(), api.unitTypes()]);
      setFloors(f.data ?? f.rows ?? []);
      setUnitTypes((t.data ?? t.rows ?? []).filter((x: any) => x.is_active !== false));
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل الطوابق والأنواع', 'err');
    }
  };

  const saveUnit = async () => {
    if (!form.floor_id || !form.unit_type_id || !form.code.trim()) {
      toast('الطابق ونوع الوحدة ورمز الوحدة حقول مطلوبة', 'err');
      return;
    }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        floor_id: form.floor_id,
        unit_type_id: form.unit_type_id,
        code: form.code.trim(),
        cleaning_status: form.cleaning_status,
      };
      if (form.name.trim()) body.name = form.name.trim();
      if (form.max_guests) body.max_guests = Number(form.max_guests);
      await api.unitCreate(body);
      toast(`تمت إضافة الوحدة ${form.code.trim()}`, 'ok');
      setAddOpen(false);
      void load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّرت إضافة الوحدة', 'err');
    } finally {
      setSaving(false);
    }
  };

  const deleteUnit = async (u: any) => {
    if (!confirm(`هل أنت متأكد من حذف الوحدة ${u.code}؟ (لن يمكن الحذف إن كانت مشغولة أو محجوزة)`)) return;
    setBusyId(u.id);
    try {
      await api.unitDelete(u.id);
      toast(`تم حذف الوحدة ${u.code}`, 'ok');
      void load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حذف الوحدة', 'err');
    } finally {
      setBusyId(null);
    }
  };

  const setUnitStatus = async (u: any, to: string) => {
    setBusyId(u.id);
    try {
      if (to === 'vacant_clean' || to === 'vacant_dirty') {
        await api.unitCleaning(u.id, { cleaning_status: to === 'vacant_clean' ? 'clean' : 'dirty' });
        await api.unitStatus(u.id, { status: to });
      } else {
        await api.unitStatus(u.id, { status: to, reason: 'تغيير يدوي من لوحة الوحدات' });
      }
      toast(`تم تحديث الوحدة ${u.code}`, 'ok');
      void load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحديث الحالة', 'err');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">لوحة حالة الوحدات</h1>
          <p className="mt-1 text-sm muted">عرض لحظي لحالة جميع الوحدات — {filtered.length} وحدة</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canCreate && (
            <Button size="sm" onClick={() => void openAdd()}>
              <Plus className="h-4 w-4" /> إضافة وحدة
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="h-4 w-4" /> تحديث
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {[
          { key: 'vacant_clean', label: 'متاحة نظيفة' },
          { key: 'vacant_dirty', label: 'تحتاج تنظيف' },
          { key: 'occupied', label: 'مشغولة' },
          { key: 'out_of_order', label: 'خارج الخدمة' },
          { key: 'maintenance', label: 'تحت الصيانة' },
        ].map((c) => (
          <button
            key={c.key}
            onClick={() => setStatus(status === c.key ? '' : c.key)}
            className={`card p-4 text-right transition-all cursor-pointer ${status === c.key ? 'ring-2 ring-teal-500' : ''}`}
          >
            <div className="flex items-center gap-2 text-xs muted">
              <span className={`h-2.5 w-2.5 rounded-full ${dot[c.key]}`} />
              {c.label}
            </div>
            <div className="mt-2 text-2xl font-bold">{counts[c.key] ?? units.filter((u) => u.status === c.key).length}</div>
          </button>
        ))}
      </div>

      <div className="card flex flex-wrap items-center gap-2 p-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 muted" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="ابحث برقم الوحدة أو النوع..."
            className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] pr-9 pl-3 text-sm outline-none focus:border-teal-500"
          />
        </div>
        {statusFilters.map((f) => (
          <button
            key={f.value}
            onClick={() => setStatus(f.value)}
            className={`rounded-full px-3 py-1.5 text-xs font-medium cursor-pointer ${status === f.value ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'}`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="card h-32 skeleton" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
          {filtered.map((u: any) => (
            <div
              key={u.id}
              className={`rounded-2xl border p-3.5 transition-all ${toneCard[u.status] ?? 'border-[color:var(--border)] bg-[color:var(--surface)]'}`}
            >
              <div className="flex items-start justify-between">
                <div>
                  <div className="text-lg font-bold">{u.code}</div>
                  <div className="text-[10px] muted">{u.unit_type_name ?? u.unit_type ?? ''}</div>
                </div>
                <span className={`h-2.5 w-2.5 rounded-full ${dot[u.status] ?? 'bg-slate-400'}`} />
              </div>
              <div className="mt-2 text-[11px] font-medium">{statusLabel(u.status)}</div>
              {u.cleaning_status && u.cleaning_status !== 'clean' && (
                <div className="mt-1 text-[10px] muted">تنظيف: {statusLabel(u.cleaning_status)}</div>
              )}
              {u.status === 'occupied' && u.current_guest_name && (
                <div className="mt-1.5 truncate text-[10px] font-medium">{u.current_guest_name}</div>
              )}
              <div className="mt-3 flex gap-1.5">
                {u.status === 'vacant_dirty' && (
                  <button
                    disabled={busyId === u.id}
                    onClick={() => void setUnitStatus(u, 'vacant_clean')}
                    className="flex-1 rounded-lg bg-emerald-600 py-1.5 text-[10px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                  >
                    نظّف
                  </button>
                )}
                {u.status === 'occupied' && (
                  <select
                    disabled={busyId === u.id}
                    onChange={(e) => e.target.value && void setUnitStatus(u, e.target.value)}
                    className="flex-1 rounded-lg border border-[color:var(--border)] bg-[color:var(--surface)] px-1.5 py-1.5 text-[10px] cursor-pointer"
                    defaultValue=""
                  >
                    <option value="">تغيير الحالة...</option>
                    <option value="vacant_clean">إخلاء (نظيفة)</option>
                    <option value="vacant_dirty">إخلاء (تحتاج تنظيف)</option>
                    <option value="maintenance">صيانة</option>
                  </select>
                )}
                {(u.status === 'vacant_clean' || u.status === 'vacant_dirty') && (
                  <select
                    disabled={busyId === u.id}
                    onChange={(e) => e.target.value && void setUnitStatus(u, e.target.value)}
                    className="flex-1 rounded-lg border border-[color:var(--border)] bg-[color:var(--surface)] px-1.5 py-1.5 text-[10px] cursor-pointer"
                    defaultValue=""
                  >
                    <option value="">تغيير الحالة...</option>
                    <option value="vacant_dirty">تحتاج تنظيف</option>
                    <option value="out_of_order">خارج الخدمة</option>
                    <option value="maintenance">صيانة</option>
                  </select>
                )}
                {(u.status === 'out_of_order' || u.status === 'maintenance') && (
                  <button
                    disabled={busyId === u.id}
                    onClick={() => void setUnitStatus(u, 'vacant_clean')}
                    className="flex-1 rounded-lg bg-teal-600 py-1.5 text-[10px] font-semibold text-white hover:bg-teal-700 disabled:opacity-50 cursor-pointer"
                  >
                    إعادة للخدمة
                  </button>
                )}
                {canDelete && (
                  <button
                    disabled={busyId === u.id}
                    onClick={() => void deleteUnit(u)}
                    title="حذف الوحدة"
                    className="rounded-lg border border-rose-200 bg-rose-50 px-2 py-1.5 text-rose-600 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-900/50 dark:bg-rose-900/20 dark:text-rose-300 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
          {filtered.length === 0 && <div className="col-span-full py-16 text-center text-sm muted">لا توجد وحدات مطابقة</div>}
        </div>
      )}

      {addOpen && (
        <Modal title="إضافة وحدة جديدة" onClose={() => setAddOpen(false)}>
          <div className="space-y-3 text-sm">
            <div>
              <label className="mb-1 block text-xs font-semibold">الطابق *</label>
              <select
                value={form.floor_id}
                onChange={(e) => setForm({ ...form, floor_id: e.target.value })}
                className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500"
              >
                <option value="">— اختر الطابق —</option>
                {floors.map((f: any) => (
                  <option key={f.id} value={f.id}>
                    {f.building_name} — الطابق {f.floor_number}{f.name ? ` (${f.name})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold">نوع الوحدة *</label>
              <select
                value={form.unit_type_id}
                onChange={(e) => setForm({ ...form, unit_type_id: e.target.value })}
                className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500"
              >
                <option value="">— اختر النوع —</option>
                {unitTypes.map((t: any) => (
                  <option key={t.id} value={t.id}>
                    {t.name_ar} ({t.code}) — {t.branch_name}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold">رمز الوحدة *</label>
                <input
                  value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value })}
                  placeholder="مثال: 101"
                  className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">الاسم (اختياري)</label>
                <input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-xs font-semibold">أقصى عدد نزلاء (اختياري)</label>
                <input
                  type="number"
                  min={1}
                  value={form.max_guests}
                  onChange={(e) => setForm({ ...form, max_guests: e.target.value })}
                  className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold">حالة التنظيف</label>
                <select
                  value={form.cleaning_status}
                  onChange={(e) => setForm({ ...form, cleaning_status: e.target.value })}
                  className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500"
                >
                  <option value="clean">نظيفة</option>
                  <option value="dirty">تحتاج تنظيف</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setAddOpen(false)}>إلغاء</Button>
              <Button disabled={saving} onClick={() => void saveUnit()}>
                {saving ? 'جارٍ الحفظ...' : 'إضافة الوحدة'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
