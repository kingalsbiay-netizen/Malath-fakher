'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Building2, Eye, EyeOff, LogIn, ShieldCheck } from 'lucide-react';
import { useAuth } from '@/app/providers';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/toaster';

export default function LoginPage() {
  const { login } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState('owner@malaz.local');
  const [password, setPassword] = useState('Malaz@1234');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await login(email.trim(), password);
      toast('مرحباً بك في ملاذ فاخر', 'ok');
      router.replace('/dashboard');
    } catch (err: any) {
      toast(err?.code === 'ACCOUNT_LOCKED' ? 'الحساب مقفل مؤقتاً — حاول لاحقاً' : (err?.message ?? 'تعذّر تسجيل الدخول'), 'err');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen">
      <div className="grad-brand relative hidden w-1/2 flex-col justify-between overflow-hidden p-12 text-white lg:flex">
        <div className="absolute -left-24 -top-24 h-96 w-96 rounded-full bg-white/10 blur-3xl" />
        <div className="absolute -bottom-32 -right-16 h-96 w-96 rounded-full bg-amber-400/20 blur-3xl" />
        <div className="relative flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-white/15 backdrop-blur">
            <Building2 className="h-6 w-6" />
          </div>
          <div>
            <div className="text-lg font-bold">ملاذ فاخر</div>
            <div className="text-xs tracking-widest opacity-80">MALAZ FAKHER</div>
          </div>
        </div>
        <div className="relative max-w-md">
          <h1 className="text-4xl font-bold leading-snug">منصة إدارة المنشآت الفندقية والشقق المخدومة</h1>
          <p className="mt-4 text-base leading-relaxed opacity-90">
            حجوزات، استقبال، وحدات، مالية ZATCA، تقارير ذكية، وتعدد فروع — بواجهة عربية أنيقة.
          </p>
          <div className="mt-8 grid grid-cols-2 gap-3 text-sm">
            {['لوحة معلومات لحظية', 'شاشة استقبال وتايملاين', 'فوترة إلكترونية ZATCA', 'صلاحيات وأدوار دقيقة'].map((f) => (
              <div key={f} className="flex items-center gap-2 rounded-xl bg-white/10 px-3 py-2.5 backdrop-blur">
                <ShieldCheck className="h-4 w-4 shrink-0" />
                {f}
              </div>
            ))}
          </div>
        </div>
        <div className="relative text-xs opacity-75">© 2026 ملاذ فاخر — جميع الحقوق محفوظة</div>
      </div>

      <div className="flex w-full flex-col items-center justify-center p-6 lg:w-1/2">
        <div className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <div className="grad-brand flex h-11 w-11 items-center justify-center rounded-2xl text-white">
              <Building2 className="h-6 w-6" />
            </div>
            <div>
              <div className="text-lg font-bold">ملاذ فاخر</div>
              <div className="text-[10px] tracking-widest muted">MALAZ FAKHER</div>
            </div>
          </div>
          <h2 className="text-2xl font-bold">تسجيل الدخول</h2>
          <p className="mt-1 text-sm muted">أدخل بياناتك للوصول إلى لوحة التحكم</p>

          <form onSubmit={submit} className="mt-8 space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-medium">البريد الإلكتروني</label>
              <input
                type="email"
                dir="ltr"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="h-11 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3.5 text-sm outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20"
                placeholder="owner@malaz.local"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium">كلمة المرور</label>
              <div className="relative">
                <input
                  type={show ? 'text' : 'password'}
                  dir="ltr"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="h-11 w-full rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] px-3.5 pl-10 text-sm outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20"
                />
                <button type="button" onClick={() => setShow((v) => !v)} className="absolute left-3 top-1/2 -translate-y-1/2 muted hover:text-teal-600 cursor-pointer">
                  {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
            <Button type="submit" size="lg" className="w-full" disabled={busy}>
              {busy ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" /> : <LogIn className="h-4 w-4" />}
              التوجه للوحة التحكم
            </Button>
          </form>

          <div className="mt-6 rounded-xl border border-dashed border-[color:var(--border)] p-3 text-[11px] leading-relaxed muted">
            <div className="mb-1 font-semibold text-[color:var(--text)]">حسابات تجريبية / كلمة المرور Malaz@1234</div>
            <div dir="ltr" className="font-mono text-[10px] leading-5">
              owner@malaz.local • gm@malaz.local • manager.ruh@malaz.local
              <br />
              reception.ruh@malaz.local • cashier@malaz.local • accountant@malaz.local
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
