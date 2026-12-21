-- ============================================================
-- 0021: نظام ترقيم المستندات الموحّد (P0-2)
-- التبرير:
--   * أرقام الفواتير/السندات كانت عدّادات bigint متسلسلة بلا كود نوع/سنة/فرع في نص العرض،
--     ما أنتج أرقاماً خاماً مثل «#1» متكررة بصرياً بين الفواتير القياسية/المبسطة والسندات،
--     ولا يمكن تمييزها في الطباعة ولا في ZATCA.
--   * نضيف:
--       - period_key سنوي: YYYY (مع الإبقاء على ALL للسجلات القديمة؛ UNIQUE(branch_id, doc_type, period_key) قائم)
--       - عمود display_number نصّي على invoices / receipt_vouchers / payment_vouchers / order_vouchers
--       - فهرس فريد جزئي (branch_id, doc_type, doc_year, seq) عبر أعمدة مولّدة (تستبعد الإلغاء والمسودات)
--       - دالة format_document_number() لتوليد الصيغة القياسية
--       - next_document_number_year() التي تزيد عدّاد السنة وتعيد (seq, display_number) معاً
--       - Backfill لأرقام المستندات الصادرة الحالية مع تحديث العدّادات إلى أعلى رقم مستخدم
--   * لا نغيّر أعمدة الترقيم القديمة (invoice_number / voucher_number) ولا نكسر الصفوف الحالية.
--   * Rollback: down.sql (إزالة display_number والفهارس والدوال — الأعمدة القديمة تبقى كما هي)
-- ============================================================

