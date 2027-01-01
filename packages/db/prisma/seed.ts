/**
 * Seeders — ملاذ فاخر
 * التشغيل: npm run seed -w @malaz/db  (يستخدم MIGRATOR_DATABASE_URL — مالك المخطط)
 *
 * المحتوى: مستأجر تجريبي «ملاذ فاخر للضيافة»، فرعان (الرياض RUH / جدة JED)،
 * 9 أدوار + 40 صلاحية، 11 مستخدماً، 60 وحدة، 20 عميلاً، شركتان بعقدين، قائمة سوداء،
 * 16 حجزاً بحالات مختلفة، إقامات، كشوف حساب، فاتورتان صادرتان + مسودة، سندات،
 * تأمين، صندوقان، ورديات، مصروف، مهام تنظيف، بلاغات صيانة، تكاملات، إشعارات، تدقيق.
 *
 * كلمة مرور جميع المستخدمين التجريبيين: Malaz@1234
 */
import { Client } from 'pg';
import { createCipheriv, createHash, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { T, sid, SEED_PASSWORD } from '../src/seed-ids.ts';

const dbUrl =
  process.env.MIGRATOR_DATABASE_URL ??
  'postgresql://migrator:change-me-migrator@localhost:5432/malaz_fakher';

// ─────────────────────────── أدوات ───────────────────────────
const ENC_KEY = createHash('sha256')
  .update(process.env.FIELD_ENCRYPTION_KEY ?? 'malaz-dev-field-encryption-key')
  .digest();
const BI_KEY = process.env.BLIND_INDEX_KEY ?? 'malaz-dev-blind-index-key';

function encryptField(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${enc.toString('base64')}`;
}

function blindIndex(value: string): string {
  return createHmac('sha256', BI_KEY).update(value.replace(/\s+/g, '').toUpperCase()).digest('hex');
}

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
  return `scrypt$32768$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

function tlv(tag: number, value: string): Buffer {
  const v = Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from([tag, v.length]), v]);
}

/** ZATCA المرحلة 1: TLV Base64 (1 الاسم، 2 الرقم الضريبي، 3 الطابع الزمني، 4 الإجمالي، 5 الضريبة) */
function zatcaQr(seller: string, vat: string, timestampIso: string, total: number, vatAmount: number): string {
  return Buffer.concat([
    tlv(1, seller),
    tlv(2, vat),
    tlv(3, timestampIso),
    tlv(4, total.toFixed(2)),
    tlv(5, vatAmount.toFixed(2)),
  ]).toString('base64');
}

// اليوم بتوقيت الرياض + إزاحة بالأيام
const riyadhDay = (offsetDays = 0): string => {
  const base = Date.parse(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()) +
      'T00:00:00+03:00',
  );
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(base + offsetDays * 86_400_000),
  );
};
const at = (offsetDays: number, time = '14:00'): string => `${riyadhDay(offsetDays)}T${time}:00+03:00`;
// أوقات حجز/تسكين بالإحداثيات المحلية UTC+3 (تُخزَّن timestamptz عالمياً؛ الكتابة في الجداول أدناه UTC)
const utcIso = (localIso: string): string => new Date(localIso).toISOString();
const hijriOf = (isoDate: string): string =>
  new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Riyadh' }).format(
    new Date(`${isoDate}T12:00:00+03:00`),
  );

// ─────────────────────────── العميل والمساعدات ───────────────────────────
const client = new Client({ connectionString: dbUrl });
const qid = (name: string): string => `"${name.replace(/"/g, '""')}"`;

async function ins(table: string, data: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(data);
  const cols = keys.map(qid).join(', ');
  const ph = keys.map((_, i) => `$${i + 1}`).join(', ');
  const vals = keys.map((k) => {
    const v = data[k];
    if (v === null || v === undefined) return null;
    if (JSONB_KEYS.has(k)) return JSON.stringify(v);
    if (typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) return JSON.stringify(v);
    return v;
  });
  await client.query(`INSERT INTO ${qid(table)} (${cols}) VALUES (${ph})`, vals);
}

/** الأعمدة من نوع jsonb التي يجب تسلسلها حتى لو كانت قيمتها نصاً بسيطاً (مثل "ar") */
const JSONB_KEYS = new Set([
  'value', 'config', 'payload', 'data', 'settings', 'scopes', 'special_rates', 'denominations',
  'before_data', 'after_data', 'request_payload', 'response_payload', 'two_factor_recovery_hashes', 'zatca_response',
]);

async function nextNum(branchId: string, docType: string): Promise<string> {
  const r = await client.query<{ n: string }>('SELECT next_document_number($1, $2) AS n', [branchId, docType]);
  return r.rows[0]!.n;
}

/** ترقيم موحّد (0021): يعيد {seq, display, year} للفترة YYYY الحالية — نفس مسار الإصدار في API */
async function nextDoc(branchId: string, docType: string, prefix: string): Promise<{ seq: string; display: string; year: number }> {
  const r = await client.query<{ seq: string; display_number: string }>(
    'SELECT seq::text AS seq, display_number FROM next_document_number_year($1, $2, $3, NULL)',
    [branchId, docType, prefix],
  );
  const row = r.rows[0]!;
  const m = /-(\d{4})-/.exec(row.display_number);
  return { seq: row.seq, display: row.display_number, year: m ? Number(m[1]) : new Date().getFullYear() };
}

const audit = (userId: string | null = null) => ({
  created_by: userId,
  updated_by: userId,
});

// ─────────────────────────── البيانات المرجعية ───────────────────────────
const PERMISSIONS: Array<[string, string, string]> = [
  ['dashboard.view', 'لوحة المعلومات', 'View dashboard'],
  ['reservations.view', 'عرض الحجوزات', 'View reservations'],
  ['reservations.create', 'إنشاء حجز', 'Create reservations'],
  ['reservations.update', 'تعديل حجز', 'Update reservations'],
  ['reservations.dates.update', 'تعديل تواريخ الحجز', 'Edit reservation dates'],
  ['reservations.cancel', 'إلغاء حجز', 'Cancel reservations'],
  ['reservations.checkin', 'تسجيل دخول', 'Check-in'],
  ['reservations.checkout', 'تسجيل خروج', 'Check-out'],
  ['reservations.revert_checkout', 'استرجاع الحجز بعد المغادرة', 'Revert reservation after check-out'],
  ['units.view', 'عرض الوحدات', 'View units'],
  ['units.manage', 'إدارة الوحدات', 'Manage units'],
  ['units.create', 'إنشاء وحدة', 'Create units'],
  ['units.update', 'تعديل وحدة', 'Update units'],
  ['units.delete', 'حذف/تعطيل وحدة', 'Delete units'],
  ['units.bulk', 'إضافة وتعديل جماعي للوحدات', 'Bulk add/edit units'],
  ['units.status.update', 'تغيير حالة الوحدة', 'Change unit status'],
  ['unit_status.change', 'تغيير الحالة التشغيلية للوحدة', 'Change unit operational status'],
  ['unit_status.history.view', 'عرض سجل حالات الوحدات', 'View unit status history'],
  ['unit_types.view', 'عرض أنواع الوحدات', 'View unit types'],
  ['unit_types.create', 'إنشاء نوع وحدة', 'Create unit types'],
  ['unit_types.update', 'تعديل نوع وحدة', 'Update unit types'],
  ['unit_types.delete', 'تعطيل/حذف نوع وحدة', 'Delete unit types'],
  ['buildings.manage', 'إدارة المباني والطوابق', 'Manage buildings & floors'],
  ['promotions.view', 'عرض العروض والخصومات', 'View promotions'],
  ['promotions.manage', 'إدارة العروض والخصومات', 'Manage promotions'],
  ['promotions.create', 'إنشاء عرض', 'Create promotions'],
  ['promotions.update', 'تعديل عرض', 'Update promotions'],
  ['promotions.delete', 'حذف/تعطيل عرض', 'Delete promotions'],
  ['tax_profiles.view', 'عرض الملفات الضريبية', 'View tax profiles'],
  ['tax_profiles.manage', 'إدارة الملفات الضريبية', 'Manage tax profiles'],
  ['housekeeping.view', 'عرض مهام التنظيف', 'View housekeeping'],
  ['housekeeping.manage', 'إدارة مهام التنظيف', 'Manage housekeeping'],
  ['maintenance.view', 'عرض بلاغات الصيانة', 'View maintenance'],
  ['maintenance.manage', 'إدارة بلاغات الصيانة', 'Manage maintenance'],
  ['finance.view', 'عرض المالية', 'View finance'],
  ['finance.vouchers.create', 'إنشاء سندات', 'Create vouchers'],
  ['finance.vouchers.update', 'تعديل السندات', 'Update vouchers'],
  ['finance.vouchers.refund', 'استرداد السندات', 'Refund vouchers'],
  ['finance.vouchers.cancel', 'إلغاء سندات', 'Cancel vouchers'],
  ['finance.invoices.create', 'إنشاء فواتير', 'Create invoices'],
  ['finance.invoices.issue', 'إصدار فواتير', 'Issue invoices'],
  ['finance.invoices.credit_note', 'إصدار إشعار دائن', 'Issue credit notes'],
  ['finance.cashbox.manage', 'إدارة الصناديق', 'Manage cash boxes'],
  ['finance.shifts.open', 'فتح وردية', 'Open shift'],
  ['finance.shifts.close', 'إقفال وردية', 'Close shift'],
  ['finance.expenses.create', 'تسجيل مصروف', 'Record expenses'],
  ['finance.deposits.manage', 'إدارة التأمينات', 'Manage deposits'],
  ['crm.view', 'عرض العملاء', 'View guests'],
  ['crm.manage', 'إدارة العملاء', 'Manage guests'],
  ['crm.merge', 'دمج العملاء المكررين', 'Merge duplicate guests'],
  ['crm.blacklist.manage', 'إدارة القائمة السوداء', 'Manage blacklist'],
  ['companies.view', 'عرض الشركات', 'View companies'],
  ['companies.manage', 'إدارة الشركات والعقود', 'Manage companies & contracts'],
  ['reports.view', 'عرض التقارير', 'View reports'],
  ['reports.export', 'تصدير التقارير', 'Export reports'],
  ['audit.view', 'عرض سجل التدقيق', 'View audit log'],
  ['integrations.view', 'عرض التكاملات', 'View integrations'],
  ['integrations.manage', 'إدارة التكاملات', 'Manage integrations'],
  ['settings.view', 'عرض الإعدادات', 'View settings'],
  ['settings.manage', 'إدارة الإعدادات', 'Manage settings'],
  ['users.view', 'عرض المستخدمين', 'View users'],
  ['users.manage', 'إدارة المستخدمين والأدوار', 'Manage users & roles'],
  ['rates.view', 'عرض الأسعار', 'View rates'],
  ['rates.manage', 'إدارة الأسعار والعروض', 'Manage rates & promotions'],
  ['lookups.manage', 'إدارة القوائم المرجعية', 'Manage lookup lists'],
];

const all = (): string[] => PERMISSIONS.map(([c]) => c);

/**
 * سياسات العقد الافتراضية (تُخزَّن في branches.settings.contract.policies) — لكل فرع سياساته المنفردة.
 * البنية: مصفوفة أقسام { title, items[] }. تُستخدم في معاينة/طباعة العقد وحفظها من شاشة الفروع.
 */
const DEFAULT_CONTRACT_POLICIES: Array<{ title: string; items: string[] }> = [
  { title: 'سياسات تعديل الحجز', items: [
    'يُرجى إخطار الاستقبال قبل 24 ساعة من موعد الوصول لأي تعديل على موعد الوصول أو المغادرة.',
    'التعديلات المؤكدة قبل 48 ساعة من تاريخ الدخول لا يترتب عليها رسوم؛ وما بعد ذلك يخضع لها سياسة الإلغاء المطبقة.',
    'في حال تأخر النزيل عن موعد الوصول المتوقع يجب إبلاغ المنشأة لتفادي إلغاء الحجز تلقائياً.',
  ] },
  { title: 'سياسات الإلغاء والإرجاع', items: [
    'الإلغاء قبل 72 ساعة من موعد الدخول يستحق استرداداً كاملاً طرحاً من ذلك مبلغ الرسوم الإدارية إن وُجدت.',
    'الإلغاء بعد أقل من 72 ساعة قبل الدخول يُحتجز منه يوم واحد إيجار كتعويض عن الوحدة المحجوزة.',
    'الإلغاء أثناء الإقامة (No-Show جزئي) يُحتجز منه ليالٍ حتى نهاية تاريخ المغادرة المحجوز الأصلي ما لم يتوفر بديل شاغر.',
    'الحجوزات المخفّضة (Monthly/Yearly) تخضع لشروط الإلغاء الخاصة بخطة السعر المرتبطة بها.',
  ] },
  { title: 'التأمينات والمستحقات', items: [
    'يُحتجز تأمين قابل للاسترداد عند تسجيل الدخول ويُسترد بعد فحص الوحدة وتسوية أي مستحقات أو أضرار.',
    'أي أضرار بالوحدات أو الممتلكات تتحمل المنشأة حق خصم قيمتها من التأمين أو المطالبة بها لاحقاً وفق الفوترة.',
    'الرسوم الإضافية (خدمات، تنظيف استثنائي، ضيافة) تُضاف لكشف حساب الحجز وتُسدَّد عند المغادرة.',
  ] },
  { title: 'التزامات النزيل', items: [
    'يلتزم النزيل بتقديم وثيقة الهوية المعتمدة عند تسجيل الدخول، وبيانات المرافقين عند الطلب.',
    'ممنوع التدخين داخل الوحدات؛ وتُطبَّق رسوم تنظيف عميق عند ثبوت المخالفة.',
    'الالتزام بأنظمة المنشأة العامة والخصوصية وساعات الهدوء، والالتزام بالتعليمات النظامية والسلامة.',
  ] },
];

