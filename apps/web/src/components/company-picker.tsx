'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Building2, Plus, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { toast } from '@/components/toaster';
import { Button } from '@/components/ui/button';

interface CompanyRow {
  id: string;
  code: string;
  name_ar: string;
  name_en?: string | null;
  phone?: string | null;
  email?: string | null;
  vat_number?: string | null;
  status?: string;
}

// ───────── نافذة إنشاء شركة متعاقدة جديدة ─────────
function CreateCompanyForm({ onSaved, onCancel }: { onSaved: (c: CompanyRow) => void; onCancel: () => void }) {
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    name_ar: '',
    name_en: '',
    type: '',
    vat_number: '',
    cr_number: '',
    discount_mode: 'none' as 'none' | 'percent' | 'amount',
    discount_value: '',
    country: 'SA',
    city: '',
    district: '',
    street: '',
    building_no: '',
    floor_no: '',
    unit_no: '',
    postal_code: '',
    phone: '',
    email: '',
    contact_person: '',
    credit_allowed: false,
    credit_limit: '',
    logo_name: '',
  });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm({ ...form, [k]: e.target.value });

  const save = async () => {
    if (!form.name_ar.trim()) return toast('اسم الشركة المتعاقدة مطلوب', 'err');
    if (form.vat_number.trim() && !/^\d{15}$/.test(form.vat_number.trim())) return toast('الرقم الضريبي يجب أن يكون 15 رقماً', 'err');
    setSaving(true);
    try {
      // رمز تلقائي فريد من اسم الشركة + وقت الإنشاء (حروف إنجليزية كبيرة وأرقام)
      const autoCode = 'C' + Date.now().toString(36).toUpperCase();
      const addressParts = [
        form.district && `حي ${form.district}`,
        form.street && `شارع ${form.street}`,
        form.building_no && `مبنى ${form.building_no}`,
        form.floor_no && `طابق ${form.floor_no}`,
        form.unit_no && `شقة ${form.unit_no}`,
        form.city && form.city,
        form.country === 'SA' ? 'المملكة العربية السعودية' : form.country,
        form.postal_code && `الرمز البريدي ${form.postal_code}`,
      ].filter(Boolean);
      const notesParts = [
        form.type && `النوع: ${form.type}`,
        form.discount_mode === 'percent' && form.discount_value && `طريقة الخصم: نسبة ${form.discount_value}%`,
        form.discount_mode === 'amount' && form.discount_value && `طريقة الخصم: مبلغ ${form.discount_value}`,
        form.credit_allowed && 'يُسمح بأن يكون الرصيد سالباً',
        form.logo_name && `الشعار: ${form.logo_name}`,
      ].filter(Boolean);
      const created = await api.createCompany({
        code: autoCode,
        name_ar: form.name_ar.trim(),
        name_en: form.name_en.trim() || undefined,
        vat_number: form.vat_number.trim() || undefined,
        cr_number: form.cr_number.trim() || undefined,
        phone: form.phone.trim() || undefined,
        email: form.email.trim() || undefined,
        contact_person: form.contact_person.trim() || undefined,
        address: addressParts.length ? addressParts.join(' - ') : undefined,
        credit_limit: Number(form.credit_limit || 0) || undefined,
        status: 'active',
        notes: notesParts.length ? notesParts.join(' | ') : undefined,
      });
      const company = created?.row ?? created?.company ?? created;
      if (!company?.id) return toast('تعذّر إنشاء الشركة', 'err');
      toast('تم إنشاء الشركة بنجاح ✓', 'ok');
      onSaved(company as CompanyRow);
    } catch (e: any) {
      toast(e?.message ?? 'فشل إنشاء الشركة', 'err');
    } finally {
      setSaving(false);
    }
  };

  const inputCls = 'w-full rounded-xl border border-[color:var(--border)] bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-teal-500/30';
  const labelCls = 'mb-1 block text-xs font-bold';

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-base font-bold">شركة متعاقدة جديدة</div>
          <div className="text-[11px] muted">قم بتعبئة البيانات لإنشاء سجل شركة متعاقدة جديد</div>
        </div>
        <Button size="sm" variant="outline" onClick={onCancel}><X className="h-3.5 w-3.5" /> إلغاء</Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label className={labelCls}>اسم الشركة المتعاقدة *</label>
          <input className={inputCls} value={form.name_ar} onChange={set('name_ar')} placeholder="أدخل اسم الشركة المتعاقدة" />
        </div>
        <div>
          <label className={labelCls}>الاسم بالإنجليزية</label>
          <input className={inputCls} value={form.name_en} onChange={set('name_en')} placeholder="Company name (English)" dir="ltr" />
        </div>
        <div>
          <label className={labelCls}>النوع</label>
          <input className={inputCls} value={form.type} onChange={set('type')} placeholder="مثال: تعاقب سنوي" />
        </div>
        <div>
          <label className={labelCls}>رقم التسجيل الضريبي (15 رقماً)</label>
          <input className={inputCls} value={form.vat_number} onChange={set('vat_number')} placeholder="300012345600003" dir="ltr" maxLength={15} />
        </div>
        <div>
          <label className={labelCls}>رقم السجل التجاري</label>
          <input className={inputCls} value={form.cr_number} onChange={set('cr_number')} placeholder="رقم السجل التجاري" dir="ltr" />
        </div>
        <div>
          <label className={labelCls}>طريقة الخصم</label>
          <select className={inputCls} value={form.discount_mode} onChange={set('discount_mode')}>
            <option value="none">بدون خصم</option>
            <option value="percent">نسبة مئوية %</option>
            <option value="amount">مبلغ ثابت</option>
          </select>
        </div>
        <div>
          <label className={labelCls}>قيمة الخصم</label>
          <input className={inputCls} value={form.discount_value} onChange={set('discount_value')} type="number" min={0} placeholder="0" dir="ltr" />
        </div>
        <div>
          <label className={labelCls}>الدولة</label>
          <select className={inputCls} value={form.country} onChange={set('country')}>
            <option value="SA">المملكة العربية السعودية</option>
            <option value="AE">الإمارات</option>
            <option value="KW">الكويت</option>
            <option value="QA">قطر</option>
            <option value="BH">البحرين</option>
            <option value="OM">عُمان</option>
            <option value="EG">مصر</option>
            <option value="JO">الأردن</option>
          </select>
        </div>
        <div>
          <label className={labelCls}>المدينة</label>
          <input className={inputCls} value={form.city} onChange={set('city')} placeholder="اختر المدينة" />
        </div>
        <div>
          <label className={labelCls}>الحي</label>
          <input className={inputCls} value={form.district} onChange={set('district')} placeholder="اختر الحي" />
        </div>
        <div>
          <label className={labelCls}>الشارع</label>
          <input className={inputCls} value={form.street} onChange={set('street')} placeholder="اختر الشارع" />
        </div>
        <div>
          <label className={labelCls}>رقم المبنى</label>
          <input className={inputCls} value={form.building_no} onChange={set('building_no')} placeholder="رقم المبنى" />
        </div>
        <div>
          <label className={labelCls}>الرقم الفرعي (الطابق/الشقة)</label>
          <input className={inputCls} value={form.floor_no} onChange={set('floor_no')} placeholder="الرقم الفرعي" />
        </div>
        <div>
          <label className={labelCls}>الرمز البريدي</label>
          <input className={inputCls} value={form.postal_code} onChange={set('postal_code')} placeholder="الرمز البريدي" dir="ltr" />
        </div>
        <div>
          <label className={labelCls}>الشخصية المتصلة</label>
          <input className={inputCls} value={form.contact_person} onChange={set('contact_person')} placeholder="اسم جهة الاتصال" />
        </div>
        <div>
          <label className={labelCls}>الهاتف</label>
          <input className={inputCls} value={form.phone} onChange={set('phone')} placeholder="05xxxxxxxx" dir="ltr" />
        </div>
        <div>
          <label className={labelCls}>البريد الإلكتروني</label>
          <input className={inputCls} value={form.email} onChange={set('email')} type="email" placeholder="name@company.com" dir="ltr" />
        </div>
        <div className="sm:col-span-2 flex items-center justify-between rounded-xl border border-[color:var(--border)] px-3 py-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs font-bold">
            <input type="checkbox" checked={form.credit_allowed} onChange={(e) => setForm({ ...form, credit_allowed: e.target.checked })} className="h-4 w-4 accent-teal-600" />
            الساماح بأن يكون الرصيد سالباً (آجل)
          </label>
          <div className="flex items-center gap-2">
            <span className="text-[11px] muted">حد الائتمان</span>
            <input className="w-24 rounded-lg border border-[color:var(--border)] bg-transparent px-2 py-1 text-sm outline-none" type="number" min={0} value={form.credit_limit} onChange={set('credit_limit')} dir="ltr" />
          </div>
        </div>
        <div className="sm:col-span-2">
          <label className={labelCls}>الشعار</label>
          <label className="flex cursor-pointer items-center gap-3 rounded-xl border border-dashed border-[color:var(--border)] px-4 py-3 text-xs muted hover:border-teal-500/50">
            <Plus className="h-4 w-4" />
            {form.logo_name ? `تم اختيار: ${form.logo_name}` : 'رفع الشعار (اختياري — الحد الأدنى 400×400، الأقصى 300 كجم)'}
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => setForm({ ...form, logo_name: e.target.files?.[0]?.name ?? '' })}
            />
          </label>
        </div>
      </div>

      <div className="flex justify-end gap-2 border-t border-[color:var(--border)] pt-3">
        <Button variant="outline" onClick={onCancel}>إلغاء</Button>
        <Button onClick={() => void save()} disabled={saving}>
          {saving ? 'جارٍ الحفظ...' : 'حفظ الشركة'}
        </Button>
      </div>
    </div>
  );
}

