# وثيقة قاعدة البيانات — القاموس، الفهرسة، التقسيم، النسخ الاحتياطي والاستعادة

**المحرك:** PostgreSQL 16+
**الإضافات:** `pgcrypto`, `btree_gist`, `pg_trgm`, `citext`, `uuid-ossp`
**المعرّفات:** UUIDv7 (الدالة `uuid_generate_v7()` في القاعدة + توليد في التطبيق لاحقاً)
**الترحيلات:** Prisma Migrate (`prisma migrate deploy`) + `down.sql` لكل ترحيل + `scripts/rollback.mjs`

---

## 1) اتفاقيات التصميم

| البند | القاعدة |
|---|---|
| المفاتيح | `id uuid PRIMARY KEY DEFAULT uuid_generate_v7()`؛ جداول الأقسام: `PRIMARY KEY (id, created_at)` |
| أعمدة التدقيق | `tenant_id` (إلزامي)، `branch_id` (حيث ينطبق)، `created_at`, `updated_at`, `created_by`, `updated_by`, `deleted_at`, `version` |
| التزامن | `version` يزداد تلقائياً بـ Trigger `set_row_audit()` عند كل UPDATE (Optimistic Locking) |
| الحذف | ناعم (`deleted_at`) + فهارس فريدة جزئية `WHERE deleted_at IS NULL` |
| المال | `NUMERIC(14,2)`، النسب `NUMERIC(5,2)`، العملة `CHAR(3)` مستقلة |
| الوقت | `TIMESTAMPTZ` بتوقيت UTC، العرض بتوقيت الفرع (`Asia/Riyadh`) |
| التسمية | `snake_case`، جداول جمع، ENUM للقيم المحصورة الثابتة، جداول Lookup للقيم القابلة للإدارة |
| المفاتيح الأجنبية | `ON DELETE RESTRICT` افتراضياً؛ `CASCADE` فقط للتفاصيل التابعة (بنود الفحص/الفاتورة المسودة، نزلاء الحجز، إلخ) |

## 2) قاموس البيانات (مستوى الجدول)

> الوصف التفصيلي لكل عمود موجود داخل الـ DDL نفسه عبر `COMMENT ON TABLE/COLUMN` (مصدر الحقيقة)، ويمكن توليد قاموس أعمدة كامل من قاعدة حيّة بالأمر:
> `node packages/db/scripts/generate-dictionary.mjs` → `docs/database/data-dictionary.generated.md`

### 2.1 الهوية والصلاحيات — `0002_access`
| الجدول | النطاق | الوصف | أعمدة/قيود مفتاحية |
|---|---|---|---|
| `tenants` | عام | المستأجر (شركة الضيافة) | `slug` فريد، `vat_number` (15 رقماً)، `enforce_2fa`, `settings` |
| `branches` | مستأجر | الفروع/المنشآت | فريد `(tenant_id, code)`، فرع افتراضي واحد `(tenant_id) WHERE is_default`، `timezone`, `currency`, `check_in_time`, `check_out_time` |
| `users` | مستأجر | المستخدمون | فريد `(tenant_id, email)`، `password_hash` (scrypt)، `two_factor_*`، `status` |
| `roles` | مستأجر | الأدوار + حد الخصم | فريد `(tenant_id, code)`، `max_discount_percent`, `max_discount_amount` |
| `permissions` | عام | صلاحيات `resource.action` (43 صلاحية) | `code` فريد — قراءة فقط من التطبيق |
| `role_permissions` | مستأجر | ربط الدور بالصلاحية | فريد `(role_id, permission_id) WHERE NOT deleted` |
| `user_branch_roles` | مستأجر+فرع | إسناد (مستخدم × فرع × دور) | فريد `(user_id, branch_id, role_id)`، `all_branches` |
| `sessions` | مستأجر | جلسات Refresh Token + 2FA | `refresh_token_hash` فريد، `family_id` (لكشف إعادة الاستخدام)، `expires_at`, `revoked_at` |
| `api_keys` | مستأجر | مفاتيح API للاستهلاك الخارجي | `key_prefix`, `key_hash` فريد، `scopes` JSONB |

