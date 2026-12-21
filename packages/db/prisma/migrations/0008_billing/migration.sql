-- 0008_billing: كشوف الحساب، الفواتير والإشعارات، السندات، التأمينات، المدفوعات، الصناديق، الورديات، المصروفات

CREATE TYPE folio_status AS ENUM ('open', 'closed', 'settled');
CREATE TYPE folio_item_type AS ENUM ('room_charge', 'service', 'discount', 'penalty', 'tax', 'adjustment');
CREATE TYPE invoice_type AS ENUM ('standard', 'simplified');
CREATE TYPE invoice_status AS ENUM ('draft', 'issued');
CREATE TYPE einvoice_status AS ENUM ('not_submitted', 'pending', 'submitted', 'cleared', 'reported', 'rejected');
CREATE TYPE credit_note_type AS ENUM ('credit', 'debit');
CREATE TYPE voucher_status AS ENUM ('issued', 'cancelled');
CREATE TYPE deposit_status AS ENUM ('held', 'partially_applied', 'applied', 'refunded', 'forfeited');
CREATE TYPE payment_direction AS ENUM ('receipt', 'payment', 'refund', 'deposit_receipt', 'deposit_refund', 'order');
CREATE TYPE cash_tx_type AS ENUM ('opening', 'receipt', 'payment', 'deposit_receipt', 'deposit_refund', 'order', 'settlement', 'adjustment');
CREATE TYPE cash_tx_direction AS ENUM ('in', 'out');
CREATE TYPE shift_status AS ENUM ('open', 'closed');

-- ============================================================
-- حماية الفواتير الصادرة (وتعديل بنودها) — التصحيح عبر إشعار دائن فقط
-- ============================================================
CREATE OR REPLACE FUNCTION prevent_issued_invoice_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_invoice uuid;
  v_status  invoice_status;
BEGIN
  IF TG_TABLE_NAME = 'invoices' THEN
    IF OLD.status = 'issued' THEN
      RAISE EXCEPTION 'INVOICE_IMMUTABLE: issued invoice cannot be %', lower(TG_OP) USING ERRCODE = 'P0001';
    END IF;
  ELSE
    -- invoice_lines
    IF TG_OP = 'INSERT' THEN
      v_invoice := NEW.invoice_id;
    ELSE
      v_invoice := OLD.invoice_id;
    END IF;
    SELECT status INTO v_status FROM invoices WHERE id = v_invoice;
    IF v_status = 'issued' THEN
      RAISE EXCEPTION 'INVOICE_IMMUTABLE: lines of an issued invoice cannot be %', lower(TG_OP) USING ERRCODE = 'P0001';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id THEN
      SELECT status INTO v_status FROM invoices WHERE id = NEW.invoice_id;
      IF v_status = 'issued' THEN
        RAISE EXCEPTION 'INVOICE_IMMUTABLE: cannot attach lines to an issued invoice' USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

-- ============================================================
CREATE TABLE folios (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  folio_number    bigint NOT NULL,
  reservation_id  uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  guest_id        uuid REFERENCES guests(id) ON DELETE RESTRICT,
  company_id      uuid REFERENCES companies(id) ON DELETE RESTRICT,
  status          folio_status NOT NULL DEFAULT 'open',
  currency        char(3) NOT NULL DEFAULT 'SAR',
  total_charges   numeric(14,2) NOT NULL DEFAULT 0,
  total_payments  numeric(14,2) NOT NULL DEFAULT 0,
  total_discounts numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_discounts >= 0),
  balance         numeric(14,2) NOT NULL DEFAULT 0,
  closed_at       timestamptz,
  closed_by       uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz,
  version         integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_folios_branch_number ON folios (branch_id, folio_number);
