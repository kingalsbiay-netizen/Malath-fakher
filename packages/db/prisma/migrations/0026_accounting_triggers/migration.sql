-- Function to validate balance
CREATE OR REPLACE FUNCTION validate_journal_entry_balance()
RETURNS TRIGGER AS $$
DECLARE
    debit_total DECIMAL(14,2);
    credit_total DECIMAL(14,2);
BEGIN
    SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0)
    INTO debit_total, credit_total
    FROM gl_journal_lines
    WHERE entry_id = NEW.entry_id;

    IF debit_total <> credit_total THEN
        RAISE EXCEPTION 'Journal entry must be balanced. Debit: %, Credit: %', debit_total, credit_total;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Trigger to prevent modification/deletion of posted journal entries
CREATE OR REPLACE FUNCTION protect_posted_journal_entries()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status = 'posted' THEN
        RAISE EXCEPTION 'Cannot modify or delete a posted journal entry.';
    END IF;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_protect_posted_journal_entries
BEFORE UPDATE OR DELETE ON gl_journal_entries
FOR EACH ROW EXECUTE FUNCTION protect_posted_journal_entries();
