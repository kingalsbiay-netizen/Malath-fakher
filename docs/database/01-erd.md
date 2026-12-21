# مخطط ERD — ملاذ فاخر (Mermaid)

> 60 جدولاً تشغيلياً + جدول مرجعي عام (`permissions`). كل الجداول التشغيلية تحمل أعمدة التدقيق:
> `created_at, updated_at, created_by, updated_by, deleted_at, version` (و`tenant_id` دائماً، و`branch_id` حيث ينطبق).
> المفاتيح الأساسية `uuid` (UUIDv7) والمبالغ `numeric(14,2)`.

---

## 1) الهوية والصلاحيات (Access)

```mermaid
erDiagram
    tenants ||--o{ branches : "يملك"
    tenants ||--o{ users : "يضم"
    tenants ||--o{ roles : "يعرّف"
    tenants ||--o{ api_keys : "يصدر"
    branches ||--o{ users : "الفرع الرئيسي"
    roles ||--o{ role_permissions : "تُمنح"
    permissions ||--o{ role_permissions : "تُسند"
    users ||--o{ user_branch_roles : "يُسند إليه"
    branches ||--o{ user_branch_roles : "نطاق"
    roles ||--o{ user_branch_roles : "دور"
    users ||--o{ sessions : "جلسات"

    tenants { uuid id PK text name_ar citext slug text vat_number char default_currency text timezone bool hijri_enabled bool enforce_2fa }
    branches { uuid id PK uuid tenant_id FK text code text name_ar text city char country char currency time bool is_default }
    users { uuid id PK uuid tenant_id FK uuid branch_id FK citext email text password_hash text status bool is_owner bool two_factor_enabled int failed_login_attempts }
    roles { uuid id PK uuid tenant_id FK text code numeric max_discount_percent numeric max_discount_amount bool is_system }
    permissions { uuid id PK text code text module text resource text action text name_ar }
    role_permissions { uuid id PK uuid tenant_id FK uuid role_id FK uuid permission_id FK }
    user_branch_roles { uuid id PK uuid tenant_id FK uuid user_id FK uuid branch_id FK uuid role_id FK bool all_branches bool is_primary }
    sessions { uuid id PK uuid tenant_id FK uuid user_id FK text refresh_token_hash uuid family_id inet ip timestamptz expires_at timestamptz revoked_at }
    api_keys { uuid id PK uuid tenant_id FK uuid branch_id FK text key_prefix text key_hash bool is_active }
```

## 2) المنشآت والوحدات والأسعار (Property & Pricing)

```mermaid
erDiagram
    branches ||--o{ buildings : "تحتوي"
    buildings ||--o{ floors : "طوابق"
    branches ||--o{ unit_types : "أنواع"
    branches ||--o{ units : "وحدات"
    buildings ||--o{ units : "مبنى"
    floors ||--o{ units : "طابق"
    unit_types ||--o{ units : "نوع"
    units ||--o{ unit_status_history : "تاريخ الحالة"
    units ||--o{ unit_amenities : "مرافق"
    amenities ||--o{ unit_amenities : "مرفق"
    branches ||--o{ tax_profiles : "ملف ضريبي"
    branches ||--o{ rate_plans : "خطط أسعار"
    unit_types ||--o{ rate_plans : "نوع"
    branches ||--o{ seasons : "مواسم"
    branches ||--o{ promotions : "عروض"

    buildings { uuid id PK uuid tenant_id FK uuid branch_id FK text code text name_ar smallint floors_count }
    floors { uuid id PK uuid tenant_id FK uuid branch_id FK uuid building_id FK int floor_number }
    unit_types { uuid id PK uuid tenant_id FK uuid branch_id FK text code text name_ar smallint max_guests numeric base_price_daily }
    units { uuid id PK uuid tenant_id FK uuid branch_id FK uuid building_id FK uuid floor_id FK uuid unit_type_id FK text code unit_status status bool is_active }
    unit_status_history { uuid id PK uuid tenant_id FK uuid branch_id FK uuid unit_id FK unit_status from_status unit_status to_status timestamptz changed_at }
    amenities { uuid id PK uuid tenant_id FK text code text name_ar }
    unit_amenities { uuid id PK uuid tenant_id FK uuid branch_id FK uuid unit_id FK uuid amenity_id FK }
    tax_profiles { uuid id PK uuid tenant_id FK uuid branch_id FK text name numeric vat_rate bool prices_include_vat bool is_default }
    rate_plans { uuid id PK uuid tenant_id FK uuid branch_id FK uuid unit_type_id FK text code rental_mode rental_mode numeric base_price }
    seasons { uuid id PK uuid tenant_id FK uuid branch_id FK text name date start_date date end_date discount_type adjustment_type numeric adjustment_value }
    promotions { uuid id PK uuid tenant_id FK uuid branch_id FK text code discount_type discount_type numeric discount_value timestamptz starts_at timestamptz ends_at }
```

