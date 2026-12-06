-- P2-22de review (NEW-362): another module that credits a charge on its own account (a mess rebate) names the
-- source of the credit, so posting it twice credits once.
--
-- Pre-flight: fees 0014 (fee_charge_credit_notes). The column is nullable and every existing note has none; the unique
-- index is partial, so existing rows cannot violate it.
--
-- Rollback: roll back hostel 0008 and the hostel code that posts mess rebates (0.24.0 and later) first; they read and write
-- source_ref, so posting a rebate breaks once the column is gone.
--   DROP INDEX fee_charge_credit_notes_source_ref;
--   ALTER TABLE fee_charge_credit_notes DROP COLUMN source_ref;
-- Credit notes themselves are append-only and stay.
DO $$
BEGIN
  IF to_regclass('public.fee_charge_credit_notes') IS NULL THEN
    RAISE EXCEPTION 'fees migration 0014 must be applied first';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE fee_charge_credit_notes ADD COLUMN source_ref text;
--> statement-breakpoint
CREATE UNIQUE INDEX fee_charge_credit_notes_source_ref ON fee_charge_credit_notes (institution_id, source_ref) WHERE source_ref IS NOT NULL;