CREATE INDEX ix_folios_tenant_branch_status ON folios (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_folios_reservation ON folios (reservation_id) WHERE reservation_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ix_folios_guest ON folios (guest_id) WHERE guest_id IS NOT NULL AND deleted_at IS NULL;
COMMENT ON TABLE folios IS 'كشف حساب الحجز/النزيل — مجمّعات تُحدَّث من التطبيق داخل معاملة الترحيل';

CREATE TABLE folio_items (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  folio_id         uuid NOT NULL REFERENCES folios(id) ON DELETE CASCADE,
  item_type        folio_item_type NOT NULL,
  description      text NOT NULL,
  quantity         numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
  unit_price       numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  discount_amount  numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_rate         numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  tax_amount       numeric(14,2) NOT NULL DEFAULT 0,
  line_total       numeric(14,2) NOT NULL,
  source_table     text,
  source_id        uuid,
  service_date     date,
  posted_at        timestamptz NOT NULL DEFAULT now(),
  posted_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  is_voided        boolean NOT NULL DEFAULT false,
  voided_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  voided_at        timestamptz,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1
);
CREATE INDEX ix_folio_items_folio ON folio_items (folio_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_folio_items_tenant_branch_posted ON folio_items (tenant_id, branch_id, posted_at) WHERE deleted_at IS NULL AND NOT is_voided;
CREATE INDEX ix_folio_items_source ON folio_items (source_table, source_id);
COMMENT ON TABLE folio_items IS 'بنود كشف الحساب: رسوم إيجار، خدمات، خصومات، غرامات، ضرائب، تسويات — الإلغاء عبر is_voided لا بالحذف';

-- ============================================================
CREATE TABLE invoices (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  invoice_number     bigint,
  invoice_uuid       uuid NOT NULL DEFAULT uuid_generate_v7(),
  invoice_type       invoice_type NOT NULL DEFAULT 'standard',
  status             invoice_status NOT NULL DEFAULT 'draft',
  einvoice_status    einvoice_status NOT NULL DEFAULT 'not_submitted',
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  guest_id           uuid REFERENCES guests(id) ON DELETE RESTRICT,
  company_id         uuid REFERENCES companies(id) ON DELETE RESTRICT,
  issue_date         timestamptz,
  supply_date        date,
  due_date           date,
  currency           char(3) NOT NULL DEFAULT 'SAR',
  seller_name        text NOT NULL,
  seller_vat_number  text NOT NULL CHECK (seller_vat_number ~ '^[0-9]{15}$'),
  seller_address     text,
  buyer_name         text,
  buyer_vat_number   text,
  buyer_address      text,
  buyer_id_type      text,
  buyer_id_number    text,
  subtotal           numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total     numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  tax_total          numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  total              numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  paid_amount        numeric(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  qr_code            text,
  xml_hash           text,
  zatca_response     jsonb,
  notes              text,
  issued_by          uuid REFERENCES users(id) ON DELETE RESTRICT,
  issued_at          timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_invoices_total CHECK (total = subtotal - discount_total + tax_total),
  CONSTRAINT ck_invoices_issued_fields CHECK (status <> 'issued' OR (invoice_number IS NOT NULL AND issue_date IS NOT NULL AND issued_at IS NOT NULL)),
  CONSTRAINT ck_invoices_uuid UNIQUE (invoice_uuid)
);
CREATE UNIQUE INDEX uq_invoices_branch_number ON invoices (branch_id, invoice_number) WHERE invoice_number IS NOT NULL;
CREATE INDEX ix_invoices_tenant_branch_status ON invoices (tenant_id, branch_id, status, issue_date) WHERE deleted_at IS NULL;
CREATE INDEX ix_invoices_tenant_branch_einvoice ON invoices (tenant_id, branch_id, einvoice_status) WHERE status = 'issued' AND deleted_at IS NULL;
CREATE INDEX ix_invoices_folio ON invoices (folio_id) WHERE folio_id IS NOT NULL;
CREATE INDEX ix_invoices_reservation ON invoices (reservation_id) WHERE reservation_id IS NOT NULL;
CREATE INDEX ix_invoices_lookup_trgm ON invoices USING gin ((invoice_number::text) gin_trgm_ops);
COMMENT ON TABLE invoices IS 'الفواتير الضريبية: تُنشأ draft ثم تُصدر (status=issued) برقم تسلسلي و QR؛ بعد الإصدار غير قابلة للتعديل أو الحذف';
COMMENT ON COLUMN invoices.qr_code IS 'ZATCA المرحلة 1: TLV Base64 (اسم البائع، الرقم الضريبي، الطابع الزمني، الإجمالي، مبلغ الضريبة)';
COMMENT ON COLUMN invoices.invoice_uuid IS 'UUID العالمي للفاتورة في منصة فاتورة (ZATCA)';

CREATE TRIGGER trg_invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION prevent_issued_invoice_change();

CREATE TABLE invoice_lines (
  id                    uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id             uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  invoice_id            uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_number           smallint NOT NULL CHECK (line_number > 0),
  description           text NOT NULL,
  quantity              numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price            numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  discount_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_rate              numeric(5,2) NOT NULL DEFAULT 15.00 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  tax_amount            numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  line_total            numeric(14,2) NOT NULL,
  line_total_with_tax   numeric(14,2) NOT NULL,
  source_folio_item_id  uuid REFERENCES folio_items(id) ON DELETE RESTRICT,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_invoice_lines_tax_total CHECK (line_total_with_tax = line_total + tax_amount)
);
CREATE UNIQUE INDEX uq_invoice_lines_number ON invoice_lines (invoice_id, line_number) WHERE deleted_at IS NULL;
CREATE INDEX ix_invoice_lines_invoice ON invoice_lines (invoice_id);
CREATE INDEX ix_invoice_lines_tenant_branch ON invoice_lines (tenant_id, branch_id);

CREATE TRIGGER trg_invoice_lines_immutable BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION prevent_issued_invoice_change();

-- ============================================================
CREATE TABLE credit_notes (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  note_number      bigint NOT NULL,
  note_uuid        uuid NOT NULL DEFAULT uuid_generate_v7(),
  note_type        credit_note_type NOT NULL DEFAULT 'credit',
  invoice_id       uuid NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
  invoice_number   bigint NOT NULL,
  reason           text NOT NULL,
  subtotal         numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  tax_total        numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  total            numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  currency         char(3) NOT NULL DEFAULT 'SAR',
  qr_code          text,
  xml_hash         text,
  issued_at        timestamptz NOT NULL DEFAULT now(),
  issued_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_credit_notes_total CHECK (total = subtotal + tax_total)
);
CREATE UNIQUE INDEX uq_credit_notes_branch_number ON credit_notes (branch_id, note_number);
CREATE UNIQUE INDEX uq_credit_notes_uuid ON credit_notes (note_uuid);
CREATE INDEX ix_credit_notes_invoice ON credit_notes (invoice_id);
CREATE INDEX ix_credit_notes_tenant_branch ON credit_notes (tenant_id, branch_id, issued_at);
COMMENT ON TABLE credit_notes IS 'إشعارات دائنة/مدينة: الطريقة الوحيدة لتصحيح الفاتورة الصادرة — غير قابلة للتعديل أو الحذف';
CREATE TRIGGER trg_credit_notes_immutable BEFORE UPDATE OR DELETE ON credit_notes FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- ============================================================
CREATE TABLE cash_boxes (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id        uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  code             text NOT NULL,
  name_ar          text NOT NULL,
  name_en          text,
  opening_balance  numeric(14,2) NOT NULL DEFAULT 0 CHECK (opening_balance >= 0),
  current_balance  numeric(14,2) NOT NULL DEFAULT 0,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  version          integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_cash_boxes_branch_code ON cash_boxes (branch_id, code) WHERE deleted_at IS NULL;
CREATE INDEX ix_cash_boxes_tenant_branch ON cash_boxes (tenant_id, branch_id) WHERE deleted_at IS NULL;

CREATE TABLE shifts (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  cash_box_id       uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  shift_number      bigint NOT NULL,
  status            shift_status NOT NULL DEFAULT 'open',
  opened_at         timestamptz NOT NULL DEFAULT now(),
  opening_balance   numeric(14,2) NOT NULL DEFAULT 0,
  closed_at         timestamptz,
  closing_expected  numeric(14,2),
  closing_actual    numeric(14,2),
  difference        numeric(14,2),
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_shifts_branch_cashbox_number ON shifts (branch_id, cash_box_id, shift_number);
CREATE UNIQUE INDEX uq_shifts_open_per_cashbox ON shifts (cash_box_id) WHERE status = 'open' AND deleted_at IS NULL;
CREATE INDEX ix_shifts_tenant_branch_status ON shifts (tenant_id, branch_id, status) WHERE deleted_at IS NULL;

-- ============================================================
CREATE TABLE deposits (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id           uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  reservation_id      uuid NOT NULL REFERENCES reservations(id) ON DELETE RESTRICT,
  stay_id             uuid REFERENCES stays(id) ON DELETE SET NULL,
  guest_id            uuid REFERENCES guests(id) ON DELETE RESTRICT,
  payment_method_id   uuid REFERENCES payment_methods(id) ON DELETE RESTRICT,
  deposit_type        text NOT NULL DEFAULT 'cash' CHECK (deposit_type IN ('cash', 'card', 'transfer', 'online', 'other')),
  amount              numeric(14,2) NOT NULL CHECK (amount > 0),
  applied_amount      numeric(14,2) NOT NULL DEFAULT 0 CHECK (applied_amount >= 0),
  refunded_amount     numeric(14,2) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  currency            char(3) NOT NULL DEFAULT 'SAR',
  status              deposit_status NOT NULL DEFAULT 'held',
  received_at         timestamptz NOT NULL DEFAULT now(),
  refunded_at         timestamptz,
  notes               text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_deposits_consumption CHECK (applied_amount + refunded_amount <= amount)
);
CREATE INDEX ix_deposits_tenant_branch_status ON deposits (tenant_id, branch_id, status) WHERE deleted_at IS NULL;
CREATE INDEX ix_deposits_reservation ON deposits (reservation_id) WHERE deleted_at IS NULL;
COMMENT ON TABLE deposits IS 'التأمينات: قبض/صرف/استرداد/تطبيق على الفاتورة — مرتبطة بالحجز';

-- ============================================================
CREATE TABLE receipt_vouchers (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_number     bigint NOT NULL,
  status             voucher_status NOT NULL DEFAULT 'issued',
  payment_method_id  uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  invoice_id         uuid REFERENCES invoices(id) ON DELETE RESTRICT,
  deposit_id         uuid REFERENCES deposits(id) ON DELETE RESTRICT,
  payer_name         text NOT NULL,
  purpose            text,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  payment_time       timestamptz NOT NULL DEFAULT now(),
  reference_no       text,
  notes              text,
  received_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  printed_count      smallint NOT NULL DEFAULT 0 CHECK (printed_count >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_receipt_vouchers_branch_number ON receipt_vouchers (branch_id, voucher_number);
CREATE INDEX ix_receipt_vouchers_tenant_branch_time ON receipt_vouchers (tenant_id, branch_id, payment_time DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_receipt_vouchers_shift ON receipt_vouchers (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_receipt_vouchers_reservation ON receipt_vouchers (reservation_id) WHERE reservation_id IS NOT NULL;
COMMENT ON TABLE receipt_vouchers IS 'سندات القبض: المستلم من، الغرض، طريقة الدفع، المبلغ، الوقت، تعليق';

CREATE TABLE expenses (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  expense_number     bigint NOT NULL,
  category           text,
  description        text NOT NULL,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  payment_method_id  uuid REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  payment_voucher_id uuid,
  expense_date       date NOT NULL DEFAULT CURRENT_DATE,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_expenses_branch_number ON expenses (branch_id, expense_number);
CREATE INDEX ix_expenses_tenant_branch_date ON expenses (tenant_id, branch_id, expense_date DESC) WHERE deleted_at IS NULL;

CREATE TABLE payment_vouchers (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_number     bigint NOT NULL,
  status             voucher_status NOT NULL DEFAULT 'issued',
  payment_method_id  uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  expense_id         uuid REFERENCES expenses(id) ON DELETE RESTRICT,
  payee_name         text NOT NULL,
  purpose            text,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  payment_time       timestamptz NOT NULL DEFAULT now(),
  reference_no       text,
  notes              text,
  paid_by            uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_payment_vouchers_branch_number ON payment_vouchers (branch_id, voucher_number);
CREATE INDEX ix_payment_vouchers_tenant_branch_time ON payment_vouchers (tenant_id, branch_id, payment_time DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_payment_vouchers_shift ON payment_vouchers (shift_id) WHERE shift_id IS NOT NULL;
COMMENT ON TABLE payment_vouchers IS 'سندات الصرف: المدفوع له، الغرض، المبلغ، طريقة الدفع';

CREATE TABLE order_vouchers (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id         uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  voucher_number    bigint NOT NULL,
  status            voucher_status NOT NULL DEFAULT 'issued',
  order_type        text NOT NULL DEFAULT 'bank_deposit' CHECK (order_type IN ('bank_deposit', 'transfer', 'other')),
  cash_box_id       uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id          uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  beneficiary_name  text NOT NULL,
  amount            numeric(14,2) NOT NULL CHECK (amount > 0),
  currency          char(3) NOT NULL DEFAULT 'SAR',
  order_time        timestamptz NOT NULL DEFAULT now(),
  reference_no      text,
  notes             text,
  issued_by         uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_order_vouchers_branch_number ON order_vouchers (branch_id, voucher_number);
CREATE INDEX ix_order_vouchers_tenant_branch_time ON order_vouchers (tenant_id, branch_id, order_time DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_order_vouchers_shift ON order_vouchers (shift_id) WHERE shift_id IS NOT NULL;
COMMENT ON TABLE order_vouchers IS 'سندات الأمر (إيداع نقدي/تحويل من الصندوق إلى البنك)';

-- ============================================================
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id          uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  payment_number     bigint NOT NULL,
  direction          payment_direction NOT NULL DEFAULT 'receipt',
  voucher_type       text CHECK (voucher_type IN ('receipt', 'payment', 'order')),
  voucher_id         uuid,
  reservation_id     uuid REFERENCES reservations(id) ON DELETE RESTRICT,
  folio_id           uuid REFERENCES folios(id) ON DELETE RESTRICT,
  invoice_id         uuid REFERENCES invoices(id) ON DELETE RESTRICT,
  deposit_id         uuid REFERENCES deposits(id) ON DELETE RESTRICT,
  payment_method_id  uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  cash_box_id        uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id           uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  currency           char(3) NOT NULL DEFAULT 'SAR',
  status             text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'voided', 'pending')),
  reference_no       text,
  paid_at            timestamptz NOT NULL DEFAULT now(),
  notes              text,
  received_by        uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  deleted_at         timestamptz,
  version            integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX uq_payments_branch_number ON payments (branch_id, payment_number);
CREATE INDEX ix_payments_tenant_branch_paid_at ON payments (tenant_id, branch_id, paid_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_payments_reservation ON payments (reservation_id) WHERE reservation_id IS NOT NULL;
CREATE INDEX ix_payments_folio ON payments (folio_id) WHERE folio_id IS NOT NULL;
CREATE INDEX ix_payments_shift ON payments (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_payments_deposit ON payments (deposit_id) WHERE deposit_id IS NOT NULL;
COMMENT ON TABLE payments IS 'المدفوعات: سجل موحّد لكل حركة نقدية مرتبطة بسند (قبض/صرف/أمر) — مصدر الحقيقة لأرصدة الحجوزات والصناديق';

CREATE TABLE shift_closings (
  id                       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id                uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id                uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  shift_id                 uuid NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  cash_box_id              uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  opening_balance          numeric(14,2) NOT NULL DEFAULT 0,
  receipts_total           numeric(14,2) NOT NULL DEFAULT 0,
  payments_total           numeric(14,2) NOT NULL DEFAULT 0,
  deposit_receipts_total   numeric(14,2) NOT NULL DEFAULT 0,
  deposit_refunds_total    numeric(14,2) NOT NULL DEFAULT 0,
  orders_total             numeric(14,2) NOT NULL DEFAULT 0,
  settlement_amount        numeric(14,2) NOT NULL DEFAULT 0,
  expected_cash            numeric(14,2) NOT NULL DEFAULT 0,
  counted_cash             numeric(14,2) NOT NULL DEFAULT 0,
  difference               numeric(14,2) NOT NULL DEFAULT 0,
  denominations            jsonb NOT NULL DEFAULT '{}',
  notes                    text,
  closed_by                uuid REFERENCES users(id) ON DELETE RESTRICT,
  closed_at                timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  created_by               uuid,
  updated_by               uuid,
  deleted_at               timestamptz,
  version                  integer NOT NULL DEFAULT 1,
  CONSTRAINT ck_shift_closings_difference CHECK (difference = counted_cash - expected_cash)
);
CREATE UNIQUE INDEX uq_shift_closings_shift ON shift_closings (shift_id) WHERE deleted_at IS NULL;
CREATE INDEX ix_shift_closings_tenant_branch ON shift_closings (tenant_id, branch_id, closed_at DESC);

CREATE TABLE cash_box_transactions (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  branch_id       uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  cash_box_id     uuid NOT NULL REFERENCES cash_boxes(id) ON DELETE RESTRICT,
  shift_id        uuid REFERENCES shifts(id) ON DELETE RESTRICT,
  tx_type         cash_tx_type NOT NULL,
  direction       cash_tx_direction NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  balance_after   numeric(14,2) NOT NULL,
  reference_type  text,
  reference_id    uuid,
  description     text,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_cash_box_transactions_box_time ON cash_box_transactions (cash_box_id, occurred_at DESC);
CREATE INDEX ix_cash_box_transactions_tenant_branch_time ON cash_box_transactions (tenant_id, branch_id, occurred_at DESC);
CREATE INDEX ix_cash_box_transactions_shift ON cash_box_transactions (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX ix_cash_box_transactions_ref ON cash_box_transactions (reference_type, reference_id);
COMMENT ON TABLE cash_box_transactions IS 'حركات الصندوق: دفتر إضافي فقط (Append-only) — يُمنع تعديله أو حذفه بـ Trigger وصلاحيات';
CREATE TRIGGER trg_cash_box_transactions_immutable BEFORE UPDATE OR DELETE ON cash_box_transactions
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- ============================================================
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['folios','folio_items','invoices','invoice_lines','deposits','cash_boxes','shifts','receipt_vouchers','expenses','payment_vouchers','order_vouchers','payments','shift_closings'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_row_audit()', 'trg_' || t || '_audit', t);
  END LOOP;
END $$;
