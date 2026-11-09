-- P2-01: the approvals module has no tables of its own; the engine is core 0018.
-- Pre-flight only.
-- Rollback: nothing to undo.
DO $$ BEGIN
  IF to_regclass('public.workflow_requests') IS NULL THEN
    RAISE EXCEPTION 'core migration 0018 (workflow engine) must be applied first';
  END IF;
END $$;
