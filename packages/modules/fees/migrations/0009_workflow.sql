-- P2-01: waivers and the cancelling of a manual charge can need an approval.
-- Both are opt-in: with no rule configured, nothing changes. The engine is core 0018.
--
-- Rollback (owner):
--   DELETE FROM workflow_requests WHERE doc_type IN ('fee_waiver', 'fee_charge_cancel');
--   DELETE FROM workflow_doc_types WHERE doc_type IN ('fee_waiver', 'fee_charge_cancel');
DO $$ BEGIN
  IF to_regclass('public.workflow_requests') IS NULL THEN
    RAISE EXCEPTION 'core migration 0018 (workflow engine) must be applied first';
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO workflow_doc_types (doc_type, module_id, label, mandatory, self_check) VALUES
  ('fee_waiver', 'fees', 'Fee waiver', false, 'finance_single_officer'),
  ('fee_charge_cancel', 'fees', 'Cancelling a fee charge', false, 'finance_single_officer')
ON CONFLICT (doc_type) DO UPDATE SET module_id = EXCLUDED.module_id, label = EXCLUDED.label,
  mandatory = EXCLUDED.mandatory, self_check = EXCLUDED.self_check;
