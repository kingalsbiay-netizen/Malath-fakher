'use client';

export type SessionUser = {
  user: {
    id: string;
    email: string;
    full_name_ar?: string;
    full_name_en?: string;
    is_owner?: boolean;
    two_factor_enabled?: boolean;
    last_login_at?: string;
    preferred_theme?: string;
  };
  assignments: Array<{
    branch_id: string;
    branch_name: string;
    branch_code?: string;
    role_id: string;
    role_code: string;
    role_name: string;
    all_branches?: boolean;
  }>;
  permissions?: string[];
  all_branches?: boolean;
};

export type ApiError = { code: string; message: string; details?: Record<string, unknown>; requestId?: string | null };

const ACCESS_KEY = 'malaz.access';
const REFRESH_KEY = 'malaz.refresh';

export const tokenStore = {
  getAccess(): string | null {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(ACCESS_KEY);
  },
  getRefresh(): string | null {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(REFRESH_KEY);
  },
  setTokens(access: string, refresh: string) {
    window.localStorage.setItem(ACCESS_KEY, access);
    window.localStorage.setItem(REFRESH_KEY, refresh);
  },
  clear() {
    window.localStorage.removeItem(ACCESS_KEY);
    window.localStorage.removeItem(REFRESH_KEY);
  },
};

// قاعدة الـ API:
//  1) عند النشر الثابت: ضع رابط الخادم في public/config.js على الاستضافة: window.MALAZ_API_URL = 'https://...'
//  2) NEXT_PUBLIC_API_URL أثناء البناء (اختياري)
//  3) افتراضياً نسبي /api/v1 (يعمل عبر rewrite أو عندما يكون الخادم على نفس النطاق)
const BUILD_TIME_API = (process.env.NEXT_PUBLIC_API_URL ?? '').replace(/\/$/, '');

export function getApiBase(): string {
  if (typeof window !== 'undefined') {
    const runtime = (window as any).MALAZ_API_URL;
    if (typeof runtime === 'string' && runtime.trim()) return `${runtime.replace(/\/$/, '')}/api/v1`;
  }
  return BUILD_TIME_API ? `${BUILD_TIME_API}/api/v1` : '/api/v1';
}

async function rawFetch(path: string, init: RequestInit, token: string | null): Promise<Response> {
  const BASE = getApiBase();
  const headers = new Headers(init.headers);
  if (!headers.has('content-type') && init.body) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', `Bearer ${token}`);
  const activeBranch = getActiveBranchId();
  if (activeBranch && !headers.has('x-branch-id')) headers.set('x-branch-id', activeBranch);
  return fetch(`${BASE}${path}`, { ...init, headers });
}

// ─────────────────────────── الفرع النشط (X-Branch-Id) ───────────────────────────
// يُخزَّن محلياً ويُرسل مع كل طلب — الخادم يتحقق من عضوية المستخدم في الفرع (BRANCH_FORBIDDEN)
const BRANCH_STORE_KEY = 'malaz.activeBranch';

export function getActiveBranchId(): string | null {
  try {
    return localStorage.getItem(BRANCH_STORE_KEY);
  } catch {
    return null;
  }
}

export function setActiveBranchId(id: string | null): void {
  try {
    if (id) localStorage.setItem(BRANCH_STORE_KEY, id);
    else localStorage.removeItem(BRANCH_STORE_KEY);
  } catch {
    /* ignore */
  }
}

let refreshing: Promise<boolean> | null = null;

