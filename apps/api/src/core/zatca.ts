/**
 * ZATCA — المرحلة 1 (الفاتورة الإلكترونية المبسّطة):
 * رمز QR بصيغة TLV Base64 يحتوي الحقول الخمسة الإلزامية:
 *   1 اسم البائع | 2 الرقم الضريبي | 3 الطابع الزمني | 4 الإجمالي (شامل الضريبة) | 5 مبلغ الضريبة
 * كما تُنسّق قيم TLV بطول بايت واحد (كل قيمة ≤ 255 بايت).
 */
function tlv(tag: number, value: string): Buffer {
  const v = Buffer.from(value, 'utf8');
  if (v.length > 255) throw new Error(`ZATCA TLV value too long for tag ${tag}`);
  return Buffer.concat([Buffer.from([tag, v.length]), v]);
}

export interface ZatcaQrInput {
  sellerName: string;
  vatNumber: string;
  timestamp: string | Date; // ISO string أو Date — يُستخدم كما هو في الحقل 3
  totalWithVat: number;
  vatAmount: number;
}

/** يبني نص TLV Base64 للـ QR وفق ZATCA المرحلة 1 */
export function buildZatcaQr(input: ZatcaQrInput): string {
  const ts = typeof input.timestamp === 'string' ? input.timestamp : input.timestamp.toISOString();
  return Buffer.concat([
    tlv(1, input.sellerName),
    tlv(2, input.vatNumber),
    tlv(3, ts),
    tlv(4, input.totalWithVat.toFixed(2)),
    tlv(5, input.vatAmount.toFixed(2)),
  ]).toString('base64');
}

export interface ZatcaQrFields {
  sellerName: string;
  vatNumber: string;
  timestamp: string;
  totalWithVat: string;
  vatAmount: string;
}

/** فكّ الترميز للتحقق/العرض (يُستخدم في الاختبارات وشاشة المعاينة) */
export function decodeZatcaQr(qr: string): Partial<ZatcaQrFields> {
  const buf = Buffer.from(qr, 'base64');
  const out: Partial<ZatcaQrFields> = {};
  let i = 0;
  while (i + 1 < buf.length) {
    const tag = buf[i]!;
    const len = buf[i + 1]!;
    const val = buf.subarray(i + 2, i + 2 + len).toString('utf8');
    i += 2 + len;
    if (tag === 1) out.sellerName = val;
    else if (tag === 2) out.vatNumber = val;
    else if (tag === 3) out.timestamp = val;
    else if (tag === 4) out.totalWithVat = val;
    else if (tag === 5) out.vatAmount = val;
  }
  return out;
}