/** سياسات فرع جدة — نسخة معدلة حسب طبيعة الفرع (فندق) */
const JEDDAH_CONTRACT_POLICIES: Array<{ title: string; items: string[] }> = [
  { title: 'سياسات تعديل الحجز', items: [
    'يُرجى إخطار الاستقبال قبل 48 ساعة من موعد الوصول لأي تعديل على الحجز.',
    'تعديل المواعيد ضمن نفس النافذة الزمنية بلا رسوم؛ خارجها يخضع لتوفر الوحدات وسياسة السعر.',
    'تأخير الوصول بعد الساعة 12 ليلاً دون إبلاغ قد يؤدي إلى إلغاء الحجز تلقائياً.',
  ] },
  { title: 'سياسات الإلغاء والإرجاع', items: [
    'الإلغاء قبل 48 ساعة من موعد الدخول يستحق استرداداً كاملاً بعد خصم أي رسوم إدارية.',
    'الإلغاء المتأخر يُحتجز منه ليلة واحدة كتعويض، وتُستثنى الفترات الموسمية وفق شروط الخطة.',
    'عدم الحضور (No-Show) يُحتجز منه قيمة الليلة الأولى ويُعاد جدولة الباقي حسب الطلب.',
  ] },
  { title: 'التأمينات والمستحقات', items: [
    'تأمين قابل للاسترداد يُحتجز عند الدخول ويُفرج عنه بعد الفحص وتسوية المستحقات.',
    'الضيافة الإضافية والخدمات تُحتسب على كشف الحساب وتُسدَّد عند المغادرة.',
  ] },
  { title: 'التزامات النزيل', items: [
    'تقديم الهوية سارية المفعول عند تسجيل الدخول وتسجيل بيانات المرافقين.',
    'ممنوع التدخين في الغرف والمناطق العامة؛ وتُطبق رسوم حسب اللائحة.',
    'احترام قواعد المرافق العامة (المسابح، الصالة الرياضية) وساعات الهدوء النظامية.',
  ] },
];

const ROLE_DEFS: Array<{
  id: string;
  code: string;
  ar: string;
  en: string;
  pct: number;
  amt: number;
  perms: string[] | '*';
}> = [
  { id: T.ROLE_OWNER, code: 'owner', ar: 'المالك', en: 'Owner', pct: 100, amt: 100000, perms: '*' },
  // المدير العام: كل الصلاحيات التشغيلية عدا إدارة المستخدمين والأدوار (تبقى للمالك فقط)
  { id: T.ROLE_GENERAL_MANAGER, code: 'general_manager', ar: 'المدير العام', en: 'General Manager', pct: 50, amt: 5000, perms: all().filter((c) => c !== 'users.manage') },
  {
    id: T.ROLE_BRANCH_MANAGER, code: 'branch_manager', ar: 'مدير الفرع', en: 'Branch Manager', pct: 30, amt: 1000,
    perms: [
      'dashboard.view', 'reservations.view', 'reservations.create', 'reservations.update', 'reservations.dates.update', 'reservations.cancel', 'reservations.checkin', 'reservations.checkout',
      'units.view', 'units.manage', 'units.create', 'units.update', 'units.delete', 'units.bulk', 'units.status.update', 'unit_status.change', 'unit_status.history.view',
      'unit_types.view', 'unit_types.create', 'unit_types.update', 'unit_types.delete', 'buildings.manage',
      'housekeeping.view', 'housekeeping.manage', 'maintenance.view', 'maintenance.manage',
      'finance.view', 'finance.vouchers.create', 'finance.vouchers.update', 'finance.vouchers.refund', 'finance.vouchers.cancel', 'finance.invoices.create', 'finance.invoices.issue', 'finance.invoices.credit_note',
      'finance.cashbox.manage', 'finance.shifts.open', 'finance.shifts.close', 'finance.expenses.create', 'finance.deposits.manage',
      'crm.view', 'crm.manage', 'crm.merge', 'crm.blacklist.manage', 'companies.view', 'companies.manage',
      'promotions.view', 'promotions.manage', 'promotions.create', 'promotions.update', 'promotions.delete',
      'tax_profiles.view', 'tax_profiles.manage',
      'reports.view', 'reports.export', 'integrations.view', 'settings.view', 'users.view', 'rates.view', 'rates.manage', 'lookups.manage',
    ],
  },
  {
    id: T.ROLE_RECEPTIONIST, code: 'receptionist', ar: 'موظف استقبال', en: 'Receptionist', pct: 10, amt: 300,
    perms: [
      'dashboard.view', 'reservations.view', 'reservations.create', 'reservations.update', 'reservations.cancel', 'reservations.checkin', 'reservations.checkout',
      'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view',
      'unit_types.view', 'housekeeping.view', 'housekeeping.manage', 'maintenance.view', 'maintenance.manage',
      'finance.view', 'finance.vouchers.create', 'finance.vouchers.update', 'finance.vouchers.refund', 'finance.vouchers.cancel', 'finance.invoices.create', 'finance.invoices.issue', 'finance.deposits.manage',
      'crm.view', 'crm.manage', 'companies.view', 'reports.view', 'rates.view', 'promotions.view',
    ],
  },
  {
    id: T.ROLE_CASHIER, code: 'cashier', ar: 'أمين صندوق', en: 'Cashier', pct: 5, amt: 100,
    perms: [
      'dashboard.view', 'reservations.view', 'finance.view', 'finance.vouchers.create', 'finance.vouchers.update', 'finance.vouchers.refund', 'finance.vouchers.cancel', 'finance.invoices.create',
      'finance.invoices.issue', 'finance.invoices.credit_note', 'finance.cashbox.manage', 'finance.shifts.open', 'finance.shifts.close',
      'finance.expenses.create', 'finance.deposits.manage', 'crm.view', 'companies.view',
    ],
  },
  {
    id: T.ROLE_ACCOUNTANT, code: 'accountant', ar: 'محاسب', en: 'Accountant', pct: 0, amt: 0,
    perms: [
      'dashboard.view', 'reservations.view', 'finance.view', 'finance.vouchers.create', 'finance.vouchers.update', 'finance.vouchers.refund', 'finance.invoices.create', 'finance.invoices.issue',
      'finance.invoices.credit_note', 'finance.cashbox.manage', 'finance.shifts.close', 'finance.expenses.create', 'finance.deposits.manage',
      'crm.view', 'companies.view', 'reports.view', 'reports.export', 'audit.view',
    ],
  },
  {
    id: T.ROLE_HOUSEKEEPING, code: 'housekeeping', ar: 'العاملات / التدبير المنزلي', en: 'Housekeeping', pct: 0, amt: 0,
    perms: ['dashboard.view', 'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view', 'unit_types.view', 'housekeeping.view', 'housekeeping.manage', 'maintenance.view', 'maintenance.manage'],
  },
  {
    id: T.ROLE_MAINTENANCE, code: 'maintenance', ar: 'الصيانة', en: 'Maintenance', pct: 0, amt: 0,
    perms: ['dashboard.view', 'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view', 'unit_types.view', 'maintenance.view', 'maintenance.manage', 'housekeeping.view'],
  },
  {
    id: T.ROLE_AUDITOR, code: 'auditor', ar: 'المراجع', en: 'Auditor', pct: 0, amt: 0,
    perms: [
      'dashboard.view', 'reservations.view', 'units.view', 'unit_status.history.view', 'unit_types.view', 'housekeeping.view', 'maintenance.view', 'finance.view', 'crm.view', 'companies.view',
      'promotions.view', 'tax_profiles.view',
      'reports.view', 'reports.export', 'audit.view', 'integrations.view', 'settings.view', 'users.view', 'rates.view',
    ],
  },
  {
    id: T.ROLE_RECEPTION_MANAGER, code: 'reception_manager', ar: 'مدير الاستقبال', en: 'Reception Manager', pct: 20, amt: 800,
    perms: [
      'dashboard.view', 'reservations.view', 'reservations.create', 'reservations.update', 'reservations.dates.update', 'reservations.cancel', 'reservations.checkin', 'reservations.checkout',
      'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view', 'unit_types.view',
      'housekeeping.view', 'housekeeping.manage', 'maintenance.view', 'maintenance.manage',
      'finance.view', 'finance.vouchers.create', 'finance.invoices.create', 'finance.invoices.issue', 'finance.deposits.manage',
      'crm.view', 'crm.manage', 'crm.merge', 'companies.view', 'reports.view', 'rates.view', 'promotions.view', 'users.view',
    ],
  },
  {
    id: T.ROLE_HOUSEKEEPING_SUPERVISOR, code: 'housekeeping_supervisor', ar: 'مشرف التدبير المنزلي', en: 'Housekeeping Supervisor', pct: 0, amt: 0,
    perms: ['dashboard.view', 'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view', 'unit_types.view', 'housekeeping.view', 'housekeeping.manage', 'maintenance.view', 'maintenance.manage', 'reports.view'],
  },
  {
    id: T.ROLE_CLEANER, code: 'cleaner', ar: 'عامل تنظيف', en: 'Cleaner', pct: 0, amt: 0,
    perms: ['dashboard.view', 'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view', 'housekeeping.view', 'housekeeping.manage', 'maintenance.view'],
  },
  {
    id: T.ROLE_MAINTENANCE_TECH, code: 'maintenance_tech', ar: 'فني صيانة', en: 'Maintenance Technician', pct: 0, amt: 0,
    perms: ['dashboard.view', 'units.view', 'units.status.update', 'unit_status.change', 'unit_status.history.view', 'maintenance.view', 'maintenance.manage', 'housekeeping.view'],
  },
];

type UserDef = {
  id: string;
  roleId: string;
  branch: string | null;
  ar: string;
  en: string;
  email: string;
  password?: string;
  allBranches?: boolean;
};

const USERS: UserDef[] = [
  { id: T.USER_OWNER, roleId: T.ROLE_OWNER, branch: T.BRANCH_RUH, ar: 'خالد الملاذ', en: 'Khalid Almalaz', email: 'owner@malaz.local', allBranches: true },
  { id: T.USER_OWNER_OMER, roleId: T.ROLE_OWNER, branch: T.BRANCH_RUH, ar: 'عمر المالِك', en: 'Omer Owner', email: 'omerh7259@gmail.com', password: 'Hh1234@', allBranches: true },
  { id: T.USER_GM, roleId: T.ROLE_GENERAL_MANAGER, branch: T.BRANCH_RUH, ar: 'سارة الفاخر', en: 'Sarah Alfakher', email: 'gm@malaz.local', allBranches: true },
  { id: T.USER_BM_RUH, roleId: T.ROLE_BRANCH_MANAGER, branch: T.BRANCH_RUH, ar: 'عبدالله الرياض', en: 'Abdullah Alriyadh', email: 'manager.ruh@malaz.local' },
  { id: T.USER_BM_JED, roleId: T.ROLE_BRANCH_MANAGER, branch: T.BRANCH_JED, ar: 'منى جدة', en: 'Mona Jeddah', email: 'manager.jed@malaz.local' },
  { id: T.USER_RECEPTION_RUH, roleId: T.ROLE_RECEPTIONIST, branch: T.BRANCH_RUH, ar: 'نورة الاستقبال', en: 'Noura Alreception', email: 'reception.ruh@malaz.local' },
  { id: T.USER_RECEPTION_JED, roleId: T.ROLE_RECEPTIONIST, branch: T.BRANCH_JED, ar: 'ريم الاستقبال', en: 'Reem Alreception', email: 'reception.jed@malaz.local' },
  { id: T.USER_CASHIER_RUH, roleId: T.ROLE_CASHIER, branch: T.BRANCH_RUH, ar: 'فهد الصندوق', en: 'Fahad Cashier', email: 'cashier@malaz.local' },
  { id: T.USER_ACCOUNTANT, roleId: T.ROLE_ACCOUNTANT, branch: T.BRANCH_RUH, ar: 'أحمد المحاسب', en: 'Ahmed Accountant', email: 'accountant@malaz.local', allBranches: true },
  { id: T.USER_HOUSEKEEPING_RUH, roleId: T.ROLE_HOUSEKEEPING, branch: T.BRANCH_RUH, ar: 'هدى التدبير', en: 'Huda Housekeeping', email: 'housekeeping@malaz.local' },
  { id: T.USER_MAINTENANCE_RUH, roleId: T.ROLE_MAINTENANCE, branch: T.BRANCH_RUH, ar: 'ماجد الصيانة', en: 'Majed Maintenance', email: 'maintenance@malaz.local' },
  { id: T.USER_AUDITOR, roleId: T.ROLE_AUDITOR, branch: T.BRANCH_RUH, ar: 'ليلى المراجع', en: 'Layla Auditor', email: 'auditor@malaz.local', allBranches: true },
];

