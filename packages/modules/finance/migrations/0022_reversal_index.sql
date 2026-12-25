-- NEW-2035: "is this entry reversed?" (openPartner in api/bank.ts) is asked once for every posting on a bank's
-- account. Without an index on reversal_of, and without planner statistics, each question walks the whole ledger.
-- Rollback, as the owner (the indented lines are the statements):
--   DROP INDEX IF EXISTS public.finance_entries_reversal;
--   DO $r$ BEGIN IF to_regclass('public.plugin_migrations') IS NOT NULL THEN
--     DELETE FROM public.plugin_migrations WHERE module_id = 'finance' AND filename = '0022_reversal_index.sql';
--   END IF; END $r$;
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.finance_journal_entries') IS NULL OR to_regclass('public.finance_entries_reversal') IS NOT NULL THEN
    RAISE EXCEPTION 'finance reversal_index pre-flight failed: the ledger is missing, or the index is already there';
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX finance_entries_reversal ON public.finance_journal_entries (reversal_of) WHERE reversal_of IS NOT NULL;
