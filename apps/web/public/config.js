// إعداد وقت التشغيل — رابط خادم API (يُستخدم من الواجهة دون إعادة بناء)
// محلياً: نترك الرابط فارغاً ليمر الطلب عبر /api/v1 (rewrite في Next.js أو NEXT_PUBLIC_API_URL)
// على الاستضافة: يُوجَّه الطلب إلى خادم API المنشور على Render
(function () {
  var host = window.location.hostname;
  var isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  window.MALAZ_API_URL = isLocal ? '' : 'https://malaz-api.onrender.com';
})();