async function tryRefresh(): Promise<boolean> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const refresh = tokenStore.getRefresh();
    if (!refresh) return false;
    try {
      const res = await fetch(`${getApiBase()}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: refresh }),
      });
      if (!res.ok) return false;
      const json = await res.json();
      const data = json?.data ?? json;
      if (!data?.accessToken || !data?.refreshToken) return false;
      tokenStore.setTokens(data.accessToken, data.refreshToken);
      return true;
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function fetchJson(path: string, init: RequestInit = {}, retry = true): Promise<any> {
  let res = await rawFetch(path, init, tokenStore.getAccess());
  if (res.status === 401 && retry && !path.startsWith('/auth/')) {
    const ok = await tryRefresh();
    if (ok) res = await rawFetch(path, init, tokenStore.getAccess());
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = (json?.error ?? { code: 'HTTP_' + res.status, message: 'تعذّر تنفيذ الطلب' }) as ApiError;
    throw Object.assign(new Error(err.message), { code: err.code, details: err.details, status: res.status, requestId: err.requestId });
  }
  return json;
}

/** يُفكّ غلاف { data } ويعيد المحتوى فقط (للاستخدام مع النقاط التي تعيد كائناً/مصفوفة) */
export async function request<T = any>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  const json = await fetchJson(path, init, retry);
  return (json?.data !== undefined ? json.data : json) as T;
}

/** يعيد جسم الاستجابة كاملاً محافظاً على { data, meta } — للقوائم التي تحتاج ترقيماً/إجماليات */
export async function requestEnvelope<T = any>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  return (await fetchJson(path, init, retry)) as T;
}

function withQuery(path: string, q: Record<string, string | undefined> = {}): string {
  const p = new URLSearchParams();
  Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
  const qs = p.toString();
  return qs ? `${path}?${qs}` : path;
}

const jsonBody = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
const patchBody = (body: unknown): RequestInit => ({ method: 'PATCH', body: JSON.stringify(body) });

export const api = {
  login: (email: string, password: string) =>
    request<any>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request('/auth/logout', { method: 'POST', body: JSON.stringify({}) }),
  me: () => request<SessionUser>('/auth/me'),
  dashboardSummary: (branchId?: string) =>
    request<any>(`/dashboard/summary${branchId ? `?branchId=${branchId}` : ''}`),
  dashboardBranches: () => request<any>('/dashboard/branches'),
  unitBoard: (q: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
    const qs = p.toString();
    return request<any>(`/units/board${qs ? `?${qs}` : ''}`).then((res: any) => {
      // توحيد أسماء الحقول من v_unit_board (unit_id/unit_code/board_status) مع ما تتوقعه الصفحات (id/code/status)
      const rows = (res?.units ?? res?.data ?? []).map((u: any) => ({
        ...u,
        id: u.id ?? u.unit_id,
        code: u.code ?? u.unit_code,
        name: u.name ?? u.unit_name,
        status: u.status ?? u.board_status ?? u.housekeeping_status,
        unit_type_name: u.unit_type_name ?? u.unit_type,
      }));
      return { ...res, units: rows };
    });
  },
  unitStatus: (id: string, body: Record<string, unknown>) =>
    request(`/units/${id}/status`, { method: 'PATCH', body: JSON.stringify(body) }),
  unitCleaning: (id: string, body: Record<string, unknown>) =>
    request(`/units/${id}/cleaning`, { method: 'PATCH', body: JSON.stringify(body) }),
  unitCreate: (body: Record<string, unknown>) =>
    request(`/units`, { method: 'POST', body: JSON.stringify(body) }),
  unitDelete: (id: string) => request(`/units/${id}`, { method: 'DELETE' }),
  floors: () => request<any>(`/floors`),
  reservations: (q: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
    const qs = p.toString();
    return request<any>(`/reservations${qs ? `?${qs}` : ''}`);
  },
  reservation: (id: string) => request<any>(`/reservations/${id}`),
  transferUnit: (id: string, body: { from_unit_id: string; to_unit_id: string; notes?: string }) =>
    request(`/reservations/${id}/transfer`, { method: 'POST', body: JSON.stringify(body) }),
  transferBranch: (id: string, body: { branch_id: string; reason?: string }) =>
    request(`/reservations/${id}/transfer-branch`, { method: 'POST', body: JSON.stringify(body) }),
  reservationStatement: (id: string) => request<any>(`/reservations/${id}/statement`),
  updateReservation: (id: string, body: Record<string, unknown>) =>
    request<any>(`/reservations/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  checkIn: (id: string, body: Record<string, unknown> = {}) =>
    request(`/reservations/${id}/check-in`, { method: 'POST', body: JSON.stringify(body) }),
  checkOut: (id: string, body: Record<string, unknown> = {}) =>
    request(`/reservations/${id}/check-out`, { method: 'POST', body: JSON.stringify(body) }),
  revertCheckOut: (id: string, body: Record<string, unknown> = {}) =>
    request(`/reservations/${id}/revert-checkout`, { method: 'POST', body: JSON.stringify(body) }),
  cancel: (id: string, body: Record<string, unknown>) =>
    request(`/reservations/${id}/cancel`, { method: 'POST', body: JSON.stringify(body) }),
  guests: (q: Record<string, string | undefined> = {}) => {
    // المسار الفعلي في API هو /crm/guests (وليس /guests)
    return request<any>(withQuery('/crm/guests', q));
  },
  invoices: (q: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
    const qs = p.toString();
    return request<any>(`/finance/invoices${qs ? `?${qs}` : ''}`);
  },
  receiptVouchers: (q: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
    const qs = p.toString();
    return request<any>(`/finance/receipt-vouchers${qs ? `?${qs}` : ''}`);
  },
  invoice: (id: string) => request<any>(`/finance/invoices/${id}`),
  issueInvoice: (id: string) => request<any>(`/finance/invoices/${id}/issue`, jsonBody({})),
  createInvoice: (body: Record<string, unknown>) => request<any>('/finance/invoices', jsonBody(body)),
  updateInvoice: (id: string, body: Record<string, unknown>) => request<any>(`/finance/invoices/${id}`, patchBody(body)),
  previewInvoice: (id: string) => request<any>(`/finance/invoices/${id}/preview`),
  printInvoice: (id: string) => request<any>(`/finance/invoices/${id}/print`, jsonBody({})),
  sendInvoice: (id: string, body: { channel?: string; recipient?: string }) => request<any>(`/finance/invoices/${id}/send`, jsonBody(body)),
  createCreditNote: (id: string, body: Record<string, unknown>) => request<any>(`/finance/invoices/${id}/credit-notes`, jsonBody(body)),
  creditNotes: (id: string) => request<any>(`/finance/invoices/${id}/credit-notes`),
  createReceiptVoucher: (body: Record<string, unknown>) => request<any>('/finance/receipt-vouchers', jsonBody(body)),
  updateReceiptVoucher: (id: string, body: Record<string, unknown>) => request<any>(`/finance/receipt-vouchers/${id}`, patchBody(body)),
  refundReceiptVoucher: (id: string) => request<any>(`/finance/receipt-vouchers/${id}/refund`, jsonBody({})),
  cancelReceiptVoucher: (id: string) => request<any>(`/finance/receipt-vouchers/${id}/cancel`, jsonBody({})),
  paymentVouchers: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/finance/payment-vouchers', q)),
  createPaymentVoucher: (body: Record<string, unknown>) => request<any>('/finance/payment-vouchers', jsonBody(body)),
  cancelPaymentVoucher: (id: string) => request<any>(`/finance/payment-vouchers/${id}/cancel`, jsonBody({})),
  orderVouchers: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/finance/order-vouchers', q)),
  createOrderVoucher: (body: Record<string, unknown>) => request<any>('/finance/order-vouchers', jsonBody(body)),
  createSettlementVoucher: (body: Record<string, unknown>) => request<any>('/finance/settlement-vouchers', jsonBody(body)),
  cancelOrderVoucher: (id: string) => request<any>(`/finance/order-vouchers/${id}/cancel`, jsonBody({})),
  expenses: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/finance/expenses', q)),
  createExpense: (body: Record<string, unknown>) => request<any>('/finance/expenses', jsonBody(body)),
  deposits: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/finance/deposits', q)),
  createDeposit: (body: Record<string, unknown>) => request<any>('/finance/deposits', jsonBody(body)),
  applyDeposit: (id: string, body: Record<string, unknown>) => request<any>(`/finance/deposits/${id}/apply`, jsonBody(body)),
  refundDeposit: (id: string, body: Record<string, unknown>) => request<any>(`/finance/deposits/${id}/refund`, jsonBody(body)),
  shifts: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/finance/shifts', q)),
  shift: (id: string) => request<any>(`/finance/shifts/${id}`),
  openShift: (body: Record<string, unknown>) => request<any>('/finance/shifts/open', jsonBody(body)),
  closeShift: (body: Record<string, unknown>) => request<any>('/finance/shifts/close', jsonBody(body)),
  cashBoxStatement: (id: string) => request<any>(`/finance/cash-boxes/${id}/statement`),
  paymentMethods: () => request<any>('/finance/payment-methods'),
  cashBoxes: () => request<any>('/finance/cash-boxes'),
  reportOccupancy: (from: string, to: string, branchId?: string) =>
    request<any>(withQuery('/reports/occupancy', { from, to, branchId })),
  reportRevenueByUnit: (from: string, to: string, branchId?: string) =>
    request<any>(withQuery('/reports/revenue-by-unit', { from, to, branchId })),
  reportReservationBalances: (branchId?: string) => request<any>(withQuery('/reports/reservation-balances', { branchId })),
  reportDeposits: (branchId?: string) => request<any>(withQuery('/reports/deposits', { branchId })),
  reportBankTransactions: (branchId?: string) => request<any>(withQuery('/reports/bank-transactions', { branchId })),
  maintenance: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/operations/maintenance/tickets', q)),
  createMaintenance: (body: Record<string, unknown>) => request<any>('/operations/maintenance/tickets', jsonBody(body)),
  closeMaintenance: (id: string, body: Record<string, unknown> = {}) => request<any>(`/operations/maintenance/tickets/${id}/close`, jsonBody(body)),
  auditStats: (days = 30) => request<any>(`/audit-logs/stats?days=${days}`),
  exportReservations: (q: Record<string, string | undefined> = {}) =>
    downloadFile(withQuery('/reservations/export', q), `reservations-${new Date().toISOString().slice(0, 10)}.csv`),
  exportAudit: (q: Record<string, string | undefined> = {}) =>
    downloadFile(withQuery('/audit-logs/export', q), `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`),
  reportsOccupancy: (from: string, to: string, branchId?: string) =>
    request<any>(`/reports/occupancy?from=${from}&to=${to}${branchId ? `&branchId=${branchId}` : ''}`),
  reportsArrivals: (date: string, branchId?: string) =>
    request<any>(`/reports/arrivals-departures?date=${date}${branchId ? `&branchId=${branchId}` : ''}`),
  reportsFinancial: (from: string, to: string, branchId?: string) =>
    request<any>(`/reports/financial-summary?from=${from}&to=${to}${branchId ? `&branchId=${branchId}` : ''}`),
  audit: (q: Record<string, string | undefined> = {}) => requestEnvelope<any>(withQuery('/audit-logs', q)),
  users: (q: Record<string, string | undefined> = {}) => requestEnvelope<any>(withQuery('/users', q)),
  user: (id: string) => request<any>(`/users/${id}`),
  createUser: (body: Record<string, unknown>) => request<any>('/users', jsonBody(body)),
  updateUser: (id: string, body: Record<string, unknown>) => request<any>(`/users/${id}`, patchBody(body)),
  setUserStatus: (id: string, status: string) => request<any>(`/users/${id}/status`, patchBody({ status })),
  unlockUser: (id: string) => request<any>(`/users/${id}/unlock`, jsonBody({})),
  resetUserPassword: (id: string) => request<any>(`/users/${id}/reset-password`, jsonBody({})),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<any>('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  replaceUserRoles: (id: string, assignments: Array<Record<string, unknown>>) =>
    request<any>(`/users/${id}/roles/replace`, jsonBody({ assignments })),
  roles: () => requestEnvelope<any>('/roles'),
  role: (id: string) => request<any>(`/roles/${id}`),
  permissionsCatalog: () => request<any[]>('/roles/permissions'),
  createRole: (body: Record<string, unknown>) => request<any>('/roles', jsonBody(body)),
  updateRole: (id: string, body: Record<string, unknown>) => request<any>(`/roles/${id}`, patchBody(body)),
  deleteRole: (id: string) => request<any>(`/roles/${id}`, { method: 'DELETE' }),
  branches: () => requestEnvelope<any>('/branches'),
  branch: (id: string) => request<any>(`/branches/${id}`),
  createBranch: (body: Record<string, unknown>) => request<any>('/branches', jsonBody(body)),
  updateBranch: (id: string, body: Record<string, unknown>) => request<any>(`/branches/${id}`, patchBody(body)),
  deleteBranch: (id: string) => request<any>(`/branches/${id}`, { method: 'DELETE' }),
  /** سياسات العقد لكل الفروع (مقيّد بالمستأجر) — لعرض/طباعة عقد الحجز بسياسات فرع الحجز */
  branchContracts: () => request<any[]>('/branches/contracts'),
  housekeeping: (q: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
    const qs = p.toString();
    return request<any>(`/operations/housekeeping/tasks${qs ? `?${qs}` : ''}`);
  },
  hkStart: (id: string) => request(`/operations/housekeeping/tasks/${id}/start`, { method: 'POST', body: JSON.stringify({}) }),
  hkComplete: (id: string) => request(`/operations/housekeeping/tasks/${id}/complete`, { method: 'POST', body: JSON.stringify({}) }),
  createHousekeeping: (body: Record<string, unknown>) =>
    request('/operations/housekeeping/tasks', { method: 'POST', body: JSON.stringify(body) }),
  createReservation: (body: Record<string, unknown>) =>
    request('/reservations', { method: 'POST', body: JSON.stringify(body) }),
  createGuest: (body: Record<string, unknown>) => request<any>('/crm/guests', jsonBody(body)),
  lookups: () => request<any>('/crm/lookups'),
  companies: (q: Record<string, string | undefined> = {}) => request<any>(withQuery('/crm/companies', q)),
  createCompany: (body: Record<string, unknown>) => request<any>('/crm/companies', { method: 'POST', body: JSON.stringify(body) }),
  pricingQuote: (body: Record<string, unknown>) => request<any>('/pricing/quote', jsonBody(body)),
  unitTypes: (q: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, v));
    const qs = p.toString();
    return request<any>(`/unit-types${qs ? `?${qs}` : ''}`);
  },
};

