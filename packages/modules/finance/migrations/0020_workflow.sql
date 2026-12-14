-- P2-01: finance's approvals move onto the workflow engine (core 0023).
-- finance_approval_rules and finance_approvals are left as they are: they hold
-- the rules and decisions from before this migration, and finance reads a
-- legacy approval from finance_approvals (decision 543).
--
-- Rollback (owner):
--   DELETE FROM workflow_rules WHERE doc_type IN ('purchase_order','purchase_invoice','payment_pay','journal','material_request','fiscal_year_reopen');
--   DELETE FROM workflow_requests WHERE doc_type IN ('purchase_order','purchase_invoice','payment_pay','journal','material_request','fiscal_year_reopen');
--   DELETE FROM workflow_doc_types WHERE module_id = 'finance';
--   DROP VIEW workflow_approver_sets.finance_approver;
-- then restore the pre-upgrade finance archive, which reads the old tables.
-- Export the workflow rules and decisions before rollback. Rules configured after the
-- upgrade must be restored manually, and drafts approved since then need reapproval.
DO $$ BEGIN
  IF to_regclass('public.workflow_requests') IS NULL THEN
    RAISE EXCEPTION 'core migration 0023 (workflow engine) must be applied first';
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO workflow_doc_types (doc_type, module_id, label, mandatory, self_check) VALUES
  ('purchase_order', 'finance', 'Purchase order', false, 'finance_single_officer'),
  ('purchase_invoice', 'finance', 'Supplier bill', false, 'finance_single_officer'),
  ('payment_pay', 'finance', 'Supplier payment', false, 'finance_single_officer'),
  ('journal', 'finance', 'Journal voucher', false, 'finance_single_officer'),
  ('material_request', 'finance', 'Material request', false, 'finance_single_officer'),
  ('fiscal_year_reopen', 'finance', 'Reopening a closed fiscal year', true, 'finance_single_officer')
ON CONFLICT (doc_type) DO UPDATE SET module_id = EXCLUDED.module_id, label = EXCLUDED.label,
  mandatory = EXCLUDED.mandatory, self_check = EXCLUDED.self_check;
--> statement-breakpoint
CREATE OR REPLACE VIEW workflow_approver_sets.finance_approver WITH (security_invoker = true) AS
  SELECT u.id AS user_id FROM finance_staff f
    JOIN users u ON u.id = f.user_id AND u.institution_id = f.institution_id
   WHERE f.capability = 'approver' AND u.erased_at IS NULL
     AND u.role IN ('super_admin', 'institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff')
  UNION
  SELECT id AS user_id FROM users WHERE role IN ('institution_admin', 'super_admin', 'accounts_staff') AND erased_at IS NULL;
--> statement-breakpoint
COMMENT ON VIEW workflow_approver_sets.finance_approver IS 'Finance approvers';
--> statement-breakpoint
GRANT SELECT ON workflow_approver_sets.finance_approver TO campusos_app;
--> statement-breakpoint
INSERT INTO workflow_rules (id, institution_id, doc_type, min_amount_paise)
  SELECT id, institution_id, doc_type, min_amount_paise FROM finance_approval_rules
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO workflow_rule_steps (rule_id, institution_id, seq, approver_kind, approver)
  SELECT f.id, f.institution_id, 1,
         CASE f.approver WHEN 'approver' THEN 'set' ELSE 'role' END,
         CASE f.approver WHEN 'approver' THEN 'finance_approver' ELSE f.approver END
    FROM finance_approval_rules f
   WHERE EXISTS (SELECT 1 FROM workflow_rules w WHERE w.id = f.id)
ON CONFLICT (rule_id, seq) DO NOTHING;