### 2.2 المنشآت والوحدات — `0003_property`
| الجدول | الوصف | قيود مفتاحية |
|---|---|---|
| `buildings` | المباني | فريد `(branch_id, code)` |
| `floors` | الطوابق | فريد `(building_id, floor_number)` |
| `unit_types` | أنواع الوحدات والأسعار الأساسية | فريد `(branch_id, code)`، `base_price_daily/monthly/yearly`, `max_guests`, `base_guests` |
| `units` | الوحدات (60 في الـ Seed) | فريد `(branch_id, code)`، `status` ENUM، `out_of_order_*` |
| `unit_status_history` | تاريخ تغيّر حالة الوحدة | `from_status`, `to_status`, `reference_type/id` |
| `amenities` / `unit_amenities` | المرافق وربطها بالوحدات | فريد `(tenant_id, code)` / `(unit_id, amenity_id)` |
| `tax_profiles` | الملفات الضريبية (VAT 15% قابلة للتهيئة) | فريد جزئي `(branch_id) WHERE is_default` |
| `rate_plans` | خطط الأسعار لكل نوع وحدة | فريد `(branch_id, code)`، `rental_mode` |
| `seasons` / `promotions` | المواسم والعروض | `CHECK` على صحة الفترات والنسب |

### 2.3 القوائم المرجعية والإعدادات — `0005_reference`
| الجدول | الوصف | قيود مفتاحية |
|---|---|---|
| `lookup_sources` | مصادر الحجز (قابلة للإدارة لكل مستأجر) | فريد `(tenant_id, code)` |
| `lookup_purposes` | أغراض الزيارة | فريد `(tenant_id, code)` |
| `payment_methods` | طرق الدفع (نقد، مدى، فيزا، ماستركارد، تحويل، إلكتروني، آجل) | فريد `(tenant_id, code)`، `kind`, `requires_reference`, `is_credit` |
| `message_templates` | قوالب الرسائل | فريد `(tenant_id, code, channel)` |
| `settings` | إعدادات المستأجر (`branch_id NULL`) أو الفرع | فريد `(tenant_id, coalesce(branch_id,'0..0'), key) WHERE deleted_at IS NULL` |
| `document_sequences` | عدّادات الترقيم لكل (فرع، نوع مستند، فترة) | فريد `(branch_id, doc_type, period_key)` — التزايد عبر `next_document_number()` بـ `UPDATE ... RETURNING` داخل معاملة المستند |

### 2.4 العملاء — `0006_crm`
| الجدول | الوصف | قيود مفتاحية |
|---|---|---|
| `guests` | العملاء (ملف موحّد بين الفروع) | الاسم الرباعي عربي/إنجليزي، الميلاد ميلادي + هجري، `guest_class`, `guest_type`, `phone`, `plate_number`؛ فهارس trigram |
| `guest_identities` | وثائق الهوية المشفّرة | فريد جزئي `(tenant_id, id_type, id_number_hash) WHERE deleted_at IS NULL AND is_primary`، `id_number_encrypted` (AES-256-GCM)، `id_number_hash` (HMAC Blind Index)، آخر 4 أرقام، تواريخ الإصدار/الانتهاء ميلادي + هجري |
| `companies` | الشركات المتعاقدة | فريد `(tenant_id, code)`، `credit_limit`, `payment_terms_days` |
| `company_contracts` | العقود والأسعار الخاصة | فريد `(tenant_id, contract_number)` |
| `blacklist` | القائمة السوداء (تحذير/منع) | فحص بالنزيل/الهوية (hash)/الجوال |

