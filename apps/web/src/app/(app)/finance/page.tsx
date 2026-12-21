'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Banknote,
  ArrowUpFromLine,
  FileCheck2,
  FileText,
  FolderOpen,
  Plus,
  Printer,
  ReceiptText,
  RefreshCw,
  Send,
  X,
  XCircle,
} from 'lucide-react';
import { api, hasPermission } from '@/lib/api';
import { useAuth } from '@/app/providers';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';
import { QrCode } from '@/components/qr-code';

type TabKey = 'invoices' | 'receipts' | 'payments' | 'others' | 'cash';

const tabs: Array<{ key: TabKey; label: string; icon: typeof ReceiptText }> = [
  { key: 'invoices', label: 'الفواتير', icon: ReceiptText },
  { key: 'receipts', label: 'سندات القبض', icon: Banknote },
  { key: 'payments', label: 'سندات الصرف', icon: ArrowUpFromLine },
  { key: 'others', label: 'أوامر وتسويات', icon: FolderOpen },
  { key: 'cash', label: 'الصناديق والورديات', icon: FileText },
];

const inputCls =
  'h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500';
const labelCls = 'mb-1 block text-xs font-medium muted';

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className={`card max-h-[92vh] w-full overflow-y-auto p-5 ${wide ? 'max-w-4xl' : 'max-w-2xl'}`} onClick={(e) => e.stopPropagation()}>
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

