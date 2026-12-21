'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import {
  LayoutDashboard,
  CalendarDays,
  BedDouble,
  Sparkles,
  Wallet,
  Users,
  BarChart3,
  ScrollText,
  Plug,
  Settings,
  Search,
  Moon,
  Sun,
  LogOut,
  Menu,
  X,
  Bell,
  Building2,
  ShieldCheck,
  ChevronDown,
  Check,
} from 'lucide-react';
import { useAuth } from '@/app/providers';
import { Button } from '@/components/ui/button';
import { api, getActiveBranchId, setActiveBranchId } from '@/lib/api';

const nav = [
  { href: '/dashboard', label: 'لوحة المعلومات', icon: LayoutDashboard },
  { href: '/reservations', label: 'الحجوزات', icon: CalendarDays },
  { href: '/units', label: 'حالة الوحدات', icon: BedDouble },
  { href: '/housekeeping', label: 'خدمة الغرف', icon: Sparkles },
  { href: '/finance', label: 'المالية', icon: Wallet },
  { href: '/guests', label: 'العملاء', icon: Users },
  { href: '/reports', label: 'التقارير', icon: BarChart3 },
  { href: '/audit', label: 'السجلات', icon: ScrollText },
  { href: '/integrations', label: 'التكاملات', icon: Plug },
  { href: '/settings', label: 'الإعدادات', icon: Settings },
];

const navAliases: Record<string, string> = {
  '/dashboard': 'dashboard home kpi إشغال ايراد لوحة',
  '/reservations': 'reservations bookings حجوزات حجز',
  '/units': 'units rooms حالة الوحدات غرف',
  '/housekeeping': 'housekeeping cleaning تنظيف خدمة الغرف',
  '/finance': 'finance invoices receipts vouchers مالية فواتير سندات',
  '/guests': 'guests crm customers عملاء نزلاء',
  '/reports': 'reports analytics تقارير إشغال',
  '/audit': 'audit logs logs سجلات تدقيق',
  '/integrations': 'integrations تكاملات',
  '/settings': 'settings users roles branches إعدادات مستخدمين أدوار فروع',
};

const quickActions = [
  { href: '/reservations/new', label: 'حجز جديد', icon: CalendarDays },
  { href: '/housekeeping', label: 'إنشاء مهمة تنظيف', icon: Sparkles },
  { href: '/finance', label: 'إنشاء فاتورة / سند', icon: Wallet },
  { href: '/settings', label: 'مستخدم جديد', icon: Users },
];