### 2.5 الحجوزات — `0007_frontdesk`
| الجدول | الوصف | قيود مفتاحية |
|---|---|---|
| `reservations` | رأس الحجز | فريد `(branch_id, reservation_number)`، `CHECK check_out > check_in`، حالات `tentative, confirmed, checked_in, checked_out, cancelled, no_show`، أنماط `daily, monthly, yearly`، ملخص مالي |
| `reservation_units` | وحدات الحجز (متعدد لوحدات الحجز) | **`EXCLUDE USING gist (unit_id WITH =, tstzrange(check_in, check_out, '[)') WITH &&) WHERE status NOT IN ('cancelled','no_show')`** — القيد الحاكم لمنع الحجز المزدوج |
| `reservation_guests` | نزلاء الحجز والمرافقون | فريد `(reservation_id, guest_id)` وفريد جزئي لنزيل رئيسي |
| `stays` | الإقامة الفعلية | فريد جزئي `(unit_id) WHERE status='in_house'` — إقامة نشطة واحدة لكل وحدة |
| `stay_extensions` | تمديد الإقامة | `CHECK new_check_out > old_check_out` |

### 2.6 المالية — `0008_billing`
| الجدول | الوصف | قيود مفتاحية |
|---|---|---|
| `folios` / `folio_items` | كشوف الحساب وبنودها | `item_type`: room_charge, service, discount, penalty, tax, adjustment؛ الإلغاء `is_voided` |
| `invoices` | الفواتير الضريبية | فريد جزئي `(branch_id, invoice_number)`، `invoice_uuid` فريد، `status` draft/issued، `einvoice_status` (ZATCA)، `qr_code`, `xml_hash`، `CHECK total = subtotal - discount_total + tax_total` |
| `invoice_lines` | بنود الفاتورة | فريد `(invoice_id, line_number)`، `CHECK line_total_with_tax = line_total + tax_amount` |
| `credit_notes` | إشعارات دائنة/مدينة | فريد `(branch_id, note_number)`، `note_uuid`، غير قابلة للتعديل/الحذف |
| `deposits` | التأمينات | `CHECK applied_amount + refunded_amount <= amount` |
| `payment_methods` | (في 0005) | — |
| `cash_boxes` | الصناديق | فريد `(branch_id, code)`، `opening_balance`, `current_balance` |
| `shifts` / `shift_closings` | الورديات وإقفالها | وردية مفتوحة واحدة لكل صندوق (فهرس فريد جزئي)، `CHECK difference = counted_cash - expected_cash` |
| `receipt_vouchers` | سندات القبض (المستلم من، الغرض، الوقت، طريقة الدفع) | فريد `(branch_id, voucher_number)` |
| `payment_vouchers` | سندات الصرف | فريد `(branch_id, voucher_number)` |
| `order_vouchers` | سندات الأمر (إيداع بنكي/تحويل) | فريد `(branch_id, voucher_number)` |
| `expenses` | المصروفات | فريد `(branch_id, expense_number)`، `amount > 0` |
| `payments` | سجل المدفوعات الموحّد | فريد `(branch_id, payment_number)`، `direction`: receipt, payment, refund, deposit_receipt, deposit_refund, order؛ `voucher_type/voucher_id` (polymorphic) |
| `cash_box_transactions` | دفتر حركات الصندوق | إضافي فقط (Trigger + صلاحيات)، `direction in/out`, `balance_after` |

**حماية الفواتير:** Trigger `prevent_issued_invoice_change()` على `invoices` و`invoice_lines` يرفض أي UPDATE/DELETE (أو INSERT على بنود) بعد `status='issued'` برمز `P0001`؛ التصحيح عبر `credit_notes` فقط.

### 2.7 التشغيل — `0009_operations`
| الجدول | الوصف | قيود مفتاحية |
|---|---|---|
| `housekeeping_tasks` | مهام التنظيف | `task_type`, `status`, `priority`, `assigned_to`, `due_at`, `started_at`, `completed_at` |
| `maintenance_tickets` | بلاغات الصيانة | فريد `(branch_id, ticket_number)`، `out_of_order` (إيقاف الوحدة تلقائياً) |

