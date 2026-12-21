'use client';

import { useMemo } from 'react';
import qrcode from 'qrcode-generator';

/**
 * رمز QR بصيغة SVG (ZATCA المرحلة 1 — TLV Base64).
 * يُستخدم في معاينة الفاتورة/الإشعار للطباعة، بلا اعتماد على canvas أو شبكة خارجية.
 */
export function QrCode({ value, size = 132, className = '' }: { value?: string | null; size?: number; className?: string }) {
  const svg = useMemo(() => {
    if (!value) return null;
    try {
      const qr = qrcode(0, 'M');
      qr.addData(value);
      qr.make();
      return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    } catch {
      return null;
    }
  }, [value]);

  if (!svg) return <div className={`flex items-center justify-center rounded-lg border border-dashed border-[color:var(--border)] text-[10px] muted ${className}`} style={{ width: size, height: size }}>لا QR</div>;
  return (
    <div
      className={`inline-block overflow-hidden rounded-lg bg-white p-1 ${className}`}
      style={{ width: size, height: size }}
      dir="ltr"
      aria-label="QR — رمز الاستجابة السريعة"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
