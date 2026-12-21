# ADR-0009: Redis + BullMQ، WebSocket، S3-compatible، Event-Driven

- **الحالة:** معتمد
- **التاريخ:** المرحلة 1 — مراجعة بناءً على قرار المالك

## القرار
### Redis + BullMQ
- **Redis 7** للتخزين المؤقت (الكاش)، تحديد المعدل (Rate Limiting)، وقوائم BullMQ.
- **الطوابير:** `notifications`, `reports` (تقارير ثقيلة → PDF/Excel في S3)، `integrations` (إرسال ZATCA/Webhooks/مزامنات)، `housekeeping-timers` (تنبيهات خروج النزيل)، `outbox-relay`.
- كل مهمة: `attempts` مع Backoff أسي + Dead Letter Queue + مراقبة.

### WebSocket
- NestJS WebSocket Gateway (Socket.IO) مع مصادقة JWT عند الاتصال، وغرف: `tenant:{id}`, `branch:{id}`, `user:{id}`.
- أحداث: `unit.status.changed`, `reservation.created|updated|cancelled`, `stay.checked_in|checked_out`, `housekeeping.task.updated`, `notification.created`.
- التحديث اللحظي للوحدات والحجوزات بين المستخدمين؛ إعادة المزامنة عبر TanStack Query بعد كل حدث (Invalidate) مع بديل Polling عند انقطاع الاتصال.

### S3-compatible
- تخزين المرفقات (صور الهوية، العقود، الفواتير PDF) في حاوية S3 متوافقة (MinIO محلياً) عبر طبقة `StorageService`.
- مسارات: `tenant/{tenantId}/branch/{branchId}/{entity}/{id}/{uuid}.{ext}`، مع Presigned URLs قصيرة العمر، وتشفير SSE، وسياسة احتفاظ.
- بيانات وصفية في جدول `attachments` (المالك، النوع، الحجم، MIME، hash).

### Event-Driven داخلياً
- أحداث Domain تُكتب في Outbox (`domain_events`) داخل نفس معاملة العملية، ويعالجها `outbox-relay` إلى BullMQ/WebSocket.
- تكاملات خارجية (ZATCA، منصات حكومية/سياحية، مدفوعات، رسائل) تُنفَّذ كمستهلكين لأحداث محددة عبر جدول `integrations` + `integration_logs`، بمعزل عن منطق النطاق.