/**
 * تنزيل ملف من نقطة نهاية نصية (CSV/نص) مع إرفاق رمز المصادقة.
 * يُستخدم لتصدير سجل التدقيق (CSV) وسجل الحجوزات (CSV) دون تعريض الرموز في الرابط.
 */
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const res = await rawFetchWithAuth(path);
  if (!res.ok) {
    let message = `تعذّر التصدير (${res.status})`;
    try {
      const j = await res.json();
      message = j?.error?.message ?? message;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const cd = res.headers.get('content-disposition') ?? '';
  const m = /filename="?([^";]+)"?/i.exec(cd);
  const name = m?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function rawFetchWithAuth(path: string): Promise<Response> {
  let res = await rawFetch(path, { method: 'GET' }, tokenStore.getAccess());
  if (res.status === 401 && !path.startsWith('/auth/')) {
    const ok = await tryRefresh();
    if (ok) res = await rawFetch(path, { method: 'GET' }, tokenStore.getAccess());
  }
  return res;
}

/** هل يملك المستخدم صلاحية معينة (من /auth/me.permissions) — للاستخدام في إخفاء الأزرار فقط */
export function hasPermission(user: SessionUser | null | undefined, perm: string): boolean {
  if (!user) return false;
  if (user.user?.is_owner) return true;
  return Array.isArray(user.permissions) && user.permissions.includes(perm);
}
