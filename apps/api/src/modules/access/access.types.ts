/** أنواع مشتركة لوحدة الصلاحيات (Access): المستخدم المصادَق، الجلسة، الحدود */

export interface AuthUser {
  id: string;
  tenantId: string;
  email: string;
  fullNameAr: string;
  fullNameEn: string | null;
  preferredLocale: 'ar' | 'en';
  isOwner: boolean;
  twoFactorEnabled: boolean;
  mustChangePassword: boolean;
}

export interface SessionInfo {
  sessionId: string;
  familyId: string;
  /** stage: 2fa_pending = لم يمرّ بخطوة 2FA بعد */
  stage: '2fa_pending' | 'active';
  expiresAt: Date;
}

export interface AuthContext {
  user: AuthUser;
  /** الفروع المسموحة للمستخدم */
  allowedBranchIds: string[];
  /** true لمن يملك دوراً يمتد لكل الفروع (all_branches = true) */
  allBranches: boolean;
  /** union كل صلاحيات الأدوار المسندة (كل الفروع) */
  permissions: Set<string>;
  /** أعلى حد خصم (نسبة/مبلغ) من الأدوار */
  maxDiscountPercent: number;
  maxDiscountAmount: number;
  /** الفرع المختار في الطلب (X-Branch-Id أو query.branchId) إن وُجد */
  branchId: string | null;
  sessionId: string;
  familyId: string;
}

export interface ClientMeta {
  ip: string | null;
  userAgent: string | null;
  requestId?: string | null;
}

export const PERMISSIONS = {
  USERS_VIEW: 'users.view',
  USERS_MANAGE: 'users.manage',
  SETTINGS_VIEW: 'settings.view',
  SETTINGS_MANAGE: 'settings.manage',
  AUDIT_VIEW: 'audit.view',
  DASHBOARD_VIEW: 'dashboard.view',
} as const;
