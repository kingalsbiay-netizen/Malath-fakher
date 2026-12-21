# ADR-0001: Modular Monolith — NestJS للخادم + Next.js للواجهة

- **الحالة:** معتمد (يستبدل النسخة الأولى التي كانت Next.js متكاملة)
- **التاريخ:** المرحلة 1 — مراجعة بناءً على قرار المالك

## السياق
حدد المالك حزمة تقنية إلزامية: Next.js + TypeScript + Tailwind + shadcn/ui + TanStack Query + Zustand للواجهة، وNestJS (Modular Monolith قابل للتحويل إلى Microservices) + REST موثّق بـ OpenAPI للخادم. هذا يفصل الواجهة عن الخادم ويجعل الخادم قابلاً للتوسع والاستهلاك من تطبيقات أخرى (جوال، بوابة نزلاء).

## القرار
- **نمط المعمارية:** Modular Monolith — كل وحدة نطاق = NestJS Module مستقل (Controller + Service + Repository + Domain + Events) بحدود صريحة، قابلة للاستخراج كخدمة مستقلة لاحقاً.
- **الواجهة `apps/web`:** Next.js (App Router) + TypeScript + Tailwind CSS + shadcn/ui (Radix) + TanStack Query (حالة الخادم/الكاش) + Zustand (حالة الواجهة) + دعم RTL كامل. تتواصل مع الخادم عبر REST فقط (لا وصول مباشر لقاعدة البيانات).
- **الخادم `apps/api`:** NestJS + TypeScript، REST بإصدار `/api/v1`، توثيق OpenAPI (`@nestjs/swagger`) إلزامي لكل نقطة نهاية، تحقق بـ `class-validator`/Zod، معالجة أخطاء موحّدة.
- **قاعدة البيانات:** تُستخدم من الخادم فقط عبر حزمة `@malaz/db` (Prisma Client). عامل المهام (BullMQ) يستخدم نفس الحزمة.
- **الأحداث الداخلية:** `EventEmitter2`/Outbox (`domain_events`) داخل الوحدات + مستهلكو أحداث عبر BullMQ، لتسهيل ربط التكاملات لاحقاً.
- **الوقت الحقيقي:** NestJS WebSocket Gateway (Socket.IO) — غرف لكل (tenant, branch) لتحديث حالة الوحدات والحجوزات لحظياً.
- **البدائل المرفوضة:** Next.js متكاملة (رفضها المالك)؛ Microservices من البداية (تعقيد بلا حاجة)؛ SPA منفصل بلا SSR.

## التبعات
- (+) فصل واضح، REST موثّق، إمكانية استهلاك API من الجوال/البوابة، قابلية استخراج الخدمات.
- (−) عمليتان للنشر (web + api) وعقد API يجب إدارته بإصدارات.
- (−) TanStack Query/Zustand يتطلبان治理 واضح لحالة الخادم مقابل حالة الواجهة.
