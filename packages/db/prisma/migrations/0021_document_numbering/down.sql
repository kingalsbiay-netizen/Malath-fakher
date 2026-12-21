-- Rollback 0021: إزالة نظام الترقيم الموحّد (الأعمدة القديمة invoice_number/voucher_number تبقى كما هي)
DROP INDEX IF EXISTS ix_receipt_vouchers_display_number_trgm;
DROP INDEX IF EXISTS ix_invoices_display_number_trgm;
DROP INDEX IF EXISTS uq_order_vouchers_doc_seq;
DROP INDEX IF EXISTS uq_order_vouchers_display_number;
DROP INDEX IF EXISTS uq_payment_vouchers_doc_seq;
DROP INDEX IF EXISTS uq_payment_vouchers_display_number;
DROP INDEX IF EXISTS uq_receipt_vouchers_doc_seq;
DROP INDEX IF EXISTS uq_receipt_vouchers_display_number;
DROP INDEX IF EXISTS uq_invoices_doc_seq;
DROP INDEX IF EXISTS uq_invoices_display_number;

DROP FUNCTION IF EXISTS _tmp_allow_invoice_numbering_backfill();
DROP FUNCTION IF EXISTS _legacy_number_taken(uuid, text, bigint);
DROP FUNCTION IF EXISTS _legacy_number_floor(uuid, text);
DROP FUNCTION IF EXISTS next_document_number_year(uuid, text, text, integer);
DROP FUNCTION IF EXISTS format_document_number(text, text, integer, bigint);

ALTER TABLE order_vouchers DROP COLUMN IF EXISTS doc_seq, DROP COLUMN IF EXISTS doc_year, DROP COLUMN IF EXISTS display_number;
ALTER TABLE payment_vouchers DROP COLUMN IF EXISTS doc_seq, DROP COLUMN IF EXISTS doc_year, DROP COLUMN IF EXISTS display_number;
ALTER TABLE receipt_vouchers DROP COLUMN IF EXISTS doc_seq, DROP COLUMN IF EXISTS doc_year, DROP COLUMN IF EXISTS display_number;
ALTER TABLE invoices DROP COLUMN IF EXISTS doc_seq, DROP COLUMN IF EXISTS doc_year, DROP COLUMN IF EXISTS display_number;

-- ملاحظة: صفوف document_sequences السنوية (YYYY) الناتجة عن الترقيم الموحّد تبقى؛ لا تؤثر على الأرقام القديمة
-- وتُتجاهل عند الرجوع إلى next_document_number(ALL).
