'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  ArrowRight,
  BedDouble,
  Building2,
  CalendarRange,
  Check,
  ChevronDown,
  Globe,
  Plus,
  Search,
  Trash2,
  User,
  UserPlus,
  Users,
} from 'lucide-react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';
import { CompanyPicker } from '@/components/company-picker';

function todayPlus(days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function nightsBetween(a: string, b: string) {
  const t1 = new Date(`${a}T00:00:00`).getTime();
  const t2 = new Date(`${b}T00:00:00`).getTime();
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 1;
  return Math.max(1, Math.round((t2 - t1) / 86400000));
}

function isoAt(date: string, time: string, fallbackTime: string) {
  return `${date}T${time || fallbackTime}:00+03:00`;
}

function errText(e: any): string {
  const v = e?.details?.validation;
  if (Array.isArray(v) && v.length) return `${e?.message ?? 'بيانات غير صالحة'}: ${v.join('، ')}`;
  if (e?.details?.field) return `${e?.message ?? 'بيانات غير صالحة'} (${e.details.field})`;
  return e?.message ?? 'تعذّر تنفيذ الطلب';
}

const COUNTRIES: Array<{ c: string; n: string }> = [
  { c: 'SA', n: 'السعودية' },
  { c: 'AE', n: 'الإمارات' },
  { c: 'KW', n: 'الكويت' },
  { c: 'QA', n: 'قطر' },
  { c: 'BH', n: 'البحرين' },
  { c: 'OM', n: 'عُمان' },
  { c: 'EG', n: 'مصر' },
  { c: 'JO', n: 'الأردن' },
  { c: 'SY', n: 'سوريا' },
  { c: 'YE', n: 'اليمن' },
  { c: 'SD', n: 'السودان' },
  { c: 'LB', n: 'لبنان' },
  { c: 'IQ', n: 'العراق' },
  { c: 'IN', n: 'الهند' },
  { c: 'PK', n: 'باكستان' },
  { c: 'BD', n: 'بنغلاديش' },
  { c: 'PH', n: 'الفلبين' },
  { c: 'ID', n: 'إندونيسيا' },
  { c: 'TR', n: 'تركيا' },
  { c: 'US', n: 'الولايات المتحدة' },
  { c: 'GB', n: 'المملكة المتحدة' },
];

const GUEST_CLASSES = [
  { v: 'regular', l: 'عادي' },
  { v: 'vip', l: 'كبار الشخصيات (VIP)' },
  { v: 'corporate', l: 'شركة / تعاقد' },
];

const GUEST_TYPES = [
  { v: 'citizen', l: 'مواطن' },
  { v: 'resident', l: 'مقيم' },
  { v: 'gcc_citizen', l: 'مواطن خليجي' },
  { v: 'visitor', l: 'زائر' },
];

const ID_TYPES = [
  { v: 'national_id', l: 'هوية وطنية' },
  { v: 'iqama', l: 'إقامة' },
  { v: 'passport', l: 'جواز سفر' },
  { v: 'gcc_id', l: 'بطاقة خليجية' },
  { v: 'other', l: 'أخرى' },
];

const inputCls =
  'h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500';
const selectCls = `${inputCls} cursor-pointer`;

type PickedUnit = {
  unit_id: string;
  unit_code: string;
  unit_type_name: string;
  unit_type_id: string;
  unit_type_code?: string;
  floor_number?: number | null;
  branch_id: string;
  branch_name?: string;
  from: string;
  to: string;
  inTime: string;
  outTime: string;
  rate: string; // سعر الليلة (يدوي — فارغ = تلقائي)
};

type UnitQuote = { subtotal: number; vat: number; total: number; nights: number; rate?: number };

const emptyNewGuest = {
  firstNameAr: '',
  fatherNameAr: '',
  grandfatherNameAr: '',
  familyNameAr: '',
  firstNameEn: '',
  fatherNameEn: '',
  grandfatherNameEn: '',
  familyNameEn: '',
  gender: '',
  birthDate: '',
  birthDateHijri: '',
  guestClass: 'regular',
  plateNumber: '',
  nationality: 'SA',
  guestType: 'citizen',
  idType: 'national_id',
  idNumber: '',
  idVersion: '',
  issuingCountry: 'SA',
  phoneCountryCode: '+966',
  phone: '',
  email: '',
  workPhone: '',
  address: '',
};

export default function NewReservationPage() {
  return (
    <Suspense fallback={<div className="card h-64 skeleton" />}>
      <NewReservationInner />
    </Suspense>
  );
}

function NewReservationInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const preselectUnit = searchParams.get('unit');

  // ── البيانات الأساسية ──
  const [bookingType, setBookingType] = useState<'individual' | 'group'>('individual');
  const [status, setStatus] = useState<'confirmed' | 'tentative'>('confirmed');
  const [purposeId, setPurposeId] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [externalRef, setExternalRef] = useState('');
  const [rentalMode, setRentalMode] = useState<'daily' | 'monthly' | 'yearly'>('daily');
  const [checkIn, setCheckIn] = useState(todayPlus(0));
  const [checkOut, setCheckOut] = useState(todayPlus(1));
  const [autoExtend, setAutoExtend] = useState(false);
  const [endDate, setEndDate] = useState('');
  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [notes, setNotes] = useState('');
  const [lookups, setLookups] = useState<{ sources: any[]; purposes: any[] }>({ sources: [], purposes: [] });
  const selectedSource = lookups.sources.find((s) => s.id === sourceId);
  const showExternalRef = !!selectedSource && selectedSource.code !== 'direct';

  // ── الوحدات ──
  const [available, setAvailable] = useState<any[]>([]);
  const [branches, setBranches] = useState<any[]>([]);
  const [picked, setPicked] = useState<PickedUnit[]>([]);
  const [loadingUnits, setLoadingUnits] = useState(true);
  const [addUnitId, setAddUnitId] = useState('');
  const [quotes, setQuotes] = useState<Record<string, UnitQuote>>({});

  // ── العميل ──
  const [guestMode, setGuestMode] = useState<'existing' | 'quick' | 'new' | null>(null);
  // الشركة المتعاقدة
  const [companyPickerOpen, setCompanyPickerOpen] = useState(false);
  const [company, setCompany] = useState<{ id: string; name_ar: string } | null>(null);
  const [guestQuery, setGuestQuery] = useState('');
  const [guests, setGuests] = useState<any[]>([]);
  const [selectedGuest, setSelectedGuest] = useState<any | null>(null);
  const [quickGuest, setQuickGuest] = useState({ firstNameAr: '', familyNameAr: '', phone: '', idNumber: '' });
  const [newGuest, setNewGuest] = useState({ ...emptyNewGuest });
  const [enOpen, setEnOpen] = useState<Record<string, boolean>>({});
  const [creatingGuest, setCreatingGuest] = useState(false);

  // ── المالية والإضافات ──
  const [discountType, setDiscountType] = useState<'' | 'percent' | 'amount'>('');
  const [discountValue, setDiscountValue] = useState('');
  const [penaltyTotal, setPenaltyTotal] = useState('');
  const [addons, setAddons] = useState<Array<{ description: string; quantity: string; unit_price: string; tax_rate: string }>>([]);

  const [busy, setBusy] = useState(false);

  const nights = useMemo(() => nightsBetween(checkIn, checkOut), [checkIn, checkOut]);

  // تحميل القوائم والوحدات
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [lk, br, board] = await Promise.all([
          api.lookups().catch(() => ({ sources: [], purposes: [] })),
          api.branches().catch(() => ({ data: [] })),
          api.unitBoard({}),
        ]);
        if (!alive) return;
        setLookups({ sources: lk?.sources ?? [], purposes: lk?.purposes ?? [] });
        const bl: any[] = (br as any)?.data ?? (br as any)?.rows ?? [];
        setBranches(bl);
        const all: any[] = board.units ?? board.data ?? [];
        setAvailable(all.filter((u) => u.status === 'vacant_clean' || u.status === 'vacant_dirty'));
      } catch (e: any) {
        toast(errText(e), 'err');
      } finally {
        if (alive) setLoadingUnits(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const branchName = useCallback(
    (id: string) => branches.find((b) => b.id === id)?.name_ar ?? branches.find((b) => b.id === id)?.name ?? '',
    [branches],
  );

  const toPicked = useCallback(
    (u: any): PickedUnit => ({
      unit_id: u.unit_id ?? u.id,
      unit_code: u.unit_code ?? u.code ?? '',
      unit_type_name: u.unit_type_name ?? u.unit_type ?? '',
      unit_type_id: u.unit_type_id,
      unit_type_code: u.unit_type_code,
      floor_number: u.floor_number ?? null,
      branch_id: u.branch_id,
      branch_name: u.branch_name,
      from: checkIn,
      to: checkOut,
      inTime: '14:00',
      outTime: '12:00',
      rate: '',
    }),
    [checkIn, checkOut],
  );

  // اختيار الوحدة القادمة من لوحة الحجوزات (?unit=)
  useEffect(() => {
    if (!preselectUnit || picked.length > 0 || available.length === 0) return;
    const hit = available.find((u) => (u.unit_id ?? u.id) === preselectUnit);
    if (hit) setPicked([toPicked(hit)]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preselectUnit, available]);

  // مزامنة تواريخ الوحدات مع تواريخ الحجز
  useEffect(() => {
    setPicked((prev) => prev.map((p) => ({ ...p, from: checkIn, to: checkOut })));
  }, [checkIn, checkOut]);

  // جلب عروض الأسعار لكل وحدة (للمعاينة المالية)
  useEffect(() => {
    const types = [...new Set(picked.map((p) => `${p.unit_type_id}|${p.from}|${p.to}`))];
    if (types.length === 0) {
      setQuotes({});
      return;
    }
    const t = setTimeout(async () => {
      const next: Record<string, UnitQuote> = {};
      for (const key of types) {
        const [unitTypeId, from, to] = key.split('|');
        try {
          const q = await api.pricingQuote({ unitTypeId, checkIn: from, checkOut: to, rentalMode });
          next[key] = {
            subtotal: Number(q?.subtotalBeforeTax ?? 0),
            vat: Number(q?.vatAmount ?? 0),
            total: Number(q?.grandTotal ?? 0),
            nights: Number(q?.nights ?? nightsBetween(from, to)),
            rate: Number(q?.averagePerNight ?? 0),
          };
        } catch {
          /* ignore quote errors — server will compute */
        }
      }
      setQuotes(next);
    }, 300);
    return () => clearTimeout(t);
  }, [picked, rentalMode]);

  // بحث العملاء
  useEffect(() => {
    if (guestMode !== 'existing') return;
    const t = setTimeout(async () => {
      try {
        const res = await api.guests({ search: guestQuery || undefined, pageSize: '20' });
        setGuests(res.rows ?? res.data ?? []);
      } catch {
        /* ignore */
      }
    }, 220);
    return () => clearTimeout(t);
  }, [guestQuery, guestMode]);

  const addUnit = () => {
    const u = available.find((x) => (x.unit_id ?? x.id) === addUnitId);
    if (!u) return;
    if (picked.some((p) => p.unit_id === (u.unit_id ?? u.id))) return toast('الوحدة مضافة مسبقاً', 'err');
    setPicked((prev) => [...prev, toPicked(u)]);
    setAddUnitId('');
  };

  const removeUnit = (id: string) => setPicked((prev) => prev.filter((p) => p.unit_id !== id));

  const updatePicked = (id: string, patch: Partial<PickedUnit>) =>
    setPicked((prev) => prev.map((p) => (p.unit_id === id ? { ...p, ...patch } : p)));

  const quoteFor = (p: PickedUnit): UnitQuote | undefined => quotes[`${p.unit_type_id}|${p.from}|${p.to}`];

  // ── المعاينة المالية ──
  const fin = useMemo(() => {
    // نسبة الضريبة تُشتق أولاً من الوحدات المسعّرة آلياً (افتراضي 15%)
    let quotedRent = 0;
    let quotedVat = 0;
    for (const p of picked) {
      const manual = p.rate !== '' && !Number.isNaN(Number(p.rate));
      const q = quoteFor(p);
      if (!manual && q) {
        quotedRent += q.subtotal;
        quotedVat += q.vat;
      }
    }
    const vatRate = quotedRent > 0 && quotedVat > 0 ? quotedVat / quotedRent : 0.15;

    let rent = 0;
    let vat = 0;
    for (const p of picked) {
      const q = quoteFor(p);
      const n = nightsBetween(p.from, p.to);
      if (p.rate !== '' && !Number.isNaN(Number(p.rate))) {
        // السعر اليدوي يُدخل شاملاً الضريبة: نستخرج الصافي لعرضه وحفظه
        const gross = Math.round(Number(p.rate) * n * 100) / 100;
        const net = Math.round((gross / (1 + vatRate)) * 100) / 100;
        rent += net;
        vat += Math.round((gross - net) * 100) / 100;
      } else if (q) {
        rent += q.subtotal;
        vat += q.vat;
      }
    }
    const addonsTotal = addons.reduce((s, a) => s + (Number(a.unit_price) || 0) * (Number(a.quantity) || 1), 0);
    const penalty = Number(penaltyTotal) || 0;
    const base = rent + addonsTotal + penalty;
    let discount = 0;
    if (discountType === 'percent') discount = (base * (Number(discountValue) || 0)) / 100;
    else if (discountType === 'amount') discount = Number(discountValue) || 0;
    discount = Math.min(base, Math.max(0, discount));
    const subtotal = base - discount;
    const vatAmount = Math.round(subtotal * vatRate * 100) / 100;
    const total = Math.round((subtotal + vatAmount) * 100) / 100;
    return { rent, addonsTotal, penalty, base, discount, subtotal, vatRate, vatAmount, total };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, quotes, addons, penaltyTotal, discountType, discountValue]);

  const money = (n: number) => new Intl.NumberFormat('ar-SA', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(n || 0);

  // ── إنشاء العميل الجديد (نموذج كامل) ──
  const submitNewGuest = async (): Promise<any | null> => {
    if (!newGuest.firstNameAr.trim() || !newGuest.familyNameAr.trim()) {
      toast('الاسم الأول واسم العائلة مطلوبان', 'err');
      return null;
    }
    setCreatingGuest(true);
    try {
      const body: Record<string, unknown> = {
        firstNameAr: newGuest.firstNameAr.trim(),
        fatherNameAr: newGuest.fatherNameAr.trim() || undefined,
        grandfatherNameAr: newGuest.grandfatherNameAr.trim() || undefined,
        familyNameAr: newGuest.familyNameAr.trim(),
        firstNameEn: newGuest.firstNameEn.trim() || undefined,
        fatherNameEn: newGuest.fatherNameEn.trim() || undefined,
        grandfatherNameEn: newGuest.grandfatherNameEn.trim() || undefined,
        familyNameEn: newGuest.familyNameEn.trim() || undefined,
        gender: newGuest.gender || undefined,
        birthDate: newGuest.birthDate || undefined,
        birthDateHijri: newGuest.birthDateHijri || undefined,
        guestClass: newGuest.guestClass || 'regular',
        plateNumber: newGuest.plateNumber.trim() || undefined,
        nationality: newGuest.nationality,
        guestType: newGuest.guestType,
        phoneCountryCode: newGuest.phoneCountryCode,
        phone: newGuest.phone.trim() || undefined,
        email: newGuest.email.trim() || undefined,
        workPhone: newGuest.workPhone.trim() || undefined,
        address: newGuest.address.trim() || undefined,
      };
      if (newGuest.idNumber.trim()) {
        body.identity = {
          idType: newGuest.idType,
          idNumber: newGuest.idNumber.trim(),
          idVersion: newGuest.idVersion.trim() || undefined,
          issuingCountry: newGuest.issuingCountry,
        };
      }
      const created = await api.createGuest(body);
      toast('تم إنشاء ملف العميل', 'ok');
      setSelectedGuest(created);
      setGuestMode('existing');
      setGuestQuery(created.full_name_ar ?? `${created.first_name_ar ?? ''} ${created.family_name_ar ?? ''}`.trim());
      return created;
    } catch (e: any) {
      toast(errText(e), 'err');
      return null;
    } finally {
      setCreatingGuest(false);
    }
  };

  // ── حفظ الحجز ──
  const submit = async (andCheckIn: boolean) => {
    if (picked.length === 0) return toast('اختر وحدة واحدة على الأقل', 'err');
    if (!purposeId) return toast('اختر غرض الزيارة', 'err');
    if (!sourceId) return toast('اختر مصدر الحجز', 'err');
    if (new Date(checkOut) <= new Date(checkIn)) return toast('تاريخ الخروج يجب أن يكون بعد تاريخ الدخول', 'err');

    let guestId: string | null = selectedGuest?.id ?? null;
    let quickPayload: Record<string, unknown> | null = null;

    if (!guestId && guestMode === 'new') {
      const created = await submitNewGuest();
      if (!created?.id) return;
      guestId = created.id;
    }
    if (!guestId && guestMode === 'quick') {
      if (!quickGuest.firstNameAr.trim() || !quickGuest.familyNameAr.trim()) return toast('الاسم الأول واسم العائلة مطلوبان', 'err');
      quickPayload = {
        firstNameAr: quickGuest.firstNameAr.trim(),
        familyNameAr: quickGuest.familyNameAr.trim(),
        nationality: 'SA',
        guestType: 'citizen',
        phone: quickGuest.phone.trim() || undefined,
        identity: quickGuest.idNumber.trim()
          ? { idType: 'national_id', idNumber: quickGuest.idNumber.trim() }
          : undefined,
      };
    }
    if (!guestId && !quickPayload) return toast('اختر عميلاً أو أضف عميلاً جديداً', 'err');

    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        branch_id: picked[0].branch_id,
        booking_type: bookingType,
        company_id: company?.id ?? undefined,
        status: andCheckIn ? 'confirmed' : status,
        purpose_id: purposeId || undefined,
        source_id: sourceId || undefined,
        external_source_ref: externalRef.trim() || undefined,
        rental_mode: rentalMode,
        check_in: isoAt(checkIn, '14:00', '14:00'),
        check_out: isoAt(checkOut, '12:00', '12:00'),
        nights,
        auto_extend: autoExtend,
        end_date: endDate || undefined,
        adults,
        children,
        notes: notes.trim() || undefined,
        units: picked.map((p) => ({
          unit_id: p.unit_id,
          check_in: isoAt(p.from, p.inTime, '14:00'),
          check_out: isoAt(p.to, p.outTime, '12:00'),
          // السعر اليدوي شامل الضريبة → يُرسل للمخدم صافياً (المخدم يضيف الضريبة)
          ...(p.rate !== '' && !Number.isNaN(Number(p.rate))
            ? { rate: Math.round((Number(p.rate) / (1 + fin.vatRate)) * 100) / 100 }
            : {}),
        })),
        addons: addons
          .filter((a) => a.description.trim() && Number(a.unit_price) > 0)
          .map((a) => ({
            description: a.description.trim(),
            quantity: Number(a.quantity) || 1,
            unit_price: Number(a.unit_price) || 0,
            tax_rate: Number(a.tax_rate) || 15,
          })),
        penalty_total: Number(penaltyTotal) > 0 ? Number(penaltyTotal) : undefined,
        discount_type: discountType || undefined,
        discount_value: discountType ? Number(discountValue) || 0 : undefined,
      };
      if (guestId) body.guest_id = guestId;
      else if (quickPayload) body.new_guest = quickPayload;

      const created = await api.createReservation(body);
      if (andCheckIn) {
        try {
          await api.checkIn(created.id, {});
          toast('تم حفظ الحجز وتسجيل الدخول', 'ok');
        } catch (e: any) {
          toast(errText(e), 'err');
        }
      } else {
        toast('تم حفظ الحجز بنجاح', 'ok');
      }
      router.push(`/reservations/detail?id=${created.id}`);
    } catch (e: any) {
      toast(errText(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  const guestLabel = (g: any) =>
    g?.full_name_ar ?? `${g?.first_name_ar ?? ''} ${g?.father_name_ar ?? ''} ${g?.grandfather_name_ar ?? ''} ${g?.family_name_ar ?? ''}`.replace(/\s+/g, ' ').trim();

  const nameFields: Array<{ ar: keyof typeof emptyNewGuest; en: keyof typeof emptyNewGuest; label: string; key: string; required?: boolean }> = [
    { ar: 'firstNameAr', en: 'firstNameEn', label: 'الإسم الأول', key: 'first', required: true },
    { ar: 'fatherNameAr', en: 'fatherNameEn', label: 'الإسم الثاني', key: 'father' },
    { ar: 'grandfatherNameAr', en: 'grandfatherNameEn', label: 'الإسم الأوسط', key: 'grandfather' },
    { ar: 'familyNameAr', en: 'familyNameEn', label: 'الإسم الأخير', key: 'family', required: true },
  ];

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      {/* الرأس */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link
            href="/reservations"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-[color:var(--border)] hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <ArrowRight className="h-4 w-4" />
          </Link>
          <div>
            <h1 className="text-2xl font-bold">حجز جديد</h1>
            <p className="mt-0.5 text-xs muted">املأ المعلومات لإنشاء حجز جديد</p>
          </div>
        </div>
        <details className="group relative">
          <summary className="flex h-9 cursor-pointer list-none items-center gap-2 rounded-xl bg-violet-700 px-3 text-xs font-semibold text-white hover:bg-violet-800">
            المزيد من الإجراءات <ChevronDown className="h-3.5 w-3.5" />
          </summary>
          <div className="absolute left-0 top-10 z-20 w-48 rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] p-1.5 shadow-lg">
            <Link href="/reservations" className="block rounded-lg px-3 py-2 text-xs hover:bg-slate-100 dark:hover:bg-slate-800">
              قائمة الحجوزات
            </Link>
            <Link href="/units" className="block rounded-lg px-3 py-2 text-xs hover:bg-slate-100 dark:hover:bg-slate-800">
              حالة الوحدات
            </Link>
          </div>
        </details>
      </div>

      {/* مؤشر الأقسام */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="flex items-center gap-1.5 rounded-full bg-teal-700 px-3 py-1.5 font-semibold text-white">
          <Building2 className="h-3.5 w-3.5" /> البيانات الأساسية
        </span>
        <span className="flex items-center gap-1.5 rounded-full border border-[color:var(--border)] px-3 py-1.5 font-medium muted">
          <Globe className="h-3.5 w-3.5" /> المالية والمدفوعات
        </span>
        <span className="flex items-center gap-1.5 rounded-full border border-[color:var(--border)] px-3 py-1.5 font-medium muted">
          <Plus className="h-3.5 w-3.5" /> الإضافات
        </span>
      </div>

      {/* البيانات الأساسية */}
      <div className="card space-y-4 p-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium">نوع الحجز</label>
            <div className="flex h-10 overflow-hidden rounded-xl border border-[color:var(--border)]">
              <button
                type="button"
                onClick={() => setBookingType('individual')}
                className={`flex-1 text-xs font-medium cursor-pointer ${bookingType === 'individual' ? 'bg-sky-600 text-white' : 'text-[color:var(--muted)] hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                فردي
              </button>
              <button
                type="button"
                onClick={() => setBookingType('group')}
                className={`flex-1 text-xs font-medium cursor-pointer ${bookingType === 'group' ? 'bg-sky-600 text-white' : 'text-[color:var(--muted)] hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                جماعي
              </button>
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">الحالة</label>
            <div className="flex h-10 overflow-hidden rounded-xl border border-[color:var(--border)]">
              <button
                type="button"
                onClick={() => setStatus('confirmed')}
                className={`flex-1 text-xs font-medium cursor-pointer ${status === 'confirmed' ? 'bg-sky-600 text-white' : 'text-[color:var(--muted)] hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                مؤكد
              </button>
              <button
                type="button"
                onClick={() => setStatus('tentative')}
                className={`flex-1 text-xs font-medium cursor-pointer ${status === 'tentative' ? 'bg-sky-600 text-white' : 'text-[color:var(--muted)] hover:bg-slate-50 dark:hover:bg-slate-800'}`}
              >
                غير مؤكد
              </button>
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">
              غرض الزيارة <span className="text-rose-600">*</span>
            </label>
            <select value={purposeId} onChange={(e) => setPurposeId(e.target.value)} className={selectCls}>
              <option value="">اختر غرض الزيارة</option>
              {lookups.purposes?.filter((p) => p.is_active !== false).map((p) => (
                <option key={p.id} value={p.id}>{p.name_ar ?? p.name_en ?? p.code}</option>
              ))}
            </select>
          </div>
          <div className={showExternalRef ? 'sm:col-span-2' : ''}>
            <div className={showExternalRef ? 'grid gap-3 sm:grid-cols-2' : ''}>
              <div>
                <label className="mb-1.5 block text-xs font-medium">
                  مصدر الحجز <span className="text-rose-600">*</span>
                </label>
                <select value={sourceId} onChange={(e) => { setSourceId(e.target.value); if (e.target.value === '') setExternalRef(''); }} className={selectCls}>
                  <option value="">اختر مصدر الحجز</option>
                  {lookups.sources?.filter((s) => s.is_active !== false).map((s) => (
                    <option key={s.id} value={s.id}>{s.name_ar ?? s.name_en ?? s.code}</option>
                  ))}
                </select>
              </div>
              {showExternalRef && (
                <div>
                  <label className="mb-1.5 block text-xs font-medium">
                    رقم مصدر الحجز الخارجي
                  </label>
                  <input value={externalRef} onChange={(e) => setExternalRef(e.target.value)} placeholder="رقم مصدر الحجز الخارجي" className={inputCls} />
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium">نوع الإيجار</label>
            <select value={rentalMode} onChange={(e) => setRentalMode(e.target.value as any)} className={selectCls}>
              <option value="daily">يومي</option>
              <option value="monthly">شهري</option>
              <option value="yearly">سنوي</option>
            </select>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">
              <CalendarRange className="me-1 inline h-3.5 w-3.5" /> دخول في
            </label>
            <input type="date" value={checkIn} onChange={(e) => setCheckIn(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">خروج في</label>
            <input type="date" value={checkOut} min={checkIn} onChange={(e) => setCheckOut(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">المدة (ليالي)</label>
            <input
              type="number"
              min={1}
              value={nights}
              onChange={(e) => {
                const n = Math.max(1, Number(e.target.value) || 1);
                const d = new Date(`${checkIn}T00:00:00`);
                d.setDate(d.getDate() + n);
                const m = String(d.getMonth() + 1).padStart(2, '0');
                const day = String(d.getDate()).padStart(2, '0');
                setCheckOut(`${d.getFullYear()}-${m}-${day}`);
              }}
              className={inputCls}
            />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium">تاريخ الانتهاء (اختياري)</label>
            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">تمديد تلقائي</label>
            <button
              type="button"
              onClick={() => setAutoExtend((v) => !v)}
              className={`flex h-10 w-full items-center justify-between rounded-xl border border-[color:var(--border)] px-3 text-xs cursor-pointer ${autoExtend ? 'bg-teal-50 dark:bg-teal-900/30' : ''}`}
            >
              <span>{autoExtend ? 'مفعّل' : 'غير مفعّل'}</span>
              <span className={`flex h-5 w-9 items-center rounded-full p-0.5 transition-colors ${autoExtend ? 'bg-teal-600' : 'bg-slate-300 dark:bg-slate-600'}`}>
                <span className={`h-4 w-4 rounded-full bg-white transition-transform ${autoExtend ? '-translate-x-4' : ''}`} />
              </span>
            </button>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">البالغون</label>
            <input type="number" min={1} value={adults} onChange={(e) => setAdults(Math.max(1, Number(e.target.value) || 1))} className={inputCls} />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">الأطفال</label>
            <input type="number" min={0} value={children} onChange={(e) => setChildren(Math.max(0, Number(e.target.value) || 0))} className={inputCls} />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium">ملاحظات</label>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="ملاحظات الحجز..." className={inputCls} />
          </div>
        </div>
      </div>

      {/* الوحدة / الوحدات */}
      <div className="card p-5">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-bold">
          <BedDouble className="h-4 w-4 text-teal-600" /> الوحدة/الوحدات
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium muted dark:bg-slate-800">{picked.length} وحدة</span>
        </h2>
        <div className="overflow-x-auto rounded-xl border border-[color:var(--border)]">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-[color:var(--border)] bg-[color:var(--bg)] text-[11px] muted">
                <th className="px-3 py-2.5 text-right font-medium">رقم الوحدة</th>
                <th className="px-3 py-2.5 text-right font-medium">نوع الوحدة</th>
                <th className="px-3 py-2.5 text-right font-medium">الطابق</th>
                <th className="px-3 py-2.5 text-right font-medium">من</th>
                <th className="px-3 py-2.5 text-right font-medium">إلى</th>
                <th className="px-3 py-2.5 text-right font-medium">دخول في</th>
                <th className="px-3 py-2.5 text-right font-medium">خروج في</th>
                <th className="px-3 py-2.5 text-right font-medium">سعر الليلة (شامل الضريبة)</th>
                <th className="px-3 py-2.5 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {picked.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-3 py-6 text-center text-xs muted">لم تُختر وحدة بعد — اختر وحدة من القائمة أدناه</td>
                </tr>
              )}
              {picked.map((p) => {
                const q = quoteFor(p);
                return (
                  <tr key={p.unit_id} className="border-b border-[color:var(--border)] last:border-0">
                    <td className="px-3 py-2.5">
                      <div className="text-sm font-bold">{p.unit_code}</div>
                      <div className="text-[10px] muted">{p.branch_name ?? branchName(p.branch_id)}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs">{p.unit_type_name}</td>
                    <td className="px-3 py-2.5 text-xs">{p.floor_number ?? '—'}</td>
                    <td className="px-3 py-2.5">
                      <input
                        type="date"
                        value={p.from}
                        onChange={(e) => updatePicked(p.unit_id, { from: e.target.value })}
                        className="h-9 rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500"
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <input
                        type="date"
                        value={p.to}
                        min={p.from}
                        onChange={(e) => updatePicked(p.unit_id, { to: e.target.value })}
                        className="h-9 rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500"
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <input
                        type="time"
                        value={p.inTime}
                        onChange={(e) => updatePicked(p.unit_id, { inTime: e.target.value })}
                        className="h-9 w-[92px] rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500"
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <input
                        type="time"
                        value={p.outTime}
                        onChange={(e) => updatePicked(p.unit_id, { outTime: e.target.value })}
                        className="h-9 w-[92px] rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500"
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <label className="mb-1 block text-[9px] muted">شامل الضريبة</label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={p.rate}
                        onChange={(e) => updatePicked(p.unit_id, { rate: e.target.value })}
                        placeholder={q?.rate ? String(Math.round(q.rate * (1 + fin.vatRate))) : 'تلقائي'}
                        title="المبلغ شامل الضريبة: يُستخرج الصافي تلقائياً"
                        className="h-9 w-[96px] rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500"
                      />
                      {p.rate !== '' && !Number.isNaN(Number(p.rate)) && (
                        <div className="mt-0.5 text-[9px] muted">
                          صافي: {money(Math.round((Number(p.rate) / (1 + fin.vatRate)) * 100) / 100)}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <button
                        type="button"
                        onClick={() => removeUnit(p.unit_id)}
                        title="حذف الوحدة"
                        className="flex h-8 w-8 items-center justify-center rounded-lg text-rose-600 hover:bg-rose-50 cursor-pointer dark:hover:bg-rose-900/30"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {loadingUnits ? (
            <div className="h-10 w-64 skeleton rounded-xl" />
          ) : (
            <select value={addUnitId} onChange={(e) => setAddUnitId(e.target.value)} className={`${selectCls} max-w-xs`}>
              <option value="">اختر وحدة متاحة لإضافتها...</option>
              {available
                .filter((u) => !picked.some((p) => p.unit_id === (u.unit_id ?? u.id)))
                .map((u) => {
                  const id = u.unit_id ?? u.id;
                  return (
                    <option key={id} value={id}>
                      {u.unit_code ?? u.code} — {u.unit_type_name ?? ''} — {branchName(u.branch_id) || ''} {u.status === 'vacant_dirty' ? '(تحتاج تنظيف)' : ''}
                    </option>
                  );
                })}
            </select>
          )}
          <Button variant="outline" size="sm" disabled={!addUnitId} onClick={addUnit}>
            <Plus className="h-4 w-4" /> إضافة وحدة
          </Button>
        </div>
      </div>

      {/* العميل / العملاء */}
      <div className="card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-bold">
            <User className="h-4 w-4 text-violet-600" /> العميل/العملاء
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setGuestMode(guestMode === 'existing' ? null : 'existing')}
              className={`flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold cursor-pointer ${guestMode === 'existing' ? 'bg-sky-700 text-white' : 'bg-sky-600 text-white hover:bg-sky-700'}`}
            >
              <User className="h-3.5 w-3.5" /> اختر العميل الآن
            </button>
            <button
              type="button"
              onClick={() => setGuestMode(guestMode === 'quick' ? null : 'quick')}
              className={`flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold cursor-pointer ${guestMode === 'quick' ? 'bg-slate-700 text-white' : 'border border-[color:var(--border)] hover:bg-slate-50 dark:hover:bg-slate-800'}`}
            >
              <Users className="h-3.5 w-3.5" /> إضافة معلومات سريعة
            </button>
            <button
              type="button"
              onClick={() => setGuestMode(guestMode === 'new' ? null : 'new')}
              className={`flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold cursor-pointer ${guestMode === 'new' ? 'bg-violet-800 text-white' : 'border border-violet-300 text-violet-700 hover:bg-violet-50 dark:border-violet-800 dark:text-violet-300 dark:hover:bg-violet-900/30'}`}
            >
              <UserPlus className="h-3.5 w-3.5" /> إنشاء عميل جديد
            </button>
          </div>
        </div>

        {selectedGuest && (
          <div className="flex items-center justify-between rounded-xl border border-teal-300 bg-teal-50/70 px-4 py-3 dark:border-teal-800 dark:bg-teal-900/20">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-teal-600 text-white">
                <Check className="h-4 w-4" />
              </span>
              <div>
                <div className="text-sm font-semibold">{guestLabel(selectedGuest)}</div>
                <div className="text-[11px] muted" dir="ltr">
                  {selectedGuest.phone ?? selectedGuest.email ?? ''}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setSelectedGuest(null);
                setGuestQuery('');
              }}
              className="text-xs text-rose-600 hover:underline cursor-pointer"
            >
              إزالة
            </button>
          </div>
        )}

        {guestMode === 'existing' && !selectedGuest && (
          <div className="space-y-2">
            <div className="relative">
              <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 muted" />
              <input
                value={guestQuery}
                onChange={(e) => setGuestQuery(e.target.value)}
                placeholder="ابحث بالاسم أو الجوال أو رقم الهوية..."
                className={`${inputCls} pr-9`}
              />
            </div>
            <div className="max-h-60 space-y-1.5 overflow-y-auto">
              {guests.length === 0 && <div className="py-5 text-center text-xs muted">لا نتائج — جرّب البحث أو أنشئ عميلاً جديداً</div>}
              {guests.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => {
                    setSelectedGuest(g);
                    setGuestMode(null);
                  }}
                  className="flex w-full items-center justify-between rounded-xl border border-[color:var(--border)] px-4 py-2.5 text-right transition-colors hover:border-teal-400 cursor-pointer"
                >
                  <div>
                    <div className="text-sm font-medium">{guestLabel(g)}</div>
                    <div className="text-[11px] muted" dir="ltr">{g.phone ?? g.email ?? ''}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {guestMode === 'quick' && !selectedGuest && (
          <div className="grid gap-3 rounded-xl border border-dashed border-[color:var(--border)] p-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className="mb-1.5 block text-xs muted">الاسم الأول *</label>
              <input value={quickGuest.firstNameAr} onChange={(e) => setQuickGuest({ ...quickGuest, firstNameAr: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className="mb-1.5 block text-xs muted">اسم العائلة *</label>
              <input value={quickGuest.familyNameAr} onChange={(e) => setQuickGuest({ ...quickGuest, familyNameAr: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className="mb-1.5 block text-xs muted">الجوال</label>
              <input dir="ltr" value={quickGuest.phone} onChange={(e) => setQuickGuest({ ...quickGuest, phone: e.target.value })} placeholder="05xxxxxxxx" className={inputCls} />
            </div>
            <div>
              <label className="mb-1.5 block text-xs muted">رقم الهوية الوطنية</label>
              <input dir="ltr" value={quickGuest.idNumber} onChange={(e) => setQuickGuest({ ...quickGuest, idNumber: e.target.value })} placeholder="10 أرقام" className={inputCls} />
            </div>
          </div>
        )}

        {guestMode === 'new' && !selectedGuest && (
          <div className="space-y-4 rounded-xl border border-[color:var(--border)] p-4">
            {/* معلومات النزيل */}
            <div>
              <h3 className="mb-2 text-xs font-bold text-violet-700 dark:text-violet-300">معلومات النزيل</h3>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {nameFields.map((f) => (
                  <div key={f.key}>
                    <div className="mb-1.5 flex items-center justify-between gap-1">
                      <label className="text-xs muted">
                        {f.label} {f.required && <span className="text-rose-600">*</span>}
                      </label>
                      <button
                        type="button"
                        onClick={() => setEnOpen((s) => ({ ...s, [f.key]: !s[f.key] }))}
                        className="rounded-md bg-sky-600 px-1.5 py-0.5 text-[9px] font-semibold text-white cursor-pointer"
                      >
                        English
                      </button>
                    </div>
                    <input
                      value={newGuest[f.ar] as string}
                      onChange={(e) => setNewGuest({ ...newGuest, [f.ar]: e.target.value })}
                      placeholder={`ادخل ${f.label}`}
                      className={inputCls}
                    />
                    {enOpen[f.key] && (
                      <input
                        dir="ltr"
                        value={newGuest[f.en] as string}
                        onChange={(e) => setNewGuest({ ...newGuest, [f.en]: e.target.value })}
                        placeholder={`Enter ${f.key} name (EN)`}
                        className={`${inputCls} mt-1.5`}
                      />
                    )}
                  </div>
                ))}
                <div>
                  <label className="mb-1.5 block text-xs muted">الجنس <span className="text-rose-600">*</span></label>
                  <select value={newGuest.gender} onChange={(e) => setNewGuest({ ...newGuest, gender: e.target.value })} className={selectCls}>
                    <option value="">اختر الجنس</option>
                    <option value="male">ذكر</option>
                    <option value="female">أنثى</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">تاريخ الميلاد (ميلادي)</label>
                  <input type="date" value={newGuest.birthDate} onChange={(e) => setNewGuest({ ...newGuest, birthDate: e.target.value })} className={inputCls} />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">تاريخ الميلاد (هجري)</label>
                  <input
                    dir="ltr"
                    value={newGuest.birthDateHijri}
                    onChange={(e) => setNewGuest({ ...newGuest, birthDateHijri: e.target.value })}
                    placeholder="1410-11-14"
                    className={inputCls}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">تصنيف العميل</label>
                  <select value={newGuest.guestClass} onChange={(e) => setNewGuest({ ...newGuest, guestClass: e.target.value })} className={selectCls}>
                    {GUEST_CLASSES.map((x) => (
                      <option key={x.v} value={x.v}>{x.l}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">رقم لوحة المركبة</label>
                  <input value={newGuest.plateNumber} onChange={(e) => setNewGuest({ ...newGuest, plateNumber: e.target.value })} placeholder="1234 ABC" className={inputCls} />
                </div>
              </div>
            </div>

            {/* معلومات التحقق */}
            <div>
              <h3 className="mb-2 text-xs font-bold text-violet-700 dark:text-violet-300">معلومات التحقق</h3>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1.5 block text-xs muted">الجنسية <span className="text-rose-600">*</span></label>
                  <select value={newGuest.nationality} onChange={(e) => setNewGuest({ ...newGuest, nationality: e.target.value })} className={selectCls}>
                    {COUNTRIES.map((c) => (
                      <option key={c.c} value={c.c}>{c.n} ({c.c})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">نوع العميل <span className="text-rose-600">*</span></label>
                  <select value={newGuest.guestType} onChange={(e) => setNewGuest({ ...newGuest, guestType: e.target.value })} className={selectCls}>
                    {GUEST_TYPES.map((x) => (
                      <option key={x.v} value={x.v}>{x.l}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">نوع الهوية <span className="text-rose-600">*</span></label>
                  <select value={newGuest.idType} onChange={(e) => setNewGuest({ ...newGuest, idType: e.target.value })} className={selectCls}>
                    {ID_TYPES.map((x) => (
                      <option key={x.v} value={x.v}>{x.l}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">رقم الهوية <span className="text-rose-600">*</span></label>
                  <input dir="ltr" value={newGuest.idNumber} onChange={(e) => setNewGuest({ ...newGuest, idNumber: e.target.value })} placeholder="ادخل رقم الهوية" className={inputCls} />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">رقم النسخة</label>
                  <input dir="ltr" value={newGuest.idVersion} onChange={(e) => setNewGuest({ ...newGuest, idVersion: e.target.value })} placeholder="رقم النسخة" className={inputCls} />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">بلد الإصدار</label>
                  <select value={newGuest.issuingCountry} onChange={(e) => setNewGuest({ ...newGuest, issuingCountry: e.target.value })} className={selectCls}>
                    {COUNTRIES.map((c) => (
                      <option key={c.c} value={c.c}>{c.n} ({c.c})</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* بيانات الاتصال */}
            <div>
              <h3 className="mb-2 text-xs font-bold text-violet-700 dark:text-violet-300">بيانات الاتصال</h3>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1.5 block text-xs muted">رقم الجوال <span className="text-rose-600">*</span></label>
                  <div className="flex gap-1.5">
                    <select
                      value={newGuest.phoneCountryCode}
                      onChange={(e) => setNewGuest({ ...newGuest, phoneCountryCode: e.target.value })}
                      className="h-10 w-[92px] rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500 cursor-pointer"
                    >
                      <option value="+966">+966</option>
                      <option value="+971">+971</option>
                      <option value="+965">+965</option>
                      <option value="+974">+974</option>
                      <option value="+973">+973</option>
                      <option value="+968">+968</option>
                      <option value="+20">+20</option>
                    </select>
                    <input dir="ltr" value={newGuest.phone} onChange={(e) => setNewGuest({ ...newGuest, phone: e.target.value })} placeholder="5xxxxxxxx" className={inputCls} />
                  </div>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">البريد الإلكتروني</label>
                  <input dir="ltr" type="email" value={newGuest.email} onChange={(e) => setNewGuest({ ...newGuest, email: e.target.value })} placeholder="name@example.com" className={inputCls} />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">هاتف العمل</label>
                  <input dir="ltr" value={newGuest.workPhone} onChange={(e) => setNewGuest({ ...newGuest, workPhone: e.target.value })} placeholder="011xxxxxxx" className={inputCls} />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs muted">العنوان</label>
                  <input value={newGuest.address} onChange={(e) => setNewGuest({ ...newGuest, address: e.target.value })} placeholder="ادخل العنوان" className={inputCls} />
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={creatingGuest} onClick={() => void submitNewGuest()}>
                <UserPlus className="h-4 w-4" /> إنشاء ملف شخصي
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setNewGuest({ ...emptyNewGuest });
                  setGuestMode(null);
                }}
              >
                تجاهل
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* المالية والمدفوعات + الإضافات */}
      <div className="card space-y-4 p-5">
        <h2 className="flex items-center gap-2 text-sm font-bold">
          <Globe className="h-4 w-4 text-teal-600" /> المالية والمدفوعات
        </h2>

        {/* الخصم والغرامات */}
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium">الخصم</label>
            <div className="flex gap-1.5">
              <select
                value={discountType}
                onChange={(e) => setDiscountType(e.target.value as any)}
                className="h-10 w-[110px] rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs outline-none focus:border-teal-500 cursor-pointer"
              >
                <option value="">بدون</option>
                <option value="percent">نسبة %</option>
                <option value="amount">مبلغ</option>
              </select>
              <input
                type="number"
                min={0}
                disabled={!discountType}
                value={discountValue}
                onChange={(e) => setDiscountValue(e.target.value)}
                placeholder="0"
                className={inputCls}
              />
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">الغرامات</label>
            <input type="number" min={0} value={penaltyTotal} onChange={(e) => setPenaltyTotal(e.target.value)} placeholder="0" className={inputCls} />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium">نسبة الضريبة (من نظام الأسعار)</label>
            <div className="flex h-10 items-center rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm font-semibold">
              {Math.round(fin.vatRate * 100)}%
            </div>
          </div>
        </div>

        {/* الإضافات */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-bold">الإضافات (خدمات)</h3>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setAddons((prev) => [...prev, { description: '', quantity: '1', unit_price: '', tax_rate: '15' }])}
            >
              <Plus className="h-3.5 w-3.5" /> إضافة خدمة
            </Button>
          </div>
          {addons.length === 0 ? (
            <p className="rounded-xl border border-dashed border-[color:var(--border)] px-3 py-3 text-center text-[11px] muted">لا توجد إضافات</p>
          ) : (
            <div className="space-y-2">
              {addons.map((a, i) => (
                <div key={i} className="grid gap-2 sm:grid-cols-12">
                  <input
                    value={a.description}
                    onChange={(e) => setAddons((prev) => prev.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))}
                    placeholder="وصف الخدمة (مثال: إفطار، نقل مطار...)"
                    className={`${inputCls} sm:col-span-6`}
                  />
                  <input
                    type="number"
                    min={1}
                    value={a.quantity}
                    onChange={(e) => setAddons((prev) => prev.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))}
                    placeholder="الكمية"
                    className={`${inputCls} sm:col-span-2`}
                  />
                  <input
                    type="number"
                    min={0}
                    value={a.unit_price}
                    onChange={(e) => setAddons((prev) => prev.map((x, j) => (j === i ? { ...x, unit_price: e.target.value } : x)))}
                    placeholder="السعر"
                    className={`${inputCls} sm:col-span-2`}
                  />
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={a.tax_rate}
                    onChange={(e) => setAddons((prev) => prev.map((x, j) => (j === i ? { ...x, tax_rate: e.target.value } : x)))}
                    placeholder="ضريبة %"
                    className={`${inputCls} sm:col-span-1`}
                  />
                  <button
                    type="button"
                    onClick={() => setAddons((prev) => prev.filter((_, j) => j !== i))}
                    className="flex h-10 items-center justify-center rounded-xl text-rose-600 hover:bg-rose-50 cursor-pointer sm:col-span-1 dark:hover:bg-rose-900/30"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* الملخص المالي */}
        <div className="grid grid-cols-2 gap-2 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] p-3 sm:grid-cols-4 lg:grid-cols-7">
          {[
            { l: 'الإيجار', v: fin.rent },
            { l: 'الخصم', v: fin.discount },
            { l: 'الإضافات', v: fin.addonsTotal },
            { l: 'الغرامات', v: fin.penalty },
            { l: 'المجموع الجزئي', v: fin.subtotal },
            { l: 'الضريبة', v: fin.vatAmount },
            { l: 'المجموع', v: fin.total },
          ].map((x, i) => (
            <div key={x.l} className={`px-2 py-1 text-center ${i === 6 ? 'font-bold text-teal-700 dark:text-teal-300' : ''}`}>
              <div className="text-[10px] muted">{x.l}</div>
              <div className="mt-0.5 text-sm font-semibold">{money(x.v)}</div>
            </div>
          ))}
        </div>
        <p className="text-[10px] muted">
          * الأرقام أعلاه تقديرية للمعاينة وتعتمد القيم النهائية على نظام الأسعار عند الحفظ (الليالي: {nights} — التاريخ: {checkIn} ← {checkOut}).
          سعر الليلة اليدوي يُدخل <b>شاملاً الضريبة</b> ويُستخرج الصافي تلقائياً قبل الحفظ.
        </p>

        {/* الأزرار */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--border)] pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={busy} onClick={() => void submit(false)}>
              <Check className="h-4 w-4" /> {busy ? 'جارٍ الحفظ...' : 'حفظ الحجز'}
            </Button>
            <Button
              disabled={busy}
              onClick={() => void submit(true)}
              className="border border-emerald-500 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-900/20 dark:text-emerald-300"
              variant="outline"
            >
              <Check className="h-4 w-4" /> تسجيل دخول
            </Button>
          </div>
          <Button variant="outline" className="border-rose-300 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20" onClick={() => router.push('/reservations')}>
            تجاهل
          </Button>
        </div>
      </div>

      {/* الشركة المتعاقدة */}
      <div className="card space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-bold">
            <Building2 className="h-4 w-4 text-teal-600" /> الشركة المتعاقدة <span className="text-[11px] font-normal muted">(اختياري — للحجوزات التعاقدية)</span>
          </h2>
          <button
            type="button"
            onClick={() => setCompanyPickerOpen(true)}
            className="flex h-9 items-center gap-1.5 rounded-xl border border-teal-500/50 bg-teal-50/60 px-3 text-xs font-semibold text-teal-700 hover:bg-teal-100 dark:bg-teal-900/20 dark:text-teal-300 cursor-pointer"
          >
            <Building2 className="h-3.5 w-3.5" /> اختر شركة متعاقدة
          </button>
        </div>
        {company && (
          <div className="flex items-center justify-between rounded-xl border border-teal-300 bg-teal-50/70 px-4 py-3 dark:border-teal-800 dark:bg-teal-900/20">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-full bg-teal-600 text-white">
                <Building2 className="h-4 w-4" />
              </span>
              <div>
                <div className="text-sm font-semibold">{company.name_ar}</div>
                <div className="text-[11px] muted">الشركة المتعاقدة للحجز</div>
              </div>
            </div>
            <button type="button" onClick={() => setCompany(null)} className="text-xs font-semibold text-rose-600 hover:underline cursor-pointer">إزالة</button>
          </div>
        )}
      </div>

      <CompanyPicker
        open={companyPickerOpen}
        onClose={() => setCompanyPickerOpen(false)}
        onPick={(c) => setCompany({ id: c.id, name_ar: c.name_ar })}
      />
    </div>
  );
}