export function LayoutShell({ children }: { children: React.ReactNode }) {
  const { user, loading, logout } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const [dark, setDark] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [guestHits, setGuestHits] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchOptions, setBranchOptions] = useState<Array<{ id: string; name_ar: string }>>([]);

  useEffect(() => {
    const saved = localStorage.getItem('malaz.theme');
    const isDark = saved === 'dark';
    setDark(isDark);
    document.documentElement.classList.toggle('dark', isDark);
  }, []);

  useEffect(() => {
    if (!loading && !user && pathname !== '/login') router.replace('/login');
  }, [loading, user, pathname, router]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
      if (e.key === 'Escape') setCmdOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!cmdOpen) {
      setGuestHits([]);
      return;
    }
    const q = query.trim();
    if (q.length < 2) {
      setGuestHits([]);
      return;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await api.guests({ search: q, pageSize: '6' });
        setGuestHits(res.rows ?? []);
      } catch {
        setGuestHits([]);
      } finally {
        setSearching(false);
      }
    }, 220);
    return () => clearTimeout(t);
  }, [cmdOpen, query]);

  // قائمة الفروع لكل من يملك صلاحية dashboard.view (لوحة المقارنة) — غير ذلك تُعرض الإسنادات فقط
  // (الـ useEffect يجب أن يسبق أي return مبكر — قواعد الـ Hooks)
  useEffect(() => {
    if (!user) return;
    const isOwner = Boolean(user.user?.is_owner);
    const hasBranchesView = isOwner || (user.permissions ?? []).includes('dashboard.view');
    if (!hasBranchesView) return;
    let alive = true;
    api.branches()
      .then((b) => {
        if (!alive) return;
        const rows: any[] = (b as any)?.data ?? (b as any)?.rows ?? [];
        setBranchOptions(rows.map((r) => ({ id: r.id, name_ar: r.name_ar ?? r.name ?? '' })).filter((r) => r.id));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [user]);

  const toggleDark = () => {
    const next = !dark;
    setDark(next);
    localStorage.setItem('malaz.theme', next ? 'dark' : 'light');
    document.documentElement.classList.toggle('dark', next);
  };

  if (pathname === '/login') return <>{children}</>;
  if (loading || !user) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-teal-600 border-t-transparent" />
      </div>
    );
  }

  const profile = user.user;
  const role = user.assignments?.[0];
  const assignments: any[] = user.assignments ?? [];
  const allBranches = Boolean(user.all_branches) || assignments.some((a) => a.all_branches);
  const activeBranchId = getActiveBranchId();
  const activeAssignment = assignments.find((a) => a.branch_id === activeBranchId) ?? null;
  const branchLabel = activeAssignment?.branch_name ?? branchOptions.find((b) => b.id === activeBranchId)?.name_ar ?? (allBranches ? 'كل الفروع' : role?.branch_name ?? 'الفروع');
  const pickBranch = (branchId: string | null) => {
    setActiveBranchId(branchId);
    setBranchOpen(false);
    // إعادة تحميل الصفحة لتُجلب كل البيانات ضمن سياق الفرع الجديد
    window.location.reload();
  };

  const q = query.trim().toLowerCase();
  const filteredNav = nav.filter((n) => {
    if (!q) return true;
    const hay = `${n.label} ${navAliases[n.href] ?? ''} ${n.href}`.toLowerCase();
    return hay.includes(q);
  });
  const filteredActions = q ? quickActions.filter((a) => `${a.label} ${a.href}`.toLowerCase().includes(q)) : quickActions;
  const closeAndGo = () => {
    setCmdOpen(false);
    setQuery('');
  };

  return (
    <div className="flex min-h-screen">
      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 right-0 z-40 w-64 shrink-0 border-l border-[color:var(--border)] bg-[color:var(--surface)] transition-transform lg:static lg:translate-x-0 ${
          mobileOpen ? 'translate-x-0' : 'translate-x-full lg:translate-x-0'
        }`}
      >
        <div className="flex h-16 items-center gap-2.5 border-b border-[color:var(--border)] px-5">
          <div className="grad-brand flex h-9 w-9 items-center justify-center rounded-xl text-white shadow-sm">
            <Building2 className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-bold leading-tight">ملاذ فاخر</div>
            <div className="text-[10px] font-medium tracking-wide muted">MALAZ FAKHER</div>
          </div>
        </div>
        <nav className="space-y-1 p-3">
          {nav.map((item) => {
            const active = pathname === item.href || pathname.startsWith(item.href + '/');
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileOpen(false)}
                className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${
                  active
                    ? 'bg-teal-50 text-teal-800 dark:bg-teal-900/30 dark:text-teal-200'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800/60'
                }`}
              >
                <Icon className="h-[18px] w-[18px]" />
                {item.label}
                {active && <span className="mr-auto h-1.5 w-1.5 rounded-full bg-teal-600" />}
              </Link>
            );
          })}
        </nav>
        <div className="absolute bottom-0 left-0 right-0 border-t border-[color:var(--border)] p-3">
          <div className="flex items-center gap-3 rounded-xl px-3 py-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-teal-600 to-amber-500 text-sm font-bold text-white">
              {(profile.full_name_ar ?? profile.email).slice(0, 1)}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold">{profile.full_name_ar ?? profile.email}</div>
              <div className="truncate text-[11px] muted">{role?.role_name ?? role?.role_code ?? ''}</div>
            </div>
            <button onClick={() => void logout()} className="rounded-lg p-1.5 muted hover:bg-rose-50 hover:text-rose-600 cursor-pointer" title="تسجيل الخروج">
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      {mobileOpen && <div className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={() => setMobileOpen(false)} />}

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-[color:var(--border)] bg-[color:var(--surface)]/85 px-4 backdrop-blur lg:px-6">
          <button className="rounded-lg p-2 hover:bg-slate-100 dark:hover:bg-slate-800 lg:hidden" onClick={() => setMobileOpen(true)}>
            <Menu className="h-5 w-5" />
          </button>
          <button
            onClick={() => setCmdOpen(true)}
            className="flex h-10 flex-1 items-center gap-2 rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm muted hover:border-teal-500/50 transition-colors lg:max-w-md cursor-pointer"
          >
            <Search className="h-4 w-4" />
            <span>بحث شامل...</span>
            <kbd className="mr-auto hidden rounded-md border border-[color:var(--border)] bg-[color:var(--surface)] px-1.5 py-0.5 text-[10px] font-sans lg:inline-flex">Ctrl K</kbd>
          </button>
          <div className="mr-auto flex items-center gap-2">
            <Button variant="ghost" size="icon" onClick={toggleDark} title="الوضع الداكن/الفاتح">
              {dark ? <Sun className="h-[18px] w-[18px]" /> : <Moon className="h-[18px] w-[18px]" />}
            </Button>
            <div className="relative hidden sm:block">
              <button
                onClick={() => setBranchOpen((v) => !v)}
                className="flex items-center gap-2 rounded-xl border border-[color:var(--border)] px-3 py-2 hover:border-teal-500/50 transition-colors cursor-pointer"
                title="تبديل الفرع"
              >
                <ShieldCheck className="h-4 w-4 text-teal-600" />
                <span className="text-xs font-medium">{branchLabel}</span>
                <ChevronDown className="h-3.5 w-3.5 muted" />
              </button>
              {branchOpen && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setBranchOpen(false)} />
                  <div className="absolute left-0 top-full z-40 mt-1.5 w-64 overflow-hidden rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] shadow-lg">
                    <div className="border-b border-[color:var(--border)] px-3 py-2 text-[10px] font-semibold muted">اختر الفرع</div>
                    <div className="max-h-72 overflow-y-auto p-1.5">
                      {allBranches && (
                        <button
                          onClick={() => pickBranch(null)}
                          className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <span>كل الفروع</span>
                          {!activeBranchId && <Check className="h-3.5 w-3.5 text-teal-600" />}
                        </button>
                      )}
                      {assignments.map((a) => (
                        <button
                          key={a.branch_id}
                          onClick={() => pickBranch(a.branch_id)}
                          className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <span className="truncate">{a.branch_name}</span>
                          {activeBranchId === a.branch_id && <Check className="h-3.5 w-3.5 shrink-0 text-teal-600" />}
                        </button>
                      ))}
                      {allBranches &&
                        branchOptions
                          .filter((b) => !assignments.some((a) => a.branch_id === b.id))
                          .map((b) => (
                            <button
                              key={b.id}
                              onClick={() => pickBranch(b.id)}
                              className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                              <span className="truncate">{b.name_ar}</span>
                              {activeBranchId === b.id && <Check className="h-3.5 w-3.5 shrink-0 text-teal-600" />}
                            </button>
                          ))}
                      {assignments.length === 0 && branchOptions.length === 0 && (
                        <div className="px-3 py-3 text-center text-xs muted">لا توجد فروع مسندة</div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6">{children}</main>
      </div>

      {/* Command palette */}
      {cmdOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-24" onClick={() => setCmdOpen(false)}>
          <div className="card w-full max-w-xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 border-b border-[color:var(--border)] px-4">
              <Search className="h-4 w-4 muted" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="ابحث عن صفحة أو إجراء..."
                className="h-12 flex-1 bg-transparent text-sm outline-none"
              />
              <button onClick={() => setCmdOpen(false)} className="rounded-lg p-1.5 muted hover:bg-slate-100 cursor-pointer"><X className="h-4 w-4" /></button>
            </div>
            <div className="max-h-96 overflow-auto p-2">
              {filteredNav.length === 0 && filteredActions.length === 0 && guestHits.length === 0 && !searching && (
                <div className="p-4 text-center text-sm muted">لا نتائج</div>
              )}
              {filteredNav.length > 0 && (
                <div className="px-3 pb-1 pt-2 text-[10px] font-semibold muted">الصفحات</div>
              )}
              {filteredNav.map((n) => {
                const Icon = n.icon;
                return (
                  <Link
                    key={n.href}
                    href={n.href}
                    onClick={closeAndGo}
                    className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Icon className="h-4 w-4 text-teal-600" />
                    {n.label}
                  </Link>
                );
              })}
              {filteredActions.length > 0 && (
                <div className="px-3 pb-1 pt-3 text-[10px] font-semibold muted">إجراءات سريعة</div>
              )}
              {filteredActions.map((a) => {
                const Icon = a.icon;
                return (
                  <Link
                    key={a.href + a.label}
                    href={a.href}
                    onClick={closeAndGo}
                    className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Icon className="h-4 w-4 text-amber-600" />
                    {a.label}
                  </Link>
                );
              })}
              {guestHits.length > 0 && (
                <div className="px-3 pb-1 pt-3 text-[10px] font-semibold muted">العملاء</div>
              )}
              {guestHits.map((g) => (
                <Link
                  key={g.id}
                  href={`/guests?search=${encodeURIComponent(g.full_name_ar ?? g.first_name_ar ?? g.phone ?? '')}`}
                  onClick={closeAndGo}
                  className="flex items-center justify-between rounded-xl px-3 py-2.5 text-sm hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <span className="flex items-center gap-3">
                    <Users className="h-4 w-4 text-sky-600" />
                    {g.full_name_ar ?? `${g.first_name_ar ?? ''} ${g.family_name_ar ?? ''}`}
                  </span>
                  <span className="text-[11px] muted" dir="ltr">{g.phone ?? ''}</span>
                </Link>
              ))}
              {searching && <div className="px-3 py-2 text-xs muted">جارٍ البحث...</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
