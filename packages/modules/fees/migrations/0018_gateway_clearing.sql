-- P2-20 cut a (NEW-1701, NEW-1713): money taken by a payment gateway is not in the bank yet. Such a receipt names a
-- clearing account, which its journal entry debits instead of the bank. The gateway's payment id is its reference
-- and is receipted once, and the account never changes.
--
-- The column is nullable and no existing payment has it. 0017 belongs to P2-34 (offline slips); the two are independent.
-- Rollback, while no payment has a clearing account (SELECT count(*) FROM fee_payments WHERE clearing_account_id IS NOT NULL
-- is 0; otherwise restore the backup): run the fee_payments_guard_amend function from 0013 again, then
--   DROP INDEX IF EXISTS public.fee_payments_clearing_reference;
--   ALTER TABLE public.fee_payments DROP COLUMN IF EXISTS clearing_account_id;  -- takes fee_payments_clearing with it
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- The installer runs migrations with a 30 s limit, and the constraint and index read every payment.
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.finance_accounts') IS NULL OR to_regclass('public.fee_payments') IS NULL THEN
    RAISE EXCEPTION 'gateway clearing needs finance_accounts and fee_payments';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fee_payments' AND column_name = 'clearing_account_id') THEN
    RAISE EXCEPTION 'fee_payments.clearing_account_id already exists';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.fee_payments ADD COLUMN clearing_account_id uuid REFERENCES public.finance_accounts(id) ON DELETE NO ACTION;
--> statement-breakpoint
ALTER TABLE public.fee_payments ADD CONSTRAINT fee_payments_clearing
  CHECK (clearing_account_id IS NULL OR (method NOT IN ('cash', 'cheque') AND btrim(coalesce(reference, '')) <> ''));
--> statement-breakpoint
CREATE UNIQUE INDEX fee_payments_clearing_reference ON public.fee_payments (institution_id, clearing_account_id, reference)
  WHERE clearing_account_id IS NOT NULL AND status = 'live';
--> statement-breakpoint

-- Same body as 0013 apart from the clearing account, which no reason can change.
CREATE OR REPLACE FUNCTION fee_payments_guard_amend() RETURNS trigger AS $$
DECLARE
  reason text;
BEGIN
  IF NEW.receipt_no IS DISTINCT FROM OLD.receipt_no THEN
    RAISE EXCEPTION 'a receipt number cannot be reassigned'
      USING ERRCODE = 'check_violation',
            HINT = 'void the payment and record a new one';
  END IF;

  IF NEW.clearing_account_id IS DISTINCT FROM OLD.clearing_account_id THEN
    RAISE EXCEPTION 'the account a receipt''s money went to never changes'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fee_payment_clearing_fixed';
  END IF;

  -- Voided or returned is final. Only the person columns an ON DELETE SET NULL
  -- clears may still change.
  IF OLD.status <> 'live'
     AND (to_jsonb(NEW) - ARRAY['recorded_by', 'reconciled_by', 'voided_by', 'receipt_no_key'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['recorded_by', 'reconciled_by', 'voided_by', 'receipt_no_key'])
  THEN
    RAISE EXCEPTION 'a voided or bounced payment is final'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fee_payment_final';
  END IF;

  IF NEW.breakup IS DISTINCT FROM OLD.breakup THEN
    RAISE EXCEPTION 'a receipt''s fee breakup is printed and never changes'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fee_payment_breakup_fixed';
  END IF;

  IF NEW.amount_paise IS DISTINCT FROM OLD.amount_paise
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.term_id IS DISTINCT FROM OLD.term_id
     OR NEW.method IS DISTINCT FROM OLD.method
     OR NEW.reference IS DISTINCT FROM OLD.reference
     OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.reconciled_at IS DISTINCT FROM OLD.reconciled_at
     OR NEW.status IS DISTINCT FROM OLD.status
     OR NEW.voided_at IS DISTINCT FROM OLD.voided_at
     OR NEW.void_reason IS DISTINCT FROM OLD.void_reason
     OR NEW.bounced_on IS DISTINCT FROM OLD.bounced_on
     OR NEW.drawer_ifsc IS DISTINCT FROM OLD.drawer_ifsc
     OR NEW.drawer_account IS DISTINCT FROM OLD.drawer_account
  THEN
    reason := nullif(current_setting('app.audit_reason', true), '');
    IF reason IS NULL THEN
      RAISE EXCEPTION
        'a recorded payment can only be amended through an audited change'
        USING ERRCODE = 'check_violation',
              HINT = 'call audit() in the same transaction, supplying a reason';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
