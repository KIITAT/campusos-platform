-- P2-34: a payment taken offline is recorded later, from a provisional slip. The slip's reference is on the
-- payment, one live receipt per slip, so two people entering one slip cannot both be receipted; and the moment
-- the device saved it stays beside received_at, which a person may have had to change for a closed month.
--
-- Both columns are nullable and every existing payment has neither.
-- Rollback: drop the index, the trigger, its function and both columns, after the fees code that writes them
-- is rolled back. The slip references are lost; no money is.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.fee_payments') IS NULL THEN
    RAISE EXCEPTION 'fees 0000 must be applied first';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'fee_payments' AND column_name = 'offline_ref') THEN
    RAISE EXCEPTION 'fee_payments.offline_ref already exists';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "fee_payments" ADD COLUMN "offline_ref" text;
--> statement-breakpoint
ALTER TABLE "fee_payments" ADD COLUMN "offline_captured_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_offline_shape" CHECK ((offline_ref IS NULL OR offline_ref ~ '^[A-Z0-9]{4}-([0-9]{4}|[1-9][0-9]{4,5})$') AND (offline_captured_at IS NULL OR offline_ref IS NOT NULL)) NOT VALID;
--> statement-breakpoint
ALTER TABLE "fee_payments" VALIDATE CONSTRAINT "fee_payments_offline_shape";
--> statement-breakpoint
CREATE UNIQUE INDEX "fee_payments_offline_ref" ON "fee_payments" ("institution_id", "offline_ref") WHERE offline_ref IS NOT NULL AND status = 'live';
--> statement-breakpoint
CREATE FUNCTION fee_payments_offline_fixed() RETURNS trigger AS $$
BEGIN
  IF NEW.offline_ref IS DISTINCT FROM OLD.offline_ref OR NEW.offline_captured_at IS DISTINCT FROM OLD.offline_captured_at THEN
    RAISE EXCEPTION 'the slip a payment came from never changes'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fee_payment_offline_fixed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER fee_payments_offline_fixed BEFORE UPDATE OF offline_ref, offline_captured_at ON "fee_payments"
  FOR EACH ROW EXECUTE FUNCTION fee_payments_offline_fixed();
