import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Toaster } from '@/components/toaster';
import { Providers } from '@/app/providers';

export const metadata: Metadata = {
  title: 'ملاذ فاخر — Malaz Fakher',
  description: 'منصة إدارة المنشآت الفندقية والشقق المخدومة',
};

export const viewport: Viewport = {
  themeColor: '#0f766e',
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ar" dir="rtl" suppressHydrationWarning>
      <head>
        {/* إعداد وقت التشغيل: عدّل public/config.js على الاستضافة لتغيير رابط الخادم بدون إعادة بناء */}
        <script dangerouslySetInnerHTML={{ __html: 'window.MALAZ_API_URL = window.MALAZ_API_URL || "";' }} />
        <script src="/config.js" defer={false} />
      </head>
      <body className="min-h-screen antialiased">
        <Providers>{children}</Providers>
        <Toaster />
      </body>
    </html>
  );
}
