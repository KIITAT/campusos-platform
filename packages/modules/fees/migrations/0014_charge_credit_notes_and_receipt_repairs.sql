-- Rollback (only while all three tables are empty; see below):
--   DROP TABLE fee_receipt_repairs, fee_charge_credit_notes, fee_invoice_student_charges;
--   DROP FUNCTION fee_receipt_repairs_guard(), fee_charge_credit_guard();
--   DELETE FROM plugin_migrations WHERE module_id = 'fees' AND filename = '0014_charge_credit_notes_and_receipt_repairs.sql';
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE fee_invoice_student_charges (
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES fee_invoices(id) ON DELETE NO ACTION,
  charge_id uuid NOT NULL REFERENCES fee_student_charges(id) ON DELETE NO ACTION,
  PRIMARY KEY (invoice_id, charge_id)
);--> statement-breakpoint
CREATE INDEX fee_invoice_student_charges_charge ON fee_invoice_student_charges (institution_id, charge_id);--> statement-breakpoint
CREATE TABLE fee_charge_credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES fee_invoices(id) ON DELETE NO ACTION,
  charge_id uuid NOT NULL REFERENCES fee_student_charges(id) ON DELETE NO ACTION,
  student_id text NOT NULL REFERENCES users(id) ON DELETE NO ACTION,
  term_id uuid NOT NULL REFERENCES academic_terms(id) ON DELETE NO ACTION,
  amount_paise bigint NOT NULL CHECK (amount_paise > 0 AND amount_paise <= 9007199254740991),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 240),
  issued_by text REFERENCES users(id) ON DELETE SET NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  posting_date date NOT NULL,
  FOREIGN KEY (invoice_id, charge_id) REFERENCES fee_invoice_student_charges(invoice_id, charge_id) ON DELETE NO ACTION
);--> statement-breakpoint
CREATE INDEX fee_charge_credit_notes_charge ON fee_charge_credit_notes (institution_id, charge_id);--> statement-breakpoint
CREATE INDEX fee_charge_credit_notes_term ON fee_charge_credit_notes (institution_id, term_id, student_id, posting_date);--> statement-breakpoint
CREATE TABLE fee_receipt_repairs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  payment_id uuid NOT NULL REFERENCES fee_payments(id) ON DELETE NO ACTION,
  reversal_id uuid NOT NULL REFERENCES finance_journal_entries(id) ON DELETE NO ACTION,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  request_reason text NOT NULL CHECK (length(btrim(request_reason)) BETWEEN 5 AND 240),
  decided_by text,
  decided_at timestamptz,
  decision_reason text CHECK (length(btrim(decision_reason)) BETWEEN 5 AND 240),
  decision text CHECK (decision IN ('applied', 'rejected')),
  CHECK (
    (decision IS NULL AND decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL)
    OR
    (decision IS NOT NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_reason IS NOT NULL AND requested_by <> decided_by)
  )
);--> statement-breakpoint
CREATE UNIQUE INDEX fee_receipt_repairs_open ON fee_receipt_repairs (institution_id, payment_id)
  WHERE decision IS NULL OR decision = 'applied';--> statement-breakpoint
CREATE UNIQUE INDEX fee_receipt_repairs_reversal ON fee_receipt_repairs (institution_id, reversal_id)
  WHERE decision IS NULL OR decision = 'applied';--> statement-breakpoint
ALTER TABLE fee_invoice_student_charges ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE fee_charge_credit_notes ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE fee_receipt_repairs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY fee_invoice_student_charges_tenant_isolation ON fee_invoice_student_charges TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY fee_charge_credit_notes_tenant_isolation ON fee_charge_credit_notes TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY fee_receipt_repairs_tenant_isolation ON fee_receipt_repairs TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);--> statement-breakpoint
CREATE FUNCTION fee_charge_credit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'fee credit records are retained' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'fee_charge_credit_notes' THEN
      IF pg_trigger_depth() > 1 AND NEW.issued_by IS NULL AND (to_jsonb(NEW) - 'issued_by') = (to_jsonb(OLD) - 'issued_by') THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'fee credit records are fixed' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM fee_invoices i JOIN fee_student_charges c
      ON c.institution_id = i.institution_id AND c.student_id = i.student_id AND c.term_id = i.term_id
     WHERE i.id = NEW.invoice_id AND c.id = NEW.charge_id AND i.institution_id = NEW.institution_id
       AND i.voided_at IS NULL AND c.invoiced_at IS NOT NULL AND c.cancelled_at IS NULL
  ) THEN RAISE EXCEPTION 'invalid fee invoice charge link' USING ERRCODE = '23514'; END IF;
  IF TG_TABLE_NAME = 'fee_charge_credit_notes' THEN
    IF NOT EXISTS (SELECT 1 FROM fee_student_charges c WHERE c.id = NEW.charge_id
      AND c.student_id = NEW.student_id AND c.term_id = NEW.term_id) THEN
      RAISE EXCEPTION 'invalid fee credit attribution' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER fee_invoice_student_charges_guard BEFORE INSERT OR UPDATE OR DELETE ON fee_invoice_student_charges
  FOR EACH ROW EXECUTE FUNCTION fee_charge_credit_guard();--> statement-breakpoint
CREATE TRIGGER fee_charge_credit_notes_guard BEFORE INSERT OR UPDATE OR DELETE ON fee_charge_credit_notes
  FOR EACH ROW EXECUTE FUNCTION fee_charge_credit_guard();--> statement-breakpoint
CREATE FUNCTION fee_receipt_repairs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'fee receipt repairs are retained' USING ERRCODE = '23514';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.decision IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM fee_payments p JOIN finance_journal_entries o
        ON o.institution_id = p.institution_id AND o.source_module = 'fees' AND o.source_ref = 'payment:' || p.id::text
      JOIN finance_journal_entries r ON r.reversal_of = o.id AND r.institution_id = o.institution_id
      WHERE p.id = NEW.payment_id AND p.institution_id = NEW.institution_id AND r.id = NEW.reversal_id
    ) THEN RAISE EXCEPTION 'invalid fee receipt repair' USING ERRCODE = '23514'; END IF;
  ELSIF OLD.decision IS NOT NULL OR NEW.decision IS NULL
     OR (to_jsonb(NEW) - ARRAY['decision','decided_by','decided_at','decision_reason'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['decision','decided_by','decided_at','decision_reason']) THEN
    RAISE EXCEPTION 'fee receipt repair is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER fee_receipt_repairs_guard BEFORE INSERT OR UPDATE OR DELETE ON fee_receipt_repairs
  FOR EACH ROW EXECUTE FUNCTION fee_receipt_repairs_guard();