-- 1) دالة تنسيق رقم المستند
CREATE OR REPLACE FUNCTION format_document_number(
  p_prefix text,
  p_branch_code text,
  p_year integer,
  p_seq bigint
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT upper(btrim(coalesce(p_prefix, '')))
         || '-' || upper(coalesce(p_branch_code, 'XXX'))
         || '-' || coalesce(p_year::text, '0000')
         || '-' || lpad(coalesce(p_seq, 0)::text, 6, '0');
$$;
COMMENT ON FUNCTION format_document_number(text, text, integer, bigint) IS 'صيغة رقم المستند الموحّدة: PREFIX-BRANCH-YYYY-NNNNNN (مثال INV-RUH-2026-000001)';

-- 1.5) أدنى قيمة للعدّاد السنوي: أعلى رقم قديم مستخدم فعلياً في الجدول/الفرع (لتفادي تصادم الفهارس القديمة
--      المتصلة عبر السنوات مثل UNIQUE(branch_id, voucher_number) و UNIQUE(branch_id, invoice_number)).
CREATE OR REPLACE FUNCTION _legacy_number_floor(p_branch uuid, p_doc_type text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  v_max bigint := 0;
BEGIN
  IF p_doc_type IN ('receipt_voucher', 'payment_voucher', 'order_voucher') THEN
    EXECUTE format('SELECT COALESCE(max(voucher_number), 0) FROM %I WHERE branch_id = $1',
                   CASE p_doc_type WHEN 'receipt_voucher' THEN 'receipt_vouchers'
                                   WHEN 'payment_voucher' THEN 'payment_vouchers'
                                   ELSE 'order_vouchers' END)
      INTO v_max USING p_branch;
    IF p_doc_type = 'receipt_voucher' THEN
      v_max := GREATEST(v_max, (SELECT COALESCE(max(last_number), 0) FROM document_sequences
                                 WHERE branch_id = p_branch AND doc_type = 'receipt_voucher' AND period_key <> 'ALL'));
    ELSIF p_doc_type = 'payment_voucher' THEN
      v_max := GREATEST(v_max, (SELECT COALESCE(max(last_number), 0) FROM document_sequences
                                 WHERE branch_id = p_branch AND doc_type = 'payment_voucher' AND period_key <> 'ALL'));
    ELSE
      v_max := GREATEST(v_max, (SELECT COALESCE(max(last_number), 0) FROM document_sequences
                                 WHERE branch_id = p_branch AND doc_type = 'order_voucher' AND period_key <> 'ALL'));
    END IF;
  ELSIF p_doc_type IN ('invoice_standard', 'invoice_simplified', 'invoice') THEN
    SELECT COALESCE(max(invoice_number), 0) INTO v_max FROM invoices WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'credit_note' THEN
    SELECT COALESCE(max(note_number), 0) INTO v_max FROM credit_notes WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'reservation' THEN
    SELECT COALESCE(max(reservation_number), 0) INTO v_max FROM reservations WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'folio' THEN
    SELECT COALESCE(max(folio_number), 0) INTO v_max FROM folios WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'expense' THEN
    SELECT COALESCE(max(expense_number), 0) INTO v_max FROM expenses WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'maintenance_ticket' THEN
    SELECT COALESCE(max(ticket_number), 0) INTO v_max FROM maintenance_tickets WHERE branch_id = p_branch;
  ELSIF p_doc_type = 'payment' THEN
    SELECT COALESCE(max(payment_number), 0) INTO v_max FROM payments WHERE branch_id = p_branch;
  END IF;
  RETURN v_max;
END;
$$;

-- 1.6) هل الرقم محجوز فعلياً في الجدول (فهرس قديم متصل عبر السنوات)؟ يُستخدم لتخطي أي رقم مستخدم مسبقاً.
CREATE OR REPLACE FUNCTION _legacy_number_taken(p_branch uuid, p_doc_type text, p_number bigint) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  v_taken boolean := false;
BEGIN
  IF p_doc_type IN ('receipt_voucher', 'payment_voucher', 'order_voucher') THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE branch_id = $1 AND voucher_number = $2)',
                   CASE p_doc_type WHEN 'receipt_voucher' THEN 'receipt_vouchers'
                                   WHEN 'payment_voucher' THEN 'payment_vouchers'
                                   ELSE 'order_vouchers' END)
      INTO v_taken USING p_branch, p_number;
  ELSIF p_doc_type IN ('invoice_standard', 'invoice_simplified', 'invoice') THEN
    SELECT EXISTS (SELECT 1 FROM invoices WHERE branch_id = p_branch AND invoice_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'credit_note' THEN
    SELECT EXISTS (SELECT 1 FROM credit_notes WHERE branch_id = p_branch AND note_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'reservation' THEN
    SELECT EXISTS (SELECT 1 FROM reservations WHERE branch_id = p_branch AND reservation_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'folio' THEN
    SELECT EXISTS (SELECT 1 FROM folios WHERE branch_id = p_branch AND folio_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'expense' THEN
    SELECT EXISTS (SELECT 1 FROM expenses WHERE branch_id = p_branch AND expense_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'maintenance_ticket' THEN
    SELECT EXISTS (SELECT 1 FROM maintenance_tickets WHERE branch_id = p_branch AND ticket_number = p_number) INTO v_taken;
  ELSIF p_doc_type = 'payment' THEN
    SELECT EXISTS (SELECT 1 FROM payments WHERE branch_id = p_branch AND payment_number = p_number) INTO v_taken;
  END IF;
  RETURN v_taken;
END;
$$;

-- 2) رقم المستند التالي للسنة (يُستدعى داخل معاملة الإصدار — القفل على صف العدّاد)
--    يعيد max_seq (الرقم التسلسلي) و display_number (المنسّق).
--    p_prefix: متى يُحسب prefix من نوع المستند؟
CREATE OR REPLACE FUNCTION next_document_number_year(
  p_branch uuid,
  p_doc_type text,
  p_prefix text,
  p_year integer DEFAULT NULL
) RETURNS TABLE (seq bigint, display_number text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant   uuid;
  v_code     text;
  v_period   text;
  v_next     bigint;
  v_prefix   text;
BEGIN
  SELECT tenant_id, code INTO v_tenant, v_code FROM branches WHERE id = p_branch;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'BRANCH_NOT_FOUND: %', p_branch USING ERRCODE = 'P0002';
  END IF;

  v_period := COALESCE(p_year::text, to_char(now() AT TIME ZONE 'Asia/Riyadh', 'YYYY'));

  -- للأرقام القديمة: الفهارس الفريدة القديمة (branch_id, voucher_number) و(invoice_number) متصلة عبر السنوات،
  -- لذا لا يبدأ العدّاد السنوي من الصفر بل من أعلى رقم قديم مسجّل لنفس الجدول/الفرع لتفادي التصادم.
  INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
  VALUES (v_tenant, p_branch, p_doc_type, v_period, _legacy_number_floor(p_branch, p_doc_type))
  ON CONFLICT (branch_id, doc_type, period_key) DO NOTHING;

  UPDATE document_sequences
     SET last_number = last_number + 1,
         updated_at  = now(),
         version     = version + 1
   WHERE branch_id = p_branch AND doc_type = p_doc_type AND period_key = v_period
  RETURNING last_number INTO v_next;

  -- ضمان إضافي تحت التزامن/الترحيل الجزئي: إن كان الرقم التالي محجوزاً فعلياً في المستندات (من مسارات قديمة
  -- أو فهارس قديمة متصلة بالسنوات) تخطَّه حتى لا يتعارض مع الفهرس الفريد القديم.
  WHILE _legacy_number_taken(p_branch, p_doc_type, v_next) LOOP
    UPDATE document_sequences
       SET last_number = last_number + 1,
           updated_at  = now(),
           version     = version + 1
     WHERE branch_id = p_branch AND doc_type = p_doc_type AND period_key = v_period
    RETURNING last_number INTO v_next;
  END LOOP;

  v_prefix := COALESCE(NULLIF(p_prefix, ''), 'DOC');
  seq := v_next;
  display_number := format_document_number(v_prefix, v_code, v_period::integer, v_next);
  RETURN NEXT;
END;
$$;
COMMENT ON FUNCTION next_document_number_year(uuid, text, text, integer) IS 'ترقيم سنوي للمستندات: يزيد العدّاد للفترة YYYY ويعيد الرقم التسلسلي والرقم المنسّق';
REVOKE ALL ON FUNCTION next_document_number_year(uuid, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION next_document_number_year(uuid, text, text, integer) TO app_rw;
GRANT EXECUTE ON FUNCTION format_document_number(text, text, integer, bigint) TO app_rw;

-- 3) أعمدة رقم العرض المنسّق (nullable: المسودات بلا رقم، والمستندات القديمة يُعاد ملؤها)
ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;
ALTER TABLE receipt_vouchers
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;
ALTER TABLE payment_vouchers
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;
ALTER TABLE order_vouchers
  ADD COLUMN IF NOT EXISTS display_number text,
  ADD COLUMN IF NOT EXISTS doc_year integer,
  ADD COLUMN IF NOT EXISTS doc_seq bigint;

COMMENT ON COLUMN invoices.display_number IS 'رقم الفاتورة المنسّق (INV-RUH-2026-000001 / SIM-...) — يُملأ عند الإصدار فقط';
COMMENT ON COLUMN receipt_vouchers.display_number IS 'رقم سند القبض المنسّق (RCV-RUH-2026-000001)';
COMMENT ON COLUMN payment_vouchers.display_number IS 'رقم سند الصرف المنسّق (PV-RUH-2026-000001)';
COMMENT ON COLUMN order_vouchers.display_number IS 'رقم سند الأمر المنسّق (ORD-RUH-2026-000001)';

-- 4) Backfill أرقام العرض للمستندات الحالية (يُستخدم سنة تاريخ الإصدار/الدفع)
--    الفواتير الصادرة محمية بـ Trigger (0008) — نستخدم تريغر مؤقتاً يسمح فقط بتعبئة أعمدة الترقيم الجديدة
--    (ولا يسمح بتغيير أي حقل مالي/تعريفي آخر) ثم نزيله.
CREATE OR REPLACE FUNCTION _tmp_allow_invoice_numbering_backfill() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'issued'
     AND NEW.status = OLD.status
     AND NEW.invoice_number IS NOT DISTINCT FROM OLD.invoice_number
     AND NEW.total = OLD.total AND NEW.subtotal = OLD.subtotal AND NEW.tax_total = OLD.tax_total
     AND NEW.buyer_name IS NOT DISTINCT FROM OLD.buyer_name AND NEW.seller_vat_number = OLD.seller_vat_number
     AND NEW.qr_code IS NOT DISTINCT FROM OLD.qr_code
     AND (OLD.display_number IS NULL) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'INVOICE_IMMUTABLE: issued invoice cannot be %', lower(TG_OP) USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS trg_invoices_immutable ON invoices;
CREATE TRIGGER trg_invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION _tmp_allow_invoice_numbering_backfill();

UPDATE invoices i
   SET doc_year = coalesce(extract(year FROM coalesce(i.issued_at, i.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = i.invoice_number,
       display_number = format_document_number(
                          CASE WHEN i.invoice_type = 'simplified' THEN 'SIM' ELSE 'INV' END,
                          (SELECT b.code FROM branches b WHERE b.id = i.branch_id),
                          coalesce(extract(year FROM coalesce(i.issued_at, i.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          i.invoice_number)
 WHERE i.display_number IS NULL AND i.invoice_number IS NOT NULL;

DROP TRIGGER IF EXISTS trg_invoices_immutable ON invoices;
CREATE TRIGGER trg_invoices_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION prevent_issued_invoice_change();
DROP FUNCTION IF EXISTS _tmp_allow_invoice_numbering_backfill();

UPDATE receipt_vouchers rv
   SET doc_year = coalesce(extract(year FROM coalesce(rv.payment_time, rv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = rv.voucher_number,
       display_number = format_document_number('RCV',
                          (SELECT b.code FROM branches b WHERE b.id = rv.branch_id),
                          coalesce(extract(year FROM coalesce(rv.payment_time, rv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          rv.voucher_number)
 WHERE rv.display_number IS NULL;

UPDATE payment_vouchers pv
   SET doc_year = coalesce(extract(year FROM coalesce(pv.payment_time, pv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = pv.voucher_number,
       display_number = format_document_number('PV',
                          (SELECT b.code FROM branches b WHERE b.id = pv.branch_id),
                          coalesce(extract(year FROM coalesce(pv.payment_time, pv.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          pv.voucher_number)
 WHERE pv.display_number IS NULL;

UPDATE order_vouchers ov
   SET doc_year = coalesce(extract(year FROM coalesce(ov.order_time, ov.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
       doc_seq  = ov.voucher_number,
       display_number = format_document_number('ORD',
                          (SELECT b.code FROM branches b WHERE b.id = ov.branch_id),
                          coalesce(extract(year FROM coalesce(ov.order_time, ov.created_at) AT TIME ZONE 'Asia/Riyadh')::int, extract(year FROM now() AT TIME ZONE 'Asia/Riyadh')::int),
                          ov.voucher_number)
 WHERE ov.display_number IS NULL;

-- فهارس فريدة على الرقم المنسّق (المسودات والملغى مستبعدة)
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_display_number ON invoices (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_doc_seq ON invoices (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipt_vouchers_display_number ON receipt_vouchers (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipt_vouchers_doc_seq ON receipt_vouchers (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_vouchers_display_number ON payment_vouchers (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_vouchers_doc_seq ON payment_vouchers (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_vouchers_display_number ON order_vouchers (branch_id, display_number) WHERE display_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_vouchers_doc_seq ON order_vouchers (branch_id, doc_year, doc_seq) WHERE doc_seq IS NOT NULL;

-- فهارس بحث للرقم المنسّق
CREATE INDEX IF NOT EXISTS ix_invoices_display_number_trgm ON invoices USING gin ((display_number) gin_trgm_ops) WHERE display_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_receipt_vouchers_display_number_trgm ON receipt_vouchers USING gin ((display_number) gin_trgm_ops) WHERE display_number IS NOT NULL;

-- 5) مواءمة عدّادات document_sequences مع الأرقام الحالية (منع التصادم بعد Backfill)
--    * الفواتير: نوعان مستقلان (invoice_standard / invoice_simplified) لكل منهما عدّاد سنوي؛
--      نرفع العدّاد إلى أعلى seq مستخدم فعلياً لكل (فرع، نوع، سنة).
--    * السندات: الأرقام القديمة كانت متصلة عبر السنوات لكل فرع (UNIQUE(branch_id, voucher_number))،
--      لذا نرفع عدّاد السنة الحالية والأعوام السابقة إلى أعلى رقم قديم لكل فرع لتفادي التصادم.
INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT i.tenant_id, i.branch_id,
       CASE WHEN i.invoice_type = 'simplified' THEN 'invoice_simplified' ELSE 'invoice_standard' END,
       i.doc_year::text, max(i.doc_seq)
  FROM invoices i
 WHERE i.doc_seq IS NOT NULL
 GROUP BY i.tenant_id, i.branch_id, i.invoice_type, i.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT rv.tenant_id, rv.branch_id, 'receipt_voucher', rv.doc_year::text,
       GREATEST(max(rv.doc_seq), (SELECT max(x.voucher_number) FROM receipt_vouchers x WHERE x.branch_id = rv.branch_id))
  FROM receipt_vouchers rv
 WHERE rv.doc_seq IS NOT NULL
 GROUP BY rv.tenant_id, rv.branch_id, rv.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT pv.tenant_id, pv.branch_id, 'payment_voucher', pv.doc_year::text,
       GREATEST(max(pv.doc_seq), (SELECT max(x.voucher_number) FROM payment_vouchers x WHERE x.branch_id = pv.branch_id))
  FROM payment_vouchers pv
 WHERE pv.doc_seq IS NOT NULL
 GROUP BY pv.tenant_id, pv.branch_id, pv.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

INSERT INTO document_sequences (tenant_id, branch_id, doc_type, period_key, last_number)
SELECT ov.tenant_id, ov.branch_id, 'order_voucher', ov.doc_year::text,
       GREATEST(max(ov.doc_seq), (SELECT max(x.voucher_number) FROM order_vouchers x WHERE x.branch_id = ov.branch_id))
  FROM order_vouchers ov
 WHERE ov.doc_seq IS NOT NULL
 GROUP BY ov.tenant_id, ov.branch_id, ov.doc_year
   ON CONFLICT (branch_id, doc_type, period_key)
   DO UPDATE SET last_number = GREATEST(document_sequences.last_number, EXCLUDED.last_number), updated_at = now();

-- 6) تحديث وصف مستندات الأنواع
COMMENT ON COLUMN document_sequences.period_key IS 'مفتاح الفترة: YYYY (ترقيم سنوي) أو ALL (وضع قديم)؛ UNIQUE(branch_id, doc_type, period_key)';
COMMENT ON COLUMN document_sequences.doc_type IS 'reservation | invoice | invoice_standard | invoice_simplified | credit_note | receipt_voucher | payment_voucher | order_voucher | payment | folio | expense | maintenance_ticket | shift';
