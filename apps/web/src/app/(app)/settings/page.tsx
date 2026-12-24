'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Building2, Check, KeyRound, Plus, RefreshCw, Search, Shield, Trash2, UserPlus, Users, X } from 'lucide-react';
import { api } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

type TabKey = 'users' | 'roles' | 'branches' | 'account';
type Status = 'active' | 'inactive' | 'suspended' | 'locked';

interface Assignment {
  assignmentId?: string;
  branchId: string;
  roleId: string;
  allBranches?: boolean;
  isPrimary?: boolean;
  branchName?: string;
  branchCode?: string;
  roleName?: string;
  roleCode?: string;
}
interface UserRow {
  id: string;
  email: string;
  full_name_ar: string | null;
  full_name_en: string | null;
  phone: string | null;
  status: Status;
  is_owner: boolean;
  assignments?: Assignment[];
  role_assignments?: Assignment[];
  last_login_at?: string | null;
}
interface RoleRow {
  id: string;
  code: string;
  name_ar: string;
  name_en?: string | null;
  description?: string | null;
  is_system: boolean;
  max_discount_percent?: number;
  max_discount_amount?: number;
  permissions?: string[];
  permissions_count?: number;
  users_count?: number;
}
interface BranchRow {
  id: string;
  code: string;
  name_ar: string;
  name_en?: string | null;
  city?: string | null;
  branch_type?: string;
  vat_number?: string | null;
  phone?: string | null;
  email?: string | null;
  check_in_time?: string;
  check_out_time?: string;
  currency?: string;
  is_active?: boolean;
  is_default?: boolean;
  units_count?: number;
  users_count?: number;
  contract?: { policies?: Array<{ title: string; items: string[] }> } | null;
  /** الاسم القادم من /branches (contract_settings) — يُطبَّع إلى contract */
  contract_settings?: { policies?: Array<{ title: string; items: string[] }> } | null;
}
interface PermissionRow {
  id: string;
  code: string;
  module: string;
  name_ar: string;
}

const tabs: Array<{ key: TabKey; label: string; icon: typeof Users }> = [
  { key: 'users', label: 'المستخدمون', icon: Users },
  { key: 'roles', label: 'الأدوار والصلاحيات', icon: Shield },
  { key: 'branches', label: 'الفروع', icon: Building2 },
  { key: 'account', label: 'حسابي', icon: KeyRound },
];

const STATUS_LABEL: Record<Status, string> = { active: 'نشط', inactive: 'معطّل', suspended: 'موقوف', locked: 'مقيد' };
const STATUS_TONE: Record<Status, 'emerald' | 'slate' | 'amber' | 'rose'> = {
  active: 'emerald', inactive: 'slate', suspended: 'amber', locked: 'rose',
};

/** دمج مصفوفتي الإسنادتين الممكنتين من الخادم */
function userAssignments(u: UserRow): Assignment[] {
  return u.assignments ?? u.role_assignments ?? [];
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="card max-h-[90vh] w-full max-w-2xl overflow-y-auto p-5" onClick={(e) => e.stopPropagation()}>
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

const inputCls =
  'h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] px-3 text-sm outline-none focus:border-teal-500';
const labelCls = 'mb-1 block text-xs font-medium muted';

export default function SettingsPage() {
  const [tab, setTab] = useState<TabKey>('users');
  const [users, setUsers] = useState<UserRow[]>([]);
  const [roles, setRoles] = useState<RoleRow[]>([]);
  const [branches, setBranches] = useState<BranchRow[]>([]);
  const [catalog, setCatalog] = useState<PermissionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [userSearch, setUserSearch] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [u, r, b, p] = await Promise.all([api.users({ pageSize: '100' }), api.roles(), api.branches(), api.permissionsCatalog()]);
      setUsers(u.data ?? u.rows ?? []);
      setRoles(r.data ?? r.rows ?? []);
      setBranches(b.data ?? b.rows ?? []);
      setCatalog(Array.isArray(p) ? p : (p as any)?.data ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'تعذّر تحميل الإعدادات');
      toast(e?.message ?? 'تعذّر تحميل الإعدادات', 'err');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) =>
      [u.email, u.full_name_ar, u.full_name_en, u.phone].some((v) => (v ?? '').toLowerCase().includes(q)),
    );
  }, [users, userSearch]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">الإعدادات</h1>
          <p className="mt-1 text-sm muted">المستخدمون والأدوار والصلاحيات والفروع</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> تحديث
        </Button>
      </div>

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

      {error && (
        <div className="card flex items-center justify-between gap-3 border-rose-200 p-4 text-sm text-rose-700 dark:border-rose-900 dark:text-rose-300">
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={() => void load()}>إعادة المحاولة</Button>
        </div>
      )}

      {tab === 'users' && (
        <UsersTab
          users={filteredUsers}
          allUsers={users}
          roles={roles}
          branches={branches}
          loading={loading}
          search={userSearch}
          onSearch={setUserSearch}
          onReload={load}
        />
      )}
      {tab === 'roles' && <RolesTab roles={roles} catalog={catalog} loading={loading} onReload={load} />}
      {tab === 'branches' && <BranchesTab branches={branches} loading={loading} onReload={load} />}
      {tab === 'account' && <AccountTab />}
    </div>
  );
}