const GUEST_NAMES: Array<[string, string, string, string, string, string, 'male' | 'female']> = [
  ['محمد', 'عبدالله', 'عبدالرحمن', 'القحطاني', 'Mohammed', 'Alqahtani', 'male'],
  ['فاطمة', 'سعد', 'محمد', 'الغامدي', 'Fatimah', 'Alghamdi', 'female'],
  ['عبدالعزيز', 'ناصر', 'إبراهيم', 'الدوسري', 'Abdulaziz', 'Aldosari', 'male'],
  ['نوف', 'خالد', 'سليمان', 'العتيبي', 'Nouf', 'Alotaibi', 'female'],
  ['سلطان', 'فيصل', 'تركي', 'الشهري', 'Sultan', 'Alshehri', 'male'],
  ['ريم', 'صالح', 'حمد', 'الحربي', 'Reem', 'Alharbi', 'female'],
  ['تركي', 'مشعل', 'عبدالعزيز', 'المطيري', 'Turki', 'Almutairi', 'male'],
  ['لمى', 'عمر', 'أحمد', 'الزهراني', 'Lama', 'Alzahrani', 'female'],
  ['بندر', 'سعود', 'محمد', 'العنزي', 'Bandar', 'Alanazi', 'male'],
  ['شهد', 'يوسف', 'علي', 'السبيعي', 'Shahad', 'Alsubaie', 'female'],
  ['يوسف', 'إبراهيم', 'خليل', 'الشمري', 'Yousef', 'Alshammari', 'male'], // مقيم
  ['دانة', 'جاسم', 'محمد', 'الكواري', 'Dana', 'Alkuwari', 'female'], // خليجية
  ['عمر', 'حسن', 'محمود', 'العمري', 'Omar', 'Alomari', 'male'], // مقيم
  ['أمل', 'عبدالرحمن', 'سالم', 'البلوي', 'Amal', 'Albalawi', 'female'],
  ['راجح', 'مبارك', 'فهيد', 'العتيبي', 'Rajeh', 'Alotaibi', 'male'],
  ['جواهر', 'مساعد', 'عبدالله', 'الرشيدي', 'Jawaher', 'Alrashidi', 'female'],
  ['خالد', 'سليمان', 'عبدالكريم', 'السديري', 'Khalid', 'Alsudairi', 'male'],
  ['سلمى', 'طارق', 'فريد', 'الحسن', 'Salma', 'Alhassan', 'female'], // زائرة
  ['زياد', 'عبدالمجيد', 'سعد', 'الحقيل', 'Ziyad', 'Alhugail', 'male'],
  ['هند', 'سلطان', 'راشد', 'الخالدي', 'Hind', 'Alkhalidi', 'female'],
];

