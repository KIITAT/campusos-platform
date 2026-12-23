-- P2-20 cut a (NEW-1701, NEW-1713): money taken by a payment gateway is not in the bank yet. Such a receipt names a
-- clearing account, which its journal entry debits instead of the bank. The gateway's payment id is its reference
-- and is receipted once, and the account never changes. Nor does what the receipt says (NEW-1870), and the gateway's refund
-- id is recorded once per clearing account, however it is typed (NEW-1871): each refund carries its receipt's account,
-- filled by the database, so that a unique index can hold it. A gateway refund's id is printable ASCII without spaces
-- (NEW-1877), and the refund is never changed or deleted, apart from the person who made it (NEW-1876).
--
-- Both columns are nullable and no existing payment or refund has one. 0017 belongs to P2-34 (offline slips); the two are independent.
-- Rollback, while no payment has a clearing account (SELECT count(*) FROM fee_payments WHERE clearing_account_id IS NOT NULL
-- is 0; otherwise restore the backup): run the fee_payments_guard_amend function from 0013 and the
-- fee_refunds_within_payment function from 0002 again, then
--   DROP TRIGGER IF EXISTS fee_refunds_guard_gateway ON public.fee_refunds;
--   DROP FUNCTION IF EXISTS fee_refunds_guard_gateway();
--   ALTER TABLE public.fee_refunds DROP COLUMN IF EXISTS clearing_account_id;  -- takes fee_refunds_clearing_reference with it
--   DROP INDEX IF EXISTS public.fee_payments_clearing_reference;
--   ALTER TABLE public.fee_payments DROP COLUMN IF EXISTS clearing_account_id;  -- takes fee_payments_clearing with it
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- The installer runs migrations with a 30 s limit, and the constraint and index read every payment.
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.finance_accounts') IS NULL OR to_regclass('public.fee_payments') IS NULL OR to_regclass('public.fee_refunds') IS NULL THEN
    RAISE EXCEPTION 'gateway clearing needs finance_accounts, fee_payments and fee_refunds';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name IN ('fee_payments', 'fee_refunds') AND column_name = 'clearing_account_id') THEN
    RAISE EXCEPTION 'clearing_account_id already exists';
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

ALTER TABLE public.fee_refunds ADD COLUMN clearing_account_id uuid;
--> statement-breakpoint
ALTER TABLE public.fee_refunds ADD CONSTRAINT fee_refunds_clearing
  CHECK (clearing_account_id IS NULL OR coalesce(reference, '') ~ '^[!-~]+$');
--> statement-breakpoint
CREATE UNIQUE INDEX fee_refunds_clearing_reference ON public.fee_refunds (institution_id, clearing_account_id, upper(btrim(reference)))
  WHERE clearing_account_id IS NOT NULL;
--> statement-breakpoint

-- Same body as 0002 apart from the clearing account, taken from the receipt whatever the writer says.
CREATE OR REPLACE FUNCTION fee_refunds_within_payment() RETURNS trigger AS $$
DECLARE
  paid bigint;
  back bigint;
BEGIN
  SELECT p.amount_paise, p.clearing_account_id INTO paid, NEW.clearing_account_id
    FROM fee_payments p WHERE p.id = NEW.payment_id FOR UPDATE;

  IF paid IS NULL THEN
    RAISE EXCEPTION 'refund refers to a payment that does not exist'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT COALESCE(sum(r.amount_paise), 0) INTO back
    FROM fee_refunds r WHERE r.payment_id = NEW.payment_id AND r.id <> NEW.id;

  IF back + NEW.amount_paise > paid THEN
    RAISE EXCEPTION 'refunds of % would exceed the payment of %', back + NEW.amount_paise, paid
      USING ERRCODE = 'check_violation',
            HINT = 'refund against the payment the money actually came in on';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

-- A gateway refund is money the gateway has paid out. Its row changes only where its person is cleared, and goes only
-- with its institution (a cascade, so deeper than one trigger). An ordinary refund is as free as before, except that it
-- cannot be moved onto a gateway receipt and so become one.
CREATE FUNCTION fee_refunds_guard_gateway() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.clearing_account_id IS NULL OR pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  ELSIF OLD.clearing_account_id IS NULL THEN
    IF NEW.payment_id = OLD.payment_id
       OR NOT EXISTS (SELECT 1 FROM fee_payments p WHERE p.id = NEW.payment_id AND p.clearing_account_id IS NOT NULL)
    THEN
      RETURN NEW;
    END IF;
  ELSIF to_jsonb(NEW) - 'refunded_by' = to_jsonb(OLD) - 'refunded_by' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a gateway refund is never changed or deleted'
    USING ERRCODE = 'check_violation', CONSTRAINT = 'fee_refund_gateway_fixed';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER fee_refunds_guard_gateway BEFORE UPDATE OR DELETE ON public.fee_refunds
  FOR EACH ROW EXECUTE FUNCTION fee_refunds_guard_gateway();
--> statement-breakpoint

-- Same body as 0013 apart from the clearing account and what a gateway receipt says, which no reason can change.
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

  -- The gateway has the money under these facts: no reason changes them (NEW-1870).
  IF OLD.clearing_account_id IS NOT NULL AND (
       NEW.id IS DISTINCT FROM OLD.id
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.reference IS DISTINCT FROM OLD.reference
       OR NEW.amount_paise IS DISTINCT FROM OLD.amount_paise
       OR NEW.method IS DISTINCT FROM OLD.method
       OR NEW.received_at IS DISTINCT FROM OLD.received_at
       OR NEW.student_id IS DISTINCT FROM OLD.student_id
       OR NEW.term_id IS DISTINCT FROM OLD.term_id)
  THEN
    RAISE EXCEPTION 'a gateway receipt cannot be voided or changed'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fee_payment_gateway_fixed';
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
