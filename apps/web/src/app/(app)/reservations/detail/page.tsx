'use client';

import { useCallback, useEffect, useMemo, useState, Suspense } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  ArrowRight, ArrowLeftRight, BadgeCheck, Banknote, BedDouble, Building2, CircleDollarSign, FileText, Lock, LogIn, LogOut,
  Pencil, Plus, Receipt, RotateCcw, Trash2, Users, X, XCircle, FileSignature,
} from 'lucide-react';
import { api, hasPermission } from '@/lib/api';
import { useAuth } from '@/app/providers';
import { Badge, StatusBadge, statusLabel } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';
import { ContractPreview, type BranchContractInfo } from '@/components/contract-preview';

const inputCls =
  'h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500 disabled:cursor-not-allowed disabled:opacity-60';
const labelCls = 'mb-1 block text-xs font-medium muted';

function Modal({ title, onClose, children, wide = false }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className={`card max-h-[92vh] w-full ${wide ? 'max-w-4xl' : 'max-w-lg'} overflow-y-auto p-5`} onClick={(e) => e.stopPropagation()}>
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

/** تاريخ يوم الرياض بصيغة YYYY-MM-DD */
function riyadhDate(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** يحافظ على وقت اليوم الأصلي ويستبدل التاريخ فقط */
function withDate(origIso: string, dateStr: string): string {
  if (!dateStr) return origIso;
  const orig = new Date(origIso);
  const parts = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12, 0, 0));
  if (!Number.isNaN(orig.getTime())) d.setUTCHours(orig.getUTCHours(), orig.getUTCMinutes(), 0, 0);
  return d.toISOString();
}

function diffDays(a: string, b: string): number {
  if (!a || !b) return 0;
  const t1 = new Date(`${a}T00:00:00`).getTime();
  const t2 = new Date(`${b}T00:00:00`).getTime();
  return Math.round((t2 - t1) / 86400000);
}

