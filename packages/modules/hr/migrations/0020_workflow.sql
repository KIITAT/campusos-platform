-- P2-01: paying a held-back payslip needs another person's approval (NEW-44).
-- The document type is declared here; the engine is core 0018.
--
-- Rollback (owner):
--   DELETE FROM workflow_requests WHERE doc_type = 'payslip_release';
--   DELETE FROM workflow_doc_types WHERE doc_type = 'payslip_release';
DO $$ BEGIN
  IF to_regclass('public.workflow_requests') IS NULL THEN
    RAISE EXCEPTION 'core migration 0018 (workflow engine) must be applied first';
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO workflow_doc_types (doc_type, module_id, label, mandatory, self_check) VALUES
  ('payslip_release', 'hr', 'Paying a held-back payslip', true, 'finance_single_officer')
ON CONFLICT (doc_type) DO UPDATE SET module_id = EXCLUDED.module_id, label = EXCLUDED.label,
  mandatory = EXCLUDED.mandatory, self_check = EXCLUDED.self_check;
