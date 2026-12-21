export function Badge({
  children,
  tone = 'slate',
  className = '',
}: {
  children: React.ReactNode;
  tone?: 'slate' | 'teal' | 'amber' | 'rose' | 'sky' | 'emerald' | 'violet';
  className?: string;
}) {
  const tones: Record<string, string> = {
    slate: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
    teal: 'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200',
    amber: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
    rose: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200',
    sky: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
    emerald: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
    violet: 'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200',
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${tones[tone] ?? tones.slate} ${className}`}>
      {children}
    </span>
  );
}

export function statusTone(status?: string): 'slate' | 'teal' | 'amber' | 'rose' | 'sky' | 'emerald' | 'violet' {
  switch (status) {
    case 'vacant_clean':
    case 'confirmed':
    case 'issued':
    case 'closed':
    case 'resolved':
      return 'emerald';
    case 'vacant_dirty':
    case 'pending':
    case 'draft':
    case 'tentative':
      return 'amber';
    case 'occupied':
    case 'checked_in':
    case 'in_progress':
    case 'open':
      return 'teal';
    case 'out_of_order':
    case 'cancelled':
    case 'no_show':
    case 'rejected':
    case 'failed':
    case 'inactive':
      return 'rose';
    case 'maintenance':
    case 'checked_out':
    case 'completed':
      return 'sky';
    default:
      return 'slate';
  }
}

const labels: Record<string, string> = {
  vacant_clean: 'متاحة نظيفة',
  vacant_dirty: 'متاحة تحتاج تنظيف',
  occupied: 'مشغولة',
  out_of_order: 'خارج الخدمة',
  maintenance: 'تحت الصيانة',
  reserved: 'محجوزة',
  tentative: 'مؤقت',
  confirmed: 'مؤكد',
  checked_in: 'مسجّل الدخول',
  checked_out: 'مسجّل الخروج',
  cancelled: 'ملغي',
  no_show: 'عدم حضور',
  draft: 'مسودة',
  issued: 'صادرة',
  paid: 'مدفوعة',
  partial: 'جزئية',
  pending: 'معلّقة',
  open: 'مفتوحة',
  closed: 'مغلقة',
  completed: 'مكتملة',
  in_progress: 'قيد التنفيذ',
  resolved: 'تم الحل',
  rejected: 'مرفوض',
  active: 'نشط',
  inactive: 'معطّل',
};

export function statusLabel(status?: string) {
  return labels[status ?? ''] ?? status ?? '—';
}

export function StatusBadge({ status }: { status?: string }) {
  return <Badge tone={statusTone(status)}>{statusLabel(status)}</Badge>;
}
