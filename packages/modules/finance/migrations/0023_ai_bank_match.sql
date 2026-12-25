-- P2-31c: what the bank matching agent may read, and its document type (D2541, D2542).
-- Rollback, as the owner, with no request of this document type left (the indented lines are the statements):
--   DROP POLICY IF EXISTS campusos_ai_read ON public.finance_bank_accounts;
--   DROP POLICY IF EXISTS campusos_ai_read ON public.finance_bank_statement_lines;
--   DROP POLICY IF EXISTS campusos_ai_read ON public.finance_journal_entries;
--   DROP POLICY IF EXISTS campusos_ai_read ON public.finance_journal_lines;
--   DELETE FROM public.ai_read_allowlist WHERE module_id = 'finance';
--   SELECT public.campusos_ai_apply();
--   DELETE FROM public.workflow_doc_types WHERE doc_type = 'ai_bank_match';
--   DO $r$ BEGIN IF to_regclass('public.plugin_migrations') IS NOT NULL THEN
--     DELETE FROM public.plugin_migrations WHERE module_id = 'finance' AND filename = '0023_ai_bank_match.sql';
--   END IF; END $r$;
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.ai_proposals') IS NULL THEN
    RAISE EXCEPTION 'finance ai_bank_match pre-flight failed: this module needs the core ai_proposals migration';
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO public.workflow_doc_types (doc_type, module_id, label, mandatory, self_check, decide_in_module) VALUES
  ('ai_bank_match', 'finance', 'Bank matches proposed by the assistant', true, NULL, true);
--> statement-breakpoint
INSERT INTO public.ai_read_allowlist (table_name, module_id, columns) VALUES
  ('finance_bank_accounts', 'finance', ARRAY['institution_id', 'id', 'account_id', 'archived_at']),
  ('finance_bank_statement_lines', 'finance', ARRAY['institution_id', 'id', 'bank_account_id', 'txn_date', 'withdrawal_paise', 'deposit_paise', 'status', 'matched_line_id']),
  ('finance_journal_entries', 'finance', ARRAY['institution_id', 'id', 'posting_date', 'reversal_of']),
  ('finance_journal_lines', 'finance', ARRAY['institution_id', 'id', 'entry_id', 'account_id', 'debit_paise', 'credit_paise']);
--> statement-breakpoint
SELECT public.campusos_ai_apply();