**قيود حرجة:** `UNIQUE (branch_id, code) WHERE deleted_at IS NULL` على الوحدات والمباني والأنواع؛ `EXCLUDE` على `reservation_units`؛ فهارس `pg_trgm` على `units.code/name` و`unit_types.name_ar`.

## 3) العملاء والشركات (CRM)

```mermaid
erDiagram
    tenants ||--o{ guests : "ملف موحد"
    guests ||--o{ guest_identities : "وثائق هوية"
    tenants ||--o{ companies : "شركات"
    companies ||--o{ company_contracts : "عقود"
    branches ||--o{ company_contracts : "نطاق"
    guests ||--o{ blacklist : "قد يُدرج"
    tenants ||--o{ lookup_sources : "مصادر الحجز"
    tenants ||--o{ lookup_purposes : "أغراض الزيارة"

    guests { uuid id PK uuid tenant_id FK text first_name_ar text father_name_ar text grandfather_name_ar text family_name_ar gender gender date birth_date text birth_date_hijri guest_type guest_type char nationality text phone text plate_number }
    guest_identities { uuid id PK uuid tenant_id FK uuid guest_id FK id_type id_type text id_number_encrypted text id_number_hash text id_number_last4 text id_version text expiry_date_hijri bool is_primary }
    companies { uuid id PK uuid tenant_id FK text code text name_ar text vat_number numeric credit_limit smallint payment_terms_days text status }
    company_contracts { uuid id PK uuid tenant_id FK uuid branch_id FK uuid company_id FK text contract_number date start_date date end_date discount_type discount_type numeric discount_value jsonb special_rates }
    blacklist { uuid id PK uuid tenant_id FK uuid branch_id FK uuid guest_id FK text id_number_hash text phone text reason text level bool is_active }
    lookup_sources { uuid id PK uuid tenant_id FK text code text name_ar bool is_active smallint sort_order }
    lookup_purposes { uuid id PK uuid tenant_id FK text code text name_ar bool is_active smallint sort_order }
```

**قيود حرجة:**
- `UNIQUE (tenant_id, id_type, id_number_hash) WHERE deleted_at IS NULL AND is_primary` — يمنع تكرار الهوية الفعّالة.
- `id_number_encrypted` = AES-256-GCM (iv:tag:cipher) و`id_number_hash` = HMAC-SHA256 (Blind Index).
- `guests` على مستوى المستأجر (ملف موحّد بين الفروع) وله فهارس `gin_trgm` للاسم/الجوال/لوحة المركبة.

## 4) الحجوزات والاستقبال (Front Desk)