### 2.8 التكاملات والنظام — `0010_integrations_system`
| الجدول | الوصف | قيود/ملاحظات |
|---|---|---|
| `integrations` | التكاملات (حكومية/أمنية، سياحة، دفع، رسائل...) | `status`, `last_status` (شريط حالة شاشة الحجز)، `secrets_encrypted` |
| `integration_logs` | سجلات التكاملات | **مقسّم شهرياً** + افتراضي، إضافي فقط (Trigger) |
| `notifications` | إشعارات المستخدمين | **مقسّم شهرياً** + افتراضي |
| `audit_logs` | سجل التدقيق | **مقسّم شهرياً** + افتراضي، إضافي فقط (Trigger + صلاحيات INSERT/SELECT فقط) |
| `webhooks` | Webhooks للمستأجر | `events text[]`, `last_status_code`, `failure_count` |
| `attachments` | مرفقات S3 | `storage_key` فريد، `checksum`, `size_bytes > 0` |
| `domain_events` | Outbox الأحداث الداخلية | `status`, `attempts`, `available_at` — فهرس جزئي للمعلّق/الفاشل |

| `sync_operations` | `0018` — قائمة انتظار مزامنة Offline (Idempotent عبر `client_id`) | مفتاح مركّب `(tenant_id, client_id)` — كل عملية تُنفّذ مرة واحدة؛ `result jsonb` يحتوي النتيجة أو خطأ المزامنة |
| `guest_portal_documents` | `0019` — مرفقات الهوية من بوابة العميل | `reservation_id` FK (CASCADE)، `content bytea`، `sha256`، `mime_type` — مقيّدة بـ RLS على المستأجر |
| `reservations.self_checkin_requested_at / self_checkout_requested_at` | `0020` — طلب دخول/خروج ذاتي | يُملأ من البوابة العامة ويُؤكَّد من الاستقبال |

## 3) عزل المستأجرين — RLS (`0011_rls`)

- **مفعّل على كل الجداول** (عدا `_prisma_migrations`)، والأدوار: `app_rw` (بلا BYPASSRLS)، `app_ro` (SELECT فقط، بلا وصول لـ `sessions`)، `migrator` (مالك المخطط)، `backup` (`pg_read_all_data`).
- **دوال السياق:** `app_current_tenant()`, `app_current_user()`, `app_has_branch(uuid)`, `app_bypass_branch()`.
- **أصناف السياسات:**
  1. مستوى المستأجر (`tenant_id = app_current_tenant()`): users, roles, role_permissions, sessions, amenities, guests, guest_identities, companies, payment_methods, lookup_*, message_templates, webhooks.
  2. مستوى المستأجر + فرع إلزامي (`AND app_has_branch(branch_id)`): buildings, floors, unit_types, units, unit_status_history, unit_amenities, tax_profiles, rate_plans, seasons, promotions, reservations, reservation_units, reservation_guests, stays, stay_extensions, folios, folio_items, invoices, invoice_lines, receipt_vouchers, payment_vouchers, order_vouchers, deposits, payments, cash_boxes, shifts, shift_closings, expenses, housekeeping_tasks, maintenance_tickets, document_sequences, user_branch_roles.
  3. مستوى المستأجر + فرع اختياري (`branch_id IS NULL OR bypass OR app_has_branch(branch_id)`): api_keys, company_contracts, blacklist, integrations, notifications, settings, attachments, domain_events.
  4. `branches`: العزل عبر `id` (الفرع نفسه).
  5. `tenants`: `id = app_current_tenant()`.
  6. `permissions`: قراءة عامة فقط.
  7. **إضافية فقط** (سياسات SELECT + INSERT فقط، بلا UPDATE/DELETE): `audit_logs`, `integration_logs`, `cash_box_transactions`, `credit_notes`.
- **الـ Views:** كلها `security_invoker = true` لترث RLS. **Materialized View** `mv_branch_dashboard_daily` بلا RLS ولا صلاحيات مباشرة لأدوار التطبيق؛ القراءة عبر `v_dashboard_daily` المفلترة بالمستأجر/الفروع، والتحديث عبر `refresh_dashboard_views()` (SECURITY DEFINER ممنوحة لـ app_rw).
- **ملاحظة تشغيلية:** التطبيق يجب أن يلفّ كل معاملة بـ `withTenantTx` تضبط `set_config('app.tenant_id', ..., true)` و`app.user_id` و`app.branch_ids` و`app.bypass_branch` (راجع `packages/db/tests/helpers.ts` كنموذج مرجعي).

## 4) قرارات الفهرسة