function addDaysStr(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

type ContractForm = {
  booking_type: string;
  status: string;
  source_id: string;
  purpose_id: string;
  rental_mode: string;
  check_in: string;
  check_out: string;
  nights: string;
  rate_inclusive: string;
  auto_extend: boolean;
  end_date: string;
  adults: string;
  children: string;
  notes: string;
  penalty_total: string;
  discount_type: string;
  discount_value: string;
  company_id: string;
};

/** نسبة الضريبة المستنتجة من الحجز: الضريبة ÷ (الإيجار + الإضافات + الغرامات − الخصم) */
function inferVatRate(r: any): number {
  const base = Number(r.subtotal ?? 0);
  const tax = Number(r.tax_amount ?? 0);
  if (base > 0 && tax >= 0) return tax / base;
  return 0.15;
}

function initForm(r: any): ContractForm {
  const activeRate = (r.units ?? []).find((u: any) => ['reserved', 'checked_in'].includes(u.status))?.rate ?? r.room_total;
  const nightsNum = Math.max(1, Number(r.nights ?? 1));
  const vatMultiplier = 1 + inferVatRate(r);
  const rateNet = Number(activeRate ?? 0);
  return {
    booking_type: r.booking_type ?? 'individual',
    status: r.status ?? 'confirmed',
    source_id: r.source_id ?? '',
    purpose_id: r.purpose_id ?? '',
    rental_mode: r.rental_mode ?? 'daily',
    check_in: riyadhDate(r.check_in),
    check_out: riyadhDate(r.check_out),
    nights: String(nightsNum),
    rate_inclusive: rateNet > 0 ? String(Math.round(rateNet * vatMultiplier * 100) / 100) : '',
    auto_extend: Boolean(r.auto_extend),
    end_date: r.end_date ? String(r.end_date).slice(0, 10) : '',
    adults: String(r.adults ?? 1),
    children: String(r.children ?? 0),
    notes: r.notes ?? '',
    penalty_total: String(Number(r.penalty_total ?? 0)),
    discount_type: r.discount_type ?? '',
    discount_value: r.discount_value != null ? String(r.discount_value) : '',
    company_id: r.company_id ?? '',
  };
}

function initUnitDates(r: any): Record<string, { check_in: string; check_out: string }> {
  const m: Record<string, { check_in: string; check_out: string }> = {};
  for (const u of r.units ?? []) {
    m[u.id] = { check_in: riyadhDate(u.check_in), check_out: riyadhDate(u.check_out) };
  }
  return m;
}

const DEPOSIT_STATUS_LABEL: Record<string, string> = {
  held: 'محتجز',
  partially_applied: 'مطبّق جزئياً',
  applied: 'مطبّق',
  refunded: 'مسترد',
  forfeited: 'مصادر',
};

const GUEST_TYPE_LABEL: Record<string, string> = {
  citizen: 'هوية وطنية',
  resident: 'إقامة',
  gcc_citizen: 'هوية خليجية',
  visitor: 'جواز سفر',
  national_id: 'هوية وطنية',
  saudi_id: 'هوية وطنية',
  iqama: 'إقامة',
  passport: 'جواز سفر',
  gcc_id: 'هوية خليجية',
};

function ReservationContractInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { user } = useAuth();
  const id = searchParams.get('id') ?? '';
  const [data, setData] = useState<any>(null);
  const [statement, setStatement] = useState<any>(null);
  const [methods, setMethods] = useState<any[]>([]);
  const [lookups, setLookups] = useState<{ sources: any[]; purposes: any[] }>({ sources: [], purposes: [] });
  const [companies, setCompanies] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<'basic' | 'extras'>('basic');
  const [paymentsOpen, setPaymentsOpen] = useState(false);
  const [contractOpen, setContractOpen] = useState(false);
  const [branchContracts, setBranchContracts] = useState<BranchContractInfo[]>([]);
  const [form, setForm] = useState<ContractForm | null>(null);
  const [unitDates, setUnitDates] = useState<Record<string, { check_in: string; check_out: string }>>({});
  // حوارات المالية
  const [editVoucher, setEditVoucher] = useState<any | null>(null);
  const [editForm, setEditForm] = useState({ payer_name: '', purpose: '', reference_no: '', notes: '' });
  const [newVoucher, setNewVoucher] = useState(false);
  const [voucherForm, setVoucherForm] = useState({ payment_method_id: '', payer_name: '', purpose: '', amount: '', reference_no: '', notes: '' });
  const [savingVoucher, setSavingVoucher] = useState(false);
  // حوار سند قبض تأمين (إضافة سند قبض ← سند قبض تأمين)
  const [newDepositVoucher, setNewDepositVoucher] = useState(false);
  const [depositVoucherForm, setDepositVoucherForm] = useState({ payment_method_id: '', payer_name: '', amount: '', reference_no: '', notes: '' });
  const [savingDepositVoucher, setSavingDepositVoucher] = useState(false);

  // ── نقل الوحدة ──
  const [transferFor, setTransferFor] = useState<any | null>(null);
  const [transferBoard, setTransferBoard] = useState<any[]>([]);
  const [transferBranches, setTransferBranches] = useState<any[]>([]);
  const [transferMode, setTransferMode] = useState<'unit' | 'branch'>('unit');
  const [transferToUnitId, setTransferToUnitId] = useState('');
  const [transferToBranchId, setTransferToBranchId] = useState('');
  const [transferReason, setTransferReason] = useState('');

  const openTransfer = useCallback((u: any) => {
    setTransferFor(u);
    setTransferMode('unit');
    setTransferToUnitId('');
    setTransferToBranchId('');
    setTransferReason('');
    const branchId = data?.branch_id;
    api.unitBoard({}).then((b: any) => {
      const units = (b?.units ?? []) as any[];
      const srcUnitId = u.unit_id ?? u.id;
      // الوحدات المتاحة للنقل: نفس الفرع، غير مشغولة/معطلة، ونوع مطابق للوحدة المصدر
      setTransferBoard(units.filter((x: any) =>
        (branchId ? x.branch_id === branchId : true) &&
        (x.unit_id ?? x.id) !== srcUnitId &&
        ['vacant_clean', 'vacant_dirty', 'awaiting_checkin'].includes(x.board_status ?? x.status) &&
        (x.unit_type_id === u.unit_type_id || !u.unit_type_id),
      ));
    }).catch(() => setTransferBoard([]));
    api.branches().then((b: any) => {
      const rows = (b?.data ?? b ?? []) as any[];
      setTransferBranches(rows.filter((x: any) => x.id !== branchId && x.status !== 'archived'));
    }).catch(() => setTransferBranches([]));
  }, [data?.branch_id]);

  const submitTransfer = async () => {
    if (!transferFor) return;
    const reason = transferReason.trim();
    if (!reason) return toast('اكتب سبب النقل (مطلوب)', 'err');
    if (transferMode === 'unit') {
      if (!transferToUnitId) return toast('اختر الوحدة البديلة', 'err');
      await act(() => api.transferUnit(id, { from_unit_id: transferFor.unit_id ?? transferFor.id, to_unit_id: transferToUnitId, notes: reason }), 'تم نقل الوحدة بنجاح ✓');
    } else {
      if (!transferToBranchId) return toast('اختر الفرع الوجهة', 'err');
      await act(() => api.transferBranch(id, { branch_id: transferToBranchId, reason }), 'تم نقل الحجز إلى الفرع الآخر بنجاح ✓');
    }
    setTransferFor(null);
  };

  const canUpdate = hasPermission(user, 'reservations.update');
  const canEditDates = hasPermission(user, 'reservations.dates.update');
  const canUpdateVoucher = hasPermission(user, 'finance.vouchers.update');
  const canRefundVoucher = hasPermission(user, 'finance.vouchers.refund');
  const canCancelVoucher = hasPermission(user, 'finance.vouchers.cancel');
  const canCreateVoucher = hasPermission(user, 'finance.vouchers.create');
  const canDeposit = hasPermission(user, 'finance.deposits.manage');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [r, st, pm, bc] = await Promise.all([
        api.reservation(id),
        api.reservationStatement(id).catch(() => null),
        api.paymentMethods().catch(() => ({ rows: [] })),
        api.branchContracts().catch(() => [] as BranchContractInfo[]),
      ]);
      setData(r);
      setStatement(st);
      setMethods(pm?.rows ?? []);
      setBranchContracts(Array.isArray(bc) ? bc : []);
      setForm(initForm(r));
      setUnitDates(initUnitDates(r));
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل الحجز', 'err');
      router.replace('/reservations');
    } finally {
      setLoading(false);
    }
  }, [id, router]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    Promise.all([
      api.lookups().catch(() => ({ sources: [], purposes: [] })),
      api.companies().catch(() => ({ rows: [] })),
    ]).then(([lk, co]) => {
      setLookups({ sources: lk?.sources ?? [], purposes: lk?.purposes ?? [] });
      setCompanies(co?.rows ?? []);
    }).catch(() => { /* ignore */ });
  }, []);

  const act = async (fn: () => Promise<any>, okMsg: string) => {
    setBusy(true);
    try {
      await fn();
      toast(okMsg, 'ok');
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تنفيذ العملية', 'err');
    } finally {
      setBusy(false);
    }
  };

  // ── إجراءات السندات ──
  const openEdit = (v: any) => {
    setEditVoucher(v);
    setEditForm({ payer_name: v.payer_name ?? '', purpose: v.purpose ?? '', reference_no: v.reference_no ?? '', notes: v.notes ?? '' });
  };

  const saveEdit = async () => {
    if (!editVoucher) return;
    if (!editForm.payer_name.trim()) return toast('اسم المستلم منه مطلوب', 'err');
    setSavingVoucher(true);
    try {
      await api.updateReceiptVoucher(editVoucher.id, {
        payer_name: editForm.payer_name.trim(),
        purpose: editForm.purpose.trim(),
        reference_no: editForm.reference_no.trim(),
        notes: editForm.notes.trim(),
      });
      toast('تم تعديل السند', 'ok');
      setEditVoucher(null);
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تعديل السند', 'err');
    } finally {
      setSavingVoucher(false);
    }
  };

  const refundVoucher = async (v: any) => {
    const remaining = Number(v.amount) - Number(v.refunded_amount ?? 0);
    if (!confirm(`إنشاء سند استرداد بمبلغ ${remaining.toLocaleString('ar-SA')} ر.س من السند ${v.display_number ?? v.voucher_number}؟ سيُخصم من الصندوق والمدفوع على الحجز.`)) return;
    await act(() => api.refundReceiptVoucher(v.id), 'تم إنشاء سند الاسترداد');
  };

  const cancelVoucher = async (v: any) => {
    if (!confirm('إلغاء سند القبض وعكس حركة الصندوق؟')) return;
    await act(() => api.cancelReceiptVoucher(v.id), 'تم إلغاء سند القبض');
  };

  const submitVoucher = async () => {
    if (!voucherForm.payment_method_id) return toast('طريقة الدفع مطلوبة', 'err');
    if (!voucherForm.payer_name.trim()) return toast('المستلم منه مطلوب', 'err');
    if (!(Number(voucherForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    setSavingVoucher(true);
    try {
      await api.createReceiptVoucher({
        reservation_id: id,
        branch_id: data.branch_id,
        payment_method_id: voucherForm.payment_method_id,
        payer_name: voucherForm.payer_name.trim(),
        purpose: voucherForm.purpose.trim() || undefined,
        amount: Number(voucherForm.amount),
        reference_no: voucherForm.reference_no.trim() || undefined,
        notes: voucherForm.notes.trim() || undefined,
      });
      toast('تم إصدار سند القبض', 'ok');
      setNewVoucher(false);
      setVoucherForm({ payment_method_id: methods[0]?.id ?? '', payer_name: '', purpose: '', amount: '', reference_no: '', notes: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند القبض', 'err');
    } finally {
      setSavingVoucher(false);
    }
  };

  /** سند قبض تأمين: يستلم تأميناً على الحجز ويُصدر سند قبض مرتبطاً بالتأمين (نفس نموذج سند القبض + تبويب النوع) */
  const submitDepositVoucher = async () => {
    if (!depositVoucherForm.payment_method_id) return toast('طريقة الدفع مطلوبة', 'err');
    if (!depositVoucherForm.payer_name.trim()) return toast('اسم المستلم منه مطلوب', 'err');
    if (!(Number(depositVoucherForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    const pm = methods.find((m: any) => m.id === depositVoucherForm.payment_method_id);
    const pmKind = pm?.kind === 'card' ? 'card' : pm?.kind === 'bank_transfer' ? 'bank_transfer' : pm?.kind === 'online' ? 'online' : 'cash';
    setSavingDepositVoucher(true);
    try {
      const out = await api.createDeposit({
        reservation_id: id,
        amount: Number(depositVoucherForm.amount),
        payment_method_id: depositVoucherForm.payment_method_id,
        deposit_type: pmKind,
        payer_name: depositVoucherForm.payer_name.trim(),
        reference_no: depositVoucherForm.reference_no.trim() || undefined,
        notes: depositVoucherForm.notes.trim() || undefined,
      });
      toast(`تم إصدار سند قبض تأمين ${out?.receipt_voucher?.display_number ?? ''}`.trim(), 'ok');
      setNewDepositVoucher(false);
      setDepositVoucherForm({ payment_method_id: methods[0]?.id ?? '', payer_name: '', amount: '', reference_no: '', notes: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند قبض تأمين', 'err');
    } finally {
      setSavingDepositVoucher(false);
    }
  };

  const activeUnits = useMemo<any[]>(() => (data?.units ?? []).filter((u: any) => ['reserved', 'checked_in'].includes(u.status)), [data]);

  // ── حفظ تعديلات العقد ──
  const saveContract = async () => {
    if (!data || !form) return;
    const payload: Record<string, any> = {};
    const orNull = (v: string) => (v ? v : null);
    if (canUpdate) {
      if (form.booking_type !== data.booking_type) payload.booking_type = form.booking_type;
      if (['tentative', 'confirmed'].includes(data.status) && ['tentative', 'confirmed'].includes(form.status) && form.status !== data.status) payload.status = form.status;
      if ((form.source_id || null) !== (data.source_id ?? null)) payload.source_id = orNull(form.source_id);
      if ((form.purpose_id || null) !== (data.purpose_id ?? null)) payload.purpose_id = orNull(form.purpose_id);
      if (Number(form.adults) !== Number(data.adults ?? 0)) payload.adults = Number(form.adults);
      if (Number(form.children) !== Number(data.children ?? 0)) payload.children = Number(form.children);
      if ((form.company_id || null) !== (data.company_id ?? null)) payload.company_id = orNull(form.company_id);
      if (form.notes !== (data.notes ?? '')) payload.notes = form.notes;
      if (Number(form.penalty_total || 0) !== Number(data.penalty_total ?? 0)) payload.penalty_total = Number(form.penalty_total || 0);
      const fType = form.discount_type || null;
      const fVal = form.discount_type ? Number(form.discount_value || 0) : null;
      if (fType !== (data.discount_type ?? null) || (fVal ?? 0) !== Number(data.discount_value ?? 0)) {
        payload.discount_type = fType;
        payload.discount_value = fVal;
      }
    }
    let datesEdited = false;
    let rateEdited = false;
    // سعر الليلة (شامل الضريبة) → صافي يُرسل للـ API ضمن سطور الوحدات
    const vatRate = inferVatRate(data);
    const grossRate = Number(form.rate_inclusive);
    const netRate = grossRate > 0 ? Math.round((grossRate / (1 + vatRate)) * 100) / 100 : null;
    const currentNetRate = Number(activeUnits[0]?.rate ?? 0);
    const rateChanged = netRate !== null && Math.abs(netRate - currentNetRate) > 0.005;
    if (canUpdate && rateChanged) {
      rateEdited = true;
      payload.units = activeUnits.map((u: any) => {
        const ud = unitDates[u.id] ?? { check_in: riyadhDate(u.check_in), check_out: riyadhDate(u.check_out) };
        return {
          unit_id: u.unit_id,
          check_in: withDate(u.check_in, ud.check_in),
          check_out: withDate(u.check_out, ud.check_out),
          rate: netRate!,
          adults: Number(u.adults ?? 1),
          children: Number(u.children ?? 0),
          notes: u.notes ?? undefined,
          guest_id: u.guest_id ?? undefined,
        };
      });
    }
    if (canEditDates) {
      if (form.rental_mode !== data.rental_mode) { payload.rental_mode = form.rental_mode; datesEdited = true; }
      const newIn = withDate(data.check_in, form.check_in);
      const newOut = withDate(data.check_out, form.check_out);
      if (new Date(newIn).getTime() !== new Date(data.check_in).getTime()) { payload.check_in = newIn; datesEdited = true; }
      if (new Date(newOut).getTime() !== new Date(data.check_out).getTime()) { payload.check_out = newOut; datesEdited = true; }
      if (Boolean(form.auto_extend) !== Boolean(data.auto_extend)) { payload.auto_extend = Boolean(form.auto_extend); datesEdited = true; }
      const endDate = form.end_date || null;
      if (endDate !== (data.end_date ? String(data.end_date).slice(0, 10) : null)) { payload.end_date = endDate; datesEdited = true; }
      const unitsChanged = activeUnits.some((u: any) => {
        const ud = unitDates[u.id];
        return ud && (ud.check_in !== riyadhDate(u.check_in) || ud.check_out !== riyadhDate(u.check_out));
      });
      if (unitsChanged) {
        datesEdited = true;
        payload.units = activeUnits.map((u: any) => {
          const ud = unitDates[u.id] ?? { check_in: riyadhDate(u.check_in), check_out: riyadhDate(u.check_out) };
          return {
            unit_id: u.unit_id,
            check_in: withDate(u.check_in, ud.check_in),
            check_out: withDate(u.check_out, ud.check_out),
            rate: rateChanged && netRate !== null ? netRate : Number(u.rate),
            adults: Number(u.adults ?? 1),
            children: Number(u.children ?? 0),
            notes: u.notes ?? undefined,
            guest_id: u.guest_id ?? undefined,
          };
        });
      }
    }
    if (Object.keys(payload).length === 0) {
      toast('لا توجد تغييرات للحفظ', 'ok');
      return;
    }
    setSaving(true);
    try {
      await api.updateReservation(id, payload);
      toast(datesEdited ? 'تم حفظ العقد وتحديث التواريخ والأسعار' : rateEdited ? 'تم حفظ تعديلات السعر' : 'تم حفظ تعديلات الحجز', 'ok');
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حفظ تعديلات الحجز', 'err');
    } finally {
      setSaving(false);
    }
  };

  if (loading || !data || !form) {
    return (
      <div className="min-h-[70vh] rounded-3xl bg-slate-900/20 p-4">
        <div className="card mx-auto h-96 max-w-5xl skeleton" />
      </div>
    );
  }

  const r = data;
  const folio = r.folio;
  const payments: any[] = r.payments ?? [];
  const receipts: any[] = statement?.receipts ?? [];
  const deposits: any[] = r.deposits ?? [];
  const isFinal = ['cancelled', 'no_show', 'checked_out'].includes(r.status);
  const companions = (r.guests ?? []).filter((g: any) => !g.is_primary);
  const addonItems = (folio?.items ?? []).filter((it: any) => it.item_type === 'service' && !it.is_voided);
  const timeline: any[] = [
    { title: `إنشاء الحجز — ${r.booking_type === 'company' ? 'شركة' : r.booking_type === 'group' ? 'مجموعة' : 'فردي'}`, at: r.created_at },
    ...(r.checked_in_at ? [{ title: 'تسجيل الدخول', at: r.checked_in_at }] : []),
    ...(r.checked_out_at ? [{ title: 'تسجيل الخروج', at: r.checked_out_at }] : []),
    ...(r.cancelled_at ? [{ title: `إلغاء — ${r.cancellation_reason ?? ''}`, at: r.cancelled_at }] : []),
    ...payments.map((p: any) => ({ title: `دفعة ${Number(p.amount).toLocaleString('ar-SA')} ر.س — ${p.payment_method ?? ''}`, at: p.paid_at })),
  ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

  const summary = [
    { l: 'الإيجار', v: r.room_total },
    { l: 'الخصم', v: -Number(r.discount_amount ?? 0) },
    { l: 'الإضافات', v: r.services_total },
    { l: 'الغرامات', v: r.penalty_total },
    { l: 'المجموع الجزئي', v: r.subtotal },
    { l: 'الضرائب', v: r.tax_amount },
    { l: 'المجموع', v: r.total_amount },
  ];

  const _vatRate = inferVatRate(data);
  const _activeRate = Number(activeUnits[0]?.rate ?? 0);
  const rateChanged = form.rate_inclusive !== '' && Math.abs(Number(form.rate_inclusive) / (1 + _vatRate) - _activeRate) > 0.005;

  const onCheckInDate = (v: string) => {
    setForm((f) => {
      if (!f) return f;
      const nights = Math.max(1, diffDays(v, f.check_out));
      return { ...f, check_in: v, nights: String(nights) };
    });
  };
  const onCheckOutDate = (v: string) => {
    setForm((f) => {
      if (!f) return f;
      const nights = Math.max(1, diffDays(f.check_in, v));
      return { ...f, check_out: v, nights: String(nights) };
    });
  };
  const onNights = (v: string) => {
    setForm((f) => {
      if (!f) return f;
      const n = Math.max(1, Number(v) || 1);
      return { ...f, nights: String(n), check_out: f.check_in ? addDaysStr(f.check_in, n) : f.check_out };
    });
  };

  const voucherCard = (v: any) => {
    const refunded = Number(v.refunded_amount ?? 0);
    const remaining = Math.max(0, Number(v.amount) - refunded);
    return (
      <div key={v.id} className="rounded-xl border border-[color:var(--border)] p-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Banknote className="h-4 w-4 text-teal-600" />
            <span className="font-mono font-semibold" dir="ltr">{v.display_number ?? `#${v.voucher_number}`}</span>
            <StatusBadge status={v.status} />
            {refunded > 0 && <Badge tone="slate">مسترد {Number(refunded).toLocaleString('ar-SA')}</Badge>}
            {v.is_deposit && <Badge tone="amber">سند قبض تأمين</Badge>}
          </div>
          <span className="font-bold">{Number(v.amount).toLocaleString('ar-SA')} ر.س</span>
        </div>
        <div className="mt-1.5 grid gap-x-4 gap-y-0.5 text-[11px] muted sm:grid-cols-2">
          <span>المستلم منه: {v.payer_name ?? '—'}</span>
          <span>طريقة الدفع: {v.payment_method ?? '—'}</span>
          <span>الغرض: {v.purpose ?? '—'}</span>
          <span>{new Date(v.payment_time).toLocaleString('ar-SA', { dateStyle: 'short', timeStyle: 'short' })}</span>
          {v.reference_no && <span>المرجع: {v.reference_no}</span>}
          {v.notes && <span>ملاحظات: {v.notes}</span>}
        </div>
        {v.status === 'issued' && (canUpdateVoucher || canRefundVoucher || canCancelVoucher) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-dashed border-[color:var(--border)] pt-2">
            {canUpdateVoucher && (
              <button onClick={() => openEdit(v)} className="flex items-center gap-1 rounded-lg border border-[color:var(--border)] px-2 py-1 text-[11px] font-medium hover:bg-slate-50 cursor-pointer dark:hover:bg-slate-800">
                <Pencil className="h-3 w-3" /> تعديل
              </button>
            )}
            {!v.is_deposit && canRefundVoucher && remaining > 0 && !v.method_is_credit && (
              <button onClick={() => void refundVoucher(v)} disabled={busy} className="flex items-center gap-1 rounded-lg border border-amber-300 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 cursor-pointer dark:hover:bg-amber-900/20">
                <RotateCcw className="h-3 w-3" /> استرداد
              </button>
            )}
            {!v.is_deposit && canCancelVoucher && (
              <button onClick={() => void cancelVoucher(v)} disabled={busy} className="flex items-center gap-1 rounded-lg border border-rose-300 px-2 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50 cursor-pointer dark:hover:bg-rose-900/20">
                <Trash2 className="h-3 w-3" /> إلغاء
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="min-h-[calc(100vh-8rem)] rounded-3xl bg-slate-900/25 p-3 sm:p-6">
      <div className="mx-auto max-w-5xl overflow-hidden rounded-2xl border border-[color:var(--border)] bg-[color:var(--surface)] shadow-xl">
        {/* رأس النافذة */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--border)] px-5 py-4">
          <div className="flex items-center gap-3">
            <Link href="/reservations" className="flex h-9 w-9 items-center justify-center rounded-xl border border-[color:var(--border)] hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="رجوع">
              <ArrowRight className="h-4 w-4" />
            </Link>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold">عقد الحجز #{r.reservation_number}</h1>
                <StatusBadge status={r.status} />
              </div>
              <p className="mt-0.5 text-xs muted">
                {r.branch_name} • {r.rental_mode === 'daily' ? 'إيجار يومي' : r.rental_mode === 'monthly' ? 'إيجار شهري' : 'إيجار سنوي'} • {r.guest_name ?? '—'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!canEditDates && (
              <span className="flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] muted dark:bg-slate-800">
                <Lock className="h-3.5 w-3.5" /> تعديل التواريخ للمالك أو المدير فقط
              </span>
            )}
            <Button variant="ghost" size="sm" onClick={() => router.back()}>رجوع</Button>
          </div>
        </div>

        {/* خطوات النافذة: البيانات الأساسية / المالية والمدفوعات / الإضافات */}
        <div className="flex flex-wrap items-center gap-2 border-b border-[color:var(--border)] bg-[color:var(--bg)] px-5 py-3">
          <button
            onClick={() => setTab('basic')}
            className={`flex items-center gap-2 rounded-full px-4 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              tab === 'basic' ? 'bg-teal-600 text-white' : 'border border-[color:var(--border)] hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <span className={`flex h-5 w-5 items-center justify-center rounded-full text-[10px] ${tab === 'basic' ? 'bg-white/20' : 'bg-slate-200 dark:bg-slate-700'}`}>1</span>
            البيانات الأساسية
          </button>
          <span className="text-slate-300 dark:text-slate-600">—</span>
          <button
            onClick={() => setPaymentsOpen(true)}
            className="flex items-center gap-2 rounded-full border border-[color:var(--border)] px-4 py-1.5 text-xs font-semibold hover:bg-slate-100 cursor-pointer dark:hover:bg-slate-800"
          >
            <span className="flex h-5 w-5 items-center justify-center rounded-full bg-slate-200 text-[10px] dark:bg-slate-700">2</span>
            <Receipt className="h-3.5 w-3.5" /> المالية والمدفوعات
            <span className="rounded-full bg-teal-100 px-1.5 py-0.5 text-[10px] font-bold text-teal-700 dark:bg-teal-900/40 dark:text-teal-300">{receipts.length}</span>
          </button>
          <span className="text-slate-300 dark:text-slate-600">—</span>
          <button
            onClick={() => setTab('extras')}
            className={`flex items-center gap-2 rounded-full px-4 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              tab === 'extras' ? 'bg-teal-600 text-white' : 'border border-[color:var(--border)] hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <span className={`flex h-5 w-5 items-center justify-center rounded-full text-[10px] ${tab === 'extras' ? 'bg-white/20' : 'bg-slate-200 dark:bg-slate-700'}`}>3</span>
            الإضافات
          </button>
        </div>

        <div className="space-y-5 px-5 py-5">
          {tab === 'basic' && (
            <>
              {isFinal && (
                <div className="rounded-xl bg-slate-100 px-4 py-2.5 text-xs muted dark:bg-slate-800">
                  هذا الحجز {r.status === 'cancelled' ? 'ملغى' : r.status === 'no_show' ? 'عدم حضور' : 'مغادر'} — لا يمكن تعديله.
                </div>
              )}

              {/* بيانات الحجز */}
              <section>
                <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
                  <FileText className="h-4 w-4 text-teal-600" /> بيانات الحجز
                </h2>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label className={labelCls}>نوع الحجز</label>
                    <select
                      value={form.booking_type}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, booking_type: e.target.value })}
                      className={inputCls}
                    >
                      <option value="individual">فردي</option>
                      <option value="group">جماعي</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>حالة الحجز</label>
                    <select
                      value={form.status}
                      disabled={!canUpdate || isFinal || !['tentative', 'confirmed'].includes(r.status)}
                      onChange={(e) => setForm({ ...form, status: e.target.value })}
                      className={inputCls}
                    >
                      <option value="tentative">مؤقت</option>
                      <option value="confirmed">مؤكد</option>
                      {['checked_in', 'checked_out', 'cancelled', 'no_show'].includes(r.status) && (
                        <option value={r.status}>{r.status === 'checked_in' ? 'مسجّل الدخول' : r.status === 'checked_out' ? 'مغادر' : r.status === 'cancelled' ? 'ملغى' : 'عدم حضور'}</option>
                      )}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>غرض الزيارة *</label>
                    <select
                      value={form.purpose_id}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, purpose_id: e.target.value })}
                      className={inputCls}
                    >
                      <option value="">— اختر —</option>
                      {lookups.purposes.filter((p: any) => p.is_active !== false || p.id === r.purpose_id).map((p: any) => (
                        <option key={p.id} value={p.id}>{p.name_ar}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>مصدر الحجز *</label>
                    <select
                      value={form.source_id}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, source_id: e.target.value })}
                      className={inputCls}
                    >
                      <option value="">— اختر —</option>
                      {lookups.sources.filter((s: any) => s.is_active !== false || s.id === r.source_id).map((s: any) => (
                        <option key={s.id} value={s.id}>{s.name_ar}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>نوع الإيجار</label>
                    <select
                      value={form.rental_mode}
                      disabled={!canEditDates || isFinal}
                      onChange={(e) => setForm({ ...form, rental_mode: e.target.value })}
                      title={!canEditDates ? 'تعديل التواريخ متاح للمالك أو المدير فقط' : undefined}
                      className={inputCls}
                    >
                      <option value="daily">يومي</option>
                      <option value="monthly">شهري</option>
                      <option value="yearly">سنوي</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>دخول في</label>
                    <input
                      type="date"
                      value={form.check_in}
                      disabled={!canEditDates || isFinal}
                      title={!canEditDates ? 'تعديل التواريخ متاح للمالك أو المدير فقط' : undefined}
                      onChange={(e) => onCheckInDate(e.target.value)}
                      className={inputCls}
                      dir="ltr"
                    />
                  </div>
                  <div>
                    <label className={labelCls}>خروج في</label>
                    <input
                      type="date"
                      value={form.check_out}
                      disabled={!canEditDates || isFinal}
                      title={!canEditDates ? 'تعديل التواريخ متاح للمالك أو المدير فقط' : undefined}
                      onChange={(e) => onCheckOutDate(e.target.value)}
                      className={inputCls}
                      dir="ltr"
                    />
                  </div>
                  <div>
                    <label className={labelCls}>المدة (ليالي)</label>
                    <input
                      type="number"
                      min={1}
                      value={form.nights}
                      disabled={!canEditDates || isFinal}
                      title={!canEditDates ? 'تعديل المدة متاح للمالك أو المدير فقط' : undefined}
                      onChange={(e) => onNights(e.target.value)}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>سعر الليلة (شامل الضريبة)</label>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={form.rate_inclusive}
                      disabled={!canUpdate || isFinal || (!canEditDates && rateChanged)}
                      onChange={(e) => setForm({ ...form, rate_inclusive: e.target.value })}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>تاريخ الانتهاء</label>
                    <input
                      type="date"
                      value={form.end_date}
                      disabled={!canEditDates || isFinal}
                      title={!canEditDates ? 'تعديل التواريخ متاح للمالك أو المدير فقط' : undefined}
                      onChange={(e) => setForm({ ...form, end_date: e.target.value })}
                      className={inputCls}
                      dir="ltr"
                    />
                  </div>
                  <div className="flex items-end">
                    <label className="flex h-10 w-full cursor-pointer items-center gap-2 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-xs">
                      <input
                        type="checkbox"
                        checked={form.auto_extend}
                        disabled={!canEditDates || isFinal}
                        title={!canEditDates ? 'تعديل التواريخ متاح للمالك أو المدير فقط' : undefined}
                        onChange={(e) => setForm({ ...form, auto_extend: e.target.checked })}
                        className="h-4 w-4 accent-teal-600"
                      />
                      تمديد تلقائي
                    </label>
                  </div>
                  <div>
                    <label className={labelCls}>البالغون</label>
                    <input
                      type="number"
                      min={0}
                      value={form.adults}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, adults: e.target.value })}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>الأطفال</label>
                    <input
                      type="number"
                      min={0}
                      value={form.children}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, children: e.target.value })}
                      className={inputCls}
                    />
                  </div>
                </div>
              </section>

              {/* الوحدات */}
              <section>
                <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
                  <BedDouble className="h-4 w-4 text-teal-600" /> الوحدات ({activeUnits.length})
                </h2>
                <div className="overflow-x-auto rounded-xl border border-[color:var(--border)]">
                  <table className="w-full min-w-[640px] text-xs">
                    <thead>
                      <tr className="border-b border-[color:var(--border)] bg-[color:var(--bg)] text-slate-500">
                        <th className="px-3 py-2 text-right font-medium">رقم الوحدة</th>
                        <th className="px-3 py-2 text-right font-medium">نوع الوحدة</th>
                        <th className="px-3 py-2 text-right font-medium">الطابق</th>
                        <th className="px-3 py-2 text-right font-medium">من</th>
                        <th className="px-3 py-2 text-right font-medium">إلى</th>
                        <th className="px-3 py-2 text-right font-medium">دخول في</th>
                        <th className="px-3 py-2 text-right font-medium">خروج في</th>
                        <th className="px-3 py-2 text-right font-medium">الحالة</th>
                        <th className="px-3 py-2 text-right font-medium">نقل</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(r.units ?? []).map((u: any) => {
                        const editable = canEditDates && !isFinal && ['reserved', 'checked_in'].includes(u.status);
                        const ud = unitDates[u.id] ?? { check_in: riyadhDate(u.check_in), check_out: riyadhDate(u.check_out) };
                        return (
                          <tr key={u.id} className="border-b border-[color:var(--border)] last:border-0">
                            <td className="px-3 py-2.5 font-semibold">{u.unit_code}</td>
                            <td className="px-3 py-2.5">{u.unit_type_name}</td>
                            <td className="px-3 py-2.5">{u.floor_number ?? '—'}</td>
                            <td className="px-3 py-2">
                              {editable ? (
                                <input
                                  type="date"
                                  dir="ltr"
                                  value={ud.check_in}
                                  onChange={(e) => setUnitDates({ ...unitDates, [u.id]: { ...ud, check_in: e.target.value } })}
                                  className="h-8 rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-[11px] outline-none focus:border-teal-500"
                                />
                              ) : (
                                <span dir="ltr">{riyadhDate(u.check_in) || '—'}</span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              {editable ? (
                                <input
                                  type="date"
                                  dir="ltr"
                                  value={ud.check_out}
                                  onChange={(e) => setUnitDates({ ...unitDates, [u.id]: { ...ud, check_out: e.target.value } })}
                                  className="h-8 rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-[11px] outline-none focus:border-teal-500"
                                />
                              ) : (
                                <span dir="ltr">{riyadhDate(u.check_out) || '—'}</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5" dir="ltr">{riyadhDate(u.actual_check_in ?? u.checked_in_at) || '—'}</td>
                            <td className="px-3 py-2.5" dir="ltr">{riyadhDate(u.actual_check_out ?? u.expected_check_out ?? u.checked_out_at) || '—'}</td>
                            <td className="px-3 py-2.5"><StatusBadge status={u.status} /></td>
                            <td className="px-3 py-2.5">
                              {canUpdate && ['reserved', 'checked_in'].includes(u.status) && !isFinal && (
                                <button
                                  type="button"
                                  title="نقل الوحدة (وحدة أخرى أو فرع آخر) مع سبب النقل"
                                  onClick={() => openTransfer(u)}
                                  className="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-teal-600 hover:bg-teal-50 dark:hover:bg-teal-900/20"
                                >
                                  <ArrowLeftRight className="h-4 w-4" />
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {!(r.units ?? []).length && (
                        <tr><td colSpan={9} className="px-3 py-4 text-center muted">لا توجد وحدات</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {!canEditDates && !isFinal && (
                  <p className="mt-2 flex items-center gap-1 text-[11px] muted">
                    <Lock className="h-3 w-3" /> تعديل تواريخ الوحدات متاح للمالك أو المدير فقط.
                  </p>
                )}
              </section>

              {/* بيانات العميل */}
              <section>
                <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
                  <Users className="h-4 w-4 text-teal-600" /> بيانات العميل
                </h2>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <div>
                    <label className={labelCls}>اسم العميل</label>
                    <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm font-medium">
                      {r.guest_name ?? '—'}
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>رقم الجوال</label>
                    <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm" dir="ltr">
                      {r.guest_phone ?? '—'}
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>نوع الهوية</label>
                    <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm">
                      {r.guest_type ? (GUEST_TYPE_LABEL[r.guest_type] ?? r.guest_type) : '—'}
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>رقم الهوية</label>
                    <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm" dir="ltr">
                      {r.guest_id_last4 ? `***${r.guest_id_last4}` : '—'}
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>البريد الإلكتروني</label>
                    <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm" dir="ltr">
                      {r.guest_email ?? '—'}
                    </div>
                  </div>
                  <div>
                    <label className={labelCls}>المرافقون</label>
                    <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm">
                      {companions.length > 0 ? companions.map((c: any) => c.full_name_ar).join('، ') : 'لا يوجد'}
                    </div>
                  </div>
                  <div className="sm:col-span-2 lg:col-span-3">
                    <label className={labelCls}>
                      <span className="inline-flex items-center gap-1"><Building2 className="h-3.5 w-3.5" /> شركة متعاقدة</span>
                    </label>
                    <select
                      value={form.company_id}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, company_id: e.target.value })}
                      className={inputCls}
                    >
                      <option value="">— اختر شركة متعاقدة —</option>
                      {r.company_id && !companies.some((c: any) => c.id === r.company_id) && (
                        <option value={r.company_id}>{r.company_name ?? 'الشركة الحالية'}</option>
                      )}
                      {companies.map((c: any) => (
                        <option key={c.id} value={c.id}>{c.name_ar}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </section>

              {/* الملخص المالي */}
              <section>
                <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
                  <CircleDollarSign className="h-4 w-4 text-teal-600" /> الملخص المالي
                </h2>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                  {summary.map((x) => (
                    <div key={x.l} className="rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 py-2">
                      <div className="text-[11px] muted">{x.l}</div>
                      <div className={`mt-0.5 text-sm font-bold ${x.l === 'المجموع' ? 'text-teal-700 dark:text-teal-300' : ''}`}>
                        {Number(x.v ?? 0).toLocaleString('ar-SA')}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="mt-3 grid gap-3 sm:grid-cols-4">
                  <div>
                    <label className={labelCls}>الغرامات</label>
                    <input
                      type="number"
                      min={0}
                      value={form.penalty_total}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, penalty_total: e.target.value })}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>نوع الخصم</label>
                    <select
                      value={form.discount_type}
                      disabled={!canUpdate || isFinal}
                      onChange={(e) => setForm({ ...form, discount_type: e.target.value, discount_value: e.target.value ? form.discount_value : '' })}
                      className={inputCls}
                    >
                      <option value="">بدون خصم</option>
                      <option value="percent">نسبة %</option>
                      <option value="amount">مبلغ</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>قيمة الخصم</label>
                    <input
                      type="number"
                      min={0}
                      value={form.discount_value}
                      disabled={!canUpdate || isFinal || !form.discount_type}
                      onChange={(e) => setForm({ ...form, discount_value: e.target.value })}
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>المدفوع / المتبقي</label>
                    <div className="flex h-10 flex-wrap items-center gap-2 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-xs">
                      <span className="text-emerald-700 dark:text-emerald-300">{Number(r.paid_amount ?? 0).toLocaleString('ar-SA')}</span>
                      <span className="muted">/</span>
                      <span className={Number(r.balance) > 0 ? 'font-bold text-rose-600' : 'font-bold text-emerald-600'}>
                        {Number(r.balance ?? 0).toLocaleString('ar-SA')}
                      </span>
                    </div>
                  </div>
                </div>
                {folio && (
                  <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 rounded-xl bg-[color:var(--bg)] px-3 py-2 text-[11px]">
                    <span><span className="muted">كشف الحساب: </span><span className="font-mono">#{folio.folio_number}</span></span>
                    <span><span className="muted">رصيد الكشف: </span><span className="font-semibold">{Number(folio.balance).toLocaleString('ar-SA')}</span></span>
                    <button onClick={() => setPaymentsOpen(true)} className="ms-auto flex items-center gap-1 font-semibold text-teal-700 hover:underline cursor-pointer dark:text-teal-300">
                      <Receipt className="h-3.5 w-3.5" /> فتح المالية والمدفوعات
                    </button>
                  </div>
                )}
              </section>
            </>
          )}

          {tab === 'extras' && (
            <>
              <section>
                <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
                  <Plus className="h-4 w-4 text-teal-600" /> الإضافات ({addonItems.length})
                </h2>
                {addonItems.length === 0 ? (
                  <p className="text-xs muted">لا توجد إضافات مسجّلة</p>
                ) : (
                  <div className="space-y-1.5">
                    {addonItems.map((it: any) => (
                      <div key={it.id} className="flex items-center justify-between rounded-lg border border-[color:var(--border)] px-3 py-2 text-xs">
                        <span>{it.description} <span className="muted">× {Number(it.quantity).toLocaleString('ar-SA')}</span></span>
                        <span className="font-semibold">{Number(it.line_total).toLocaleString('ar-SA')} ر.س</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section>
                <h2 className="mb-2 text-sm font-bold">ملاحظات</h2>
                <textarea
                  rows={3}
                  value={form.notes}
                  disabled={!canUpdate || isFinal}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 text-sm outline-none focus:border-teal-500 disabled:opacity-60"
                  placeholder="ملاحظات الحجز..."
                />
              </section>

              {deposits.length > 0 && (
                <section>
                  <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
                    <BadgeCheck className="h-4 w-4 text-teal-600" /> التأمينات ({deposits.length})
                  </h2>
                  <div className="space-y-2">
                    {deposits.map((d: any) => (
                      <div key={d.id} className="flex items-center justify-between rounded-xl border border-[color:var(--border)] px-3 py-2.5 text-xs">
                        <span>{Number(d.amount).toLocaleString('ar-SA')} ر.س</span>
                        <Badge tone={d.status === 'refunded' ? 'slate' : 'amber'}>{d.status}</Badge>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {timeline.length > 0 && (
                <section>
                  <h2 className="mb-2 text-sm font-bold">الخط الزمني</h2>
                  <div className="space-y-0">
                    {timeline.map((t: any, i: number) => (
                      <div key={i} className="relative flex gap-3 pb-4 last:pb-0">
                        <div className="flex flex-col items-center">
                          <span className="h-2 w-2 rounded-full bg-teal-600" />
                          {i < timeline.length - 1 && <span className="w-px flex-1 bg-[color:var(--border)]" />}
                        </div>
                        <div className="-mt-0.5">
                          <div className="text-xs font-medium">{t.title}</div>
                          <div className="text-[11px] muted">
                            {t.at ? new Date(t.at).toLocaleString('ar-SA', { dateStyle: 'short', timeStyle: 'short' }) : ''}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>

        {/* أزرار النافذة */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--border)] bg-[color:var(--bg)] px-5 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => void saveContract()} disabled={saving || busy || isFinal || (!canUpdate && !canEditDates)}>
              {saving ? 'جارٍ الحفظ...' : 'حفظ الحجز'}
            </Button>
            {r.status === 'checked_in' && (
              <Button variant="outline" disabled={busy} onClick={() => { if (confirm('تسجيل خروج النزيل وإخلاء الوحدة؟')) void act(() => api.checkOut(id, {}), 'تم تسجيل الخروج'); }}>
                <LogOut className="h-4 w-4" /> تسجيل خروج
              </Button>
            )}
            {r.status === 'checked_out' && hasPermission(user, 'reservations.revert_checkout') && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  const notes = prompt('سبب استرجاع الحجز بعد المغادرة (اختياري):') ?? undefined;
                  if (confirm('سيتم إرجاع الحجز إلى «مسجّل الدخول» وإعادة إشغال الوحدات وإلغاء مهام التنظيف المعلّقة. هل أنت متأكد؟')) {
                    void act(() => api.revertCheckOut(id, notes ? { notes } : {}), 'تم استرجاع الحجز بعد المغادرة');
                  }
                }}
                className="border-amber-500 text-amber-700 hover:bg-amber-50 dark:text-amber-300 dark:hover:bg-amber-900/30"
              >
                <RotateCcw className="h-4 w-4" /> استرجاع بعد المغادرة
              </Button>
            )}
            {(r.status === 'tentative' || r.status === 'confirmed') && (
              <Button variant="outline" disabled={busy} onClick={() => void act(() => api.checkIn(id, {}), 'تم تسجيل الدخول')}>
                <LogIn className="h-4 w-4" /> تسجيل الدخول
              </Button>
            )}
            {['tentative', 'confirmed', 'checked_in'].includes(r.status) && hasPermission(user, 'reservations.cancel') && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => { if (confirm('هل أنت متأكد من إلغاء الحجز؟')) void act(() => api.cancel(id, { reason: 'إلغاء من واجهة الويب' }), 'تم إلغاء الحجز'); }}
              >
                <XCircle className="h-4 w-4" /> إلغاء الحجز
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={() => setContractOpen(true)} title="معاينة وطباعة عقد الحجز بسياسات فرع الحجز">
              <FileSignature className="h-4 w-4" /> العقد
            </Button>
            <Button variant="outline" onClick={() => setPaymentsOpen(true)}>
              <Receipt className="h-4 w-4" /> المالية والمدفوعات
            </Button>
            <Button variant="ghost" onClick={() => router.push('/reservations')}>رجوع</Button>
          </div>
        </div>
      </div>

      {/* معاينة/طباعة العقد بسياسات فرع الحجز */}
      {contractOpen && (
        <ContractPreview
          reservation={r}
          branch={branchContracts.find((b) => b.id === r.branch_id) ?? null}
          onClose={() => setContractOpen(false)}
        />
      )}

      {/* نافذة المالية والمدفوعات */}
      {paymentsOpen && (
        <Modal title={`المالية والمدفوعات — حجز #${r.reservation_number}`} onClose={() => setPaymentsOpen(false)} wide>
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2 text-xs">
              <div className="rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3">
                <div className="muted">الإجمالي</div>
                <div className="mt-0.5 font-bold">{Number(r.total_amount ?? 0).toLocaleString('ar-SA')} ر.س</div>
              </div>
              <div className="rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3">
                <div className="muted">المدفوع</div>
                <div className="mt-0.5 font-bold text-emerald-700 dark:text-emerald-300">{Number(r.paid_amount ?? 0).toLocaleString('ar-SA')} ر.س</div>
              </div>
              <div className="rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3">
                <div className="muted">المتبقي</div>
                <div className={`mt-0.5 font-bold ${Number(r.balance) > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{Number(r.balance ?? 0).toLocaleString('ar-SA')} ر.س</div>
              </div>
            </div>

            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-bold">
                  <Receipt className="h-4 w-4 text-teal-600" /> سندات القبض
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium muted dark:bg-slate-800">{receipts.length} سند</span>
                </h3>
                {(canCreateVoucher || canDeposit) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {canCreateVoucher && (
                      <button
                        onClick={() => {
                          setVoucherForm({ payment_method_id: methods[0]?.id ?? '', payer_name: r.guest_name ?? '', purpose: '', amount: '', reference_no: '', notes: '' });
                          setNewVoucher(true);
                        }}
                        className="flex items-center gap-1 rounded-lg bg-teal-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-teal-700 cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" /> سند قبض
                      </button>
                    )}
                    {canDeposit && (
                      <button
                        onClick={() => {
                          setDepositVoucherForm({ payment_method_id: methods[0]?.id ?? '', payer_name: r.guest_name ?? '', amount: '', reference_no: '', notes: '' });
                          setNewDepositVoucher(true);
                        }}
                        className="flex items-center gap-1 rounded-lg bg-sky-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-sky-700 cursor-pointer"
                      >
                        <Plus className="h-3.5 w-3.5" /> سند قبض تأمين
                      </button>
                    )}
                  </div>
                )}
              </div>
              {receipts.length === 0 ? (
                <p className="text-xs muted">لا توجد سندات قبض مسجّلة</p>
              ) : (
                <div className="space-y-2">{receipts.map((v: any) => voucherCard(v))}</div>
              )}
            </div>

            {(statement?.refunds ?? []).length > 0 && (
              <div>
                <h3 className="mb-2 text-[11px] font-semibold muted">سندات الاسترداد ({statement.refunds.length})</h3>
                <div className="space-y-1.5">
                  {statement.refunds.map((x: any) => (
                    <div key={x.id} className="flex items-center justify-between rounded-lg bg-amber-50/60 px-3 py-2 text-[11px] dark:bg-amber-900/20">
                      <span className="flex items-center gap-1.5">
                        <RotateCcw className="h-3 w-3 text-amber-600" />
                        استرداد من {x.source_display_number ?? 'سند'}
                        <span className="muted">{new Date(x.paid_at).toLocaleDateString('ar-SA')}</span>
                      </span>
                      <span className="font-semibold text-amber-700 dark:text-amber-300">-{Number(x.amount).toLocaleString('ar-SA')} ر.س</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {payments.length > 0 && (
              <div>
                <h3 className="mb-2 text-[11px] font-semibold muted">حركات الدفع ({payments.length})</h3>
                <div className="space-y-1.5">
                  {payments.map((p: any) => (
                    <div key={p.id} className="flex items-center justify-between rounded-lg border border-[color:var(--border)] px-3 py-1.5 text-[11px]">
                      <span>
                        {p.direction === 'refund' ? 'استرداد' : p.direction === 'deposit_receipt' ? 'تأمين' : 'قبض'} • {p.payment_method ?? '—'}
                        <span className="muted"> {new Date(p.paid_at).toLocaleDateString('ar-SA')}</span>
                      </span>
                      <span className={p.direction === 'refund' ? 'font-semibold text-amber-700' : 'font-semibold'}>
                        {p.direction === 'refund' ? '-' : ''}{Number(p.amount).toLocaleString('ar-SA')} ر.س
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {deposits.length > 0 && (
              <div>
                <h3 className="mb-2 flex items-center gap-2 text-[11px] font-semibold muted">
                  <BadgeCheck className="h-3.5 w-3.5 text-sky-600" /> التأمينات ({deposits.length})
                  {canDeposit && (
                    <button
                      onClick={() => {
                        setDepositVoucherForm({ payment_method_id: methods[0]?.id ?? '', payer_name: r.guest_name ?? '', amount: '', reference_no: '', notes: '' });
                        setNewDepositVoucher(true);
                      }}
                      className="ms-auto flex items-center gap-1 rounded-lg bg-sky-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-sky-700 cursor-pointer"
                    >
                      <Plus className="h-3 w-3" /> سند قبض تأمين
                    </button>
                  )}
                </h3>
                <div className="space-y-1.5">
                  {deposits.map((d: any) => {
                    const dRemaining = Math.max(0, Number(d.amount) - Number(d.applied_amount ?? 0) - Number(d.refunded_amount ?? 0));
                    return (
                      <div key={d.id} className="rounded-lg border border-[color:var(--border)] px-3 py-2 text-[11px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold">{Number(d.amount).toLocaleString('ar-SA')} ر.س</span>
                          <span className="flex items-center gap-1.5">
                            <Badge tone={d.status === 'refunded' || d.status === 'applied' ? 'slate' : 'amber'}>{DEPOSIT_STATUS_LABEL[d.status] ?? d.status}</Badge>
                            {dRemaining > 0 && <Badge tone="slate">متبقٍ {dRemaining.toLocaleString('ar-SA')}</Badge>}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[11px] muted">
                          <span>المطبّق: {Number(d.applied_amount ?? 0).toLocaleString('ar-SA')}</span>
                          <span>المسترد: {Number(d.refunded_amount ?? 0).toLocaleString('ar-SA')}</span>
                          {d.received_at && <span>{new Date(d.received_at).toLocaleString('ar-SA', { dateStyle: 'short', timeStyle: 'short' })}</span>}
                        </div>
                        {canDeposit && dRemaining > 0 && !isFinal && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-dashed border-[color:var(--border)] pt-2">
                            <button
                              disabled={busy}
                              onClick={() => { if (confirm(`تطبيق ${dRemaining.toLocaleString('ar-SA')} ر.س من التأمين على حساب الحجز؟`)) void act(() => api.applyDeposit(d.id, { amount: dRemaining }), 'تم تطبيق التأمين على الحساب'); }}
                              className="rounded-lg border border-[color:var(--border)] px-2 py-1 text-[11px] font-medium hover:bg-slate-50 disabled:opacity-50 cursor-pointer dark:hover:bg-slate-800"
                            >
                              تطبيق على الحساب
                            </button>
                            <button
                              disabled={busy}
                              onClick={() => { if (confirm(`استرداد ${dRemaining.toLocaleString('ar-SA')} ر.س من التأمين؟`)) void act(() => api.refundDeposit(d.id, { amount: dRemaining }), 'تم استرداد التأمين'); }}
                              className="rounded-lg border border-amber-300 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 cursor-pointer dark:hover:bg-amber-900/20"
                            >
                              استرداد التأمين
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* حوار تعديل السند */}
      {editVoucher && (
        <Modal title={`تعديل السند ${editVoucher.display_number ?? '#' + editVoucher.voucher_number}`} onClose={() => setEditVoucher(null)}>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>المستلم منه *</label>
              <input value={editForm.payer_name} onChange={(e) => setEditForm({ ...editForm, payer_name: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>الغرض</label>
              <input value={editForm.purpose} onChange={(e) => setEditForm({ ...editForm, purpose: e.target.value })} className={inputCls} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>رقم المرجع</label>
                <input dir="ltr" value={editForm.reference_no} onChange={(e) => setEditForm({ ...editForm, reference_no: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>ملاحظات</label>
                <input value={editForm.notes} onChange={(e) => setEditForm({ ...editForm, notes: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div className="rounded-xl bg-[color:var(--bg)] p-3 text-[11px] muted">
              {editVoucher.is_deposit
                ? `المبلغ (${Number(editVoucher.amount).toLocaleString('ar-SA')} ر.س) وطريقة الدفع غير قابلين للتعديل. سند التأمين يُسترد أو يُطبّق من قسم «التأمينات» في نافذة المالية.`
                : `المبلغ (${Number(editVoucher.amount).toLocaleString('ar-SA')} ر.س) وطريقة الدفع غير قابلين للتعديل. لتخفيض المدفوع استخدم «استرداد»، ولإبطال السند استخدم «إلغاء».`}
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditVoucher(null)}>إلغاء</Button>
              <Button disabled={savingVoucher} onClick={() => void saveEdit()}>حفظ التعديل</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* حوار سند قبض جديد */}
      {newVoucher && (
        <Modal title="سند قبض جديد" onClose={() => setNewVoucher(false)}>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>المبلغ *</label>
                <input type="number" min={0} value={voucherForm.amount} onChange={(e) => setVoucherForm({ ...voucherForm, amount: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>طريقة الدفع *</label>
                <select value={voucherForm.payment_method_id} onChange={(e) => setVoucherForm({ ...voucherForm, payment_method_id: e.target.value })} className={inputCls}>
                  {methods.map((m: any) => <option key={m.id} value={m.id}>{m.name_ar}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls}>المستلم منه *</label>
              <input value={voucherForm.payer_name} onChange={(e) => setVoucherForm({ ...voucherForm, payer_name: e.target.value })} className={inputCls} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>الغرض</label>
                <input value={voucherForm.purpose} onChange={(e) => setVoucherForm({ ...voucherForm, purpose: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>رقم المرجع</label>
                <input dir="ltr" value={voucherForm.reference_no} onChange={(e) => setVoucherForm({ ...voucherForm, reference_no: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div>
              <label className={labelCls}>تعليق</label>
              <textarea
                rows={2}
                value={voucherForm.notes}
                onChange={(e) => setVoucherForm({ ...voucherForm, notes: e.target.value })}
                className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 text-sm outline-none focus:border-teal-500"
                placeholder="ملاحظات على السند..."
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewVoucher(false)}>إلغاء</Button>
              <Button disabled={savingVoucher} onClick={() => void submitVoucher()}>إصدار السند</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* حوار سند قبض تأمين (إضافة سند قبض ← سند قبض تأمين) */}
      {newDepositVoucher && (
        <Modal title="إضافة سند قبض — سند قبض تأمين" onClose={() => setNewDepositVoucher(false)}>
          <div className="space-y-3">
            <p className="text-xs muted">يمكنك إضافة قيمة استلام الأموال من هنا — سند قبض مرتبط بتأمين الحجز، ويُسترد أو يُطبّق لاحقاً من نافذة التأمينات.</p>
            <div className="grid grid-cols-3 gap-2 rounded-xl bg-[color:var(--bg)] p-3 text-xs">
              <div>
                <div className="muted">رقم الحجز</div>
                <div className="mt-0.5 font-mono font-semibold" dir="ltr">{r.reservation_number}</div>
              </div>
              <div>
                <div className="muted">حالة الحجز</div>
                <div className="mt-0.5 font-semibold">{statusLabel(r.status)}</div>
              </div>
              <div>
                <div className="muted">اسم العميل</div>
                <div className="mt-0.5 font-semibold">{r.guest_name ?? '—'}</div>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-1 rounded-xl border border-[color:var(--border)] p-1 text-xs">
              {canCreateVoucher && (
                <button
                  type="button"
                  onClick={() => { setNewDepositVoucher(false); setNewVoucher(true); }}
                  className="rounded-lg px-3 py-2 font-semibold muted hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  سند قبض
                </button>
              )}
              <button type="button" className={`rounded-lg px-3 py-2 font-semibold text-white cursor-pointer bg-sky-600 ${canCreateVoucher ? '' : 'col-span-2'}`}>
                سند قبض تأمين
              </button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>المستلم من *</label>
                <input value={depositVoucherForm.payer_name} onChange={(e) => setDepositVoucherForm({ ...depositVoucherForm, payer_name: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>الغرض *</label>
                <div className="flex h-10 items-center gap-2 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm">
                  <span className="rounded-md bg-sky-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">تأمين</span>
                  <span>قيمة التأمين على حجز #{r.reservation_number}</span>
                </div>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>طريقة الدفع *</label>
                <select value={depositVoucherForm.payment_method_id} onChange={(e) => setDepositVoucherForm({ ...depositVoucherForm, payment_method_id: e.target.value })} className={inputCls}>
                  <option value="" disabled>اختر طريقة الدفع</option>
                  {methods.filter((m: any) => !m.is_credit).map((m: any) => <option key={m.id} value={m.id}>{m.name_ar}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>المبلغ *</label>
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={depositVoucherForm.amount}
                    onChange={(e) => setDepositVoucherForm({ ...depositVoucherForm, amount: e.target.value })}
                    className={inputCls}
                    placeholder="0.00"
                  />
                  <span className="rounded-lg border border-[color:var(--border)] px-2.5 py-2 text-xs muted">ر.س</span>
                </div>
              </div>
            </div>
            <div>
              <label className={labelCls}>رقم المرجع</label>
              <input dir="ltr" value={depositVoucherForm.reference_no} onChange={(e) => setDepositVoucherForm({ ...depositVoucherForm, reference_no: e.target.value })} className={inputCls} placeholder="اختياري" />
            </div>
            <div>
              <label className={labelCls}>تعليق</label>
              <textarea
                rows={2}
                value={depositVoucherForm.notes}
                onChange={(e) => setDepositVoucherForm({ ...depositVoucherForm, notes: e.target.value })}
                className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 text-sm outline-none focus:border-sky-500"
                placeholder="ملاحظات على السند..."
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewDepositVoucher(false)}>تجاهل</Button>
              <Button disabled={savingDepositVoucher} onClick={() => void submitDepositVoucher()} className="bg-sky-600 hover:bg-sky-700">
                {savingDepositVoucher ? 'جارٍ الإضافة...' : 'إضافة سند'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {transferFor && (
        <Modal title={`نقل الوحدة ${transferFor.unit_code ?? ''}`} onClose={() => setTransferFor(null)}>
          <div className="space-y-4">
            <div className="flex overflow-hidden rounded-xl border border-[color:var(--border)]">
              <button
                type="button"
                onClick={() => setTransferMode('unit')}
                className={`flex-1 py-2 text-xs font-medium cursor-pointer ${transferMode === 'unit' ? 'bg-teal-700 text-white' : 'muted hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                إلى وحدة أخرى (نفس الفرع)
              </button>
              <button
                type="button"
                onClick={() => setTransferMode('branch')}
                className={`flex-1 py-2 text-xs font-medium cursor-pointer ${transferMode === 'branch' ? 'bg-teal-700 text-white' : 'muted hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                إلى فرع آخر
              </button>
            </div>

            {transferMode === 'unit' ? (
              <div>
                <label className={labelCls}>الوحدة البديلة *</label>
                {transferBoard.length ? (
                  <select value={transferToUnitId} onChange={(e) => setTransferToUnitId(e.target.value)} className={inputCls}>
                    <option value="">اختر الوحدة البديلة...</option>
                    {transferBoard.map((x: any) => (
                      <option key={x.id} value={x.id}>
                        {x.code ?? x.unit_code} — {x.unit_type_name ?? ''} {x.building_name ? `(${x.building_name})` : ''} {x.floor_number ? `ط${x.floor_number}` : ''}
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="rounded-xl border border-dashed border-[color:var(--border)] p-3 text-xs muted">
                    جارٍ تحميل الوحدات المتاحة... (تظهر فقط الوحدات المتاحة من نفس نوع الوحدة)
                  </p>
                )}
              </div>
            ) : (
              <div>
                <label className={labelCls}>الفرع الوجهة *</label>
                <select value={transferToBranchId} onChange={(e) => setTransferToBranchId(e.target.value)} className={inputCls}>
                  <option value="">اختر الفرع...</option>
                  {transferBranches.map((x: any) => (
                    <option key={x.id} value={x.id}>{x.name_ar ?? x.name ?? x.code}</option>
                  ))}
                </select>
                <p className="mt-1.5 text-[11px] muted">نقل الفرع متاح للحجوزات غير المسجّل دخولها — تُنقل الوحدات والكشف إلى الفرع الآخر.</p>
              </div>
            )}

            <div>
              <label className={labelCls}>سبب النقل * <span className="text-rose-600">(يُسجَّل في سجل الحجز)</span></label>
              <textarea
                rows={3}
                value={transferReason}
                onChange={(e) => setTransferReason(e.target.value)}
                className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 text-sm outline-none focus:border-teal-500"
                placeholder="مثال: ضجيج من الوحدة / طلب النزيل / عطل مفاجئ..."
              />
            </div>

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setTransferFor(null)}>تجاهل</Button>
              <Button disabled={busy} onClick={() => void submitTransfer()} className="bg-teal-700 hover:bg-teal-800">
                {busy ? <RotateCcw className="h-4 w-4 animate-spin" /> : <ArrowLeftRight className="h-4 w-4" />}
                تأكيد النقل
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default function ReservationContractPage() {
  return (
    <Suspense fallback={<div className="min-h-[70vh] rounded-3xl bg-slate-900/20 p-4"><div className="card mx-auto h-96 max-w-5xl skeleton" /></div>}>
      <ReservationContractInner />
    </Suspense>
  );
}