```mermaid
erDiagram
    branches ||--o{ reservations : "حجوزات"
    lookup_sources ||--o{ reservations : "مصدر"
    lookup_purposes ||--o{ reservations : "غرض"
    guests ||--o{ reservations : "نزيل رئيسي"
    companies ||--o{ reservations : "شركة"
    company_contracts ||--o{ reservations : "عقد"
    reservations ||--o{ reservation_units : "وحدات الحجز"
    units ||--o{ reservation_units : "وحدة"
    reservations ||--o{ reservation_guests : "نزلاء"
    guests ||--o{ reservation_guests : "نزيل"
    reservation_units ||--o{ reservation_guests : "نزيل الوحدة"
    reservation_units ||--o{ stays : "إقامة فعلية"
    units ||--o{ stays : "وحدة"
    guests ||--o{ stays : "نزيل"
    stays ||--o{ stay_extensions : "تمديد"

    reservations { uuid id PK uuid tenant_id FK uuid branch_id FK bigint reservation_number text booking_type reservation_status status uuid source_id FK uuid purpose_id FK rental_mode rental_mode timestamptz check_in timestamptz check_out int nights numeric room_total numeric discount_amount numeric tax_amount numeric total_amount numeric paid_amount numeric balance }
    reservation_units { uuid id PK uuid tenant_id FK uuid branch_id FK uuid reservation_id FK uuid unit_id FK uuid guest_id FK reservation_unit_status status rental_mode rental_mode timestamptz check_in timestamptz check_out numeric rate }
    reservation_guests { uuid id PK uuid tenant_id FK uuid branch_id FK uuid reservation_id FK uuid reservation_unit_id FK uuid guest_id FK text guest_role bool is_primary }
    stays { uuid id PK uuid tenant_id FK uuid branch_id FK uuid reservation_id FK uuid reservation_unit_id FK uuid unit_id FK uuid guest_id FK stay_status status timestamptz actual_check_in timestamptz expected_check_out timestamptz actual_check_out }
    stay_extensions { uuid id PK uuid tenant_id FK uuid branch_id FK uuid stay_id FK timestamptz old_check_out timestamptz new_check_out numeric extra_amount }
```

**قيود حرجة:**
- `EXCLUDE USING gist (unit_id WITH =, tstzrange(check_in, check_out, '[)') WITH &&) WHERE (status NOT IN ('cancelled','no_show'))` ← يمنع الحجز المزدوج.
- `CHECK (check_out > check_in)` على الحجز والوحدة والإقامة.
- `UNIQUE (branch_id, reservation_number)`، و`UNIQUE (unit_id) WHERE status='in_house' AND deleted_at IS NULL` على الإقامات.
- `UNIQUE (reservation_id, guest_id) WHERE deleted_at IS NULL` وفريد جزئي لنزيل رئيسي واحد.

## 5) المالية والفوترة (Billing & E-Invoicing)