| النمط | أمثلة | السبب |
|---|---|---|
| فهارس مركبة تبدأ بالمستأجر/الفرع | `(tenant_id, branch_id, status)`, `(tenant_id, branch_id, check_in)` | توافق الاستعلامات المعزولة بـ RLS وتصفية الفرع |
| GiST للفترات | `ix_reservation_units_unit_period`, قيد EXCLUDE | التوفر والتقاطع والتايملاين |
| GIN trigram للبحث | `guests(first_name_ar, family_name_ar, phone)`, `units(code, name)`, `companies(name_ar)`, `reservations(external_source_ref)` | بحث `%...%` سريع لـ Ctrl+K والبحث المرن |
| فهارس جزئية للحالات النشطة | `ix_reservations_open`, `ix_units_... WHERE deleted_at IS NULL`, `uq_stays_unit_in_house`, `uq_shifts_open_per_cashbox`, `ix_domain_events_pending` | حجم أصغر ونطاق أدق |
| فهارس فريدة جزئية | `uq_units_branch_code`, `uq_guest_identities_active`, `uq_users_tenant_email` | احترام الحذف الناعم مع منع التكرار الفعّال |
| فهارس الأقسام | `(tenant_id, created_at DESC)` على `audit_logs` و`integration_logs` و`notifications` | استعلامات الفترات تُقصي الأقسام (Partition Pruning) |

## 5) استراتيجية التقسيم (Partitioning)

- الجداول: `audit_logs`, `integration_logs`, `notifications` — `PARTITION BY RANGE (created_at)` شهرياً + قسم افتراضي (`*_default`).
- إنشاء الأقسام: أثناء الترحيل (شهر سابق + الشهر الحالي + 12 شهراً) عبر `create_monthly_partitions()`، ودورياً عبر `SELECT ensure_log_partitions(3);` (Cron/BullMQ repeatable job شهرياً).
- المفتاح الأساسي مركّب `(id, created_at)` لأن مفاتيح الأقسام يجب أن تشمل عمود التقسيم.
- الاستعلامات يجب أن تتضمن شرطاً على `created_at` للاستفادة من Pruning.
- **ملاحظة:** عند إدخال صف في القسم الافتراضي ثم إنشاء قسم يغطي نطاقه لاحقاً يفشل `ATTACH`؛ لذلك يجب تشغيل `ensure_log_partitions` دورياً قبل بلوغ الحدود.

## 6) الأمان والقاعدة

- **الأدوار:** `migrator` (مالك المخطط، CREATEDB؛ لا يُستخدم في التطبيق)، `app_rw` (DML فقط عبر RLS)، `app_ro` (SELECT فقط — تقارير)، `backup` (قراءة كاملة للنسخ).
- **تشفير الحقول الحساسة:** أرقام الهوية/الجوال عبر AES-256-GCM على مستوى التطبيق (`FIELD_ENCRYPTION_KEY`) + Blind Index HMAC-SHA256 (`BLIND_INDEX_KEY`) للبحث التطابقي.
- **أسرار التكاملات:** `integrations.secrets_encrypted` / `webhooks.secret_encrypted` مشفّرة؛ لا تُخزَّن كنص صريح.
- **التدقيق:** `audit_logs` إضافي فقط (Trigger `prevent_mutation` + صلاحيات INSERT/SELECT فقط لدور التطبيق).
- **التوصية الإنتاجية:** تفعيل `ssl=on` + `scram-sha-256`، وتقييد `pg_hba.conf` بشبكة التطبيق، و`ALTER ROLE app_rw SET statement_timeout = '30s'` و`idle_in_transaction_session_timeout = '60s'`، وتدوير مفاتيح التشفير دورياً.

## 7) النسخ الاحتياطي والاستعادة

