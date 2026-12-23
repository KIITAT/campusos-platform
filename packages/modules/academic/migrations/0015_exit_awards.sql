-- academic 0015: exit awards (P3-01b, decisions 2155-2158). Renumber if P1-15d merges first (NEW-1191).
-- Pre-flight: no programme already uses the new columns; the tenant-id unique index exists.
-- Rollback (owner; only before any exit programme exists, otherwise set the columns null first):
--   ALTER TABLE public.academic_programs DROP CONSTRAINT IF EXISTS academic_programs_exit_shape,
--     DROP CONSTRAINT IF EXISTS academic_programs_exit_fk, DROP COLUMN IF EXISTS exit_after_terms, DROP COLUMN IF EXISTS exit_of_program_id;
--   DELETE FROM public.plugin_migrations WHERE module_id = 'academic' AND filename = '0015_exit_awards.sql';
DO $$
BEGIN
  IF to_regclass('public.academic_programs_tenant_id') IS NULL THEN
    RAISE EXCEPTION 'academic 0015 pre-flight failed: academic_programs_tenant_id is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'academic_programs'
             AND column_name IN ('exit_of_program_id', 'exit_after_terms')) THEN
    RAISE EXCEPTION 'academic 0015 pre-flight failed: exit columns already exist';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.academic_programs ADD COLUMN exit_of_program_id uuid, ADD COLUMN exit_after_terms smallint;
--> statement-breakpoint
ALTER TABLE public.academic_programs ADD CONSTRAINT academic_programs_exit_fk
  FOREIGN KEY (institution_id, exit_of_program_id) REFERENCES public.academic_programs (institution_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE public.academic_programs ADD CONSTRAINT academic_programs_exit_shape CHECK (
  (exit_of_program_id IS NULL) = (exit_after_terms IS NULL)
  AND (exit_of_program_id IS NULL OR (
    exit_of_program_id <> id
    AND level IN ('certificate', 'diploma', 'undergraduate', 'postgraduate')
    AND exit_after_terms BETWEEN 1 AND 23)));
