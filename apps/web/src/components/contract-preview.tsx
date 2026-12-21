'use client';

import { useMemo } from 'react';
import { X, Printer } from 'lucide-react';

/**
 * معاينة وطباعة عقد الحجز — بتصميم مستوحى من عقد «ملاذ فاخر»:
 *  - رأس الفرع (الاسم بالعربية/الإنجليزية، العنوان، السجل التجاري، الرقم الضريبي، الجوال)
 *  - بيانات الحجز (التواريخ، المدة، الوحدة، القيم المالية، آلية الدفع)
 *  - بيانات النزيل والمرافقين
 *  - سياسات العقد **الخاصة بفرع الحجز** (تُدار من الإعدادات ← الفروع)
 *  - تذييل بالتوقيع والتاريخ وطباعة الصفحة عبر window.print مع أنماط @media print.
 */

export type ContractPolicies = Array<{ title: string; items: string[] }>;

export type BranchContractInfo = {
  id: string;
  code: string;
  name_ar: string;
  name_en?: string | null;
  city?: string | null;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  vat_number?: string | null;
  cr_number?: string | null;
  check_in_time?: string;
  check_out_time?: string;
  contract?: { policies?: ContractPolicies } | null;
};

const fmtNum = (n: unknown) =>
  new Intl.NumberFormat('ar-SA', { maximumFractionDigits: 2 }).format(Number(n ?? 0));

const PRINT_CSS = `
  @media print {
    body * { visibility: hidden; }
    .contract-print-area, .contract-print-area * { visibility: visible; }
    .contract-print-area { position: absolute; inset: 0; width: 100%; padding: 24px; }
    @page { size: A4; margin: 12mm; }
  }
`;

const fmtDate = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('ar-SA-u-nu-latn', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia/Riyadh' }).format(d);
};

const fmtTime = (v?: string | null) => {
  if (!v) return '—';
  const s = String(v).slice(0, 5);
  if (!/^\d{2}:\d{2}$/.test(s)) return '—';
  const [h, m] = s.split(':').map(Number);
  const hh = ((h + 11) % 12) + 1;
  const ampm = h < 12 ? 'AM' : 'PM';
  return `${String(hh).padStart(2, '0')}:${String(m ?? 0).padStart(2, '0')} ${ampm}`;
};

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-slate-200 py-1.5 text-xs last:border-0">
      <span className="text-slate-500">{label}</span>
      <span className="font-semibold text-slate-800">{value}</span>
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-1.5 mt-4 border-b-2 border-teal-700 pb-1 text-sm font-bold text-teal-800 first:mt-0">{children}</h3>;
}