/** تبويب حسابي — تغيير كلمة المرور مع إبقاء الجلسة الحالية نشطة */
function AccountTab() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (newPassword.length < 10) return toast('كلمة المرور الجديدة يجب أن تكون 10 أحرف على الأقل', 'err');
    if (newPassword !== confirm) return toast('كلمتا المرور غير متطابقتين', 'err');
    setBusy(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      toast('تم تغيير كلمة المرور بنجاح ✓', 'ok');
      setCurrentPassword('');
      setNewPassword('');
      setConfirm('');
    } catch (e: any) {
      toast(e?.code === 'INVALID_CREDENTIALS' ? 'كلمة المرور الحالية غير صحيحة' : (e?.code === 'PASSWORD_REUSE' ? 'لا يمكن إعادة استخدام كلمة المرور الحالية' : (e?.message ?? 'تعذّر تغيير كلمة المرور')), 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card max-w-lg p-6">
      <h2 className="text-lg font-bold">تغيير كلمة المرور</h2>
      <p className="mt-1 mb-5 text-xs muted">ستبقى جلستك الحالية نشطة — وستحتاج الأجهزة الأخرى لكلمة المرور الجديدة.</p>
      <div className="space-y-4">
        <div>
          <label className={labelCls}>كلمة المرور الحالية</label>
          <input type="password" dir="ltr" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} className={inputCls} placeholder="••••••••" />
        </div>
        <div>
          <label className={labelCls}>كلمة المرور الجديدة (10 أحرف على الأقل)</label>
          <input type="password" dir="ltr" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className={inputCls} placeholder="••••••••••" />
        </div>
        <div>
          <label className={labelCls}>تأكيد كلمة المرور الجديدة</label>
          <input type="password" dir="ltr" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={inputCls} placeholder="••••••••••" />
        </div>
        <Button onClick={() => void submit()} disabled={busy}>
          {busy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <KeyRound className="h-4 w-4" />}
          حفظ كلمة المرور الجديدة
        </Button>
      </div>
    </div>
  );
}

/* ─────────────────────────── المستخدمون ─────────────────────────── */
function UsersTab(props: {
  users: UserRow[];
  allUsers: UserRow[];
  roles: RoleRow[];
  branches: BranchRow[];
  loading: boolean;
  search: string;
  onSearch: (s: string) => void;
  onReload: () => Promise<void>;
}) {
  const { users, roles, branches, loading, search, onSearch, onReload } = props;
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null);

  return (
    <div className="space-y-4">
      <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="relative min-w-[240px] flex-1">
          <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 muted" />
          <input
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="الاسم أو البريد أو الجوال..."
            className="h-10 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--bg)] pr-9 pl-3 text-sm outline-none focus:border-teal-500"
          />
        </div>
        <Button size="sm" onClick={() => setEditing('new')}>
          <UserPlus className="h-4 w-4" /> مستخدم جديد
        </Button>
      </div>

      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-[color:var(--border)] text-xs text-slate-500">
                <th className="px-4 py-3 text-right font-medium">المستخدم</th>
                <th className="px-4 py-3 text-right font-medium">البريد</th>
                <th className="px-4 py-3 text-right font-medium">الأدوار / الفروع</th>
                <th className="px-4 py-3 text-right font-medium">الحالة</th>
                <th className="px-4 py-3 text-right font-medium">إجراء</th>
              </tr>
            </thead>
            <tbody>
              {loading && Array.from({ length: 5 }).map((_, i) => (
                <tr key={i} className="border-b border-[color:var(--border)]">
                  <td colSpan={5} className="px-4 py-3"><div className="h-5 w-full skeleton rounded" /></td>
                </tr>
              ))}
              {!loading && users.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-12 text-center text-sm muted">لا يوجد مستخدمون مطابقون</td></tr>
              )}
              {!loading && users.map((u) => {
                const asg = userAssignments(u);
                return (
                  <tr key={u.id} className="border-b border-[color:var(--border)] last:border-0 hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3.5">
                      <div className="text-xs font-semibold">{u.full_name_ar ?? u.full_name_en ?? '—'}</div>
                      {u.is_owner && <Badge tone="violet">مالك</Badge>}
                    </td>
                    <td className="px-4 py-3.5 text-xs" dir="ltr">{u.email}</td>
                    <td className="px-4 py-3.5">
                      <div className="flex flex-wrap gap-1">
                        {asg.length === 0 && <span className="text-[11px] muted">بلا إسناد</span>}
                        {asg.slice(0, 4).map((a, i) => (
                          <Badge key={a.assignmentId ?? i} tone="teal">
                            {(a.roleName ?? a.roleCode ?? '—')}{a.branchCode ? ` · ${a.branchCode}` : ''}
                          </Badge>
                        ))}
                        {asg.length > 4 && <Badge tone="slate">+{asg.length - 4}</Badge>}
                      </div>
                    </td>
                    <td className="px-4 py-3.5">
                      <Badge tone={STATUS_TONE[u.status] ?? 'slate'}>{STATUS_LABEL[u.status] ?? u.status}</Badge>
                    </td>
                    <td className="px-4 py-3.5">
                      <Button variant="ghost" size="sm" onClick={() => setEditing(u)}>إدارة</Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {editing && (
        <UserDialog
          user={editing === 'new' ? null : editing}
          roles={roles}
          branches={branches}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await onReload();
          }}
        />
      )}
    </div>
  );
}