```mermaid
erDiagram
    reservations ||--o{ folios : "كشف حساب"
    guests ||--o{ folios : "نزيل"
    folios ||--o{ folio_items : "بنود"
    folios ||--o{ invoices : "فاتورة"
    invoices ||--o{ invoice_lines : "بنود الفاتورة"
    folio_items ||--o{ invoice_lines : "مصدر"
    invoices ||--o{ credit_notes : "إشعار دائن/مدين"
    reservations ||--o{ deposits : "تأمين"
    payment_methods ||--o{ receipt_vouchers : "طريقة الدفع"
    payment_methods ||--o{ payments : "طريقة الدفع"
    cash_boxes ||--o{ shifts : "ورديات"
    shifts ||--o{ shift_closings : "إقفال"
    cash_boxes ||--o{ cash_box_transactions : "دفتر الحركات"
    cash_boxes ||--o{ payments : "مدفوعات"
    reservations ||--o{ payments : "مدفوعات"
    receipt_vouchers ||--o{ payments : "سند قبض"
    payment_vouchers ||--o{ payments : "سند صرف"
    order_vouchers ||--o{ payments : "سند أمر"
    deposits ||--o{ receipt_vouchers : "قبض تأمين"
    expenses ||--o{ payment_vouchers : "سند صرف"
    receipt_vouchers ||--o{ cash_box_transactions : "حركة"
    payment_vouchers ||--o{ cash_box_transactions : "حركة"
    order_vouchers ||--o{ cash_box_transactions : "حركة"

    folios { uuid id PK uuid tenant_id FK uuid branch_id FK bigint folio_number uuid reservation_id FK folio_status status numeric total_charges numeric total_payments numeric balance }
    folio_items { uuid id PK uuid tenant_id FK uuid branch_id FK uuid folio_id FK folio_item_type item_type text description numeric quantity numeric unit_price numeric tax_rate numeric tax_amount numeric line_total bool is_voided }
    invoices { uuid id PK uuid tenant_id FK uuid branch_id FK bigint invoice_number uuid invoice_uuid invoice_type invoice_type invoice_status status einvoice_status einvoice_status uuid folio_id FK numeric subtotal numeric discount_total numeric tax_total numeric total text qr_code timestamptz issued_at }
    invoice_lines { uuid id PK uuid tenant_id FK uuid branch_id FK uuid invoice_id FK smallint line_number numeric quantity numeric unit_price numeric tax_rate numeric tax_amount numeric line_total numeric line_total_with_tax uuid source_folio_item_id FK }
    credit_notes { uuid id PK uuid tenant_id FK uuid branch_id FK bigint note_number uuid note_uuid credit_note_type note_type uuid invoice_id FK bigint invoice_number text reason numeric subtotal numeric tax_total numeric total text qr_code }
    deposits { uuid id PK uuid tenant_id FK uuid branch_id FK uuid reservation_id FK uuid guest_id FK numeric amount numeric applied_amount numeric refunded_amount deposit_status status }
    payment_methods { uuid id PK uuid tenant_id FK text code text name_ar text kind bool requires_reference bool is_credit }
    payments { uuid id PK uuid tenant_id FK uuid branch_id FK bigint payment_number payment_direction direction text voucher_type uuid voucher_id uuid reservation_id FK uuid folio_id FK uuid invoice_id FK uuid deposit_id FK uuid payment_method_id FK uuid cash_box_id FK uuid shift_id FK numeric amount text status timestamptz paid_at }
    receipt_vouchers { uuid id PK uuid tenant_id FK uuid branch_id FK bigint voucher_number voucher_status status uuid payment_method_id FK uuid cash_box_id FK uuid shift_id FK uuid reservation_id FK uuid folio_id FK uuid invoice_id FK uuid deposit_id FK text payer_name text purpose numeric amount timestamptz payment_time }
    payment_vouchers { uuid id PK uuid tenant_id FK uuid branch_id FK bigint voucher_number voucher_status status uuid payment_method_id FK uuid cash_box_id FK uuid shift_id FK uuid expense_id FK text payee_name numeric amount timestamptz payment_time }
    order_vouchers { uuid id PK uuid tenant_id FK uuid branch_id FK bigint voucher_number voucher_status status uuid cash_box_id FK uuid shift_id FK text beneficiary_name numeric amount timestamptz order_time }
    expenses { uuid id PK uuid tenant_id FK uuid branch_id FK bigint expense_number text category text description numeric amount uuid cash_box_id FK uuid shift_id FK uuid payment_voucher_id }
    cash_boxes { uuid id PK uuid tenant_id FK uuid branch_id FK text code text name_ar numeric opening_balance numeric current_balance }
    shifts { uuid id PK uuid tenant_id FK uuid branch_id FK uuid cash_box_id FK uuid user_id FK bigint shift_number shift_status status timestamptz opened_at numeric opening_balance timestamptz closed_at }
    shift_closings { uuid id PK uuid tenant_id FK uuid branch_id FK uuid shift_id FK uuid cash_box_id FK numeric expected_cash numeric counted_cash numeric difference jsonb denominations }
    cash_box_transactions { uuid id PK uuid tenant_id FK uuid branch_id FK uuid cash_box_id FK uuid shift_id FK cash_tx_type tx_type cash_tx_direction direction numeric amount numeric balance_after text reference_type uuid reference_id }
```

> علاقة `payments ↔ deposits` في الرسم تمثيلية للربط المنطقي (`payments.deposit_id`)، و`receipt_vouchers.deposit_id` يربط سند قبض التأمين بالتأمين.
> `payments.voucher_id` مرجع متعدد الأشكال (polymorphic) يُحدَّد نوعه عبر `voucher_type`.