### الاستراتيجية
| العنصر | السياسة |
|---|---|
| نسخة منطقية يومية | `pg_dump -Fc` لكل قاعدة (malaz_fakher) بحساب `backup` أو `migrator`، الاحتفاظ 14 يوماً محلياً و30/90 يوماً في تخزين خارجي |
| أرشفة WAL (PITR) | `archive_mode = on`, `archive_command` ينسخ `pg_wal` إلى تخزين خارجي؛ RPO ≤ 5 دقائق |
| نسخة قاعدة الاختبارات | لا تُنسخ (قابلة لإعادة الإنشاء عبر `npm run test:db`) |
| اختبار الاستعادة | شهرياً على بيئة staging مع قياس RTO (المستهدف ≤ 60 دقيقة) |
| التشفير | تشفير النسخ عند التخزين (SSE) + مفاتيح منفصلة |

### أوامر مرجعية
```bash
# نسخة منطقية (احتياطية كاملة)
pg_dump "postgresql://backup:${BACKUP_PASSWORD}@localhost:5432/malaz_fakher" \
        -Fc -Z 6 -f "backups/malaz_fakher_$(date +%F_%H%M).dump"

# استعادة كاملة إلى قاعدة جديدة/فارغة
createdb -O migrator malaz_fakher_restore
pg_restore --no-owner --role=migrator -d "postgresql://migrator:${POSTGRES_PASSWORD}@localhost:5432/malaz_fakher_restore" backups/malaz_fakher_XXXX.dump

# استعادة نقطة زمنية (PITR) — على خادم PostgreSQL:
# 1) أوقف الخدمة وانسخ العنقود الاحتياطي (base backup) + أرشيف WAL
# 2) أنشئ recovery.signal في دليل البيانات وأضف في postgresql.conf:
#    restore_command = 'cp /archive/%f %p'
#    recovery_target_time = '2026-01-15 10:30:00+03'
# 3) ابدأ الخدمة وانتظر انتهاء الاستعادة ثم ارفع recovery.signal وأعد التشغيل
```

### خطة الاستعادة (Runbook)
1. **تحديد الحادثة:** هل المطلوب استعادة كاملة أم PITR أم جدول/صف؟
2. **عزل الخدمة:** إيقاف الكتابة (وضع الصيانة/إيقاف التطبيق) لمنع فقدان بيانات إضافي.
3. **الاستعادة:** استخدم أحدث `pg_dump` + WAL حتى آخر لحظة سليمة على خادم/قاعدة منفصلة.
4. **التحقق:** تشغيل `test:db` (بعد إعادة التوجيه لقاعدة الاستعادة) + فحوصات منطقية (عدد الفواتير الصادرة، أرصدة الصناديق، `REFRESH MATERIALIZED VIEW`).
5. **التحويل:** وجّه `MIGRATOR/APP_DATABASE_URL` إلى القاعدة المستعادة ثم أعد تشغيل التطبيق، وراقب الأخطاء.
6. **التوثيق:** سجل الحادثة (RPO/RTO الفعليان، سببها، إجراء التصحيح).

## 8) الترحيلات والرجوع

| الأمر | الوظيفة |
|---|---|
| `npm run db:bootstrap` | أمر القبول: تهيئة (Docker أو PostgreSQL مضمّن) → migrate → seed → إعداد قاعدة الاختبار → اختبارات |
| `npm run db:migrate` | `prisma migrate deploy` على قاعدة التطوير |
| `npm run db:rollback -w @malaz/db -- 1` | الرجوع عن آخر ترحيل (ينفّذ `down.sql` ثم يحذف سجله من `_prisma_migrations`) |
| `npm run db:reset` | إسقاط المخطط العام ← migrate ← seed |
| `npm run test:db` | اختبارات التكامل على قاعدة الاختبار (تتطلب إعدادها عبر `test:setup`) |

**قاعدة صارمة:** لا يُستخدم `prisma migrate dev` لتوليد SQL تلقائياً؛ أي تعديل مخطط = تعديل `migration.sql` + `down.sql` + `schema.prisma` في نفس الالتزام، ويُثبت باختبارات.

