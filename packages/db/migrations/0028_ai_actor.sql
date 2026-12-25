-- P2-31a: a database login for the assistant's worker, with nothing by default (D2520 to D2524).
-- The role may be absent: then this creates the list and the function, and grants nothing.
-- Rollback, as the owner, after removing every caller and after rolling back the later migrations that use it
-- (the indented lines are the statements; scripts/migration-upgrade.test.mjs runs them):
--   DO $r$ DECLARE p record; BEGIN
--     FOR p IN SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'campusos_ai_read' LOOP
--       EXECUTE format('DROP POLICY campusos_ai_read ON public.%I', p.tablename);
--     END LOOP;
--     IF to_regrole('campusos_ai') IS NOT NULL THEN
--       REVOKE ALL ON ALL TABLES IN SCHEMA public FROM campusos_ai;
--       REVOKE USAGE ON SCHEMA public FROM campusos_ai;
--     END IF;
--   END $r$;
--   DROP FUNCTION public.campusos_ai_apply();
--   DROP TABLE public.ai_read_allowlist;
--   DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798021401430; -- the journal's "when" of this file
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('public.workflow_requests') IS NULL THEN
    RAISE EXCEPTION 'ai_actor pre-flight failed: apply core 0023 first';
  END IF;
  IF to_regclass('public.ai_read_allowlist') IS NOT NULL OR to_regproc('public.campusos_ai_apply') IS NOT NULL THEN
    RAISE EXCEPTION 'ai_actor pre-flight failed: this migration was applied by hand, or in part';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.ai_read_allowlist (
  table_name text PRIMARY KEY CONSTRAINT ai_read_table CHECK (table_name ~ '^[a-z][a-z0-9_]{0,62}$'),
  module_id text NOT NULL CONSTRAINT ai_read_module CHECK (module_id ~ '^[a-z][a-z0-9-]{1,40}$'),
  columns text[] NOT NULL CONSTRAINT ai_read_columns CHECK (cardinality(columns) > 0 AND 'institution_id' = ANY (columns))
);
--> statement-breakpoint
-- No policy on purpose: the web's migrate grants every table to campusos_app again, and this keeps it out.
ALTER TABLE public.ai_read_allowlist ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.ai_read_allowlist FROM PUBLIC, campusos_app;
--> statement-breakpoint
CREATE FUNCTION public.campusos_ai_apply() RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tenant constant text := 'institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid';
  r record;
  rel oid;
  granted integer := 0;
BEGIN
  IF to_regrole('campusos_ai') IS NULL THEN RETURN -1; END IF;
  -- Taking a table right away takes its column rights with it.
  EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM campusos_ai';
  EXECUTE 'GRANT USAGE ON SCHEMA public TO campusos_ai';
  FOR r IN SELECT a.table_name, a.columns FROM public.ai_read_allowlist a ORDER BY a.table_name LOOP
    rel := to_regclass(format('public.%I', r.table_name));
    IF rel IS NULL THEN CONTINUE; END IF;
    IF NOT (SELECT c.relkind IN ('r', 'p') AND c.relrowsecurity FROM pg_class c WHERE c.oid = rel)
       OR EXISTS (SELECT 1 FROM unnest(r.columns) AS want(name)
                   WHERE NOT EXISTS (SELECT 1 FROM pg_attribute t
                                      WHERE t.attrelid = rel AND t.attname = want.name AND t.attnum > 0 AND NOT t.attisdropped)) THEN
      RAISE WARNING 'campusos_ai: % is on the read list but does not fit it; nothing was granted', r.table_name;
      CONTINUE;
    END IF;
    EXECUTE format('GRANT SELECT (%s) ON public.%I TO campusos_ai',
                   (SELECT string_agg(quote_ident(x.name), ', ') FROM unnest(r.columns) AS x(name)), r.table_name);
    IF NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = rel AND p.polname = 'campusos_ai_read') THEN
      EXECUTE format('CREATE POLICY campusos_ai_read ON public.%I FOR SELECT TO campusos_ai USING (%s)', r.table_name, tenant);
    END IF;
    granted := granted + 1;
  END LOOP;
  rel := to_regclass('public.ai_proposals');
  IF rel IS NOT NULL THEN
    EXECUTE 'GRANT INSERT (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version)
             ON public.ai_proposals TO campusos_ai';
    IF NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = rel AND p.polname = 'campusos_ai_propose') THEN
      EXECUTE format('CREATE POLICY campusos_ai_propose ON public.ai_proposals FOR INSERT TO campusos_ai WITH CHECK (%s
        AND EXISTS (SELECT 1 FROM public.ai_runs r
                      JOIN public.ai_settings s ON s.institution_id = r.institution_id AND s.agent = r.agent
                     WHERE r.id = ai_proposals.run_id AND r.institution_id = ai_proposals.institution_id
                       AND r.status = ''running'' AND s.enabled AND ai_proposals.kind = ''ai_'' || r.agent))', tenant);
    END IF;
  END IF;
  RETURN granted;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campusos_ai_apply() FROM PUBLIC;
--> statement-breakpoint
SELECT public.campusos_ai_apply();