**قيود حرجة:**
- Triggers: `invoices` و`invoice_lines` و`credit_notes` غير قابلة للتعديل/الحذف بعد الإصدار (P0001)؛ `cash_box_transactions` إضافي فقط.
- `CHECK (total = subtotal - discount_total + tax_total)` و`CHECK (line_total_with_tax = line_total + tax_amount)`.
- `UNIQUE (branch_id, invoice_number) WHERE invoice_number IS NOT NULL`، و`UNIQUE (invoice_uuid)` و`UNIQUE (note_uuid)`.
- `UNIQUE (cash_box_id) WHERE status='open' AND deleted_at IS NULL` (وردية مفتوحة واحدة لكل صندوق).
- `CHECK (difference = counted_cash - expected_cash)` و`CHECK (applied_amount + refunded_amount <= amount)` للتأمينات.
- الترقيم: `document_sequences` + `next_document_number(branch, doc_type)` (قفل صف ضمن معاملة المستند).

## 6) التشغيل (Operations)

```mermaid
erDiagram
    units ||--o{ housekeeping_tasks : "مهام تنظيف"
    users ||--o{ housekeeping_tasks : "مُسنَدة إلى"
    reservations ||--o{ housekeeping_tasks : "مرتبطة"
    units ||--o{ maintenance_tickets : "بلاغات"
    users ||--o{ maintenance_tickets : "مُسند/مُبلّغ"

    housekeeping_tasks { uuid id PK uuid tenant_id FK uuid branch_id FK uuid unit_id FK housekeeping_task_type task_type housekeeping_status status priority_level priority uuid assigned_to FK uuid reservation_id FK timestamptz due_at timestamptz started_at timestamptz completed_at }
    maintenance_tickets { uuid id PK uuid tenant_id FK uuid branch_id FK bigint ticket_number uuid unit_id FK text title priority_level severity maintenance_status status bool out_of_order timestamptz resolved_at timestamptz closed_at }
```

## 7) التكاملات والنظام (Integrations & Platform)

```mermaid
erDiagram
    branches ||--o{ integrations : "إعداد (أو مستوى المستأجر)"
    integrations ||--o{ integration_logs : "سجل"
    users ||--o{ notifications : "مستلم"
    tenants ||--o{ webhooks : "Webhooks"
    tenants ||--o{ message_templates : "قوالب"
    branches ||--o{ document_sequences : "عدّادات"
    tenants ||--o{ settings : "إعدادات"
    branches ||--o{ attachments : "مرفقات"

    integrations { uuid id PK uuid tenant_id FK uuid branch_id FK text provider text category text status text last_status jsonb config timestamptz last_sync_at }
    integration_logs { uuid id PK uuid tenant_id uuid branch_id uuid integration_id text action log_status status jsonb request_payload jsonb response_payload int http_status timestamptz created_at PK }
    notifications { uuid id PK uuid tenant_id uuid branch_id uuid user_id text title text channel notification_status status jsonb data timestamptz read_at timestamptz created_at PK }
    audit_logs { uuid id PK uuid tenant_id uuid branch_id uuid user_id text action text entity_type uuid entity_id jsonb before_data jsonb after_data timestamptz created_at PK }
    webhooks { uuid id PK uuid tenant_id FK text url text[] events bool is_active int failure_count }
    message_templates { uuid id PK uuid tenant_id FK text code text channel text name text body bool is_active }
    settings { uuid id PK uuid tenant_id FK uuid branch_id FK text key jsonb value text description }
    attachments { uuid id PK uuid tenant_id FK uuid branch_id FK text entity_type uuid entity_id text file_name text mime_type bigint size_bytes text bucket text storage_key text checksum }
    document_sequences { uuid id PK uuid tenant_id FK uuid branch_id FK text doc_type text period_key bigint last_number }
    domain_events { uuid id PK uuid tenant_id uuid branch_id uuid aggregate_type uuid aggregate_id text event_type jsonb payload outbox_status status smallint attempts timestamptz available_at timestamptz processed_at }
```

> `audit_logs`, `integration_logs`, `notifications` جداول مقسّمة (Partitioned) شهرياً — مفتاحها الأساسي مركّب `(id, created_at)`.
> `domain_events` = Outbox الأحداث الداخلية (Event-Driven / BullMQ / WebSocket).
> `document_sequences` + `next_document_number()` تُستخدم لكل المستندات المرقّمة (حجز، كشف، فاتورة، إشعار، سندات، دفعة، مصروف، بلاغ صيانة).
