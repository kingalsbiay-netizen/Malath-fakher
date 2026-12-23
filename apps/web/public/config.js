// إعداد وقت التشغيل — رابط خادم API (اختياري: يمكن تعديله على الاستضافة دون إعادة بناء)
// اترك القيمة فارغة للسلوك الافتراضي:
//   - Vercel / Render: يُستخدم NEXT_PUBLIC_API_URL (وقت البناء) أو المسار النسبي /api/v1 عبر rewrite في Next.js
//   - استضافة ثابتة (InfinityFree): ضع هنا رابط خادم API الكامل، مثال:
//       window.MALAZ_API_URL = 'https://malaz-api.vercel.app';
window.MALAZ_API_URL = window.MALAZ_API_URL || '';