export default function FinancePage() {
  const { user } = useAuth();
  const canUpdateVoucher = hasPermission(user, 'finance.vouchers.update');
  const canRefundVoucher = hasPermission(user, 'finance.vouchers.refund');
  const canCancelVoucher = hasPermission(user, 'finance.vouchers.cancel');
  const canDeposit = hasPermission(user, 'finance.deposits.manage');
  const canCreateVoucherCash = hasPermission(user, 'finance.vouchers.create');
  const canOpenShift = hasPermission(user, 'finance.shifts.open');
  const canCloseShift = hasPermission(user, 'finance.shifts.close');
  const [tab, setTab] = useState<TabKey>('invoices');
  const [invoices, setInvoices] = useState<any[]>([]);
  const [receipts, setReceipts] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [expenses, setExpenses] = useState<any[]>([]);
  const [deposits, setDeposits] = useState<any[]>([]);
  const [boxes, setBoxes] = useState<any[]>([]);
  const [shifts, setShifts] = useState<any[]>([]);
  const [methods, setMethods] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // حوارات
  const [preview, setPreview] = useState<any | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [creditFor, setCreditFor] = useState<any | null>(null);
  const [creditForm, setCreditForm] = useState({ note_type: 'credit', reason: '', amount: '' });
  const [newInvoice, setNewInvoice] = useState(false);
  const [invForm, setInvForm] = useState({
    invoice_type: 'standard',
    lines: [{ description: '', quantity: 1, unit_price: 0, tax_rate: 15 }],
  });
  const [newReceipt, setNewReceipt] = useState(false);
  const [receiptForm, setReceiptForm] = useState({ payer_name: '', purpose: '', amount: '', payment_method_id: '', reference_no: '' });
  // سند قبض تأمين (نوع من سندات القبض مرتبط بتأمين حجز)
  const [newDepositReceipt, setNewDepositReceipt] = useState(false);
  const [depositReceiptForm, setDepositReceiptForm] = useState({ reservation_id: '', payer_name: '', amount: '', payment_method_id: '', reference_no: '', notes: '' });
  const [depositReservations, setDepositReservations] = useState<any[]>([]);
  const [depositResSearch, setDepositResSearch] = useState('');
  const [loadingDepositRes, setLoadingDepositRes] = useState(false);
  const [editingReceipt, setEditingReceipt] = useState<any | null>(null);
  const [editReceiptForm, setEditReceiptForm] = useState({ payer_name: '', purpose: '', reference_no: '', notes: '' });
  const [newPayment, setNewPayment] = useState(false);
  const [paymentForm, setPaymentForm] = useState({ payee_name: '', purpose: '', amount: '', payment_method_id: '' });
  const [newOrder, setNewOrder] = useState(false);
  const [orderForm, setOrderForm] = useState({ order_type: 'bank_deposit', beneficiary_name: '', amount: '', reference_no: '' });
  // ───────── رصيد الصندوق: تصفية الصندوق + سندات التصفية ─────────
  const [boxFilter, setBoxFilter] = useState('');
  const [newSettlement, setNewSettlement] = useState(false);
  const [settlementForm, setSettlementForm] = useState({ cash_box_id: '', direction: 'out', beneficiary_name: '', amount: '', reference_no: '', notes: '' });

  const money = (n: any) => Number(n ?? 0).toLocaleString('ar-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [inv, rec, pay, ord, exp, dep, bx, sh, pm] = await Promise.all([
        api.invoices({ pageSize: '50' }),
        api.receiptVouchers({ pageSize: '50' }),
        api.paymentVouchers({ pageSize: '50' }),
        api.orderVouchers({ pageSize: '50' }),
        api.expenses({ pageSize: '50' }),
        api.deposits({ pageSize: '50' }),
        api.cashBoxes(),
        api.shifts(),
        api.paymentMethods(),
      ]);
      setInvoices(inv.rows ?? []);
      setReceipts(rec.rows ?? []);
      setPayments(pay.rows ?? []);
      setOrders(ord.rows ?? []);
      setExpenses(exp.rows ?? []);
      setDeposits(dep.rows ?? []);
      setBoxes(bx.rows ?? []);
      setShifts(sh.rows ?? []);
      setMethods((pm.rows ?? []).filter((m: any) => m.is_active !== false));
    } catch (e: any) {
      setError(e?.message ?? 'تعذّر تحميل البيانات المالية');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    setReceiptForm((f) => ({ ...f, payment_method_id: f.payment_method_id || methods[0]?.id || '' }));
    setPaymentForm((f) => ({ ...f, payment_method_id: f.payment_method_id || methods[0]?.id || '' }));
  }, [methods]);

  const act = async (id: string, fn: () => Promise<any>, ok: string) => {
    setBusy(id);
    try {
      await fn();
      toast(ok, 'ok');
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تنفيذ العملية', 'err');
    } finally {
      setBusy(null);
    }
  };

  const invoiceLabel = (i: any) => {
    if (i.display_number) return i.display_number;
    if (i.status === 'draft') return 'مسودة';
    return i.invoice_number != null ? `#${i.invoice_number}` : '—';
  };
  const receiptLabel = (r: any) => r.display_number ?? (r.voucher_number != null ? `#${r.voucher_number}` : '—');

  const openPreview = async (id: string) => {
    setPreviewLoading(true);
    setPreviewId(id);
    setPreview(null);
    try {
      const p = await api.previewInvoice(id);
      setPreview(p);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تحميل المعاينة', 'err');
      setPreviewId(null);
    } finally {
      setPreviewLoading(false);
    }
  };

  const printInvoice = async (id: string) => {
    try {
      await api.printInvoice(id);
      toast('تم تسجيل الطباعة', 'ok');
      window.print();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تسجيل الطباعة', 'err');
    }
  };

  const sendInvoice = async (id: string) => {
    setBusy(id);
    try {
      const res = await api.sendInvoice(id, { channel: 'email' });
      toast(`تم جدولة الإرسال إلى ${res.recipient}`, 'ok');
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إرسال الفاتورة', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitCredit = async () => {
    if (!creditFor) return;
    if (creditForm.reason.trim().length < 3) return toast('سبب الإشعار مطلوب', 'err');
    if (!(Number(creditForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    setBusy('credit');
    try {
      await api.createCreditNote(creditFor.id, { note_type: creditForm.note_type, reason: creditForm.reason.trim(), amount: Number(creditForm.amount) });
      toast('تم إصدار الإشعار', 'ok');
      setCreditFor(null);
      setCreditForm({ note_type: 'credit', reason: '', amount: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار الإشعار', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitInvoice = async () => {
    const lines = invForm.lines.filter((l) => l.description.trim());
    if (!lines.length) return toast('أضف بنداً واحداً على الأقل', 'err');
    setBusy('new-invoice');
    try {
      await api.createInvoice({ invoice_type: invForm.invoice_type, lines });
      toast('تم إنشاء مسودة الفاتورة', 'ok');
      setNewInvoice(false);
      setInvForm({ invoice_type: 'standard', lines: [{ description: '', quantity: 1, unit_price: 0, tax_rate: 15 }] });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إنشاء الفاتورة', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitReceipt = async () => {
    if (!receiptForm.payer_name.trim()) return toast('اسم المستلم منه مطلوب', 'err');
    if (!(Number(receiptForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    if (!receiptForm.payment_method_id) return toast('طريقة الدفع مطلوبة', 'err');
    setBusy('new-receipt');
    try {
      await api.createReceiptVoucher({
        payer_name: receiptForm.payer_name.trim(),
        purpose: receiptForm.purpose.trim() || undefined,
        amount: Number(receiptForm.amount),
        payment_method_id: receiptForm.payment_method_id,
        reference_no: receiptForm.reference_no.trim() || undefined,
      });
      toast('تم إصدار سند القبض', 'ok');
      setNewReceipt(false);
      setReceiptForm({ payer_name: '', purpose: '', amount: '', payment_method_id: methods[0]?.id ?? '', reference_no: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند القبض', 'err');
    } finally {
      setBusy(null);
    }
  };

  const searchDepositReservations = useCallback(async (term: string) => {
    setLoadingDepositRes(true);
    try {
      const res = await api.reservations({ search: term.trim() || undefined, pageSize: '20' });
      setDepositReservations((res?.rows ?? []).filter((x: any) => !['cancelled', 'checked_out', 'no_show'].includes(x.status)));
    } catch {
      setDepositReservations([]);
    } finally {
      setLoadingDepositRes(false);
    }
  }, []);

  const openDepositReceipt = () => {
    setDepositReceiptForm({ reservation_id: '', payer_name: '', amount: '', payment_method_id: methods[0]?.id ?? '', reference_no: '', notes: '' });
    setDepositResSearch('');
    setNewDepositReceipt(true);
    void searchDepositReservations('');
  };

  const pickDepositReservation = (rid: string) => {
    const res = depositReservations.find((x: any) => x.id === rid);
    setDepositReceiptForm((f) => ({ ...f, reservation_id: rid, payer_name: f.payer_name || res?.guest_name || '' }));
  };

  const submitDepositReceipt = async () => {
    if (!depositReceiptForm.reservation_id) return toast('اختر الحجز', 'err');
    if (!depositReceiptForm.payment_method_id) return toast('طريقة الدفع مطلوبة', 'err');
    if (!depositReceiptForm.payer_name.trim()) return toast('اسم المستلم منه مطلوب', 'err');
    if (!(Number(depositReceiptForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    const pm = methods.find((m: any) => m.id === depositReceiptForm.payment_method_id);
    const pmKind = pm?.kind === 'card' ? 'card' : pm?.kind === 'bank_transfer' ? 'bank_transfer' : pm?.kind === 'online' ? 'online' : 'cash';
    setBusy('new-deposit-receipt');
    try {
      const out = await api.createDeposit({
        reservation_id: depositReceiptForm.reservation_id,
        amount: Number(depositReceiptForm.amount),
        payment_method_id: depositReceiptForm.payment_method_id,
        deposit_type: pmKind,
        payer_name: depositReceiptForm.payer_name.trim(),
        reference_no: depositReceiptForm.reference_no.trim() || undefined,
        notes: depositReceiptForm.notes.trim() || undefined,
      });
      toast(`تم إصدار سند قبض تأمين ${out?.receipt_voucher?.display_number ?? ''}`.trim(), 'ok');
      setNewDepositReceipt(false);
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند قبض تأمين', 'err');
    } finally {
      setBusy(null);
    }
  };

  // إصدار سند تصفية الصندوق (إيداع/تسوية داخل أو سحب من الصندوق)
  const submitSettlement = async () => {
    if (!settlementForm.cash_box_id) return toast('اختر الصندوق', 'err');
    if (!settlementForm.beneficiary_name.trim()) return toast('اسم المستفيد/البيان مطلوب', 'err');
    if (!(Number(settlementForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    setBusy('new-settlement');
    try {
      const out = await api.createSettlementVoucher({
        cash_box_id: settlementForm.cash_box_id,
        direction: settlementForm.direction,
        beneficiary_name: settlementForm.beneficiary_name.trim(),
        amount: Number(settlementForm.amount),
        reference_no: settlementForm.reference_no.trim() || undefined,
        notes: settlementForm.notes.trim() || undefined,
      });
      toast(`تم إصدار سند التصفية ${out?.display_number ?? ''}`.trim(), 'ok');
      setNewSettlement(false);
      setSettlementForm({ cash_box_id: '', direction: 'out', beneficiary_name: '', amount: '', reference_no: '', notes: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند التصفية', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitReceiptEdit = async () => {
    if (!editingReceipt) return;
    if (!editReceiptForm.payer_name.trim()) return toast('اسم المستلم منه مطلوب', 'err');
    setBusy('edit-receipt');
    try {
      await api.updateReceiptVoucher(editingReceipt.id, {
        payer_name: editReceiptForm.payer_name.trim(),
        purpose: editReceiptForm.purpose.trim(),
        reference_no: editReceiptForm.reference_no.trim(),
        notes: editReceiptForm.notes.trim(),
      });
      toast('تم تعديل السند', 'ok');
      setEditingReceipt(null);
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تعديل السند', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitPayment = async () => {
    if (!paymentForm.payee_name.trim()) return toast('اسم المستفيد مطلوب', 'err');
    if (!(Number(paymentForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    if (!paymentForm.payment_method_id) return toast('طريقة الدفع مطلوبة', 'err');
    setBusy('new-payment');
    try {
      await api.createPaymentVoucher({
        payee_name: paymentForm.payee_name.trim(),
        purpose: paymentForm.purpose.trim() || undefined,
        amount: Number(paymentForm.amount),
        payment_method_id: paymentForm.payment_method_id,
      });
      toast('تم إصدار سند الصرف', 'ok');
      setNewPayment(false);
      setPaymentForm({ payee_name: '', purpose: '', amount: '', payment_method_id: methods[0]?.id ?? '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند الصرف', 'err');
    } finally {
      setBusy(null);
    }
  };

  const submitOrder = async () => {
    if (!orderForm.beneficiary_name.trim()) return toast('اسم المستفيد مطلوب', 'err');
    if (!(Number(orderForm.amount) > 0)) return toast('المبلغ يجب أن يكون أكبر من صفر', 'err');
    setBusy('new-order');
    try {
      await api.createOrderVoucher({
        order_type: orderForm.order_type,
        beneficiary_name: orderForm.beneficiary_name.trim(),
        amount: Number(orderForm.amount),
        reference_no: orderForm.reference_no.trim() || undefined,
      });
      toast('تم إصدار سند الأمر', 'ok');
      setNewOrder(false);
      setOrderForm({ order_type: 'bank_deposit', beneficiary_name: '', amount: '', reference_no: '' });
      await load();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إصدار سند الأمر', 'err');
    } finally {
      setBusy(null);
    }
  };

  const depositTotals = useMemo(() => {
    const held = deposits.filter((d) => ['held', 'partially_applied'].includes(d.status));
    return {
      remaining: held.reduce((s, d) => s + Number(d.remaining ?? 0), 0),
      count: held.length,
    };
  }, [deposits]);

  const openShift = shifts.find((s) => s.status === 'open');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">المالية</h1>
          <p className="mt-1 text-sm muted">الفواتير الضريبية، السندات، الصناديق والورديات</p>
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

      {/* ───────── الفواتير ───────── */}
      {tab === 'invoices' && (
        <div className="space-y-3">
          <div className="flex justify-end">
            <Button size="sm" onClick={() => setNewInvoice(true)}>
              <Plus className="h-4 w-4" /> فاتورة جديدة
            </Button>
          </div>
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">رقم الفاتورة</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">المشتري</th>
                    <th className="px-4 py-3 text-right font-medium">الإجمالي</th>
                    <th className="px-4 py-3 text-right font-medium">الضريبة</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">التاريخ</th>
                    <th className="px-4 py-3 text-right font-medium">إجراء</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={8} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && invoices.length === 0 && <tr><td colSpan={8} className="px-4 py-12 text-center text-sm muted">لا توجد فواتير</td></tr>}
                  {!loading && invoices.map((i: any) => (
                    <tr key={i.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3.5 font-mono text-xs font-semibold" dir={i.display_number ? 'ltr' : undefined}>{invoiceLabel(i)}</td>
                      <td className="px-4 py-3.5 text-xs">{i.invoice_type === 'standard' ? 'ضريبية' : 'مبسطة'}</td>
                      <td className="px-4 py-3.5 text-xs">{i.buyer_name ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs font-semibold">{money(i.total)}</td>
                      <td className="px-4 py-3.5 text-xs">{money(i.tax_total)}</td>
                      <td className="px-4 py-3.5"><StatusBadge status={i.status} /></td>
                      <td className="px-4 py-3.5 text-xs">{i.issue_date ? new Date(i.issue_date).toLocaleDateString('ar-SA') : '—'}</td>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {i.status === 'draft' && (
                            <button
                              disabled={busy === i.id}
                              onClick={() => void act(i.id, () => api.issueInvoice(i.id), 'تم إصدار الفاتورة وترقيمها')}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-teal-700 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-teal-800 disabled:opacity-50 cursor-pointer"
                            >
                              <FileCheck2 className="h-3.5 w-3.5" /> إصدار
                            </button>
                          )}
                          <button
                            onClick={() => void openPreview(i.id)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[color:var(--border)] px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            <FileText className="h-3.5 w-3.5" /> معاينة
                          </button>
                          {i.status === 'issued' && (
                            <>
                              <button
                                onClick={() => void openPreview(i.id)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[color:var(--border)] px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Printer className="h-3.5 w-3.5" /> طباعة
                              </button>
                              <button
                                disabled={busy === i.id}
                                onClick={() => void sendInvoice(i.id)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[color:var(--border)] px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                              >
                                <Send className="h-3.5 w-3.5" /> إرسال
                              </button>
                              <button
                                onClick={() => { setCreditFor(i); setCreditForm({ note_type: 'credit', reason: '', amount: '' }); }}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-[color:var(--border)] px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <XCircle className="h-3.5 w-3.5" /> إشعار
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── سندات القبض ───────── */}
      {tab === 'receipts' && (
        <div className="space-y-3">
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" onClick={() => setNewReceipt(true)}>
              <Plus className="h-4 w-4" /> سند قبض جديد
            </Button>
            {canDeposit && (
              <Button size="sm" onClick={openDepositReceipt} className="bg-sky-600 hover:bg-sky-700">
                <Plus className="h-4 w-4" /> سند قبض تأمين
              </Button>
            )}
          </div>
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">رقم السند</th>
                    <th className="px-4 py-3 text-right font-medium">المستلم من</th>
                    <th className="px-4 py-3 text-right font-medium">الغرض</th>
                    <th className="px-4 py-3 text-right font-medium">طريقة الدفع</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">إجراء</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={7} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && receipts.length === 0 && <tr><td colSpan={7} className="px-4 py-12 text-center text-sm muted">لا توجد سندات قبض</td></tr>}
                  {!loading && receipts.map((r: any) => (
                    <tr key={r.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3.5 font-mono text-xs font-semibold" dir={r.display_number ? 'ltr' : undefined}>
                        {receiptLabel(r)}
                        {r.is_deposit && <span className="ms-1.5 rounded-full bg-sky-100 px-1.5 py-0.5 align-middle font-sans text-[10px] font-medium text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">تأمين</span>}
                      </td>
                      <td className="px-4 py-3.5 text-xs">{r.payer_name ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs">{r.purpose ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs">{r.payment_method_name ?? r.payment_method ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs font-semibold">{money(r.amount)}</td>
                      <td className="px-4 py-3.5"><StatusBadge status={r.status} /></td>
                      <td className="px-4 py-3.5">
                          <div className="flex flex-wrap gap-1.5">
                            {!r.is_deposit && canUpdateVoucher && (
                              <button
                                onClick={() => {
                                  setEditingReceipt(r);
                                  setEditReceiptForm({ payer_name: r.payer_name ?? '', purpose: r.purpose ?? '', reference_no: r.reference_no ?? '', notes: r.notes ?? '' });
                                }}
                                className="rounded-lg border border-[color:var(--border)] px-2.5 py-1.5 text-[11px] font-medium hover:bg-slate-50 cursor-pointer dark:hover:bg-slate-800"
                              >
                                تعديل
                              </button>
                            )}
                            {!r.is_deposit && canRefundVoucher && (
                              <button
                                disabled={busy === r.id}
                                onClick={() => { if (confirm('إنشاء سند استرداد من هذا السند؟ سيُخصم من الصندوق والمدفوع.')) void act(r.id, () => api.refundReceiptVoucher(r.id), 'تم إنشاء سند الاسترداد'); }}
                                className="rounded-lg border border-amber-300 px-2.5 py-1.5 text-[11px] font-medium text-amber-700 hover:bg-amber-50 disabled:opacity-50 cursor-pointer dark:hover:bg-amber-900/20"
                              >
                                استرداد
                              </button>
                            )}
                            {r.is_deposit ? (
                              <span className="text-[11px] muted">سند تأمين — يُدار من قسم التأمينات</span>
                            ) : canCancelVoucher ? (
                              <button
                                disabled={busy === r.id}
                                onClick={() => { if (confirm('إلغاء سند القبض وعكس حركة الصندوق؟')) void act(r.id, () => api.cancelReceiptVoucher(r.id), 'تم إلغاء سند القبض'); }}
                                className="rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                              >
                                إلغاء
                              </button>
                            ) : !canUpdateVoucher && !canRefundVoucher ? (
                              <span className="text-[11px] muted">لا تملك صلاحية</span>
                            ) : null}
                          </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── سندات الصرف ───────── */}
      {tab === 'payments' && (
        <div className="space-y-3">
          <div className="flex justify-end">
            <Button size="sm" onClick={() => setNewPayment(true)}>
              <Plus className="h-4 w-4" /> سند صرف جديد
            </Button>
          </div>
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">رقم السند</th>
                    <th className="px-4 py-3 text-right font-medium">المستفيد</th>
                    <th className="px-4 py-3 text-right font-medium">الغرض</th>
                    <th className="px-4 py-3 text-right font-medium">طريقة الدفع</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">إجراء</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={7} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && payments.length === 0 && <tr><td colSpan={7} className="px-4 py-12 text-center text-sm muted">لا توجد سندات صرف</td></tr>}
                  {!loading && payments.map((p: any) => (
                    <tr key={p.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3.5 font-mono text-xs font-semibold" dir={p.display_number ? 'ltr' : undefined}>{p.display_number ?? (p.voucher_number != null ? `#${p.voucher_number}` : '—')}</td>
                      <td className="px-4 py-3.5 text-xs">{p.payee_name ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs">{p.purpose ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs">{p.payment_method ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs font-semibold">{money(p.amount)}</td>
                      <td className="px-4 py-3.5"><StatusBadge status={p.status} /></td>
                      <td className="px-4 py-3.5">
                        {p.status === 'issued' ? (
                          <button
                            disabled={busy === p.id}
                            onClick={() => { if (confirm('إلغاء سند الصرف وعكس حركة الصندوق؟')) void act(p.id, () => api.cancelPaymentVoucher(p.id), 'تم إلغاء سند الصرف'); }}
                            className="rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                          >
                            إلغاء
                          </button>
                        ) : <span className="text-[11px] muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── أوامر وتسويات + مصروفات + تأمينات ───────── */}
      {tab === 'others' && (
        <div className="space-y-4">
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => setNewOrder(true)}>
              <Plus className="h-4 w-4" /> سند أمر جديد
            </Button>
          </div>
          <div className="card overflow-hidden">
            <div className="border-b border-[color:var(--border)] px-5 py-3.5 text-sm font-bold">سندات الأمر والتسوية ({orders.length})</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">رقم السند</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">المستفيد</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">إجراء</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && <tr><td colSpan={6} className="px-4 py-6 text-center text-xs muted">جارٍ التحميل...</td></tr>}
                  {!loading && orders.length === 0 && <tr><td colSpan={6} className="px-4 py-10 text-center text-sm muted">لا توجد سندات أمر</td></tr>}
                  {!loading && orders.map((o: any) => (
                    <tr key={o.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3.5 font-mono text-xs font-semibold" dir="ltr">{o.display_number ?? `#${o.voucher_number}`}</td>
                      <td className="px-4 py-3.5 text-xs">{o.order_type === 'bank_deposit' ? 'إيداع بنكي' : o.order_type === 'transfer' ? 'تحويل' : 'أخرى'}</td>
                      <td className="px-4 py-3.5 text-xs">{o.beneficiary_name ?? '—'}</td>
                      <td className="px-4 py-3.5 text-xs font-semibold">{money(o.amount)}</td>
                      <td className="px-4 py-3.5"><StatusBadge status={o.status} /></td>
                      <td className="px-4 py-3.5">
                        {o.status === 'issued' ? (
                          <button
                            disabled={busy === o.id}
                            onClick={() => { if (confirm('إلغاء سند الأمر وعكس حركة الصندوق؟')) void act(o.id, () => api.cancelOrderVoucher(o.id), 'تم إلغاء سند الأمر'); }}
                            className="rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                          >
                            إلغاء
                          </button>
                        ) : <span className="text-[11px] muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="border-b border-[color:var(--border)] px-5 py-3.5 text-sm font-bold">التأمينات ({deposits.length}) — المتبقي المعلّق {money(depositTotals.remaining)} ر.س</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">الحجز</th>
                    <th className="px-4 py-3 text-right font-medium">النوع</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">المطبّق</th>
                    <th className="px-4 py-3 text-right font-medium">المسترد</th>
                    <th className="px-4 py-3 text-right font-medium">المتبقي</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                  </tr>
                </thead>
                <tbody>
                  {!loading && deposits.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-sm muted">لا توجد تأمينات</td></tr>}
                  {!loading && deposits.map((d: any) => (
                    <tr key={d.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs font-mono">#{d.reservation_number ?? '—'}</td>
                      <td className="px-4 py-3 text-xs">{d.deposit_type ?? '—'}</td>
                      <td className="px-4 py-3 text-xs font-semibold">{money(d.amount)}</td>
                      <td className="px-4 py-3 text-xs">{money(d.applied_amount)}</td>
                      <td className="px-4 py-3 text-xs">{money(d.refunded_amount)}</td>
                      <td className="px-4 py-3 text-xs font-semibold">{money(d.remaining)}</td>
                      <td className="px-4 py-3"><StatusBadge status={d.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card overflow-hidden">
            <div className="border-b border-[color:var(--border)] px-5 py-3.5 text-sm font-bold">المصروفات ({expenses.length})</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">الوصف</th>
                    <th className="px-4 py-3 text-right font-medium">الفئة</th>
                    <th className="px-4 py-3 text-right font-medium">المستفيد</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                    <th className="px-4 py-3 text-right font-medium">التاريخ</th>
                  </tr>
                </thead>
                <tbody>
                  {!loading && expenses.length === 0 && <tr><td colSpan={5} className="px-4 py-10 text-center text-sm muted">لا توجد مصروفات</td></tr>}
                  {!loading && expenses.map((e: any) => (
                    <tr key={e.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs">{e.description ?? '—'}</td>
                      <td className="px-4 py-3 text-xs">{e.category ?? '—'}</td>
                      <td className="px-4 py-3 text-xs">{e.payee_name ?? '—'}</td>
                      <td className="px-4 py-3 text-xs font-semibold">{money(e.amount)}</td>
                      <td className="px-4 py-3 text-xs">{e.expense_date ? new Date(e.expense_date).toLocaleDateString('ar-SA') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────── الصناديق والورديات ───────── */}
      {tab === 'cash' && (() => {
        const filteredBoxes = boxFilter ? boxes.filter((b: any) => b.id === boxFilter) : boxes;
        const sum = (k: string) => filteredBoxes.reduce((a: number, b: any) => a + Number(b[k] ?? 0), 0);
        const nz = (n: number) => (Object.is(n, -0) || n === -0 ? 0 : n);
        const cnt = (k: string) => filteredBoxes.reduce((a: number, b: any) => a + Number(b[k] ?? 0), 0);
        const depositNet = sum('deposit_received') - sum('deposit_paid');
        const totalCash = sum('opening_balance') + sum('received') + sum('deposit_received') + Number(sum('adjustments_in')) + Number(sum('settlements_in'))
          - sum('paid') - sum('deposit_paid') - sum('orders') - sum('settlements') - Number(sum('adjustments_out'));
        // صفوف جدول الأرصدة بأسلوب أودو: العملية | عدد العمليات | المبلغ
        const balanceRows: Array<{ label: string; amount: number; count: number | null; tone?: string }> = [
          { label: 'الرصيد الافتتاحي', amount: sum('opening_balance'), count: null },
          { label: 'المبلغ المستلم', amount: sum('received'), count: cnt('received_count'), tone: 'text-emerald-700 dark:text-emerald-300' },
          { label: 'التأمين المستلم', amount: sum('deposit_received'), count: cnt('deposit_received_count'), tone: 'text-emerald-700 dark:text-emerald-300' },
          { label: 'المبلغ المدفوع', amount: sum('paid'), count: cnt('paid_count'), tone: 'text-rose-600' },
          { label: 'التأمين المدفوع', amount: sum('deposit_paid'), count: cnt('deposit_paid_count'), tone: 'text-rose-600' },
          { label: 'سندات الأمر (سحب)', amount: nz(-sum('orders')), count: cnt('orders_count'), tone: 'text-rose-600' },
          { label: 'سندات التصفية (سحب)', amount: nz(-sum('settlements')), count: cnt('settlements_count'), tone: 'text-rose-600' },
          { label: 'سندات التصفية (إيداع)', amount: Number(sum('settlements_in')), count: cnt('settlements_in_count'), tone: 'text-emerald-700 dark:text-emerald-300' },
          { label: 'تسويات يدوية', amount: nz(Number(sum('adjustments_in')) - Number(sum('adjustments_out'))), count: cnt('adjustments_in_count') + cnt('adjustments_out_count') },
        ];
        return (
        <div className="space-y-4">
          {/* شريط الأدوات: تصفية الصندوق + إجراءات حسب الصلاحيات */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="text-sm font-bold">رصيد الصندوق</div>
            <span className="text-[11px] muted">الإيداع والسحب والتصفية النقدية من هنا</span>
            <div className="ms-auto flex flex-wrap items-center gap-2">
              <select value={boxFilter} onChange={(e) => setBoxFilter(e.target.value)} className="h-9 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-xs outline-none focus:border-teal-500">
                <option value="">كل الصناديق</option>
                {boxes.map((b: any) => <option key={b.id} value={b.id}>{b.name_ar} — {b.branch_name}</option>)}
              </select>
              {canCreateVoucherCash && (
                <Button size="sm" onClick={() => setNewSettlement(true)}>
                  <Plus className="h-4 w-4" /> سند تصفية الصندوق
                </Button>
              )}
            </div>
          </div>

          {/* جدول الأرصدة — بأسلوب أودو (العمليات | عدد العمليات | المبلغ) */}
          <div className="card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">العمليات</th>
                    <th className="px-4 py-3 text-right font-medium">عدد العمليات</th>
                    <th className="px-4 py-3 text-right font-medium">المبلغ</th>
                  </tr>
                </thead>
                <tbody>
                  {balanceRows.map((row) => (
                    <tr key={row.label} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs font-medium">{row.label}</td>
                      <td className="px-4 py-3 text-xs">{row.count == null ? '—' : row.count}</td>
                      <td className={`px-4 py-3 text-xs font-semibold ${row.tone ?? ''}`}>{money(row.amount)}</td>
                    </tr>
                  ))}
                  <tr className="border-b border-[color:var(--border)] bg-[color:var(--bg)]">
                    <td className="px-4 py-3 text-xs font-bold">إجمالي رصيد التأمين</td>
                    <td className="px-4 py-3" />
                    <td className={`px-4 py-3 text-xs font-bold ${depositNet >= 0 ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-600'}`}>{money(depositNet)}</td>
                  </tr>
                  <tr className="border-b border-[color:var(--border)] bg-[color:var(--bg)]">
                    <td className="px-4 py-3 text-xs font-bold">إجمالي الرصيد النقدي</td>
                    <td className="px-4 py-3" />
                    <td className="px-4 py-3 text-xs font-bold">{money(totalCash)}</td>
                  </tr>
                  <tr className="bg-slate-800 text-white dark:bg-slate-900">
                    <td className="px-4 py-3.5 text-sm font-bold">الرصيد الحالي</td>
                    <td className="px-4 py-3.5" />
                    <td className="px-4 py-3.5 text-sm font-bold">{money(filteredBoxes.length === 1 ? filteredBoxes[0].current_balance : sum('current_balance'))}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* بطاقات الصناديق */}
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {loading && Array.from({ length: 2 }).map((_, i) => <div key={i} className="card h-36 skeleton" />)}
            {!loading && filteredBoxes.map((b: any) => (
              <div key={b.id} className="card p-5">
                <div className="flex items-start justify-between">
                  <div>
                    <div className="text-sm font-bold">{b.name_ar}</div>
                    <div className="text-[11px] muted">{b.branch_name} • {b.code}</div>
                  </div>
                  {b.open_shift_id ? <Badge tone="teal">وردية مفتوحة</Badge> : <Badge tone="slate">مغلق</Badge>}
                </div>
                <div className="mt-4 space-y-1.5 text-xs">
                  <div className="flex justify-between"><span className="muted">الرصيد الافتتاحي</span><span>{money(b.opening_balance)}</span></div>
                  <div className="flex justify-between"><span className="muted">المقبوضات ({b.received_count ?? 0})</span><span className="text-emerald-700 dark:text-emerald-300">{money(b.received)}</span></div>
                  <div className="flex justify-between"><span className="muted">المدفوعات ({b.paid_count ?? 0})</span><span className="text-rose-600">{money(b.paid)}</span></div>
                  <div className="flex justify-between"><span className="muted">التأمينات (صافي)</span><span>{money(Number(b.deposit_received) - Number(b.deposit_paid))}</span></div>
                  <div className="mt-2 flex justify-between border-t border-dashed border-[color:var(--border)] pt-2 text-sm font-bold"><span>الرصيد الحالي</span><span>{money(b.current_balance)}</span></div>
                </div>
              </div>
            ))}
            {!loading && filteredBoxes.length === 0 && <div className="col-span-full py-10 text-center text-sm muted">لا توجد صناديق</div>}
          </div>

          <div className="card overflow-hidden">
            <div className="flex items-center justify-between border-b border-[color:var(--border)] px-5 py-3.5">
              <h2 className="text-sm font-bold">الورديات ({shifts.length})</h2>
              {openShift && <Badge tone="teal">وردية مفتوحة: {openShift.shift_number} — {openShift.cash_box_name}</Badge>}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                    <th className="px-4 py-3 text-right font-medium">#</th>
                    <th className="px-4 py-3 text-right font-medium">الصندوق</th>
                    <th className="px-4 py-3 text-right font-medium">المستخدم</th>
                    <th className="px-4 py-3 text-right font-medium">الحالة</th>
                    <th className="px-4 py-3 text-right font-medium">الافتتاحي</th>
                    <th className="px-4 py-3 text-right font-medium">المتوقع</th>
                    <th className="px-4 py-3 text-right font-medium">الفعلي</th>
                    <th className="px-4 py-3 text-right font-medium">الفرق</th>
                  </tr>
                </thead>
                <tbody>
                  {!loading && shifts.length === 0 && <tr><td colSpan={8} className="px-4 py-10 text-center text-sm muted">لا توجد ورديات</td></tr>}
                  {!loading && shifts.map((s: any) => (
                    <tr key={s.id} className="border-b border-[color:var(--border)] last:border-0">
                      <td className="px-4 py-3 text-xs font-mono">{s.shift_number}</td>
                      <td className="px-4 py-3 text-xs">{s.cash_box_name}</td>
                      <td className="px-4 py-3 text-xs">{s.user_name ?? '—'}</td>
                      <td className="px-4 py-3"><StatusBadge status={s.status} /></td>
                      <td className="px-4 py-3 text-xs">{money(s.opening_balance)}</td>
                      <td className="px-4 py-3 text-xs">{s.closing_expected != null ? money(s.closing_expected) : '—'}</td>
                      <td className="px-4 py-3 text-xs">{s.closing_actual != null ? money(s.closing_actual) : '—'}</td>
                      <td className={`px-4 py-3 text-xs font-semibold ${Number(s.difference ?? 0) !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{s.difference != null ? money(s.difference) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        );
      })()}

      {/* ───────── معاينة الفاتورة ───────── */}
      {(preview || previewLoading) && (
        <Modal title={preview ? `معاينة ${preview.document?.display_number ?? preview.document?.type_ar ?? 'الفاتورة'}` : 'جارٍ تحميل المعاينة...'} onClose={() => { setPreview(null); setPreviewId(null); }} wide>
          {previewLoading && !preview && <div className="h-64 skeleton rounded-xl" />}
          {preview && (
            <div className="space-y-4 print-area" dir="rtl">
              <div className="rounded-xl border border-[color:var(--border)] p-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="text-base font-bold">{preview.document.type_ar}</div>
                    <div className="text-[11px] muted" dir="ltr">{preview.document.type_en}</div>
                    <div className="mt-2 font-mono text-sm font-semibold" dir="ltr">{preview.document.display_number ?? 'مسودة'}</div>
                    <div className="text-[11px] muted">UUID: <span dir="ltr">{preview.document.invoice_uuid}</span></div>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <QrCode value={preview.qr_code} size={120} />
                    {preview.document.status === 'draft' && <Badge tone="amber">مسودة — بلا QR/ZATCA حتى الإصدار</Badge>}
                  </div>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-[color:var(--border)] p-3.5 text-xs">
                  <div className="mb-1 font-semibold">{preview.seller?.label_ar} / <span dir="ltr">{preview.seller?.label_en}</span></div>
                  <div>{preview.seller?.name}</div>
                  <div className="muted">الرقم الضريبي: <span dir="ltr">{preview.seller?.vat_number}</span></div>
                  {preview.seller?.address && <div className="muted">{preview.seller.address}</div>}
                </div>
                <div className="rounded-xl border border-[color:var(--border)] p-3.5 text-xs">
                  <div className="mb-1 font-semibold">{preview.buyer?.label_ar} / <span dir="ltr">{preview.buyer?.label_en}</span></div>
                  <div>{preview.buyer?.name ?? '—'}</div>
                  {preview.buyer?.vat_number && <div className="muted">الرقم الضريبي: <span dir="ltr">{preview.buyer.vat_number}</span></div>}
                  {preview.buyer?.address && <div className="muted">{preview.buyer.address}</div>}
                </div>
              </div>

              <div className="overflow-x-auto rounded-xl border border-[color:var(--border)]">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[color:var(--border)] bg-[color:var(--bg)] text-slate-500">
                      {preview.columns_ar.map((c: string, idx: number) => <th key={idx} className="px-2.5 py-2 text-right font-medium">{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {(preview.lines ?? []).map((l: any, idx: number) => (
                      <tr key={l.id ?? idx} className="border-b border-[color:var(--border)] last:border-0">
                        <td className="px-2.5 py-2">{idx + 1}</td>
                        <td className="px-2.5 py-2">{l.description}</td>
                        <td className="px-2.5 py-2">{Number(l.quantity)}</td>
                        <td className="px-2.5 py-2">{money(l.unit_price)}</td>
                        <td className="px-2.5 py-2">{money(l.discount_amount)}</td>
                        <td className="px-2.5 py-2">{Number(l.tax_rate)}%</td>
                        <td className="px-2.5 py-2">{money(l.tax_amount)}</td>
                        <td className="px-2.5 py-2">{money(l.line_total)}</td>
                        <td className="px-2.5 py-2 font-semibold">{money(l.line_total_with_tax ?? Number(l.line_total) + Number(l.tax_amount))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="ms-auto w-full max-w-xs space-y-1.5 text-xs">
                {[
                  [preview.totals?.labels?.subtotal?.ar ?? 'الإجمالي قبل الضريبة', money(preview.totals?.subtotal)],
                  [preview.totals?.labels?.discount?.ar ?? 'الخصم', money(preview.totals?.discount_total)],
                  [preview.totals?.labels?.vat?.ar ?? 'ضريبة القيمة المضافة', money(preview.totals?.tax_total)],
                ].map(([l, v]) => (
                  <div key={String(l)} className="flex justify-between"><span className="muted">{l}</span><span>{v}</span></div>
                ))}
                <div className="flex justify-between border-t border-[color:var(--border)] pt-1.5 text-sm font-bold">
                  <span>{preview.totals?.labels?.total?.ar ?? 'الإجمالي'}</span>
                  <span>{money(preview.totals?.total)}</span>
                </div>
                <div className="flex justify-between"><span className="muted">{preview.totals?.labels?.paid?.ar ?? 'المدفوع'}</span><span>{money(preview.totals?.paid_amount)}</span></div>
                <div className="flex justify-between font-semibold"><span>{preview.totals?.labels?.balance?.ar ?? 'المتبقي'}</span><span>{money(preview.totals?.balance_due)}</span></div>
              </div>

              {preview.notes && <div className="rounded-xl bg-amber-50/70 p-3 text-xs dark:bg-amber-900/20">ملاحظات: {preview.notes}</div>}
              <div className="text-center text-[11px] muted">{preview.footer?.ar} — {preview.footer?.en}</div>

              <div className="flex flex-wrap justify-end gap-2">
                {preview.document?.status === 'issued' && previewId && (
                  <Button size="sm" variant="outline" onClick={() => void printInvoice(previewId)}>
                    <Printer className="h-4 w-4" /> طباعة
                  </Button>
                )}
                <Button size="sm" onClick={() => { setPreview(null); setPreviewId(null); }}>إغلاق</Button>
              </div>
            </div>
          )}
        </Modal>
      )}

      {/* ───────── إشعار دائن/مدين ───────── */}
      {creditFor && (
        <Modal title={`إشعار على ${invoiceLabel(creditFor)}`} onClose={() => setCreditFor(null)}>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>نوع الإشعار</label>
                <select value={creditForm.note_type} onChange={(e) => setCreditForm({ ...creditForm, note_type: e.target.value })} className={inputCls}>
                  <option value="credit">دائن (خصم/إرجاع)</option>
                  <option value="debit">مدين (زيادة)</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>المبلغ قبل الضريبة</label>
                <input type="number" min={0} value={creditForm.amount} onChange={(e) => setCreditForm({ ...creditForm, amount: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div>
              <label className={labelCls}>السبب *</label>
              <input value={creditForm.reason} onChange={(e) => setCreditForm({ ...creditForm, reason: e.target.value })} className={inputCls} placeholder="سبب الإشعار (≥ 3 أحرف)" />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setCreditFor(null)}>إلغاء</Button>
              <Button disabled={busy === 'credit'} onClick={() => void submitCredit()}>إصدار الإشعار</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ───────── فاتورة جديدة ───────── */}
      {newInvoice && (
        <Modal title="فاتورة جديدة (مسودة)" onClose={() => setNewInvoice(false)} wide>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>نوع الفاتورة</label>
              <select value={invForm.invoice_type} onChange={(e) => setInvForm({ ...invForm, invoice_type: e.target.value })} className={inputCls}>
                <option value="standard">ضريبية قياسية</option>
                <option value="simplified">مبسطة</option>
              </select>
            </div>
            <div className="space-y-2">
              {invForm.lines.map((l, idx) => (
                <div key={idx} className="grid gap-2 sm:grid-cols-12 sm:items-end">
                  <div className="sm:col-span-5">
                    <label className={labelCls}>الوصف</label>
                    <input value={l.description} onChange={(e) => { const lines = [...invForm.lines]; lines[idx] = { ...l, description: e.target.value }; setInvForm({ ...invForm, lines }); }} className={inputCls} />
                  </div>
                  <div className="sm:col-span-2">
                    <label className={labelCls}>الكمية</label>
                    <input type="number" min={0} value={l.quantity} onChange={(e) => { const lines = [...invForm.lines]; lines[idx] = { ...l, quantity: Number(e.target.value) }; setInvForm({ ...invForm, lines }); }} className={inputCls} />
                  </div>
                  <div className="sm:col-span-2">
                    <label className={labelCls}>سعر الوحدة</label>
                    <input type="number" min={0} value={l.unit_price} onChange={(e) => { const lines = [...invForm.lines]; lines[idx] = { ...l, unit_price: Number(e.target.value) }; setInvForm({ ...invForm, lines }); }} className={inputCls} />
                  </div>
                  <div className="sm:col-span-2">
                    <label className={labelCls}>الضريبة %</label>
                    <input type="number" min={0} value={l.tax_rate} onChange={(e) => { const lines = [...invForm.lines]; lines[idx] = { ...l, tax_rate: Number(e.target.value) }; setInvForm({ ...invForm, lines }); }} className={inputCls} />
                  </div>
                  <div className="sm:col-span-1 flex justify-end">
                    {invForm.lines.length > 1 && (
                      <button onClick={() => setInvForm({ ...invForm, lines: invForm.lines.filter((_, i) => i !== idx) })} className="rounded-lg p-2 text-rose-600 hover:bg-rose-50 cursor-pointer" aria-label="حذف البند">
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
              <Button variant="outline" size="sm" onClick={() => setInvForm({ ...invForm, lines: [...invForm.lines, { description: '', quantity: 1, unit_price: 0, tax_rate: 15 }] })}>
                <Plus className="h-3.5 w-3.5" /> بند
              </Button>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewInvoice(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-invoice'} onClick={() => void submitInvoice()}>إنشاء المسودة</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ───────── سند قبض جديد ───────── */}
      {newReceipt && (
        <Modal title="سند قبض جديد" onClose={() => setNewReceipt(false)}>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>المستلم منه *</label>
              <input value={receiptForm.payer_name} onChange={(e) => setReceiptForm({ ...receiptForm, payer_name: e.target.value })} className={inputCls} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>المبلغ *</label>
                <input type="number" min={0} value={receiptForm.amount} onChange={(e) => setReceiptForm({ ...receiptForm, amount: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>طريقة الدفع *</label>
                <select value={receiptForm.payment_method_id} onChange={(e) => setReceiptForm({ ...receiptForm, payment_method_id: e.target.value })} className={inputCls}>
                  {methods.map((m: any) => <option key={m.id} value={m.id}>{m.name_ar}</option>)}
                </select>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>الغرض</label>
                <input value={receiptForm.purpose} onChange={(e) => setReceiptForm({ ...receiptForm, purpose: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>رقم المرجع</label>
                <input value={receiptForm.reference_no} onChange={(e) => setReceiptForm({ ...receiptForm, reference_no: e.target.value })} className={inputCls} dir="ltr" />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewReceipt(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-receipt'} onClick={() => void submitReceipt()}>إصدار السند</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ───────── سند قبض تأمين ───────── */}
      {newDepositReceipt && (
        <Modal title="إضافة سند قبض — سند قبض تأمين" onClose={() => setNewDepositReceipt(false)} wide>
          <div className="space-y-3">
            <p className="text-xs muted">يمكنك إضافة قيمة استلام الأموال من هنا — سند قبض مرتبط بتأمين حجز. يُسترد التأمين أو يُطبّق على الحساب من قسم التأمينات.</p>
            <div>
              <label className={labelCls}>الحجز *</label>
              <div className="flex gap-2">
                <input
                  value={depositResSearch}
                  onChange={(e) => setDepositResSearch(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void searchDepositReservations(depositResSearch); }}
                  className={inputCls}
                  placeholder="بحث برقم الحجز أو اسم النزيل..."
                />
                <Button size="sm" variant="outline" disabled={loadingDepositRes} onClick={() => void searchDepositReservations(depositResSearch)}>
                  بحث
                </Button>
              </div>
              <select value={depositReceiptForm.reservation_id} onChange={(e) => pickDepositReservation(e.target.value)} className={`${inputCls} mt-2`}>
                <option value="">— اختر الحجز —</option>
                {depositReservations.map((x: any) => (
                  <option key={x.id} value={x.id}>#{x.reservation_number} — {x.guest_name ?? ''} — {x.status === 'checked_in' ? 'مسجّل الدخول' : x.status === 'confirmed' ? 'مؤكد' : x.status === 'tentative' ? 'مؤقت' : x.status}</option>
                ))}
              </select>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>المستلم من *</label>
                <input value={depositReceiptForm.payer_name} onChange={(e) => setDepositReceiptForm({ ...depositReceiptForm, payer_name: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>الغرض</label>
                <div className="flex h-10 items-center gap-2 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm">
                  <span className="rounded-md bg-sky-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">تأمين</span>
                  <span>قيمة الإيجار للوحدات / تأمين حجز</span>
                </div>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>طريقة الدفع *</label>
                <select value={depositReceiptForm.payment_method_id} onChange={(e) => setDepositReceiptForm({ ...depositReceiptForm, payment_method_id: e.target.value })} className={inputCls}>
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
                    value={depositReceiptForm.amount}
                    onChange={(e) => setDepositReceiptForm({ ...depositReceiptForm, amount: e.target.value })}
                    className={inputCls}
                    placeholder="0.00"
                  />
                  <span className="rounded-lg border border-[color:var(--border)] px-2.5 py-2 text-xs muted">ر.س</span>
                </div>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>رقم المرجع</label>
                <input dir="ltr" value={depositReceiptForm.reference_no} onChange={(e) => setDepositReceiptForm({ ...depositReceiptForm, reference_no: e.target.value })} className={inputCls} placeholder="اختياري" />
              </div>
              <div>
                <label className={labelCls}>تعليق</label>
                <input value={depositReceiptForm.notes} onChange={(e) => setDepositReceiptForm({ ...depositReceiptForm, notes: e.target.value })} className={inputCls} placeholder="ملاحظات..." />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewDepositReceipt(false)}>تجاهل</Button>
              <Button disabled={busy === 'new-deposit-receipt'} onClick={() => void submitDepositReceipt()} className="bg-sky-600 hover:bg-sky-700">
                {busy === 'new-deposit-receipt' ? 'جارٍ الإضافة...' : 'إضافة سند'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ───────── تعديل سند قبض ───────── */}
      {editingReceipt && (
        <Modal title={`تعديل السند ${editingReceipt.display_number ?? '#' + editingReceipt.voucher_number}`} onClose={() => setEditingReceipt(null)}>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>المستلم منه *</label>
              <input value={editReceiptForm.payer_name} onChange={(e) => setEditReceiptForm({ ...editReceiptForm, payer_name: e.target.value })} className={inputCls} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>الغرض</label>
                <input value={editReceiptForm.purpose} onChange={(e) => setEditReceiptForm({ ...editReceiptForm, purpose: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>رقم المرجع</label>
                <input dir="ltr" value={editReceiptForm.reference_no} onChange={(e) => setEditReceiptForm({ ...editReceiptForm, reference_no: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div>
              <label className={labelCls}>ملاحظات</label>
              <input value={editReceiptForm.notes} onChange={(e) => setEditReceiptForm({ ...editReceiptForm, notes: e.target.value })} className={inputCls} />
            </div>
            <div className="rounded-xl bg-[color:var(--bg)] p-3 text-[11px] muted">
              المبلغ ({money(editingReceipt.amount)} ر.س) وطريقة الدفع غير قابلين للتعديل — استخدم «استرداد» لتخفيض المدفوع أو «إلغاء» لإبطال السند.
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditingReceipt(null)}>إلغاء</Button>
              <Button disabled={busy === 'edit-receipt'} onClick={() => void submitReceiptEdit()}>حفظ التعديل</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ───────── سند صرف جديد ───────── */}
      {newPayment && (
        <Modal title="سند صرف جديد" onClose={() => setNewPayment(false)}>
          <div className="space-y-3">
            <div>
              <label className={labelCls}>المستفيد *</label>
              <input value={paymentForm.payee_name} onChange={(e) => setPaymentForm({ ...paymentForm, payee_name: e.target.value })} className={inputCls} />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>المبلغ *</label>
                <input type="number" min={0} value={paymentForm.amount} onChange={(e) => setPaymentForm({ ...paymentForm, amount: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>طريقة الدفع *</label>
                <select value={paymentForm.payment_method_id} onChange={(e) => setPaymentForm({ ...paymentForm, payment_method_id: e.target.value })} className={inputCls}>
                  {methods.map((m: any) => <option key={m.id} value={m.id}>{m.name_ar}</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className={labelCls}>الغرض</label>
              <input value={paymentForm.purpose} onChange={(e) => setPaymentForm({ ...paymentForm, purpose: e.target.value })} className={inputCls} />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewPayment(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-payment'} onClick={() => void submitPayment()}>إصدار السند</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* ───────── سند أمر جديد ───────── */}
      {newOrder && (
        <Modal title="سند أمر جديد" onClose={() => setNewOrder(false)}>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>النوع</label>
                <select value={orderForm.order_type} onChange={(e) => setOrderForm({ ...orderForm, order_type: e.target.value })} className={inputCls}>
                  <option value="bank_deposit">إيداع بنكي</option>
                  <option value="transfer">تحويل</option>
                  <option value="other">أخرى</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>المبلغ *</label>
                <input type="number" min={0} value={orderForm.amount} onChange={(e) => setOrderForm({ ...orderForm, amount: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div>
              <label className={labelCls}>المستفيد *</label>
              <input value={orderForm.beneficiary_name} onChange={(e) => setOrderForm({ ...orderForm, beneficiary_name: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>رقم المرجع</label>
              <input value={orderForm.reference_no} onChange={(e) => setOrderForm({ ...orderForm, reference_no: e.target.value })} className={inputCls} dir="ltr" />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewOrder(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-order'} onClick={() => void submitOrder()}>إصدار السند</Button>
            </div>
          </div>
        </Modal>
      )}

      {/* سند تصفية الصندوق — يتطلب صلاحية إنشاء سندات */}
      {newSettlement && (
        <Modal title="سند تصفية الصندوق" onClose={() => setNewSettlement(false)}>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>الصندوق *</label>
                <select value={settlementForm.cash_box_id} onChange={(e) => setSettlementForm({ ...settlementForm, cash_box_id: e.target.value })} className={inputCls}>
                  <option value="">— اختر الصندوق —</option>
                  {boxes.map((b: any) => <option key={b.id} value={b.id}>{b.name_ar} — {b.branch_name}</option>)}
                </select>
              </div>
              <div>
                <label className={labelCls}>نوع التصفية *</label>
                <select value={settlementForm.direction} onChange={(e) => setSettlementForm({ ...settlementForm, direction: e.target.value })} className={inputCls}>
                  <option value="out">سحب / تحويل من الصندوق</option>
                  <option value="in">إيداع / تسوية زيادة في الصندوق</option>
                </select>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className={labelCls}>المبلغ *</label>
                <input type="number" min={0} value={settlementForm.amount} onChange={(e) => setSettlementForm({ ...settlementForm, amount: e.target.value })} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>رقم المرجع</label>
                <input value={settlementForm.reference_no} onChange={(e) => setSettlementForm({ ...settlementForm, reference_no: e.target.value })} className={inputCls} dir="ltr" />
              </div>
            </div>
            <div>
              <label className={labelCls}>المستفيد / البيان *</label>
              <input value={settlementForm.beneficiary_name} onChange={(e) => setSettlementForm({ ...settlementForm, beneficiary_name: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>ملاحظات</label>
              <textarea rows={2} value={settlementForm.notes} onChange={(e) => setSettlementForm({ ...settlementForm, notes: e.target.value })} className="w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 py-2 text-sm outline-none focus:border-teal-500" />
            </div>
            <div className="rounded-xl bg-[color:var(--bg)] p-3 text-[11px] muted">
              يُخصم سند السحب من رصيد الصندوق ويُضاف سند الإيداع إليه، وتُسجَّل الحركة في دفتر الصندوق والوردية المفتوحة إن وُجدت.
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setNewSettlement(false)}>إلغاء</Button>
              <Button disabled={busy === 'new-settlement'} onClick={() => void submitSettlement()}>إصدار السند</Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
