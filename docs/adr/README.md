# سجل القرارات المعمارية (ADRs) — ملاذ فاخر

| الرقم | القرار | الحالة |
|---|---|---|
| [ADR-0001](0001-modular-monolith-nextjs.md) | Modular Monolith — NestJS للخادم + Next.js للواجهة (shadcn/ui، TanStack Query، Zustand) | معتمد (محدَّث) |
| [ADR-0002](0002-database-drizzle-sql-migrations.md) | PostgreSQL 16+ مع Prisma + ترحيلات SQL قابلة للرجوع (Rollback) | معتمد (محدَّث) |
| [ADR-0003](0003-multi-tenancy-rls.md) | تعدد مستأجرين بمخطط مشترك + RLS + نطاق فروع | معتمد |
| [ADR-0004](0004-money-tax-time.md) | المال والضريبة والوقت والتقويم الهجري | معتمد |
| [ADR-0005](0005-auth-rbac.md) | مصادقة JWT (Access/Refresh) + 2FA + إدارة جلسات + RBAC | معتمد (محدَّث) |
| [ADR-0006](0006-einvoicing-zatca.md) | ZATCA خلف طبقة تجريد | معتمد |
| [ADR-0007](0007-testing-strategy.md) | استراتيجية الاختبارات | معتمد |
| [ADR-0008](0008-local-postgres-without-docker.md) | PostgreSQL محلياً: Docker Compose قياسي + مسار مضمّن بديل | معتمد |
| [ADR-0009](0009-realtime-queues-storage.md) | Redis + BullMQ، WebSocket، S3-compatible، Event-Driven | معتمد |
| [ADR-0010](0010-rbac-branch-scope-and-system-context.md) | نطاق الفروع في RBAC (user_branch_roles و general_manager) وسياق المعاملة النظامي (withSystemTx) | معتمد (المرحلة 2) |

> ملاحظة: ADR-0004 نصّ على `NUMERIC(14,2)` للمبالغ، وADR-0003 على `tenant_id`/`branch_id`؛ تمّت مواءمتهما مع مواصفات قاعدة البيانات المعتمدة (قيد EXCLUDE على `tstzrange(check_in, check_out, '[)')`، و`document_sequences` بمفتاح فترة `ALL` لضمان تسلسل بلا إعادة سنوية متعارضة مع `UNIQUE(branch_id, number)`).