### محتوى الترحيلات
| الترحيل | المحتوى |
|---|---|
| `0001_extensions_helpers` | الإضافات، `uuid_generate_v7()`، دوال سياق RLS، `set_row_audit()`، `prevent_mutation()` |
| `0002_access` | tenants, branches, users, roles, permissions, role_permissions, user_branch_roles, sessions, api_keys |
| `0003_property` | buildings, floors, unit_types, units, unit_status_history, amenities, unit_amenities |
| `0004_pricing` | tax_profiles, rate_plans, seasons, promotions |
| `0005_reference` | lookup_sources, lookup_purposes, payment_methods, message_templates, settings, document_sequences, `next_document_number()` |
| `0006_crm` | guests, guest_identities, companies, company_contracts, blacklist |
| `0007_frontdesk` | reservations, reservation_units (+ EXCLUDE)، reservation_guests, stays, stay_extensions |
| `0008_billing` | folios, folio_items, invoices, invoice_lines, credit_notes, cash_boxes, shifts, deposits, receipt_vouchers, expenses, payment_vouchers, order_vouchers, payments, shift_closings, cash_box_transactions (+ Triggers الحماية) |
| `0009_operations` | housekeeping_tasks, maintenance_tickets |
| `0010_integrations_system` | integrations, integration_logs*, notifications*, audit_logs*, webhooks, attachments, domain_events (+ دالة الأقسام) |
| `0011_rls` | الصلاحيات + تفعيل RLS + السياسات لكل الجداول |
| `0012_views` | 8 Views + Materialized View + `refresh_dashboard_views()` |
| `0013_access_phase2` | صلاحيات Phase 2 (RBAC granularity) |
| `0014_units_pricing_phase3` | unit_type_amenities + تعديلات |
| `0015_phase3_grants` | منح صلاحيات إضافية |
| `0016_phase4_frontdesk_crm_billing` | suppliers, guest_notes, soft-delete fixes |
| `0017_phase5_rbac_security` | users.allowed_ips (قائمة IP مسموحة) |
| `0018_phase5_offline_sync` | sync_operations (Idempotent Offline queue) |
| `0019_phase5_guest_portal_docs` | guest_portal_documents (مرفقات الهوية من البوابة) |
| `0020_phase5_self_checkin` | reservations.self_checkin_requested_at / self_checkout_requested_at |
| `0021_document_numbering` | ترقيم موحّد: `format_document_number()` + `next_document_number_year()` (عدّاد سنوي YYYY لكل نوع/فرع) + أعمدة `display_number/doc_year/doc_seq` على الفواتير والسندات (قبض/صرف/أمر) + فهارس فريدة + Backfill ومواءمة العدّادات مع الأرقام القديمة (مع `_legacy_number_floor/_legacy_number_taken`) |

## 9) الاختبارات الآلية (`packages/db/tests`)

| الملف | يثبت |
|---|---|
| `rls.test.ts` | تفعيل RLS على كل الجداول، عزل مستأجر/فرع، رفض الكتابة عبر المستأجرين، إضافية `audit_logs`، الصلاحيات وغياب BYPASSRLS، Fail-Closed بلا سياق |
| `constraints.test.ts` | منع الحجز المزدوج (23P01)، التجاور المسموح، استثناء الملغى/عدم الحضور، CHECK المبالغ والتواريخ والتأمين والفاتورة، الفهارس الفريدة الجزئية (الوحدة/الهوية)، ENUM، إقامة نشطة واحدة |
| `concurrency.test.ts` | 50 معاملة متوازية للترقيم → 50 رقماً متسلسلاً بلا تكرار/ثغرات؛ 10 محاولات حجز متوازية → 1 تنجح و9 تُرفض |
| `invoices.test.ts` | رفض UPDATE/DELETE للفاتورة الصادرة وبنودها والإشعارات ودفتر الصندوق، المسودة قابلة للتعديل ثم الإصدار، صحة QR (TLV) |
| `numbering.test.ts` | صيغة `PREFIX-BRANCH-YYYY-NNNNNN`، استقلال العدّاد سنوياً بالنوع والفرع، Backfill أرقام العرض، الفهرس الفريد يمنع التكرار، وتزامن 50 إصداراً متوازياً بلا تكرار/ثغرات |
| `views.test.ts` | صحة لوحة الوحدات، وصول/مغادرة اليوم، المقيمون، الأرصدة المالية، الصندوق، مؤشرات اللوحة (إشغال/ADR/RevPAR)، أمان الـ MV |