export function ContractPreview({
  reservation,
  branch,
  onClose,
}: {
  reservation: any;
  branch: BranchContractInfo | null;
  onClose: () => void;
}) {
  const r = reservation ?? {};
  const policies: ContractPolicies = useMemo(() => {
    const p = branch?.contract?.policies;
    return Array.isArray(p) ? p : [];
  }, [branch]);
  const units: any[] = r.units ?? [];
  const guests: any[] = r.guests ?? [];
  const companions = guests.filter((g) => !g.is_primary);
  const primary = guests.find((g) => g.is_primary) ?? null;
  const fs = r.financialSummary ?? {};
  const activeUnit = units.find((u) => ['reserved', 'checked_in'].includes(u.status)) ?? units[0] ?? null;

  const print = () => window.print();

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 print:static print:overflow-visible print:bg-white print:p-0" onClick={onClose}>
      <div
        className="my-4 w-full max-w-3xl rounded-2xl bg-white text-slate-800 shadow-2xl print:my-0 print:max-w-none print:rounded-none print:shadow-none"
        dir="rtl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* شريط الأدوات — يختفي عند الطباعة */}
        <div className="flex items-center justify-between rounded-t-2xl border-b border-slate-200 bg-slate-50 px-5 py-3 print:hidden">
          <div className="text-sm font-bold">معاينة العقد — #{r.reservation_number}</div>
          <div className="flex items-center gap-2">
            <button onClick={print} className="flex items-center gap-1.5 rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800">
              <Printer className="h-3.5 w-3.5" /> طباعة / حفظ PDF
            </button>
            <button onClick={onClose} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200" aria-label="إغلاق">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="contract-print-area p-6 sm:p-8">
          {/* رأس المنشأة */}
          <div className="flex items-start justify-between gap-4 border-b-4 border-teal-700 pb-4">
            <div>
              <div className="text-lg font-extrabold text-teal-800">{branch?.name_ar ?? r.branch_name ?? 'المنشأة'}</div>
              {branch?.name_en && <div className="text-xs font-medium text-slate-500" dir="ltr">{branch.name_en}</div>}
              <div className="mt-1 space-y-0.5 text-[11px] text-slate-500">
                {branch?.address && <div>{branch.address}{branch.city ? ` — ${branch.city}` : ''}</div>}
                {branch?.cr_number && <div>س.ت: <span dir="ltr">{branch.cr_number}</span></div>}
                {branch?.vat_number && <div>الرقم الضريبي: <span dir="ltr">{branch.vat_number}</span></div>}
                {branch?.phone && <div>الجوال: <span dir="ltr">{branch.phone}</span></div>}
              </div>
            </div>
            <div className="text-left">
              <div className="text-base font-bold text-teal-800">عقد حجز</div>
              <div className="mt-1 font-mono text-sm font-bold text-slate-700" dir="ltr">#{r.reservation_number}</div>
              <div className="mt-1 text-[11px] text-slate-500">{fmtDate(new Date().toISOString())}</div>
            </div>
          </div>

          {/* بيانات الحجز */}
          <SectionTitle>تفاصيل الحجز</SectionTitle>
          <div className="grid gap-x-8 sm:grid-cols-2">
            <div>
              <Row label="تاريخ الدخول" value={fmtDate(r.check_in)} />
              <Row label="تسجيل الدخول" value={fmtTime(r.checked_in_at ? new Date(r.checked_in_at).toISOString().slice(11, 16) : branch?.check_in_time)} />
              <Row label="تاريخ الخروج" value={fmtDate(r.check_out)} />
              <Row label="تسجيل الخروج" value={fmtTime(r.checked_out_at ? new Date(r.checked_out_at).toISOString().slice(11, 16) : branch?.check_out_time)} />
              <Row label="مدة الحجز" value={`${fmtNum(r.nights)} ليلة`} />
              <Row label="نوع الحجز" value={r.booking_type === 'company' ? 'شركة' : r.booking_type === 'group' ? 'مجموعة' : 'فردي'} />
            </div>
            <div>
              <Row label="الوحدة" value={activeUnit ? `${activeUnit.unit_code}${activeUnit.unit_type_name ? ` — ${activeUnit.unit_type_name}` : ''}` : '—'} />
              <Row label="الوحدات" value={units.length ? units.map((u) => u.unit_code).join('، ') : '—'} />
              <Row label="القيم اليومية" value={`${fmtNum(activeUnit?.rate ?? r.room_total)} ر.س`} />
              <Row label="صافي الإيجار" value={`${fmtNum(fs.rent ?? r.room_total)} ر.س`} />
              <Row label="الضريبة (15%)" value={`${fmtNum(fs.tax ?? r.tax_amount)} ر.س`} />
              <Row label="الإجمالي" value={<span className="text-teal-800">{fmtNum(fs.total ?? r.total_amount)} ر.س</span>} />
            </div>
          </div>
          <div className="mt-2 grid gap-x-8 sm:grid-cols-2">
            <Row label="المدفوع" value={`${fmtNum(fs.paid ?? r.paid_amount)} ر.س`} />
            <Row label="المتبقي" value={`${fmtNum(fs.balance ?? r.balance)} ر.س`} />
          </div>

          {/* بيانات النزيل */}
          <SectionTitle>بيانات النزيل</SectionTitle>
          <div className="grid gap-x-8 sm:grid-cols-2">
            <div>
              <Row label="الاسم" value={r.guest_name ?? primary?.full_name_ar ?? '—'} />
              <Row label="نوع الهوية" value={r.guest_type ? ({ citizen: 'هوية وطنية', resident: 'إقامة', gcc_citizen: 'هوية خليجية', visitor: 'جواز سفر' } as Record<string, string>)[r.guest_type] ?? r.guest_type : '—'} />
              <Row label="رقم الهوية" value={r.guest_id_last4 ? `******${r.guest_id_last4}` : '—'} />
            </div>
            <div>
              <Row label="الجوال" value={r.guest_phone ?? primary?.phone ?? '—'} />
              <Row label="الجنسية" value={r.nationality ?? primary?.nationality ?? '—'} />
              <Row label="البريد الإلكتروني" value={r.guest_email ?? primary?.email ?? '—'} />
            </div>
          </div>
          <div className="mt-2">
            <Row label="المرافقون" value={companions.length ? companions.map((g) => g.full_name_ar).join('، ') : 'لا يوجد'} />
          </div>

          {/* سياسات العقد — خاصة بفرع الحجز */}
          <SectionTitle>سياسات العقد — {branch?.name_ar ?? r.branch_name ?? ''}</SectionTitle>
          {policies.length === 0 ? (
            <p className="text-xs text-slate-500">لا توجد سياسات محددة لهذا الفرع بعد — أضفها من الإعدادات ← الفروع.</p>
          ) : (
            policies.map((sec, i) => (
              <div key={i} className="mb-3">
                <div className="mb-1 text-xs font-bold text-slate-700">{i + 1}. {sec.title}</div>
                <ul className="list-disc space-y-1 pr-5 text-[11px] leading-relaxed text-slate-600">
                  {(sec.items ?? []).map((it, j) => <li key={j}>{it}</li>)}
                </ul>
              </div>
            ))
          )}

          {/* التوقيعات */}
          <div className="mt-8 grid grid-cols-2 gap-8 border-t border-slate-300 pt-6 text-center text-xs">
            <div>
              <div className="mb-8 font-semibold text-slate-600">توقيع النزيل</div>
              <div className="border-t border-dashed border-slate-400 pt-1 text-slate-400">{r.guest_name ?? ''}</div>
            </div>
            <div>
              <div className="mb-8 font-semibold text-slate-600">ختم وتوقيع المنشأة</div>
              <div className="border-t border-dashed border-slate-400 pt-1 text-slate-400">{branch?.name_ar ?? ''}</div>
            </div>
          </div>
          <div className="mt-4 text-center text-[10px] text-slate-400">
            صدر هذا العقد إلكترونياً عبر نظام «ملاذ فاخر» — رقم الحجز <span dir="ltr">{r.reservation_number}</span> • {fmtDate(new Date().toISOString())}
          </div>
        </div>
      </div>

      {/* أنماط الطباعة */}
      <style dangerouslySetInnerHTML={{ __html: PRINT_CSS }} />
    </div>
  );
}