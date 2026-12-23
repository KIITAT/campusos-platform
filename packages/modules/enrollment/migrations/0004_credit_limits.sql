-- enrollment 0004: per-term credit limits (P3-01a, decisions 2153, 2154).
-- Pre-flight: academic programmes and the term-kind enum exist; the table does not. A new table: no existing data can violate it.
-- Rollback (owner):
--   DROP TABLE IF EXISTS public.enrollment_credit_limits;
--   DELETE FROM public.plugin_migrations WHERE module_id = 'enrollment' AND filename = '0004_credit_limits.sql';
DO $$
BEGIN
  IF to_regclass('public.academic_programs') IS NULL
     OR to_regtype('public.academic_term_kind') IS NULL
     OR to_regclass('public.enrollment_credit_limits') IS NOT NULL THEN
    RAISE EXCEPTION 'enrollment 0004 pre-flight failed: academic must be installed and enrollment_credit_limits must not exist';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.enrollment_credit_limits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  program_id uuid,
  term_kind public.academic_term_kind NOT NULL,
  min_credits smallint NOT NULL DEFAULT 0,
  max_credits smallint NOT NULL,
  updated_by text REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enrollment_credit_limits_range CHECK (min_credits >= 0 AND max_credits BETWEEN 1 AND 60 AND min_credits <= max_credits),
  CONSTRAINT enrollment_credit_limits_scope UNIQUE NULLS NOT DISTINCT (institution_id, program_id, term_kind),
  CONSTRAINT enrollment_credit_limits_program_fk FOREIGN KEY (institution_id, program_id)
    REFERENCES public.academic_programs (institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE public.enrollment_credit_limits ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY enrollment_credit_limits_tenant_isolation ON public.enrollment_credit_limits AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.enrollment_credit_limits FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.enrollment_credit_limits TO campusos_app;
