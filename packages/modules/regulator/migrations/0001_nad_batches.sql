-- regulator 0001: NAD batches, their rows and per-record state (P3-01d, decisions 2166-2171).
-- Rollback (owner; statutory submissions: dump the three tables first):
--   DROP TABLE IF EXISTS public.regulator_nad_records, public.regulator_nad_batch_rows, public.regulator_nad_batches;
--   DROP FUNCTION IF EXISTS public.regulator_nad_batches_guard(), public.regulator_nad_rows_keep();
--   DELETE FROM public.plugin_migrations WHERE module_id = 'regulator' AND filename = '0001_nad_batches.sql';
DO $$
BEGIN
  IF to_regclass('public.regulator_settings') IS NULL OR to_regclass('public.regulator_nad_batches') IS NOT NULL THEN
    RAISE EXCEPTION 'regulator 0001 pre-flight failed';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.regulator_nad_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('marksheet','certificate')),
  term_id uuid REFERENCES public.academic_terms(id) ON DELETE RESTRICT,
  trial boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'built' CHECK (status IN ('built','uploaded','closed','discarded')),
  file_name text NOT NULL,
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_bytes bytea NOT NULL,
  row_count integer NOT NULL CHECK (row_count >= 0),
  blocked jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(blocked) = 'array'),
  built_by text REFERENCES public.users(id) ON DELETE SET NULL,
  built_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by text REFERENCES public.users(id) ON DELETE SET NULL,
  uploaded_at timestamptz,
  closed_at timestamptz,
  CONSTRAINT regulator_nad_batches_kind_term CHECK ((kind = 'marksheet') = (term_id IS NOT NULL)),
  CONSTRAINT regulator_nad_batches_trial CHECK (NOT trial OR status IN ('built','discarded')),
  CONSTRAINT regulator_nad_batches_uploaded CHECK ((status IN ('uploaded','closed')) = (uploaded_at IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX regulator_nad_batches_one_open ON public.regulator_nad_batches (institution_id, kind)
  WHERE status IN ('built','uploaded') AND NOT trial;
--> statement-breakpoint
CREATE TABLE public.regulator_nad_batch_rows (
  batch_id uuid NOT NULL REFERENCES public.regulator_nad_batches(id) ON DELETE CASCADE,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  subject_key text NOT NULL,
  student_id text NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  op text NOT NULL CHECK (op IN ('O','M','C')),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  match_key text NOT NULL,
  status text CHECK (status IN ('accepted','rejected')),
  remarks text CHECK (length(remarks) <= 500),
  PRIMARY KEY (batch_id, subject_key)
);
--> statement-breakpoint
CREATE UNIQUE INDEX regulator_nad_batch_rows_match ON public.regulator_nad_batch_rows (batch_id, match_key);
--> statement-breakpoint
CREATE TABLE public.regulator_nad_records (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('marksheet','certificate')),
  subject_key text NOT NULL,
  student_id text NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  content_sha256 text NOT NULL,
  last_op text NOT NULL CHECK (last_op IN ('O','M','C')),
  last_batch_id uuid NOT NULL REFERENCES public.regulator_nad_batches(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('sent','accepted','rejected')),
  remarks text CHECK (length(remarks) <= 500),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (institution_id, kind, subject_key)
);
--> statement-breakpoint
ALTER TABLE public.regulator_nad_batches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_nad_batch_rows ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_nad_records ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY regulator_nad_batches_tenant_isolation ON public.regulator_nad_batches AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_nad_batch_rows_tenant_isolation ON public.regulator_nad_batch_rows AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_nad_records_tenant_isolation ON public.regulator_nad_records AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.regulator_nad_batches, public.regulator_nad_batch_rows, public.regulator_nad_records FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.regulator_nad_batches, public.regulator_nad_batch_rows, public.regulator_nad_records TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION public.regulator_nad_batches_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a NAD batch is a statutory record and cannot be deleted' USING ERRCODE = 'check_violation', CONSTRAINT = 'regulator_nad_batches_kept';
  END IF;
  IF NEW.file_name IS DISTINCT FROM OLD.file_name OR NEW.file_bytes IS DISTINCT FROM OLD.file_bytes
     OR NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256 OR NEW.row_count IS DISTINCT FROM OLD.row_count
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.term_id IS DISTINCT FROM OLD.term_id OR NEW.trial IS DISTINCT FROM OLD.trial
     OR NEW.blocked IS DISTINCT FROM OLD.blocked OR NEW.built_by IS DISTINCT FROM OLD.built_by OR NEW.built_at IS DISTINCT FROM OLD.built_at
     OR NEW.institution_id IS DISTINCT FROM OLD.institution_id THEN
    RAISE EXCEPTION 'a built NAD file cannot change' USING ERRCODE = 'check_violation', CONSTRAINT = 'regulator_nad_batches_kept';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'built' AND NEW.status IN ('uploaded', 'discarded'))
    OR (OLD.status = 'uploaded' AND NEW.status = 'closed')) THEN
    RAISE EXCEPTION 'NAD batch status cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation', CONSTRAINT = 'regulator_nad_batches_status';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER regulator_nad_batches_guard BEFORE UPDATE OR DELETE ON public.regulator_nad_batches
  FOR EACH ROW EXECUTE FUNCTION public.regulator_nad_batches_guard();
--> statement-breakpoint
CREATE FUNCTION public.regulator_nad_rows_keep() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'NAD submission rows are statutory records and cannot be deleted' USING ERRCODE = 'check_violation', CONSTRAINT = 'regulator_nad_rows_kept';
END $$;
--> statement-breakpoint
CREATE TRIGGER regulator_nad_batch_rows_keep BEFORE DELETE ON public.regulator_nad_batch_rows
  FOR EACH ROW EXECUTE FUNCTION public.regulator_nad_rows_keep();
--> statement-breakpoint
CREATE TRIGGER regulator_nad_records_keep BEFORE DELETE ON public.regulator_nad_records
  FOR EACH ROW EXECUTE FUNCTION public.regulator_nad_rows_keep();