// ─────────────────────────── التشغيل ───────────────────────────
async function main(): Promise<void> {
  await client.connect();
  await client.query('BEGIN');

  try {
    // 0) تفريغ كامل (Seed حتمي التكرار)
    const tables = [
      'tenants', 'branches', 'users', 'roles', 'permissions', 'role_permissions', 'user_branch_roles', 'sessions', 'api_keys',
      'buildings', 'floors', 'unit_types', 'units', 'unit_status_history', 'amenities', 'unit_amenities', 'unit_type_amenities',
      'tax_profiles', 'rate_plans', 'seasons', 'promotions',
      'lookup_sources', 'lookup_purposes', 'payment_methods', 'message_templates', 'settings', 'document_sequences',
      'guests', 'guest_identities', 'guest_notes', 'companies', 'company_contracts', 'blacklist', 'suppliers',
      'reservations', 'reservation_units', 'reservation_guests', 'stays', 'stay_extensions',
      'folios', 'folio_items', 'invoices', 'invoice_lines', 'credit_notes', 'cash_boxes', 'shifts', 'deposits',
      'receipt_vouchers', 'expenses', 'payment_vouchers', 'order_vouchers', 'payments', 'shift_closings', 'cash_box_transactions',
      'housekeeping_tasks', 'maintenance_tickets',
      'integrations', 'integration_logs', 'notifications', 'audit_logs', 'webhooks', 'attachments', 'domain_events',
    ];
    await client.query(`TRUNCATE TABLE ${tables.map(qid).join(', ')} RESTART IDENTITY CASCADE`);
    // حذف الجلسات الاختبارية لا يغني عن طوابير/تسلسلات، لكن إعادة تعيين تسلسلات المستندات ضرورية لمنع تكرار الأرقام
    await client.query('DELETE FROM document_sequences');

    // 1) المستأجر والفروع
    await ins('tenants', {
      id: T.TENANT, name_ar: 'ملاذ فاخر للضيافة', name_en: 'Malaz Fakher Hospitality', slug: 'malaz-fakher-demo',
      email: 'info@malaz.local', phone: '+966112345678', vat_number: '300000000000003', cr_number: '1010123456',
      status: 'active', default_currency: 'SAR', default_locale: 'ar', timezone: 'Asia/Riyadh', hijri_enabled: true, enforce_2fa: false,
      subscription_plan: 'enterprise', settings: { brand: { primary: 'midnight_indigo', accent: 'coral' } },
    });
    await ins('branches', {
      id: T.BRANCH_RUH, tenant_id: T.TENANT, name_ar: 'ملاذ فاخر — الرياض', name_en: 'Malaz Fakher Riyadh', code: 'RUH',
      branch_type: 'serviced_apartments', vat_number: '300000000000003', cr_number: '1010123456', phone: '+966112345678',
      email: 'riyadh@malaz.local', address: 'طريق الملك فهد، حي العليا', city: 'الرياض', country: 'SA', timezone: 'Asia/Riyadh',
      currency: 'SAR', check_in_time: '14:00', check_out_time: '12:00', is_active: true, is_default: true,
      settings: { contract: { policies: DEFAULT_CONTRACT_POLICIES } },
    });
    await ins('branches', {
      id: T.BRANCH_JED, tenant_id: T.TENANT, name_ar: 'ملاذ فاخر — جدة', name_en: 'Malaz Fakher Jeddah', code: 'JED',
      branch_type: 'hotel', vat_number: '300000000000004', cr_number: '4030123456', phone: '+966122345678',
      email: 'jeddah@malaz.local', address: 'شارع الأمير سلطان، حي الروضة', city: 'جدة', country: 'SA', timezone: 'Asia/Riyadh',
      currency: 'SAR', check_in_time: '14:00', check_out_time: '12:00', is_active: true, is_default: false,
      settings: { contract: { policies: JEDDAH_CONTRACT_POLICIES } },
    });

    // 2) الصلاحيات والأدوار
    const permIds = new Map<string, string>();
    let pn = 900;
    for (const [code, ar, en] of PERMISSIONS) {
      const pid = sid(pn++);
      permIds.set(code, pid);
      const [resource, action] = code.split('.') as [string, string];
      await ins('permissions', { id: pid, code, module: resource, resource, action, name_ar: ar, name_en: en });
    }
    for (const r of ROLE_DEFS) {
      await ins('roles', {
        id: r.id, tenant_id: T.TENANT, code: r.code, name_ar: r.ar, name_en: r.en, is_system: true,
        max_discount_percent: r.pct, max_discount_amount: r.amt, ...audit(T.USER_OWNER),
      });
      // '*' لكل الصلاحيات (owner فقط)؛ مصفوفة صريحة للأدوار الأخرى (ومنها general_manager: كل الصلاحيات عدا users.manage)
      const granted = String(r.perms) === '*' ? all() : r.perms;
      for (const code of granted) {
        const pid = permIds.get(code);
        if (!pid) throw new Error(`صلاحية غير معروفة: ${code}`);
        await ins('role_permissions', { id: sid(pn++), tenant_id: T.TENANT, role_id: r.id, permission_id: pid, ...audit(T.USER_OWNER) });
      }
    }

    // 3) المستخدمون + إسناد (فرع + دور)
    let ubr = 1200;
    for (const u of USERS) {
      await ins('users', {
        id: u.id, tenant_id: T.TENANT, branch_id: u.branch, email: u.email, phone: '+966500000000',
        full_name_ar: u.ar, full_name_en: u.en, password_hash: hashPassword(u.password ?? SEED_PASSWORD), status: 'active',
        is_owner: u.id === T.USER_OWNER, preferred_locale: 'ar', preferred_theme: 'system', two_factor_enabled: false,
        ...audit(T.USER_OWNER),
      });
      // المدير العام يسري دوره على كل الفروع (سياسة RBAC موثّقة: الحارس يعامل general_manager/owner كـ all_branches)
      const roleCode = ROLE_DEFS.find((r) => r.id === u.roleId)?.code;
      const allBranches = Boolean(u.allBranches) || roleCode === 'owner' || roleCode === 'general_manager';
      await ins('user_branch_roles', {
        id: sid(ubr++), tenant_id: T.TENANT, user_id: u.id, branch_id: u.branch ?? T.BRANCH_RUH, role_id: u.roleId,
        all_branches: allBranches, is_primary: true, ...audit(T.USER_OWNER),
      });
    }

    // 4) المباني والطوابق وأنواع الوحدات
    await ins('buildings', { id: T.BUILDING_RUH, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, name_ar: 'المبنى الرئيسي — الرياض', name_en: 'Riyadh Main Building', code: 'RUH-B1', floors_count: 3 });
    await ins('buildings', { id: T.BUILDING_JED, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, name_ar: 'مبنى جدة', name_en: 'Jeddah Building', code: 'JED-B1', floors_count: 2 });
    for (const [fid, bid, branch, num] of [
      [T.FLOOR_RUH_1, T.BUILDING_RUH, T.BRANCH_RUH, 1],
      [T.FLOOR_RUH_2, T.BUILDING_RUH, T.BRANCH_RUH, 2],
      [T.FLOOR_RUH_3, T.BUILDING_RUH, T.BRANCH_RUH, 3],
      [T.FLOOR_JED_1, T.BUILDING_JED, T.BRANCH_JED, 1],
      [T.FLOOR_JED_2, T.BUILDING_JED, T.BRANCH_JED, 2],
    ] as Array<[string, string, string, number]>) {
      await ins('floors', { id: fid, tenant_id: T.TENANT, branch_id: branch, building_id: bid, floor_number: num, name: `الطابق ${num}` });
    }

    const UNIT_TYPES: Array<{
      id: string; branch: string; code: string; ar: string; en: string; bedrooms: number; bathrooms: number; max: number; guests: number;
      daily: number; monthly?: number; yearly?: number; extra?: number; area?: number;
    }> = [
      { id: T.UNIT_TYPE_STANDARD, branch: T.BRANCH_RUH, code: 'STD', ar: 'غرفة ستاندرد', en: 'Standard Room', bedrooms: 0, bathrooms: 1, max: 2, guests: 1, daily: 350, monthly: 8000, yearly: 80000, extra: 50, area: 28 },
      { id: T.UNIT_TYPE_DELUXE, branch: T.BRANCH_RUH, code: 'DLX', ar: 'غرفة ديلوكس', en: 'Deluxe Room', bedrooms: 1, bathrooms: 1, max: 3, guests: 2, daily: 450, monthly: 10500, yearly: 105000, extra: 75, area: 40 },
      { id: T.UNIT_TYPE_SUITE, branch: T.BRANCH_RUH, code: 'STE', ar: 'جناح ملكي', en: 'Royal Suite', bedrooms: 2, bathrooms: 2, max: 5, guests: 3, daily: 900, monthly: 21000, yearly: 210000, extra: 120, area: 85 },
      { id: T.UNIT_TYPE_STUDIO, branch: T.BRANCH_JED, code: 'STU', ar: 'ستوديو', en: 'Studio', bedrooms: 1, bathrooms: 1, max: 2, guests: 1, daily: 400, monthly: 9000, yearly: 90000, extra: 60, area: 35 },
      { id: T.UNIT_TYPE_ONE_BED, branch: T.BRANCH_JED, code: '1BR', ar: 'شقة غرفة نوم', en: 'One-Bedroom Apartment', bedrooms: 1, bathrooms: 1, max: 3, guests: 2, daily: 600, monthly: 13500, yearly: 135000, extra: 80, area: 55 },
      { id: T.UNIT_TYPE_TWO_BED, branch: T.BRANCH_JED, code: '2BR', ar: 'شقة غرفتين', en: 'Two-Bedroom Apartment', bedrooms: 2, bathrooms: 2, max: 5, guests: 3, daily: 850, monthly: 19000, yearly: 190000, extra: 110, area: 90 },
    ];
    for (const ut of UNIT_TYPES) {
      const beds = ut.bedrooms === 0 ? 1 : ut.bedrooms + 1; // سرير إضافي في الصالة لكل غرفة نوم
      await ins('unit_types', {
        id: ut.id, tenant_id: T.TENANT, branch_id: ut.branch, code: ut.code, name_ar: ut.ar, name_en: ut.en,
        area_sqm: ut.area ?? null, bedrooms: ut.bedrooms, bathrooms: ut.bathrooms, max_guests: ut.max, base_guests: ut.guests,
        beds, images: [],
        base_price_daily: ut.daily, base_price_monthly: ut.monthly ?? null, base_price_yearly: ut.yearly ?? null, extra_guest_price: ut.extra ?? 0,
      });
      const rpId = { STD: T.RATE_STANDARD, DLX: T.RATE_DELUXE, STE: T.RATE_SUITE, STU: T.RATE_STUDIO, '1BR': T.RATE_ONE_BED, '2BR': T.RATE_TWO_BED }[ut.code]!;
      // خطة يومية أساسية (+ سعر نهاية الأسبوع = +15% مقرّب)
      await ins('rate_plans', {
        id: rpId, tenant_id: T.TENANT, branch_id: ut.branch, unit_type_id: ut.id, code: `RP-${ut.code}`, name_ar: `السعر الأساسي — ${ut.ar}`,
        name_en: `Base rate — ${ut.en}`, rental_mode: 'daily', base_price: ut.daily, weekend_price: r2(ut.daily * 1.15), extra_guest_price: ut.extra ?? 0, min_nights: 1,
      });
    }
    // خطط شهرية/سنوية (المرحلة 3) — 5 خطط إضافية لإظهار التسعير متعدد الأوضاع
    for (const [id, typeId, branch, code, mode, price, ar] of [
      [T.RATE_STANDARD_MONTHLY, T.UNIT_TYPE_STANDARD, T.BRANCH_RUH, 'RP-STD-M', 'monthly', 8000, 'شهري — غرفة ستاندرد'],
      [T.RATE_DELUXE_MONTHLY, T.UNIT_TYPE_DELUXE, T.BRANCH_RUH, 'RP-DLX-M', 'monthly', 10500, 'شهري — غرفة ديلوكس'],
      [T.RATE_STUDIO_MONTHLY, T.UNIT_TYPE_STUDIO, T.BRANCH_JED, 'RP-STU-M', 'monthly', 9000, 'شهري — ستوديو'],
      [T.RATE_SUITE_YEARLY, T.UNIT_TYPE_SUITE, T.BRANCH_RUH, 'RP-STE-Y', 'yearly', 210000, 'سنوي — جناح ملكي'],
      [T.RATE_TWO_BED_MONTHLY, T.UNIT_TYPE_TWO_BED, T.BRANCH_JED, 'RP-2BR-M', 'monthly', 19000, 'شهري — شقة غرفتين'],
    ] as Array<[string, string, string, string, string, number, string]>) {
      await ins('rate_plans', {
        id, tenant_id: T.TENANT, branch_id: branch, unit_type_id: typeId, code, name_ar: ar, rental_mode: mode,
        base_price: mode === 'monthly' ? price : 0, monthly_price: mode === 'monthly' ? price : null, yearly_price: mode === 'yearly' ? price : null, min_nights: mode === 'monthly' ? 30 : 365,
      });
    }

    // 5) المرافق + ربط بعض الوحدات
    const AMENITIES: Array<[string, string, string, string]> = [
      [T.AMENITY_WIFI, 'wifi', 'واي فاي', 'wifi'],
      [T.AMENITY_AC, 'ac', 'تكييف', 'snowflake'],
      [T.AMENITY_TV, 'tv', 'شاشة ذكية', 'tv'],
      [T.AMENITY_KITCHEN, 'kitchen', 'مطبخ مجهز', 'utensils'],
      [T.AMENITY_PARKING, 'parking', 'موقف خاص', 'car'],
      [T.AMENITY_BREAKFAST, 'breakfast', 'إفطار', 'coffee'],
      [T.AMENITY_WASHER, 'washer', 'غسالة', 'washing-machine'],
      [T.AMENITY_BALCONY, 'balcony', 'شرفة', 'sun'],
    ];
    for (const [aid, code, ar, icon] of AMENITIES) await ins('amenities', { id: aid, tenant_id: T.TENANT, code, name_ar: ar, name_en: code, icon });

    // مرافق أنواع الوحدات (unit_type_amenities — many-to-many — المرحلة 3)
    const typeAmenities: Record<string, string[]> = {
      STD: [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV],
      DLX: [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV, T.AMENITY_BALCONY],
      STE: [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV, T.AMENITY_KITCHEN, T.AMENITY_PARKING, T.AMENITY_BREAKFAST],
      STU: [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV, T.AMENITY_KITCHEN],
      '1BR': [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV, T.AMENITY_KITCHEN, T.AMENITY_WASHER],
      '2BR': [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV, T.AMENITY_KITCHEN, T.AMENITY_WASHER, T.AMENITY_PARKING],
    };
    let uta = 1400;
    for (const ut of UNIT_TYPES) {
      for (const aid of typeAmenities[ut.code] ?? []) {
        await ins('unit_type_amenities', { id: sid(uta++), tenant_id: T.TENANT, branch_id: ut.branch, unit_type_id: ut.id, amenity_id: aid });
      }
    }

    // 6) الوحدات: الرياض 36 (3 طوابق × 12) + جدة 24 (طابقان × 12) = 60
    type UnitRow = { id: string; branch: string; building: string; floor: string; type: string; code: string; status: string };
    const units: UnitRow[] = [];
    const ruhStatus: Record<string, string> = {
      '101': 'vacant_clean', '102': 'vacant_clean', '103': 'occupied', '104': 'occupied', '105': 'occupied', '106': 'vacant_dirty',
      '107': 'vacant_clean', '108': 'vacant_clean', '109': 'vacant_clean', '110': 'vacant_clean', '111': 'vacant_dirty', '112': 'vacant_clean',
      '201': 'occupied', '202': 'out_of_order',
    };
    const jedStatus: Record<string, string> = { '101': 'vacant_clean', '102': 'occupied', '103': 'vacant_dirty', '104': 'vacant_clean' };
    let un = 0;
    for (const [branch, building, floors, prefix] of [
      [T.BRANCH_RUH, T.BUILDING_RUH, [T.FLOOR_RUH_1, T.FLOOR_RUH_2, T.FLOOR_RUH_3], 'RUH'],
      [T.BRANCH_JED, T.BUILDING_JED, [T.FLOOR_JED_1, T.FLOOR_JED_2], 'JED'],
    ] as Array<[string, string, string[], string]>) {
      for (let fi = 0; fi < floors.length; fi++) {
        const floorId = floors[fi]!;
        const floorNo = fi + 1;
        for (let i = 1; i <= 12; i++) {
          const code = `${floorNo}${String(i).padStart(2, '0')}`;
          let typeId: string;
          if (branch === T.BRANCH_RUH) typeId = i <= 7 ? T.UNIT_TYPE_STANDARD : i <= 11 ? T.UNIT_TYPE_DELUXE : T.UNIT_TYPE_SUITE;
          else typeId = i <= 6 ? T.UNIT_TYPE_STUDIO : i <= 10 ? T.UNIT_TYPE_ONE_BED : T.UNIT_TYPE_TWO_BED;
          const status = branch === T.BRANCH_RUH ? (ruhStatus[code] ?? 'vacant_clean') : (jedStatus[code] ?? 'vacant_clean');
          const id = sid(300 + un);
          un++;
          units.push({ id, branch, building, floor: floorId, type: typeId, code, status });
          // حالة التنظيف المستقلة + علامات (المرحلة 3): مشتقة من الحالة التشغيلية + تنويع
          const cleaning = status === 'vacant_dirty' ? 'dirty' : status === 'occupied' ? (i % 3 === 0 ? 'dirty' : 'clean') : (code === '110' || code === '204' ? 'inspected' : 'clean');
          const flags: Record<string, unknown> = {};
          if (status === 'out_of_order') flags['needsMaintenance'] = true;
          if (code === '201') flags['locked'] = true;
          if (code === '101' || code === '301') flags['vip'] = true;
          await ins('units', {
            id, tenant_id: T.TENANT, branch_id: branch, building_id: building, floor_id: floorId, unit_type_id: typeId,
            code, name: `${prefix === 'RUH' ? 'وحدة' : 'شقة'} ${code}`, status, is_active: true, sort_order: fi * 100 + i,
            cleaning_status: cleaning,
            flags,
            needs_maintenance: status === 'out_of_order' || status === 'maintenance',
            out_of_order_reason: status === 'out_of_order' ? 'تسرب مياه — بانتظار إصلاح' : null,
          });
        }
      }
    }
    const unitId = (branch: string, code: string): string => {
      const u = units.find((x) => x.branch === branch && x.code === code);
      if (!u) throw new Error(`وحدة غير موجودة ${branch}/${code}`);
      return u.id;
    };
    const rateOfCode: Record<string, number> = { STD: 350, DLX: 450, STE: 900, STU: 400, '1BR': 600, '2BR': 850 };
    const typeCodeById = new Map(UNIT_TYPES.map((u) => [u.id, u.code]));
    // ربط مرافق بأول 8 وحدات
    let ua = 1300;
    for (const u of units.slice(0, 8)) {
      const tc = typeCodeById.get(u.type);
      const aids = [T.AMENITY_WIFI, T.AMENITY_AC, T.AMENITY_TV, ...(tc === 'STE' || tc === '1BR' || tc === '2BR' || tc === 'STU' ? [T.AMENITY_KITCHEN] : [])];
      for (const aid of aids) {
        await ins('unit_amenities', { id: sid(ua++), tenant_id: T.TENANT, branch_id: u.branch, unit_id: u.id, amenity_id: aid });
      }
    }

    // 7) الضرائب، المواسم، العروض
    await ins('tax_profiles', { id: T.TAX_RUH, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, name: 'ضريبة القيمة المضافة — الرياض', vat_number: '300000000000003', vat_rate: 15.0, prices_include_vat: false, rounding_mode: 'half_up', is_default: true });
    await ins('tax_profiles', { id: T.TAX_JED, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, name: 'ضريبة القيمة المضافة — جدة', vat_number: '300000000000004', vat_rate: 15.0, prices_include_vat: false, rounding_mode: 'half_up', is_default: true });
    await ins('seasons', { id: T.SEASON_RAMADAN, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, name: 'موسم رمضان', start_date: '2026-02-18', end_date: '2026-03-19', adjustment_type: 'percent', adjustment_value: 25, priority: 10 });
    await ins('seasons', { id: T.SEASON_EID, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, name: 'إجازة العيد', start_date: '2026-03-20', end_date: '2026-03-28', adjustment_type: 'percent', adjustment_value: 20, priority: 9 });
    await ins('promotions', { id: T.PROMO_WEEKEND, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, code: 'WEEKEND10', name_ar: 'خصم عطلة نهاية الأسبوع', name_en: 'Weekend 10%', discount_type: 'percent', discount_value: 10, min_nights: 2, max_discount: 200, is_active: true });
    await ins('promotions', { id: T.PROMO_LONG_STAY, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, code: 'LONG200', name_ar: 'خصم الإقامة الطويلة', name_en: 'Long stay', discount_type: 'amount', discount_value: 200, min_nights: 7, is_active: true });
    // المرحلة 3: موسم نهاية الأسبوع (تعديل أيام الخميس/الجمعة — 4,5) على مستوى الفرعين + عرض الصيف
    await ins('seasons', {
      id: T.SEASON_WEEKEND, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, name: 'عطلة نهاية الأسبوع — الرياض',
      start_date: '2026-01-01', end_date: '2027-12-31', adjustment_type: 'percent', adjustment_value: 0, priority: 5,
      weekend_adjustment_value: 12, weekend_days: [4, 5], is_active: false, // غير مفعّل افتراضياً لتفادي مضاعفة سعر نهاية الأسبوع في الخطط اليومية
    });
    await ins('promotions', {
      id: T.PROMO_SUMMER, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, code: 'SUMMER15', name_ar: 'عرض الصيف 15%', name_en: 'Summer 15%',
      discount_type: 'percent', discount_value: 15, min_nights: 3, max_discount: 500, is_active: true,
    });
    // ملاحظة: المواسم المفعّلة: رمضان (الرياض، 25%) + العيد (جدة، 20%) + نهاية الأسبوع (الرياض، 12% أيام 4-5، غير مفعّل افتراضياً)
    // → 3 مواسم. يرتّب المحرّك الموسومين المتداخلين بالأولوية (priority الأكبر يفوز).

    // 8) القوائم المرجعية وطرق الدفع والقوالب والإعدادات
    const SOURCES: Array<[string, string, string, string, number]> = [
      [T.SOURCES.direct, 'direct', 'مباشر (الاستقبال)', 'Direct', 1],
      [T.SOURCES.website, 'website', 'الموقع الإلكتروني', 'Website', 2],
      [T.SOURCES.booking_platform, 'booking_platform', 'منصة حجز إلكترونية', 'Booking platform', 3],
      [T.SOURCES.agency, 'agency', 'وكالة سفر', 'Travel agency', 4],
      [T.SOURCES.company, 'company', 'شركة متعاقدة', 'Company', 5],
      [T.SOURCES.phone, 'phone', 'هاتف', 'Phone', 6],
      [T.SOURCES.walk_in, 'walk_in', 'زيارة مباشرة', 'Walk-in', 7],
      [T.SOURCES.other, 'other', 'أخرى', 'Other', 8],
    ];
    for (const [id, code, ar, en, so] of SOURCES) await ins('lookup_sources', { id, tenant_id: T.TENANT, code, name_ar: ar, name_en: en, sort_order: so });
    const PURPOSES: Array<[string, string, string, string, number]> = [
      [T.PURPOSES.tourism, 'tourism', 'سياحة', 'Tourism', 1],
      [T.PURPOSES.business, 'business', 'عمل', 'Business', 2],
      [T.PURPOSES.treatment, 'treatment', 'علاج', 'Treatment', 3],
      [T.PURPOSES.visiting, 'visiting', 'زيارة واستقبال', 'Visiting', 4],
      [T.PURPOSES.event, 'event', 'مناسبة', 'Event', 5],
      [T.PURPOSES.other, 'other', 'أخرى', 'Other', 6],
    ];
    for (const [id, code, ar, en, so] of PURPOSES) await ins('lookup_purposes', { id, tenant_id: T.TENANT, code, name_ar: ar, name_en: en, sort_order: so });
    const PM: Array<[string, string, string, string, string, boolean, boolean, number]> = [
      [T.PAYMENT_METHODS.cash, 'cash', 'نقد', 'Cash', 'cash', false, false, 1],
      [T.PAYMENT_METHODS.mada, 'mada', 'شبكة — مدى', 'Mada', 'card', true, false, 2],
      [T.PAYMENT_METHODS.visa, 'visa', 'فيزا', 'Visa', 'card', true, false, 3],
      [T.PAYMENT_METHODS.mastercard, 'mastercard', 'ماستركارد', 'Mastercard', 'card', true, false, 4],
      [T.PAYMENT_METHODS.bank_transfer, 'bank_transfer', 'تحويل بنكي', 'Bank transfer', 'bank_transfer', true, false, 5],
      [T.PAYMENT_METHODS.online, 'online', 'دفع إلكتروني', 'Online payment', 'online', true, false, 6],
      [T.PAYMENT_METHODS.credit, 'credit', 'آجل (على الحساب)', 'Credit', 'credit', false, true, 7],
    ];
    for (const [id, code, ar, en, kind, reqRef, credit, so] of PM) {
      await ins('payment_methods', { id, tenant_id: T.TENANT, code, name_ar: ar, name_en: en, kind, requires_reference: reqRef, is_credit: credit, sort_order: so });
    }
    await ins('message_templates', { id: T.TEMPLATE_CHECKIN, tenant_id: T.TENANT, code: 'checkin_welcome', channel: 'sms', name: 'ترحيب بعد التسكين', body: 'مرحباً {guest_name}، أهلاً بك في ملاذ فاخر. رقم وحدتك {unit_code} ومغادرتك {check_out}.' });
    await ins('message_templates', { id: T.TEMPLATE_INVOICE, tenant_id: T.TENANT, code: 'invoice_issued', channel: 'email', name: 'إرسال الفاتورة', subject: 'فاتورتك الضريبية {invoice_number}', body: 'مرفق فاتورتك الضريبية من ملاذ فاخر.' });
    await ins('message_templates', { id: T.TEMPLATE_CHECKOUT, tenant_id: T.TENANT, code: 'checkout_thanks', channel: 'sms', name: 'شكر بعد المغادرة', body: 'شكراً لإقامتك يا {guest_name}، نتطلع لاستضافتك مجدداً.' });
    await ins('settings', { id: T.SETTING_TENANT_LOCALE, tenant_id: T.TENANT, branch_id: null, key: 'locale.default', value: 'ar', description: 'اللغة الافتراضية للمستأجر' });
    await ins('settings', { id: T.SETTING_BRANCH_CHECKIN, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, key: 'checkin.default_time', value: '14:00', description: 'وقت الدخول الافتراضي — الرياض' });
    await ins('settings', { id: T.SETTING_BRANCH_INVOICE, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, key: 'invoice.footer', value: 'شكراً لاختياركم ملاذ فاخر', description: 'تذييل الفاتورة' });

    // 9) العملاء (20) + وثائق الهوية
    const guests: Array<{ id: string; name: string; phone: string; type: string; idType: string; idNumber: string }> = [];
    for (let i = 0; i < GUEST_NAMES.length; i++) {
      const [fa, fth, gth, fam, fen, fEN, gender] = GUEST_NAMES[i]!;
      const gid = sid(200 + i);
      const guestType = i === 10 || i === 12 ? 'resident' : i === 11 ? 'gcc_citizen' : i === 17 ? 'visitor' : 'citizen';
      const idType = guestType === 'citizen' ? 'national_id' : guestType === 'resident' ? 'iqama' : guestType === 'gcc_citizen' ? 'gcc_id' : 'passport';
      const idNumber = idType === 'national_id' ? `10${String(23456789 + i * 37)}` : idType === 'iqama' ? `2${String(345678901 + i * 101)}` : idType === 'gcc_id' ? `784${String(199012345 + i)}` : `X${String(1234567 + i)}`;
      const phone = `9665${String(10000000 + i * 7919)}`;
      const birth = `19${String(80 + (i % 18)).padStart(2, '0')}-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 27) + 1).padStart(2, '0')}`;
      guests.push({ id: gid, name: `${fa} ${fam}`, phone, type: guestType, idType, idNumber });
      await ins('guests', {
        id: gid, tenant_id: T.TENANT, first_name_ar: fa, father_name_ar: fth, grandfather_name_ar: gth, family_name_ar: fam,
        first_name_en: fen, family_name_en: fEN, gender, birth_date: birth, birth_date_hijri: hijriOf(birth),
        guest_class: i < 3 ? 'vip' : 'regular', nationality: guestType === 'citizen' ? 'SA' : guestType === 'resident' ? (i % 2 ? 'EG' : 'IN') : guestType === 'gcc_citizen' ? 'KW' : 'JO',
        guest_type: guestType, phone_country_code: '+966', phone, email: `guest${i + 1}@example.com`, city: i % 2 ? 'الرياض' : 'جدة',
        plate_number: i % 3 === 0 ? `ا ب ج ${String(1000 + i)}` : null,
      });
      await ins('guest_identities', {
        id: sid(220 + i), tenant_id: T.TENANT, guest_id: gid, id_type: idType,
        id_number_encrypted: encryptField(idNumber), id_number_hash: blindIndex(idNumber), id_number_last4: idNumber.slice(-4),
        issuing_country: guestType === 'citizen' ? 'SA' : guestType === 'resident' ? 'SA' : guestType === 'gcc_citizen' ? 'KW' : 'JO',
        is_primary: true,
      });
    }
    const guestId = (i: number): string => sid(200 + i);

    // 10) الشركات والعقود والقائمة السوداء
    await ins('companies', { id: T.COMPANY_1, tenant_id: T.TENANT, code: 'ARAKAN', name_ar: 'شركة أركان للتطوير العقاري', name_en: 'Arkan Real Estate Development', cr_number: '1010777888', vat_number: '310000000000003', contact_person: 'م. سامي الحربي', phone: '+966114567890', email: 'bookings@arkan.example', address: 'الرياض — حي الملقا', credit_limit: 50000, payment_terms_days: 30, status: 'active' });
    await ins('companies', { id: T.COMPANY_2, tenant_id: T.TENANT, code: 'RUWAD', name_ar: 'مؤسسة رواد الأعمال', name_en: 'Ruwad Business Est.', cr_number: '4030999111', vat_number: '310000000000004', contact_person: 'أ. هند العتيبي', phone: '+966126543210', email: 'stay@ruwad.example', address: 'جدة — حي الروضة', credit_limit: 20000, payment_terms_days: 15, status: 'active' });
    await ins('company_contracts', { id: T.CONTRACT_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, company_id: T.COMPANY_1, contract_number: 'ARAKAN-2026', title: 'عقد إسكان منسوبي أركان', start_date: '2026-01-01', end_date: '2026-12-31', discount_type: 'percent', discount_value: 15, special_rates: { STD: 300, DLX: 380 }, credit_limit: 50000, payment_terms_days: 30, status: 'active' });
    await ins('company_contracts', { id: T.CONTRACT_2, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, company_id: T.COMPANY_2, contract_number: 'RUWAD-2026', title: 'عقد إسكان رواد', start_date: '2026-01-01', end_date: '2026-12-31', discount_type: 'amount', discount_value: 50, special_rates: { STU: 350 }, credit_limit: 20000, payment_terms_days: 15, status: 'active' });
    await ins('blacklist', { id: T.BLACKLIST_1, tenant_id: T.TENANT, branch_id: null, guest_id: guestId(19), id_number_hash: blindIndex(guests[19]!.idNumber), phone: guests[19]!.phone, full_name: guests[19]!.name, reason: 'عدم سداد مستحقات سابقة وإتلاف أثاث — مستوى المنع', level: 'block', is_active: true, created_by: T.USER_GM });

    // 11) الصناديق والورديات
    await ins('cash_boxes', { id: T.CASHBOX_RUH, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, code: 'RUH-MAIN', name_ar: 'الصندوق الرئيسي — الرياض', name_en: 'Riyadh Main Cash Box', opening_balance: 1000, current_balance: 0 });
    await ins('cash_boxes', { id: T.CASHBOX_JED, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, code: 'JED-MAIN', name_ar: 'الصندوق الرئيسي — جدة', name_en: 'Jeddah Main Cash Box', opening_balance: 1000, current_balance: 0 });
    await ins('shifts', {
      id: T.SHIFT_RUH_CLOSED, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, cash_box_id: T.CASHBOX_RUH, user_id: T.USER_CASHIER_RUH, shift_number: 1,
      status: 'closed', opened_at: at(-1, '08:00'), opening_balance: 1000, closed_at: at(-1, '20:00'), closing_expected: 1862.5, closing_actual: 1862.5, difference: 0,
    });
    await ins('shifts', {
      id: T.SHIFT_RUH_OPEN, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, cash_box_id: T.CASHBOX_RUH, user_id: T.USER_CASHIER_RUH, shift_number: 2,
      status: 'open', opened_at: at(0, '08:00'), opening_balance: 1862.5,
    });
    await ins('shifts', {
      id: T.SHIFT_JED_OPEN, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, cash_box_id: T.CASHBOX_JED, user_id: T.USER_RECEPTION_JED, shift_number: 1,
      status: 'open', opened_at: at(-2, '08:00'), opening_balance: 1000,
    });
    await ins('shift_closings', {
      id: sid(690), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, shift_id: T.SHIFT_RUH_CLOSED, cash_box_id: T.CASHBOX_RUH,
      opening_balance: 1000, receipts_total: 862.5, expected_cash: 1862.5, counted_cash: 1862.5, difference: 0, closed_by: T.USER_CASHIER_RUH, closed_at: at(-1, '20:00'),
    });

    // 12) الحجوزات
    let ruSeq = 420;
    let rgSeq = 440;
    let resSeq = 0;
    type ResSpec = {
      id: string; branch: string; status: string; guestId?: string; companyId?: string; contractId?: string;
      sourceCode: string; purposeCode: string; rentalMode?: string; bookingType?: string;
      checkIn: string; checkOut: string; nights: number; unitCodes: string[]; rate: number;
      paid?: number; externalRef?: string; notes?: string;
    };
    const createdRes: Record<string, { number: string; total: number; tax: number; room: number }> = {};

    async function makeReservation(spec: ResSpec): Promise<{ number: string; total: number; tax: number; room: number }> {
      resSeq++;
      const number = await nextNum(spec.branch, 'reservation');
      const room = r2(spec.rate * spec.nights * spec.unitCodes.length);
      const tax = r2(room * 0.15);
      const total = r2(room + tax);
      const paid = r2(spec.paid ?? 0);
      const balance = r2(total - paid);
      const isIn = spec.status === 'checked_in';
      const isOut = spec.status === 'checked_out';
      await ins('reservations', {
        id: spec.id, tenant_id: T.TENANT, branch_id: spec.branch, reservation_number: number, booking_type: spec.bookingType ?? 'individual',
        status: spec.status, source_id: T.SOURCES[spec.sourceCode as keyof typeof T.SOURCES], external_source_ref: spec.externalRef ?? null,
        purpose_id: T.PURPOSES[spec.purposeCode as keyof typeof T.PURPOSES], rental_mode: spec.rentalMode ?? 'daily',
        check_in: utcIso(spec.checkIn), check_out: utcIso(spec.checkOut), nights: spec.nights, adults: 1, children: 0,
        guest_id: spec.guestId ?? null, company_id: spec.companyId ?? null, contract_id: spec.contractId ?? null,
        currency: 'SAR', room_total: room, subtotal: room, tax_amount: tax, total_amount: total, paid_amount: paid, balance,
        notes: spec.notes ?? null,
        cancellation_reason: spec.status === 'cancelled' ? 'تغيير خطة النزيل' : null,
        cancelled_at: spec.status === 'cancelled' ? at(-1, '10:00') : null,
        checked_in_at: isIn || isOut ? utcIso(spec.checkIn) : null,
        checked_out_at: isOut ? at(-1, '11:30') : null,
        created_by: T.USER_RECEPTION_RUH,
      });
      for (const code of spec.unitCodes) {
        const uid = unitId(spec.branch, code);
        const ruStatus = isIn ? 'checked_in' : isOut ? 'checked_out' : spec.status === 'cancelled' ? 'cancelled' : spec.status === 'no_show' ? 'no_show' : 'reserved';
        await ins('reservation_units', {
          id: sid(ruSeq++), tenant_id: T.TENANT, branch_id: spec.branch, reservation_id: spec.id, unit_id: uid,
          guest_id: spec.guestId ?? null, status: ruStatus, rental_mode: spec.rentalMode ?? 'daily',
          check_in: utcIso(spec.checkIn), check_out: utcIso(spec.checkOut), nights: spec.nights, rate: spec.rate, adults: 1, children: 0,
          checked_in_at: isIn ? utcIso(spec.checkIn) : null, checked_out_at: isOut ? utcIso(at(-1, '11:30')) : null,
        });
      }
      if (spec.guestId) {
        await ins('reservation_guests', {
          id: sid(rgSeq++), tenant_id: T.TENANT, branch_id: spec.branch, reservation_id: spec.id, guest_id: spec.guestId,
          guest_role: 'primary', is_primary: true,
        });
      }
      createdRes[spec.id] = { number, total, tax, room };
      return { number, total, tax, room };
    }

    // RUH — وصول اليوم
    await makeReservation({ id: T.RES_ARRIVAL_RUH_1, branch: T.BRANCH_RUH, status: 'confirmed', guestId: guestId(0), sourceCode: 'direct', purposeCode: 'business', checkIn: at(0, '14:00'), checkOut: at(1, '12:00'), nights: 1, unitCodes: ['101'], rate: 350 });
    await makeReservation({ id: T.RES_ARRIVAL_RUH_2, branch: T.BRANCH_RUH, status: 'confirmed', guestId: guestId(1), sourceCode: 'website', purposeCode: 'tourism', checkIn: at(0, '15:00'), checkOut: at(2, '12:00'), nights: 2, unitCodes: ['102'], rate: 350 });
    // RUH — مغادرة اليوم (مقيم حالياً)
    await makeReservation({ id: T.RES_DEPART_RUH, branch: T.BRANCH_RUH, status: 'checked_in', guestId: guestId(2), sourceCode: 'booking_platform', purposeCode: 'tourism', checkIn: at(-1, '14:00'), checkOut: at(0, '12:00'), nights: 1, unitCodes: ['103'], rate: 350 });
    // RUH — مقيم (4 ليالٍ) مع دفعة جزئية + مسودة فاتورة
    await makeReservation({ id: T.RES_INHOUSE_RUH_1, branch: T.BRANCH_RUH, status: 'checked_in', guestId: guestId(3), sourceCode: 'phone', purposeCode: 'visiting', checkIn: at(-2, '14:10'), checkOut: at(2, '12:00'), nights: 4, unitCodes: ['104'], rate: 450, paid: 500, externalRef: 'PH-77821' });
    // RUH — مقيم (3 ليالٍ)
    await makeReservation({ id: T.RES_INHOUSE_RUH_2, branch: T.BRANCH_RUH, status: 'checked_in', guestId: guestId(4), sourceCode: 'walk_in', purposeCode: 'business', checkIn: at(0, '13:00'), checkOut: at(3, '12:00'), nights: 3, unitCodes: ['105'], rate: 450 });
    // RUH — مغادر (تم الخروج والفوترة)
    await makeReservation({ id: T.RES_CHECKED_OUT_RUH, branch: T.BRANCH_RUH, status: 'checked_out', guestId: guestId(5), sourceCode: 'agency', purposeCode: 'tourism', checkIn: at(-3, '14:00'), checkOut: at(-1, '12:00'), nights: 2, unitCodes: ['106'], rate: 350, paid: 862.5, externalRef: 'AG-4471' });
    // RUH — مستقبلي
    await makeReservation({ id: T.RES_FUTURE_RUH, branch: T.BRANCH_RUH, status: 'confirmed', guestId: guestId(6), sourceCode: 'website', purposeCode: 'tourism', checkIn: at(5, '14:00'), checkOut: at(7, '12:00'), nights: 2, unitCodes: ['107'], rate: 350 });
    // RUH — ملغى
    await makeReservation({ id: T.RES_CANCELLED_RUH, branch: T.BRANCH_RUH, status: 'cancelled', guestId: guestId(7), sourceCode: 'phone', purposeCode: 'visiting', checkIn: at(4, '14:00'), checkOut: at(6, '12:00'), nights: 2, unitCodes: ['108'], rate: 350 });
    // RUH — عدم حضور
    await makeReservation({ id: T.RES_NOSHOW_RUH, branch: T.BRANCH_RUH, status: 'no_show', guestId: guestId(8), sourceCode: 'website', purposeCode: 'business', checkIn: at(-2, '14:00'), checkOut: at(-1, '12:00'), nights: 1, unitCodes: ['109'], rate: 350 });
    // JED — وصول اليوم
    await makeReservation({ id: T.RES_ARRIVAL_JED, branch: T.BRANCH_JED, status: 'confirmed', guestId: guestId(9), sourceCode: 'direct', purposeCode: 'tourism', checkIn: at(0, '14:00'), checkOut: at(1, '12:00'), nights: 1, unitCodes: ['101'], rate: 400 });
    // JED — مقيم
    await makeReservation({ id: T.RES_INHOUSE_JED, branch: T.BRANCH_JED, status: 'checked_in', guestId: guestId(10), sourceCode: 'company', purposeCode: 'business', checkIn: at(-1, '14:00'), checkOut: at(1, '12:00'), nights: 2, unitCodes: ['102'], rate: 400, companyId: T.COMPANY_2 });
    // JED — مغادر
    await makeReservation({ id: T.RES_CHECKED_OUT_JED, branch: T.BRANCH_JED, status: 'checked_out', guestId: guestId(11), sourceCode: 'booking_platform', purposeCode: 'tourism', checkIn: at(-2, '14:00'), checkOut: at(-1, '12:00'), nights: 1, unitCodes: ['103'], rate: 400, paid: 460 });
    // RUH — حجز جماعي لشركة (وحدتان)
    const grp = await makeReservation({ id: T.RES_GROUP_RUH, branch: T.BRANCH_RUH, status: 'confirmed', guestId: guestId(12), companyId: T.COMPANY_1, contractId: T.CONTRACT_1, sourceCode: 'company', purposeCode: 'business', bookingType: 'group', checkIn: at(10, '14:00'), checkOut: at(13, '12:00'), nights: 3, unitCodes: ['110', '111'], rate: 450, externalRef: 'ARK-2026-014' });
    for (const gi of [16, 17]) {
      await ins('reservation_guests', { id: sid(rgSeq++), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, reservation_id: T.RES_GROUP_RUH, guest_id: guestId(gi), guest_role: 'companion', is_primary: false });
    }
    // JED — مؤقت
    await makeReservation({ id: T.RES_TENTATIVE_JED, branch: T.BRANCH_JED, status: 'tentative', guestId: guestId(13), sourceCode: 'phone', purposeCode: 'visiting', checkIn: at(0, '16:00'), checkOut: at(1, '12:00'), nights: 1, unitCodes: ['104'], rate: 400 });
    // RUH — وصول اليوم مع تأمين
    await makeReservation({ id: T.RES_ARRIVAL_RUH_DEPOSIT, branch: T.BRANCH_RUH, status: 'confirmed', guestId: guestId(14), sourceCode: 'direct', purposeCode: 'event', checkIn: at(0, '14:00'), checkOut: at(1, '12:00'), nights: 1, unitCodes: ['112'], rate: 900 });
    // RUH — متأخر عن الخروج (كانت المغادرة أمس)
    await makeReservation({ id: T.RES_OVERDUE_RUH, branch: T.BRANCH_RUH, status: 'checked_in', guestId: guestId(15), sourceCode: 'walk_in', purposeCode: 'business', checkIn: at(-3, '14:00'), checkOut: at(-1, '12:00'), nights: 2, unitCodes: ['201'], rate: 350 });

    // 13) الإقامات
    const STAYS: Array<[string, string, string, string, string, string, string | null]> = [
      // [stayId, reservationId, unitCode, guestIdx, actualIn, expectedOut, actualOut]
      [T.STAY_DEPART_RUH, T.RES_DEPART_RUH, '103', '2', at(-1, '14:05'), at(0, '12:00'), null],
      [T.STAY_INHOUSE_RUH_1, T.RES_INHOUSE_RUH_1, '104', '3', at(-2, '14:10'), at(2, '12:00'), null],
      [T.STAY_INHOUSE_RUH_2, T.RES_INHOUSE_RUH_2, '105', '4', at(0, '13:00'), at(3, '12:00'), null],
      [T.STAY_CHECKED_OUT_RUH, T.RES_CHECKED_OUT_RUH, '106', '5', at(-3, '14:00'), at(-1, '12:00'), at(-1, '11:30')],
      [T.STAY_INHOUSE_JED, T.RES_INHOUSE_JED, '102', '10', at(-1, '14:00'), at(1, '12:00'), null],
      [T.STAY_CHECKED_OUT_JED, T.RES_CHECKED_OUT_JED, '103', '11', at(-2, '14:00'), at(-1, '12:00'), at(-1, '11:45')],
      [T.STAY_OVERDUE_RUH, T.RES_OVERDUE_RUH, '201', '15', at(-3, '14:00'), at(-1, '12:00'), null],
    ];
    for (const [stayId, resId, unitCode, gIdx, aIn, expOut, aOut] of STAYS) {
      const branch = unitCode === '102' || unitCode === '103' ? (resId === T.RES_CHECKED_OUT_JED || resId === T.RES_INHOUSE_JED ? T.BRANCH_JED : T.BRANCH_RUH) : T.BRANCH_RUH;
      const ru = await client.query<{ id: string }>('SELECT id FROM reservation_units WHERE reservation_id = $1 LIMIT 1', [resId]);
      await ins('stays', {
        id: stayId, tenant_id: T.TENANT, branch_id: branch, reservation_id: resId, reservation_unit_id: ru.rows[0]!.id,
        unit_id: unitId(branch, unitCode), guest_id: guestId(Number(gIdx)), status: aOut ? 'checked_out' : 'in_house',
        actual_check_in: utcIso(aIn), expected_check_out: utcIso(expOut), actual_check_out: aOut ? utcIso(aOut) : null, adults: 1, children: 0,
        checked_in_by: branch === T.BRANCH_RUH ? T.USER_RECEPTION_RUH : T.USER_RECEPTION_JED,
        checked_out_by: aOut ? (branch === T.BRANCH_RUH ? T.USER_RECEPTION_RUH : T.USER_RECEPTION_JED) : null,
      });
    }
    // تمديد إقامة واحد (سجل تاريخي)
    await ins('stay_extensions', { id: sid(465), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, stay_id: T.STAY_INHOUSE_RUH_1, old_check_out: utcIso(at(1, '12:00')), new_check_out: utcIso(at(2, '12:00')), extra_amount: 450, reason: 'تمديد ليلة واحدة بطلب النزيل', approved_by: T.USER_BM_RUH });

    // 14) كشوف الحساب وبنودها
    let fiSeq = 500;
    async function makeFolio(id: string, branch: string, resId: string, gIdx: number, status: string, items: Array<[string, string, number, number, number, number, number]>, paidTotal: number): Promise<void> {
      const number = await nextNum(branch, 'folio');
      let charges = 0;
      for (const it of items) charges = r2(charges + it[4] + it[5]);
      const balance = r2(charges - paidTotal);
      await ins('folios', {
        id, tenant_id: T.TENANT, branch_id: branch, folio_number: number, reservation_id: resId, guest_id: guestId(gIdx),
        status, currency: 'SAR', total_charges: charges, total_payments: paidTotal, total_discounts: 0, balance,
        closed_at: status === 'open' ? null : at(-1, '11:30'), closed_by: status === 'open' ? null : T.USER_CASHIER_RUH,
      });
      for (const [itemType, desc, qty, unitPrice, lineTotal, taxRate, taxAmount] of items) {
        await ins('folio_items', {
          id: sid(fiSeq++), tenant_id: T.TENANT, branch_id: branch, folio_id: id, item_type: itemType, description: desc,
          quantity: qty, unit_price: unitPrice, discount_amount: 0, tax_rate: taxRate, tax_amount: taxAmount, line_total: lineTotal,
          posted_at: at(-2, '12:00'), posted_by: T.USER_RECEPTION_RUH, is_voided: false,
        });
      }
    }
    // RUH مغادر — 2 ليالٍ × 350 + خدمة 50
    await makeFolio(T.FOLIO_CHECKED_OUT_RUH, T.BRANCH_RUH, T.RES_CHECKED_OUT_RUH, 5, 'settled', [
      ['room_charge', 'إيجار الوحدة 106 — ليلتان', 2, 350, 700, 15, 105],
      ['service', 'خدمة غسيل ملابس', 1, 50, 50, 15, 7.5],
    ], 862.5);
    // RUH مقيم — 4 ليالٍ × 450
    await makeFolio(T.FOLIO_INHOUSE_RUH_1, T.BRANCH_RUH, T.RES_INHOUSE_RUH_1, 3, 'open', [
      ['room_charge', 'إيجار الوحدة 104 — 4 ليالٍ', 4, 450, 1800, 15, 270],
    ], 500);
    // RUH وصول — ليلة × 350
    await makeFolio(T.FOLIO_ARRIVAL_RUH_1, T.BRANCH_RUH, T.RES_ARRIVAL_RUH_1, 0, 'open', [
      ['room_charge', 'إيجار الوحدة 101 — ليلة واحدة', 1, 350, 350, 15, 52.5],
    ], 0);
    // JED مغادر — ليلة × 400
    await makeFolio(T.FOLIO_CHECKED_OUT_JED, T.BRANCH_JED, T.RES_CHECKED_OUT_JED, 11, 'settled', [
      ['room_charge', 'إيجار الوحدة 103 — ليلة واحدة', 1, 400, 400, 15, 60],
    ], 460);
    // JED مقيم — ليلتان × 400
    await makeFolio(T.FOLIO_INHOUSE_JED, T.BRANCH_JED, T.RES_INHOUSE_JED, 10, 'open', [
      ['room_charge', 'إيجار الوحدة 102 — ليلتان', 2, 400, 800, 15, 120],
    ], 0);
    // RUH وصول مع تأمين — ليلة × 900
    await makeFolio(T.FOLIO_ARRIVAL_RUH_DEPOSIT, T.BRANCH_RUH, T.RES_ARRIVAL_RUH_DEPOSIT, 14, 'open', [
      ['room_charge', 'إيجار الوحدة 112 — ليلة واحدة', 1, 900, 900, 15, 135],
    ], 0);
    // RUH المغادر: تصحيح folio_item posted_at إلى تاريخ أقرب (لأجل تقارير اليوم) — يبقى كما هو

    // 15) الفواتير
    // فاتورة صادرة — الرياض (قياسية)
    const invRuh = await nextDoc(T.BRANCH_RUH, 'invoice_standard', 'INV');
    const invRuhNo = invRuh.seq;
    const invRuhIssuedAt = at(-1, '11:40');
    const ruhQr = zatcaQr('ملاذ فاخر للضيافة — الرياض', '300000000000003', invRuhIssuedAt, 862.5, 112.5);
    // ملاحظة: الفاتورة الصادرة وبنودها غير قابلة للتعديل/الإضافة بعد الإصدار (Trigger)،
    // لذا تُدرج كمسودة أولاً + بنودها ثم تُحدَّث إلى issued (نفس مسار الإصدار الحقيقي).
    await ins('invoices', {
      id: T.INVOICE_CHECKED_OUT_RUH, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, invoice_number: invRuhNo, display_number: invRuh.display, doc_year: invRuh.year, doc_seq: invRuhNo, invoice_type: 'standard', status: 'draft',
      einvoice_status: 'not_submitted', folio_id: T.FOLIO_CHECKED_OUT_RUH, reservation_id: T.RES_CHECKED_OUT_RUH, guest_id: guestId(5),
      issue_date: invRuhIssuedAt, supply_date: riyadhDay(-3), currency: 'SAR',
      seller_name: 'ملاذ فاخر للضيافة — الرياض', seller_vat_number: '300000000000003', seller_address: 'طريق الملك فهد، حي العليا، الرياض',
      buyer_name: guests[5]!.name, buyer_id_type: 'national_id', buyer_id_number: '******' + guests[5]!.idNumber.slice(-4),
      subtotal: 750, discount_total: 0, tax_total: 112.5, total: 862.5, paid_amount: 862.5, qr_code: ruhQr,
      issued_by: T.USER_CASHIER_RUH, issued_at: invRuhIssuedAt, created_by: T.USER_RECEPTION_RUH,
    });
    await ins('invoice_lines', { id: sid(560), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, invoice_id: T.INVOICE_CHECKED_OUT_RUH, line_number: 1, description: 'إيجار الوحدة 106 — ليلتان', quantity: 2, unit_price: 350, discount_amount: 0, tax_rate: 15, tax_amount: 105, line_total: 700, line_total_with_tax: 805 });
    await ins('invoice_lines', { id: sid(561), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, invoice_id: T.INVOICE_CHECKED_OUT_RUH, line_number: 2, description: 'خدمة غسيل ملابس', quantity: 1, unit_price: 50, discount_amount: 0, tax_rate: 15, tax_amount: 7.5, line_total: 50, line_total_with_tax: 57.5 });
    await client.query(`UPDATE invoices SET status = 'issued' WHERE id = $1`, [T.INVOICE_CHECKED_OUT_RUH]);

    // فاتورة صادرة — جدة (مبسطة)
    const invJed = await nextDoc(T.BRANCH_JED, 'invoice_simplified', 'SIM');
    const invJedNo = invJed.seq;
    const invJedIssuedAt = at(-1, '11:50');
    await ins('invoices', {
      id: T.INVOICE_CHECKED_OUT_JED, tenant_id: T.TENANT, branch_id: T.BRANCH_JED, invoice_number: invJedNo, display_number: invJed.display, doc_year: invJed.year, doc_seq: invJedNo, invoice_type: 'simplified', status: 'draft',
      einvoice_status: 'not_submitted', folio_id: T.FOLIO_CHECKED_OUT_JED, reservation_id: T.RES_CHECKED_OUT_JED, guest_id: guestId(11),
      issue_date: invJedIssuedAt, supply_date: riyadhDay(-2), currency: 'SAR',
      seller_name: 'ملاذ فاخر للضيافة — جدة', seller_vat_number: '300000000000004', seller_address: 'شارع الأمير سلطان، حي الروضة، جدة',
      buyer_name: guests[11]!.name, subtotal: 400, discount_total: 0, tax_total: 60, total: 460, paid_amount: 460,
      qr_code: zatcaQr('ملاذ فاخر للضيافة — جدة', '300000000000004', invJedIssuedAt, 460, 60),
      issued_by: T.USER_RECEPTION_JED, issued_at: invJedIssuedAt, created_by: T.USER_RECEPTION_JED,
    });
    await ins('invoice_lines', { id: sid(562), tenant_id: T.TENANT, branch_id: T.BRANCH_JED, invoice_id: T.INVOICE_CHECKED_OUT_JED, line_number: 1, description: 'إيجار الوحدة 103 — ليلة واحدة', quantity: 1, unit_price: 400, discount_amount: 0, tax_rate: 15, tax_amount: 60, line_total: 400, line_total_with_tax: 460 });
    await client.query(`UPDATE invoices SET status = 'issued' WHERE id = $1`, [T.INVOICE_CHECKED_OUT_JED]);

    // فاتورة مسودة — الرياض (للنزيل المقيم حالياً)
    await ins('invoices', {
      id: T.INVOICE_DRAFT_RUH, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, invoice_number: null, invoice_type: 'standard', status: 'draft',
      einvoice_status: 'not_submitted', folio_id: T.FOLIO_INHOUSE_RUH_1, reservation_id: T.RES_INHOUSE_RUH_1, guest_id: guestId(3),
      supply_date: riyadhDay(-2), due_date: riyadhDay(2), currency: 'SAR',
      seller_name: 'ملاذ فاخر للضيافة — الرياض', seller_vat_number: '300000000000003', seller_address: 'طريق الملك فهد، حي العليا، الرياض',
      buyer_name: guests[3]!.name, subtotal: 1800, discount_total: 0, tax_total: 270, total: 2070, paid_amount: 0,
      notes: 'مسودة — تتطلب اعتماد النزيل وأي دفعات إضافية قبل الإصدار', created_by: T.USER_ACCOUNTANT,
    });
    await ins('invoice_lines', { id: sid(563), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, invoice_id: T.INVOICE_DRAFT_RUH, line_number: 1, description: 'إيجار الوحدة 104 — 4 ليالٍ', quantity: 4, unit_price: 450, discount_amount: 0, tax_rate: 15, tax_amount: 270, line_total: 1800, line_total_with_tax: 2070 });

    // 16) التأمينات
    await ins('deposits', {
      id: T.DEPOSIT_ARRIVAL_RUH, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, reservation_id: T.RES_ARRIVAL_RUH_DEPOSIT, guest_id: guestId(14),
      payment_method_id: T.PAYMENT_METHODS.cash, deposit_type: 'cash', amount: 500, applied_amount: 0, refunded_amount: 0, currency: 'SAR', status: 'held', received_at: at(0, '09:40'),
    });

    // 17) سندات القبض والصرف والأمر وربطها بالمدفوعات وحركات الصندوق
    let paySeq = 620;
    let txSeq = 640;
    async function receipt(opts: { id: string; branch: string; cashBox: string; shift: string; method: string; amount: number; payer: string; purpose: string; reservationId?: string; folioId?: string; invoiceId?: string; depositId?: string; time: string; ref?: string; direction: 'receipt' | 'deposit_receipt'; txType: 'receipt' | 'deposit_receipt'; balanceAfter: number }): Promise<void> {
      const vno = await nextDoc(opts.branch, 'receipt_voucher', 'RCV');
      await ins('receipt_vouchers', {
        id: opts.id, tenant_id: T.TENANT, branch_id: opts.branch, voucher_number: vno.seq, display_number: vno.display, doc_year: vno.year, doc_seq: vno.seq, status: 'issued', payment_method_id: opts.method,
        cash_box_id: opts.cashBox, shift_id: opts.shift, reservation_id: opts.reservationId ?? null, folio_id: opts.folioId ?? null,
        invoice_id: opts.invoiceId ?? null, deposit_id: opts.depositId ?? null, payer_name: opts.payer, purpose: opts.purpose,
        amount: opts.amount, currency: 'SAR', payment_time: opts.time, reference_no: opts.ref ?? null,
        received_by: opts.branch === T.BRANCH_RUH ? T.USER_CASHIER_RUH : T.USER_RECEPTION_JED,
      });
      const pno = await nextNum(opts.branch, 'payment');
      await ins('payments', {
        id: sid(paySeq++), tenant_id: T.TENANT, branch_id: opts.branch, payment_number: pno, direction: opts.direction, voucher_type: 'receipt',
        voucher_id: opts.id, reservation_id: opts.reservationId ?? null, folio_id: opts.folioId ?? null, invoice_id: opts.invoiceId ?? null,
        deposit_id: opts.depositId ?? null, payment_method_id: opts.method, cash_box_id: opts.cashBox, shift_id: opts.shift,
        amount: opts.amount, currency: 'SAR', status: 'completed', paid_at: opts.time, received_by: opts.branch === T.BRANCH_RUH ? T.USER_CASHIER_RUH : T.USER_RECEPTION_JED,
      });
      await ins('cash_box_transactions', {
        id: sid(txSeq++), tenant_id: T.TENANT, branch_id: opts.branch, cash_box_id: opts.cashBox, shift_id: opts.shift, tx_type: opts.txType,
        direction: 'in', amount: opts.amount, balance_after: opts.balanceAfter, reference_type: 'receipt_voucher', reference_id: opts.id,
        description: opts.purpose, occurred_at: opts.time,
      });
    }

    // 1) سداد فاتورة الرياض (وردية مغلقة): 1000 + 862.50 → 1862.50
    await receipt({ id: T.RECEIPT_VOUCHER_1, branch: T.BRANCH_RUH, cashBox: T.CASHBOX_RUH, shift: T.SHIFT_RUH_CLOSED, method: T.PAYMENT_METHODS.mada, amount: 862.5, payer: guests[5]!.name, purpose: 'سداد الفاتورة الضريبية', reservationId: T.RES_CHECKED_OUT_RUH, folioId: T.FOLIO_CHECKED_OUT_RUH, invoiceId: T.INVOICE_CHECKED_OUT_RUH, time: at(-1, '11:35'), ref: 'MADA-77120', direction: 'receipt', txType: 'receipt', balanceAfter: 1862.5 });
    // 2) دفعة جزئية للنزيل المقيم (وردية مفتوحة) → 2362.50
    await receipt({ id: T.RECEIPT_VOUCHER_4, branch: T.BRANCH_RUH, cashBox: T.CASHBOX_RUH, shift: T.SHIFT_RUH_OPEN, method: T.PAYMENT_METHODS.cash, amount: 500, payer: guests[3]!.name, purpose: 'دفعة مقدمة على الإقامة', reservationId: T.RES_INHOUSE_RUH_1, folioId: T.FOLIO_INHOUSE_RUH_1, time: at(0, '09:10'), direction: 'receipt', txType: 'receipt', balanceAfter: 2362.5 });
    // 3) تأمين وصول الرياض (وردية مفتوحة) → 2862.50
    await receipt({ id: T.RECEIPT_VOUCHER_2, branch: T.BRANCH_RUH, cashBox: T.CASHBOX_RUH, shift: T.SHIFT_RUH_OPEN, method: T.PAYMENT_METHODS.cash, amount: 500, payer: guests[14]!.name, purpose: 'تأمين حجز (مسترد)', reservationId: T.RES_ARRIVAL_RUH_DEPOSIT, folioId: T.FOLIO_ARRIVAL_RUH_DEPOSIT, depositId: T.DEPOSIT_ARRIVAL_RUH, time: at(0, '09:40'), direction: 'deposit_receipt', txType: 'deposit_receipt', balanceAfter: 2862.5 });
    // 4) سداد فاتورة جدة → 1460
    await receipt({ id: T.RECEIPT_VOUCHER_3, branch: T.BRANCH_JED, cashBox: T.CASHBOX_JED, shift: T.SHIFT_JED_OPEN, method: T.PAYMENT_METHODS.cash, amount: 460, payer: guests[11]!.name, purpose: 'سداد الفاتورة', reservationId: T.RES_CHECKED_OUT_JED, folioId: T.FOLIO_CHECKED_OUT_JED, invoiceId: T.INVOICE_CHECKED_OUT_JED, time: at(-1, '11:45'), direction: 'receipt', txType: 'receipt', balanceAfter: 1460 });

    // مصروف + سند صرف (150) → 3057.50
    const expNo = await nextNum(T.BRANCH_RUH, 'expense');
    await ins('expenses', { id: T.EXPENSE_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, expense_number: expNo, category: 'مستلزمات نظافة', description: 'شراء مستلزمات تنظيف وضيافة', amount: 150, currency: 'SAR', payment_method_id: T.PAYMENT_METHODS.cash, cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, expense_date: riyadhDay(0), created_by: T.USER_CASHIER_RUH });
    const pvNo = await nextDoc(T.BRANCH_RUH, 'payment_voucher', 'PV');
    await ins('payment_vouchers', { id: T.PAYMENT_VOUCHER_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, voucher_number: pvNo.seq, display_number: pvNo.display, doc_year: pvNo.year, doc_seq: pvNo.seq, status: 'issued', payment_method_id: T.PAYMENT_METHODS.cash, cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, expense_id: T.EXPENSE_1, payee_name: 'مؤسسة النظافة الحديثة', purpose: 'مستلزمات نظافة', amount: 150, currency: 'SAR', payment_time: at(0, '10:15'), paid_by: T.USER_CASHIER_RUH });
    await client.query('UPDATE expenses SET payment_voucher_id = $1 WHERE id = $2', [T.PAYMENT_VOUCHER_1, T.EXPENSE_1]);
    const pvPayNo = await nextNum(T.BRANCH_RUH, 'payment');
    await ins('payments', { id: sid(paySeq++), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, payment_number: pvPayNo, direction: 'payment', voucher_type: 'payment', voucher_id: T.PAYMENT_VOUCHER_1, payment_method_id: T.PAYMENT_METHODS.cash, cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, amount: 150, currency: 'SAR', status: 'completed', paid_at: at(0, '10:15'), received_by: T.USER_CASHIER_RUH });
    await ins('cash_box_transactions', { id: sid(txSeq++), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, tx_type: 'payment', direction: 'out', amount: 150, balance_after: 2712.5, reference_type: 'payment_voucher', reference_id: T.PAYMENT_VOUCHER_1, description: 'سند صرف — مستلزمات نظافة', occurred_at: at(0, '10:15') });

    // سند أمر (إيداع بنكي 1000) → 2057.50
    const ovNo = await nextDoc(T.BRANCH_RUH, 'order_voucher', 'ORD');
    await ins('order_vouchers', { id: T.ORDER_VOUCHER_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, voucher_number: ovNo.seq, display_number: ovNo.display, doc_year: ovNo.year, doc_seq: ovNo.seq, status: 'issued', order_type: 'bank_deposit', cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, beneficiary_name: 'مصرف الراجحي — حساب المنشأة', amount: 1000, currency: 'SAR', order_time: at(0, '11:00'), reference_no: 'DEP-2026-001', issued_by: T.USER_CASHIER_RUH });
    const ovPayNo = await nextNum(T.BRANCH_RUH, 'payment');
    await ins('payments', { id: sid(paySeq++), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, payment_number: ovPayNo, direction: 'order', voucher_type: 'order', voucher_id: T.ORDER_VOUCHER_1, payment_method_id: T.PAYMENT_METHODS.cash, cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, amount: 1000, currency: 'SAR', status: 'completed', reference_no: 'DEP-2026-001', paid_at: at(0, '11:00'), received_by: T.USER_CASHIER_RUH });
    await ins('cash_box_transactions', { id: sid(txSeq++), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, cash_box_id: T.CASHBOX_RUH, shift_id: T.SHIFT_RUH_OPEN, tx_type: 'order', direction: 'out', amount: 1000, balance_after: 1712.5, reference_type: 'order_voucher', reference_id: T.ORDER_VOUCHER_1, description: 'سند أمر — إيداع بنكي', occurred_at: at(0, '11:00') });

    await client.query('UPDATE cash_boxes SET current_balance = 1712.5 WHERE id = $1', [T.CASHBOX_RUH]);
    await client.query('UPDATE cash_boxes SET current_balance = 1460 WHERE id = $1', [T.CASHBOX_JED]);

    // 18) مهام التدبير المنزلي والصيانة
    await ins('housekeeping_tasks', { id: T.HK_TASK_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, unit_id: unitId(T.BRANCH_RUH, '106'), task_type: 'checkout_clean', status: 'pending', priority: 'high', assigned_to: T.USER_HOUSEKEEPING_RUH, reservation_id: T.RES_CHECKED_OUT_RUH, stay_id: T.STAY_CHECKED_OUT_RUH, notes: 'تنظيف كامل بعد مغادرة النزيل' });
    await ins('housekeeping_tasks', { id: T.HK_TASK_2, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, unit_id: unitId(T.BRANCH_RUH, '111'), task_type: 'deep_clean', status: 'in_progress', priority: 'medium', assigned_to: T.USER_HOUSEKEEPING_RUH, started_at: at(0, '09:30'), notes: 'تنظيف عميق قبل الحجز الجماعي' });
    await ins('housekeeping_tasks', { id: T.HK_TASK_3, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, unit_id: unitId(T.BRANCH_RUH, '103'), task_type: 'checkout_clean', status: 'pending', priority: 'urgent', assigned_to: T.USER_HOUSEKEEPING_RUH, reservation_id: T.RES_DEPART_RUH, stay_id: T.STAY_DEPART_RUH, notes: 'خروج اليوم — جاهزية للوصول التالي' });

    const mt1 = await nextNum(T.BRANCH_RUH, 'maintenance_ticket');
    await ins('maintenance_tickets', { id: T.MAINT_TICKET_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, ticket_number: mt1, unit_id: unitId(T.BRANCH_RUH, '202'), title: 'تسرب مياه في الحمام', description: 'تسرب من مواسير المغسلة مع تلف جزء من الجبس', category: 'سباكة', severity: 'high', status: 'open', reported_by: T.USER_HOUSEKEEPING_RUH, assigned_to: T.USER_MAINTENANCE_RUH, out_of_order: true, created_by: T.USER_HOUSEKEEPING_RUH });
    const mt2 = await nextNum(T.BRANCH_RUH, 'maintenance_ticket');
    await ins('maintenance_tickets', { id: T.MAINT_TICKET_2, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, ticket_number: mt2, unit_id: unitId(T.BRANCH_RUH, '203'), title: 'مقبس كهرباء لا يعمل', description: 'المقبس المجاور للسرير لا يعمل', category: 'كهرباء', severity: 'low', status: 'open', reported_by: T.USER_HOUSEKEEPING_RUH, assigned_to: T.USER_MAINTENANCE_RUH, out_of_order: false, created_by: T.USER_HOUSEKEEPING_RUH });

    // 18.5) الموردون (مستوى المستأجر — مشتركون بين الفروع)
    await ins('suppliers', { id: T.SUPPLIER_1, tenant_id: T.TENANT, code: 'SUP-CLEAN', name_ar: 'مؤسسة النظافة الحديثة', name_en: 'Modern Cleaning Est.', category: 'خدمات نظافة', contact_person: 'أحمد الزهراني', phone: '+966501112233', email: 'clean@suppliers.example', address: 'الرياض — الصناعية', payment_terms_days: 30, status: 'active' });
    await ins('suppliers', { id: T.SUPPLIER_2, tenant_id: T.TENANT, code: 'SUP-HOSP', name_ar: 'شركة الضيافة الفاخرة للتجهيزات', name_en: 'Luxury Hospitality Supplies', category: 'مستلزمات ضيافة', contact_person: 'نورة القحطاني', phone: '+966502223344', email: 'hosp@suppliers.example', address: 'جدة — حي الروضة', payment_terms_days: 15, status: 'active' });
    await ins('suppliers', { id: T.SUPPLIER_3, tenant_id: T.TENANT, code: 'SUP-MAINT', name_ar: 'ورشة الإتقان للصيانة', name_en: 'Itqan Maintenance Workshop', category: 'صيانة عامة', contact_person: 'خالد العتيبي', phone: '+966503334455', email: 'maint@suppliers.example', address: 'الرياض — حي الملقا', payment_terms_days: 0, status: 'active' });

    // 19) التكاملات وسجلاتها والإشعارات والتدقيق و Webhooks والأحداث
    await ins('integrations', { id: T.INTEGRATION_ELM, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, provider: 'security_platform', category: 'security', name_ar: 'التكامل الأمني — الجهات الحكومية', name_en: 'Security Integration', status: 'connected', last_status: 'success', last_sync_at: at(0, '09:00'), is_active: true, sort_order: 1 });
    await ins('integrations', { id: T.INTEGRATION_TOURISM, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, provider: 'tourism_platform', category: 'tourism', name_ar: 'التكامل مع المنصة السياحية', name_en: 'Tourism Platform', status: 'connected', last_status: 'success', last_sync_at: at(-1, '18:00'), is_active: true, sort_order: 2 });
    await ins('integrations', { id: T.INTEGRATION_PAYMENT, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, provider: 'payment_gateway', category: 'payment', name_ar: 'بوابة الدفع الإلكتروني', name_en: 'Payment Gateway', status: 'error', last_status: 'failed', last_sync_at: at(0, '08:10'), is_active: true, sort_order: 3 });
    await ins('integrations', { id: T.INTEGRATION_SMS, tenant_id: T.TENANT, branch_id: null, provider: 'sms_gateway', category: 'messaging', name_ar: 'بوابة الرسائل النصية', name_en: 'SMS Gateway', status: 'disabled', last_status: 'unknown', is_active: false, sort_order: 4 });
    await ins('integration_logs', { id: sid(740), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, integration_id: T.INTEGRATION_PAYMENT, direction: 'outbound', action: 'payment.capture', status: 'failed', http_status: 502, error_message: 'Upstream timeout after 30000ms', correlation_id: sid(799), duration_ms: 30000, created_at: at(0, '08:10') });
    await ins('integration_logs', { id: sid(741), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, integration_id: T.INTEGRATION_ELM, direction: 'outbound', action: 'guest.verify', status: 'success', http_status: 200, correlation_id: sid(798), duration_ms: 412, created_at: at(0, '09:00') });
    await ins('notifications', { id: T.NOTIFICATION_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, user_id: T.USER_RECEPTION_RUH, title: 'نزيل متأخر عن الخروج', body: 'الوحدة 201 — النزيل تجاوز وقت المغادرة المحدد', category: 'frontdesk', channel: 'in_app', status: 'pending', data: { reservation_id: T.RES_OVERDUE_RUH, unit_code: '201' }, created_at: at(0, '12:05') });
    await ins('notifications', { id: T.NOTIFICATION_2, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, user_id: T.USER_CASHIER_RUH, title: 'فشل تكامل بوابة الدفع', body: 'فشلت محاولة الاتصال ببوابة الدفع — راجع التكاملات', category: 'integrations', channel: 'in_app', status: 'pending', data: { integration_id: T.INTEGRATION_PAYMENT }, created_at: at(0, '08:11') });
    await ins('audit_logs', { id: T.AUDIT_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, user_id: T.USER_CASHIER_RUH, action: 'invoice.issued', entity_type: 'invoice', entity_id: T.INVOICE_CHECKED_OUT_RUH, after_data: { invoice_number: invRuhNo, total: 862.5, einvoice_status: 'not_submitted' }, request_id: 'seed-audit-1', created_at: at(-1, '11:40') });
    await ins('audit_logs', { id: sid(761), tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, user_id: T.USER_GM, action: 'blacklist.created', entity_type: 'blacklist', entity_id: T.BLACKLIST_1, after_data: { guest_id: guestId(19), level: 'block' }, request_id: 'seed-audit-2', created_at: at(-5, '10:00') });
    await ins('webhooks', { id: T.WEBHOOK_1, tenant_id: T.TENANT, url: 'https://example.com/hooks/malaz', description: 'Webhook تجريبي لأحداث الفوترة والحجوزات', events: ['invoice.issued', 'reservation.created', 'stay.checked_in'], is_active: true });
    await ins('domain_events', { id: T.DOMAIN_EVENT_1, tenant_id: T.TENANT, branch_id: T.BRANCH_RUH, aggregate_type: 'invoice', aggregate_id: T.INVOICE_CHECKED_OUT_RUH, event_type: 'invoice.issued', payload: { invoice_number: invRuhNo, total: 862.5 }, status: 'processed', processed_at: at(-1, '11:40'), created_at: at(-1, '11:40') });

    // 20) تحديث Materialized View للوحة المعلومات
    await client.query('REFRESH MATERIALIZED VIEW mv_branch_dashboard_daily');
    await client.query('COMMIT');

    const counts = await client.query<{ units: string; guests: string; reservations: string; invoices: string }>(
      `SELECT (SELECT count(*) FROM units) AS units, (SELECT count(*) FROM guests) AS guests,
              (SELECT count(*) FROM reservations) AS reservations, (SELECT count(*) FROM invoices) AS invoices`,
    );
    console.log('✅ Seed اكتمل:', counts.rows[0]);
    console.log(`   المستأجر: ${T.TENANT} | فرع الرياض: ${T.BRANCH_RUH} | فرع جدة: ${T.BRANCH_JED}`);
    console.log(`   كلمة مرور المستخدمين التجريبيين: ${SEED_PASSWORD}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ Seed فشل:', err);
  process.exit(1);
});