// ───────── نافذة اختيار شركة متعاقدة ─────────
export function CompanyPicker({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (c: CompanyRow) => void;
}) {
  const [mode, setMode] = useState<'list' | 'create'>('list');
  const [search, setSearch] = useState('');
  const [searchBy, setSearchBy] = useState<'name' | 'phone' | 'email' | 'vat'>('name');
  const [rows, setRows] = useState<CompanyRow[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.companies({ search: search.trim() || undefined });
      setRows((res?.rows ?? res?.data ?? []) as CompanyRow[]);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [search]);

  useEffect(() => {
    if (open) {
      setMode('list');
      void load();
    }
  }, [open, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => {
      if (searchBy === 'name') return (r.name_ar ?? '').toLowerCase().includes(q) || (r.name_en ?? '').toLowerCase().includes(q);
      if (searchBy === 'phone') return (r.phone ?? '').includes(q);
      if (searchBy === 'email') return (r.email ?? '').toLowerCase().includes(q);
      return (r.vat_number ?? '').includes(q);
    });
  }, [rows, search, searchBy]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 pt-10" onClick={onClose}>
      <div
        className="card w-full max-w-3xl bg-[color:var(--card)] p-5"
        onClick={(e) => e.stopPropagation()}
      >
        {mode === 'create' ? (
          <CreateCompanyForm
            onCancel={() => setMode('list')}
            onSaved={(c) => { void load(); onPick(c); onClose(); }}
          />
        ) : (
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-base font-bold">اختر شركة متعاقدة</div>
                <div className="text-[11px] muted">حدد شركة من الجدول أدناه</div>
              </div>
              <button onClick={onClose} className="rounded-lg p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800" title="إغلاق">
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* البحث */}
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-48 flex-1">
                <label className="mb-1 block text-xs font-bold">
                  بحث بواسطة {searchBy === 'name' ? '(الاسم)' : searchBy === 'phone' ? '(الهاتف)' : searchBy === 'email' ? '(البريد الإلكتروني)' : '(رقم التسجيل الضريبي)'}
                </label>
                <div className="relative">
                  <Search className="absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 muted" />
                  <input
                    className="w-full rounded-xl border border-[color:var(--border)] bg-transparent py-2 pe-9 ps-3 text-sm outline-none focus:ring-2 focus:ring-teal-500/30"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={searchBy === 'name' ? 'الإسم' : searchBy === 'phone' ? 'الهاتف' : searchBy === 'email' ? 'البريد الإلكتروني' : 'رقم التسجيل الضريبي'}
                    dir={searchBy === 'vat' || searchBy === 'phone' ? 'ltr' : 'rtl'}
                  />
                </div>
              </div>
              <div className="flex overflow-hidden rounded-xl border border-[color:var(--border)] text-xs">
                {([['name', 'الإسم'], ['phone', 'الهاتف'], ['email', 'البريد'], ['vat', 'الرقم الضريبي']] as const).map(([k, l]) => (
                  <button
                    key={k}
                    onClick={() => setSearchBy(k)}
                    className={`px-3 py-2 font-medium cursor-pointer ${searchBy === k ? 'bg-sky-500 text-white' : 'muted hover:bg-slate-50 dark:hover:bg-slate-800'}`}
                  >
                    {l}
                  </button>
                ))}
              </div>
              <Button size="sm" onClick={() => void load()}>
                <Search className="h-3.5 w-3.5" /> بحث
              </Button>
              <Button size="sm" className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => setMode('create')}>
                <Plus className="h-3.5 w-3.5" /> شركة جديدة
              </Button>
            </div>

            {/* الجدول */}
            <div className="overflow-x-auto rounded-xl border border-[color:var(--border)]">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] bg-[color:var(--bg)] text-xs text-slate-500">
                    <th className="px-3 py-2.5 text-right font-medium">الإسم</th>
                    <th className="px-3 py-2.5 text-right font-medium">الهاتف</th>
                    <th className="px-3 py-2.5 text-right font-medium">البريد الإلكتروني</th>
                    <th className="px-3 py-2.5 text-right font-medium">رقم التسجيل الضريبي</th>
                    <th className="px-3 py-2.5 text-right font-medium">الحالة</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={5} className="px-3 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && filtered.length === 0 && (
                    <tr>
                      <td colSpan={5} className="px-3 py-8 text-center text-sm">
                        لا توجد سجلات للعرض{' '}
                        <button onClick={() => setMode('create')} className="font-bold text-sky-600 underline cursor-pointer">
                          + شركة جديدة
                        </button>
                      </td>
                    </tr>
                  )}
                  {!loading && filtered.map((c) => (
                    <tr
                      key={c.id}
                      onClick={() => { onPick(c); onClose(); }}
                      className="cursor-pointer border-b border-[color:var(--border)] last:border-0 hover:bg-teal-50 dark:hover:bg-teal-900/10"
                    >
                      <td className="px-3 py-2.5 text-xs font-semibold">
                        <span className="inline-flex items-center gap-1.5"><Building2 className="h-3.5 w-3.5 text-teal-600" /> {c.name_ar}</span>
                      </td>
                      <td className="px-3 py-2.5 text-xs" dir="ltr">{c.phone ?? '—'}</td>
                      <td className="px-3 py-2.5 text-xs" dir="ltr">{c.email ?? '—'}</td>
                      <td className="px-3 py-2.5 text-xs" dir="ltr">{c.vat_number ?? '—'}</td>
                      <td className="px-3 py-2.5 text-xs">{c.status === 'active' ? 'نشطة' : c.status === 'blocked' ? 'محظورة' : 'غير نشطة'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end">
              <Button variant="outline" onClick={onClose}>إلغاء</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}