function UserDialog({
  user,
  roles,
  branches,
  onClose,
  onSaved,
}: {
  user: UserRow | null;
  roles: RoleRow[];
  branches: BranchRow[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const isNew = !user;
  const [fullNameAr, setFullNameAr] = useState(user?.full_name_ar ?? '');
  const [fullNameEn, setFullNameEn] = useState(user?.full_name_en ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [phone, setPhone] = useState(user?.phone ?? '');
  const [password, setPassword] = useState('');
  const [assignments, setAssignments] = useState<Array<{ branchId: string; roleId: string; allBranches: boolean; isPrimary: boolean }>>(
    () => (user ? userAssignments(user).map((a) => ({ branchId: a.branchId, roleId: a.roleId, allBranches: !!a.allBranches, isPrimary: !!a.isPrimary })) : []),
  );
  const [busy, setBusy] = useState(false);

  const addAssignment = () => {
    const b = branches[0]?.id ?? '';
    const r = roles[0]?.id ?? '';
    if (!b || !r) return;
    setAssignments((prev) => [...prev, { branchId: b, roleId: r, allBranches: false, isPrimary: prev.length === 0 }]);
  };

  const save = async () => {
    setBusy(true);
    try {
      if (isNew) {
        const body: Record<string, unknown> = {
          email: email.trim(),
          fullNameAr: fullNameAr.trim(),
          ...(fullNameEn.trim() ? { fullNameEn: fullNameEn.trim() } : {}),
          ...(phone.trim() ? { phone: phone.trim() } : {}),
          ...(password ? { password } : {}),
          roleAssignments: assignments,
        };
        const res = await api.createUser(body);
        if (res?.temporaryPassword) {
          toast(`أنشئ المستخدم — كلمة المرور المؤقتة: ${res.temporaryPassword}`, 'ok');
        } else {
          toast('أنشئ المستخدم بنجاح', 'ok');
        }
      } else if (user) {
        const patch: Record<string, unknown> = {};
        if (fullNameAr.trim() !== (user.full_name_ar ?? '')) patch.fullNameAr = fullNameAr.trim();
        if (fullNameEn.trim() !== (user.full_name_en ?? '')) patch.fullNameEn = fullNameEn.trim();
        if (phone.trim() !== (user.phone ?? '')) patch.phone = phone.trim();
        if (Object.keys(patch).length) await api.updateUser(user.id, patch);
        await api.replaceUserRoles(user.id, assignments);
        toast('حُفظت بيانات المستخدم', 'ok');
      }
      await onSaved();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حفظ المستخدم', 'err');
    } finally {
      setBusy(false);
    }
  };

  const setStatus = async (status: Status) => {
    if (!user) return;
    setBusy(true);
    try {
      await api.setUserStatus(user.id, status);
      toast('تحديث الحالة تم', 'ok');
      await onSaved();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر تغيير الحالة', 'err');
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async () => {
    if (!user) return;
    setBusy(true);
    try {
      const res = await api.resetUserPassword(user.id);
      toast(`كلمة مرور مؤقتة: ${res?.temporaryPassword ?? 'تمت'}`, 'ok');
      await onSaved();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إعادة تعيين كلمة المرور', 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={isNew ? 'مستخدم جديد' : `إدارة المستخدم — ${user?.full_name_ar ?? user?.email}`} onClose={onClose}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls}>الاسم بالعربية</label>
            <input value={fullNameAr} onChange={(e) => setFullNameAr(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>الاسم بالإنجليزية</label>
            <input value={fullNameEn} onChange={(e) => setFullNameEn(e.target.value)} className={inputCls} dir="ltr" />
          </div>
          <div>
            <label className={labelCls}>البريد الإلكتروني</label>
            <input value={email} onChange={(e) => setEmail(e.target.value)} disabled={!isNew} className={inputCls} dir="ltr" />
          </div>
          <div>
            <label className={labelCls}>الجوال</label>
            <input value={phone ?? ''} onChange={(e) => setPhone(e.target.value)} className={inputCls} dir="ltr" />
          </div>
          {isNew && (
            <div className="sm:col-span-2">
              <label className={labelCls}>كلمة المرور (اتركها فارغة لتوليد كلمة مؤقتة)</label>
              <input value={password} onChange={(e) => setPassword(e.target.value)} type="password" className={inputCls} dir="ltr" />
            </div>
          )}
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className={labelCls}>الأدوار على الفروع</span>
            <Button variant="outline" size="sm" onClick={addAssignment} disabled={!branches.length || !roles.length}>
              <Plus className="h-3.5 w-3.5" /> إسناد
            </Button>
          </div>
          <div className="space-y-2">
            {assignments.length === 0 && <div className="rounded-xl border border-dashed border-[color:var(--border)] p-4 text-center text-xs muted">لا إسنادات</div>}
            {assignments.map((a, idx) => (
              <div key={idx} className="flex flex-wrap items-center gap-2 rounded-xl border border-[color:var(--border)] p-2">
                <select
                  value={a.branchId}
                  onChange={(e) => setAssignments((p) => p.map((x, i) => (i === idx ? { ...x, branchId: e.target.value } : x)))}
                  className="h-9 rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs"
                >
                  {branches.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
                </select>
                <select
                  value={a.roleId}
                  onChange={(e) => setAssignments((p) => p.map((x, i) => (i === idx ? { ...x, roleId: e.target.value } : x)))}
                  className="h-9 rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] px-2 text-xs"
                >
                  {roles.map((r) => <option key={r.id} value={r.id}>{r.name_ar}</option>)}
                </select>
                <label className="flex items-center gap-1 text-[11px] muted">
                  <input type="checkbox" checked={a.allBranches} onChange={(e) => setAssignments((p) => p.map((x, i) => (i === idx ? { ...x, allBranches: e.target.checked } : x)))} /> كل الفروع
                </label>
                <label className="flex items-center gap-1 text-[11px] muted">
                  <input type="checkbox" checked={a.isPrimary} onChange={(e) => setAssignments((p) => p.map((x, i) => (i === idx ? { ...x, isPrimary: e.target.checked } : x)))} /> أساسي
                </label>
                <button onClick={() => setAssignments((p) => p.filter((_, i) => i !== idx))} className="ms-auto rounded-lg p-1.5 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20 cursor-pointer" aria-label="إزالة">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>

        {!isNew && user && (
          <div className="flex flex-wrap items-center gap-2 border-t border-[color:var(--border)] pt-3">
            <span className="text-xs muted">الحالة:</span>
            {(['active', 'inactive', 'suspended', 'locked'] as Status[]).map((s) => (
              <Button key={s} size="sm" variant={user.status === s ? 'primary' : 'outline'} disabled={busy} onClick={() => void setStatus(s)}>
                {STATUS_LABEL[s]}
              </Button>
            ))}
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void resetPassword()}>إعادة تعيين كلمة المرور</Button>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose} disabled={busy}>إلغاء</Button>
          <Button onClick={() => void save()} disabled={busy || !fullNameAr.trim() || (isNew && !email.trim())}>
            <Check className="h-4 w-4" /> {isNew ? 'إنشاء' : 'حفظ'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/* ─────────────────────────── الأدوار والصلاحيات ─────────────────────────── */
function RolesTab({ roles, catalog, loading, onReload }: { roles: RoleRow[]; catalog: PermissionRow[]; loading: boolean; onReload: () => Promise<void> }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const selected = roles.find((r) => r.id === selectedId) ?? null;

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">الأدوار ({roles.length})</span>
          <Button size="sm" onClick={() => setCreating(true)}><Plus className="h-3.5 w-3.5" /> دور جديد</Button>
        </div>
        {loading && Array.from({ length: 6 }).map((_, i) => <div key={i} className="card h-16 skeleton" />)}
        {!loading && roles.length === 0 && <div className="card p-6 text-center text-xs muted">لا أدوار</div>}
        {!loading && roles.map((r) => (
          <button
            key={r.id}
            onClick={() => setSelectedId(r.id)}
            className={`w-full rounded-xl p-3 text-right transition-colors cursor-pointer ${
              selectedId === r.id ? 'bg-teal-700 text-white shadow-sm' : 'card hover:bg-slate-50 dark:hover:bg-slate-800'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-bold">{r.name_ar}</div>
              {r.is_system && <span className={`text-[10px] ${selectedId === r.id ? 'text-teal-100' : 'muted'}`}>نظامي</span>}
            </div>
            <div className={`mt-1 text-[11px] ${selectedId === r.id ? 'text-teal-100' : 'muted'}`}>
              {r.code} · {r.permissions_count ?? r.permissions?.length ?? 0} صلاحية · {r.users_count ?? 0} مستخدم
            </div>
          </button>
        ))}
      </div>

      <div className="card p-5">
        {!selected ? (
          <div className="py-16 text-center text-sm muted">اختر دوراً من القائمة لعرض صلاحياته</div>
        ) : (
          <RoleEditor key={selected.id} role={selected} catalog={catalog} onReload={onReload} onDeleted={() => setSelectedId(null)} />
        )}
      </div>

      {creating && <RoleCreateDialog catalog={catalog} onClose={() => setCreating(false)} onSaved={async (id) => { setCreating(false); await onReload(); setSelectedId(id); }} />}
    </div>
  );
}

function RoleEditor({ role, catalog, onReload, onDeleted }: { role: RoleRow; catalog: PermissionRow[]; onReload: () => Promise<void>; onDeleted: () => void }) {
  const initial = useMemo(() => new Set(role.permissions ?? []), [role]);
  const [nameAr, setNameAr] = useState(role.name_ar);
  const [description, setDescription] = useState(role.description ?? '');
  const [maxDiscountPercent, setMaxDiscountPercent] = useState(String(role.max_discount_percent ?? 0));
  const [maxDiscountAmount, setMaxDiscountAmount] = useState(String(role.max_discount_amount ?? 0));
  const [checked, setChecked] = useState<Set<string>>(() => new Set(initial));
  const [busy, setBusy] = useState(false);
  const isOwner = role.code === 'owner';

  const modules = useMemo(() => {
    const map = new Map<string, PermissionRow[]>();
    for (const p of catalog) {
      const arr = map.get(p.module) ?? [];
      arr.push(p);
      map.set(p.module, arr);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [catalog]);

  const toggle = (code: string, on: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (on) next.add(code); else next.delete(code);
      return next;
    });
  };
  const toggleModule = (perms: PermissionRow[], on: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      perms.forEach((p) => (on ? next.add(p.code) : next.delete(p.code)));
      return next;
    });
  };

  const save = async () => {
    setBusy(true);
    try {
      await api.updateRole(role.id, {
        nameAr: nameAr.trim(),
        description: description.trim(),
        maxDiscountPercent: Number(maxDiscountPercent) || 0,
        maxDiscountAmount: Number(maxDiscountAmount) || 0,
        permissions: isOwner ? undefined : [...checked],
      });
      toast('حُفظ الدور والصلاحيات', 'ok');
      await onReload();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حفظ الدور', 'err');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirm(`حذف الدور «${role.name_ar}»؟`)) return;
    setBusy(true);
    try {
      await api.deleteRole(role.id);
      toast('حُذف الدور', 'ok');
      onDeleted();
      await onReload();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حذف الدور', 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-lg font-bold">{role.name_ar}</div>
          <div className="text-[11px] muted font-mono">{role.code}</div>
        </div>
        <div className="flex gap-2">
          {role.is_system && <Badge tone="violet">نظامي</Badge>}
          {!role.is_system && (
            <Button size="sm" variant="danger" onClick={() => void remove()} disabled={busy}>
              <Trash2 className="h-3.5 w-3.5" /> حذف
            </Button>
          )}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <label className={labelCls}>الاسم</label>
          <input value={nameAr} onChange={(e) => setNameAr(e.target.value)} className={inputCls} />
        </div>
        <div>
          <label className={labelCls}>حد الخصم %</label>
          <input value={maxDiscountPercent} onChange={(e) => setMaxDiscountPercent(e.target.value)} type="number" className={inputCls} dir="ltr" />
        </div>
        <div>
          <label className={labelCls}>حد الخصم (مبلغ)</label>
          <input value={maxDiscountAmount} onChange={(e) => setMaxDiscountAmount(e.target.value)} type="number" className={inputCls} dir="ltr" />
        </div>
        <div className="sm:col-span-3">
          <label className={labelCls}>الوصف</label>
          <input value={description} onChange={(e) => setDescription(e.target.value)} className={inputCls} />
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <span className="text-sm font-semibold">مصفوفة الصلاحيات ({checked.size})</span>
          {isOwner && <span className="text-[11px] muted">دور المالك يحتفظ بكل الصلاحيات تلقائياً</span>}
        </div>
        <div className="max-h-[420px] space-y-3 overflow-y-auto pe-1">
          {modules.map(([mod, perms]) => {
            const allOn = perms.every((p) => checked.has(p.code));
            return (
              <div key={mod} className="rounded-xl border border-[color:var(--border)] p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold">{mod}</span>
                  <label className="flex items-center gap-1 text-[11px] muted">
                    <input type="checkbox" checked={allOn} disabled={isOwner} onChange={(e) => toggleModule(perms, e.target.checked)} /> الكل
                  </label>
                </div>
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {perms.map((p) => (
                    <label key={p.code} className="flex items-center gap-2 text-xs">
                      <input type="checkbox" checked={isOwner || checked.has(p.code)} disabled={isOwner} onChange={(e) => toggle(p.code, e.target.checked)} />
                      <span>{p.name_ar}</span>
                      <span className="text-[10px] muted font-mono">{p.code}</span>
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="flex justify-end">
        <Button onClick={() => void save()} disabled={busy || !nameAr.trim()}>
          <Check className="h-4 w-4" /> حفظ التغييرات
        </Button>
      </div>
    </div>
  );
}

function RoleCreateDialog({ catalog, onClose, onSaved }: { catalog: PermissionRow[]; onClose: () => void; onSaved: (id: string) => Promise<void> }) {
  const [code, setCode] = useState('');
  const [nameAr, setNameAr] = useState('');
  const [description, setDescription] = useState('');
  const [maxDiscountPercent, setMaxDiscountPercent] = useState('0');
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const res = await api.createRole({
        code: code.trim(),
        nameAr: nameAr.trim(),
        description: description.trim(),
        maxDiscountPercent: Number(maxDiscountPercent) || 0,
        permissions: [...checked],
      });
      toast('أُنشئ الدور', 'ok');
      await onSaved(res?.id);
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر إنشاء الدور', 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="دور جديد" onClose={onClose}>
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls}>الرمز (a-z0-9_)</label>
            <input value={code} onChange={(e) => setCode(e.target.value)} className={inputCls} dir="ltr" placeholder="night_manager" />
          </div>
          <div>
            <label className={labelCls}>الاسم</label>
            <input value={nameAr} onChange={(e) => setNameAr(e.target.value)} className={inputCls} />
          </div>
          <div className="sm:col-span-2">
            <label className={labelCls}>الوصف</label>
            <input value={description} onChange={(e) => setDescription(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>حد الخصم %</label>
            <input value={maxDiscountPercent} onChange={(e) => setMaxDiscountPercent(e.target.value)} type="number" className={inputCls} dir="ltr" />
          </div>
        </div>
        <div className="max-h-56 overflow-y-auto rounded-xl border border-[color:var(--border)] p-3">
          <div className="grid gap-1.5 sm:grid-cols-2">
            {catalog.map((p) => (
              <label key={p.code} className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={checked.has(p.code)}
                  onChange={(e) => setChecked((prev) => { const n = new Set(prev); e.target.checked ? n.add(p.code) : n.delete(p.code); return n; })}
                />
                <span>{p.name_ar}</span>
                <span className="text-[10px] muted font-mono">{p.code}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose} disabled={busy}>إلغاء</Button>
          <Button onClick={() => void save()} disabled={busy || !code.trim() || !nameAr.trim()}>إنشاء</Button>
        </div>
      </div>
    </Modal>
  );
}

/* ─────────────────────────── الفروع ─────────────────────────── */
function BranchesTab({ branches, loading, onReload }: { branches: BranchRow[]; loading: boolean; onReload: () => Promise<void> }) {
  const [editing, setEditing] = useState<BranchRow | 'new' | null>(null);
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button size="sm" onClick={() => setEditing('new')}><Plus className="h-3.5 w-3.5" /> فرع جديد</Button>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {loading && Array.from({ length: 2 }).map((_, i) => <div key={i} className="card h-32 skeleton" />)}
        {!loading && branches.length === 0 && <div className="card p-8 text-center text-sm muted sm:col-span-2">لا فروع</div>}
        {!loading && branches.map((b) => (
          <div key={b.id} className="card p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-teal-50 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300"><Building2 className="h-5 w-5" /></div>
                <div>
                  <div className="text-sm font-bold">{b.name_ar}</div>
                  <div className="text-[11px] muted">{b.code} • {b.city ?? ''}</div>
                </div>
              </div>
              <div className="flex items-center gap-1">
                {b.is_default && <Badge tone="teal">الافتراضي</Badge>}
                {b.is_active === false && <Badge tone="rose">معطّل</Badge>}
              </div>
            </div>
            <div className="mt-3 text-[11px] muted">
              {(b.check_in_time ?? '14:00').slice(0, 5)} دخول • {(b.check_out_time ?? '12:00').slice(0, 5)} خروج • {b.currency ?? 'SAR'}
            </div>
            <div className="mt-2 flex gap-4 text-[11px] muted">
              <span>الوحدات: {b.units_count ?? 0}</span>
              <span>المستخدمون: {b.users_count ?? 0}</span>
            </div>
            <div className="mt-3 flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => setEditing(b)}>تعديل</Button>
            </div>
          </div>
        ))}
      </div>
      {editing && (
        <BranchDialog
          branch={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async () => { setEditing(null); await onReload(); }}
        />
      )}
    </div>
  );
}

function BranchDialog({ branch, onClose, onSaved }: { branch: BranchRow | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const isNew = !branch;
  const [code, setCode] = useState(branch?.code ?? '');
  const [nameAr, setNameAr] = useState(branch?.name_ar ?? '');
  const [nameEn, setNameEn] = useState(branch?.name_en ?? '');
  const [city, setCity] = useState(branch?.city ?? '');
  const [vatNumber, setVatNumber] = useState(branch?.vat_number ?? '');
  const [phone, setPhone] = useState(branch?.phone ?? '');
  const [email, setEmail] = useState(branch?.email ?? '');
  const [checkInTime, setCheckInTime] = useState((branch?.check_in_time ?? '14:00').slice(0, 5));
  const [checkOutTime, setCheckOutTime] = useState((branch?.check_out_time ?? '12:00').slice(0, 5));
  const [isDefault, setIsDefault] = useState(!!branch?.is_default);
  const [isActive, setIsActive] = useState(branch?.is_active !== false);
  const [busy, setBusy] = useState(false);
  // سياسات العقد الخاصة بهذا الفرع (تظهر في عقد الحجز المطبوع)
  const [policies, setPolicies] = useState<Array<{ title: string; items: string[] }>>(
    () => {
      const src = Array.isArray(branch?.contract?.policies) ? branch!.contract!.policies : Array.isArray(branch?.contract_settings?.policies) ? branch!.contract_settings!.policies : null;
      return src ?? [];
    },
  );
  // دمج السياسات مع بقية إعدادات الفرع الحالية حتى لا تُفقد عند الحفظ
  const existingSettings = useMemo(() => {
    const raw = (branch as any)?.settings;
    if (raw && typeof raw === 'object') return { ...(raw as Record<string, unknown>) };
    return {};
  }, [branch]);

  const setPolicyField = (i: number, title: string) =>
    setPolicies((prev) => prev.map((p, j) => (j === i ? { ...p, title } : p)));
  const setPolicyItem = (i: number, j: number, value: string) =>
    setPolicies((prev) => prev.map((p, k) => (k === i ? { ...p, items: p.items.map((it, x) => (x === j ? value : it)) } : p)));
  const addPolicy = () => setPolicies((prev) => [...prev, { title: '', items: [''] }]);
  const addPolicyItem = (i: number) =>
    setPolicies((prev) => prev.map((p, k) => (k === i ? { ...p, items: [...p.items, ''] } : p)));
  const removePolicy = (i: number) => setPolicies((prev) => prev.filter((_, k) => k !== i));
  const removePolicyItem = (i: number, j: number) =>
    setPolicies((prev) => prev.map((p, k) => (k === i ? { ...p, items: p.items.filter((_, x) => x !== j) } : p)));

  const save = async () => {
    setBusy(true);
    try {
      const cleanedPolicies = policies
        .map((p) => ({ title: p.title.trim(), items: p.items.map((x) => x.trim()).filter(Boolean) }))
        .filter((p) => p.title || p.items.length);
      const body: Record<string, unknown> = {
        code: code.trim(),
        nameAr: nameAr.trim(),
        nameEn: nameEn.trim(),
        city: city.trim(),
        vatNumber: vatNumber.trim(),
        phone: phone.trim(),
        email: email.trim(),
        checkInTime,
        checkOutTime,
        isDefault,
        isActive,
        settings: { ...existingSettings, contract: { policies: cleanedPolicies } },
      };
      if (isNew) {
        await api.createBranch(body);
        toast('أُنشئ الفرع', 'ok');
      } else if (branch) {
        await api.updateBranch(branch.id, body);
        toast('حُفظ الفرع', 'ok');
      }
      await onSaved();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حفظ الفرع', 'err');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!branch || !confirm(`حذف الفرع «${branch.name_ar}»؟`)) return;
    setBusy(true);
    try {
      await api.deleteBranch(branch.id);
      toast('حُذف الفرع', 'ok');
      await onSaved();
    } catch (e: any) {
      toast(e?.message ?? 'تعذّر حذف الفرع (يجب أن يكون فارغاً)', 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={isNew ? 'فرع جديد' : `تعديل الفرع — ${branch?.name_ar}`} onClose={onClose}>
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label className={labelCls}>الرمز</label><input value={code} onChange={(e) => setCode(e.target.value)} className={inputCls} dir="ltr" /></div>
          <div><label className={labelCls}>الاسم بالعربية</label><input value={nameAr} onChange={(e) => setNameAr(e.target.value)} className={inputCls} /></div>
          <div><label className={labelCls}>الاسم بالإنجليزية</label><input value={nameEn} onChange={(e) => setNameEn(e.target.value)} className={inputCls} dir="ltr" /></div>
          <div><label className={labelCls}>المدينة</label><input value={city} onChange={(e) => setCity(e.target.value)} className={inputCls} /></div>
          <div><label className={labelCls}>الرقم الضريبي (15 رقماً)</label><input value={vatNumber} onChange={(e) => setVatNumber(e.target.value)} className={inputCls} dir="ltr" /></div>
          <div><label className={labelCls}>الجوال</label><input value={phone} onChange={(e) => setPhone(e.target.value)} className={inputCls} dir="ltr" /></div>
          <div><label className={labelCls}>البريد</label><input value={email} onChange={(e) => setEmail(e.target.value)} className={inputCls} dir="ltr" /></div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className={labelCls}>الدخول</label><input value={checkInTime} onChange={(e) => setCheckInTime(e.target.value)} className={inputCls} dir="ltr" /></div>
            <div><label className={labelCls}>الخروج</label><input value={checkOutTime} onChange={(e) => setCheckOutTime(e.target.value)} className={inputCls} dir="ltr" /></div>
          </div>
        </div>
        <div className="flex gap-4">
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} /> الفرع الافتراضي</label>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} /> فعّال</label>
        </div>

        {/* سياسات العقد — خاصة بهذا الفرع وتظهر في عقد الحجز المطبوع */}
        <div className="rounded-xl border border-[color:var(--border)] p-3">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <div className="text-xs font-bold">سياسات العقد — هذا الفرع</div>
              <div className="text-[10px] muted">تظهر في معاينة/طباعة عقد الحجز الخاص بهذا الفرع</div>
            </div>
            <Button variant="outline" size="sm" onClick={addPolicy}><Plus className="h-3.5 w-3.5" /> قسم</Button>
          </div>
          {policies.length === 0 && <div className="py-2 text-center text-[11px] muted">لا توجد أقسام — أضف قسماً مثل «سياسات الإلغاء»</div>}
          <div className="max-h-64 space-y-3 overflow-y-auto pl-1">
            {policies.map((p, i) => (
              <div key={i} className="rounded-lg border border-[color:var(--border)] bg-[color:var(--bg)] p-2.5">
                <div className="flex items-center gap-2">
                  <input
                    value={p.title}
                    onChange={(e) => setPolicyField(i, e.target.value)}
                    placeholder="عنوان القسم (مثال: سياسات الإلغاء والإرجاع)"
                    className={inputCls}
                  />
                  <button onClick={() => removePolicy(i)} className="rounded-lg p-1.5 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-900/30" aria-label="حذف القسم">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="mt-2 space-y-1.5">
                  {p.items.map((it, j) => (
                    <div key={j} className="flex items-center gap-1.5">
                      <textarea
                        value={it}
                        onChange={(e) => setPolicyItem(i, j, e.target.value)}
                        rows={2}
                        placeholder="نص البند..."
                        className="w-full rounded-lg border border-[color:var(--border)] bg-[color:var(--surface)] px-2.5 py-1.5 text-xs outline-none focus:border-teal-500"
                      />
                      <button onClick={() => removePolicyItem(i, j)} className="rounded-md p-1 muted hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="حذف البند">
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                  <button onClick={() => addPolicyItem(i)} className="text-[11px] font-medium text-teal-700 hover:underline dark:text-teal-300">+ إضافة بند</button>
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="flex justify-between">
          {!isNew ? <Button variant="danger" size="sm" onClick={() => void remove()} disabled={busy}><Trash2 className="h-3.5 w-3.5" /> حذف</Button> : <span />}
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose} disabled={busy}>إلغاء</Button>
            <Button onClick={() => void save()} disabled={busy || !code.trim() || !nameAr.trim()}>حفظ</Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
