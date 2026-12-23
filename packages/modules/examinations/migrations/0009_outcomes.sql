-- examinations 0009: course and programme outcomes, CO-PO and exam-CO maps, OBE thresholds (P3-02b, decisions 2176-2179).
-- Pre-flight: exams, academic courses and programmes exist; none of the new tables do.
-- Rollback (owner):
--   DROP TABLE IF EXISTS public.exam_co_exams, public.exam_co_po, public.exam_programme_outcomes, public.exam_course_outcomes, public.exam_obe_settings;
--   DELETE FROM public.plugin_migrations WHERE module_id = 'examinations' AND filename = '0009_outcomes.sql';
DO $$
BEGIN
  IF to_regclass('public.exams') IS NULL OR to_regclass('public.academic_courses') IS NULL OR to_regclass('public.academic_programs') IS NULL
     OR to_regclass('public.exam_course_outcomes') IS NOT NULL OR to_regclass('public.exam_programme_outcomes') IS NOT NULL
     OR to_regclass('public.exam_co_po') IS NOT NULL OR to_regclass('public.exam_co_exams') IS NOT NULL
     OR to_regclass('public.exam_obe_settings') IS NOT NULL THEN
    RAISE EXCEPTION 'examinations 0009 pre-flight failed';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.exam_course_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  course_id uuid NOT NULL REFERENCES public.academic_courses(id) ON DELETE RESTRICT,
  code text NOT NULL CHECK (code ~ '^CO[1-9][0-9]?$'),
  statement text NOT NULL CHECK (length(trim(statement)) BETWEEN 5 AND 500),
  created_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_id, code)
);
--> statement-breakpoint
CREATE TABLE public.exam_programme_outcomes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  program_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^(PO|PSO)[1-9][0-9]?$'),
  statement text NOT NULL CHECK (length(trim(statement)) BETWEEN 5 AND 500),
  created_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (program_id, code),
  FOREIGN KEY (institution_id, program_id) REFERENCES public.academic_programs (institution_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE public.exam_co_po (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  co_id uuid NOT NULL REFERENCES public.exam_course_outcomes(id) ON DELETE CASCADE,
  po_id uuid NOT NULL REFERENCES public.exam_programme_outcomes(id) ON DELETE CASCADE,
  strength smallint NOT NULL CHECK (strength BETWEEN 1 AND 3),
  PRIMARY KEY (co_id, po_id)
);
--> statement-breakpoint
CREATE TABLE public.exam_co_exams (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  exam_id uuid NOT NULL REFERENCES public.exams(id) ON DELETE CASCADE,
  co_id uuid NOT NULL REFERENCES public.exam_course_outcomes(id) ON DELETE RESTRICT,
  PRIMARY KEY (exam_id, co_id)
);
--> statement-breakpoint
CREATE INDEX exam_co_exams_co ON public.exam_co_exams (co_id);
--> statement-breakpoint
CREATE TABLE public.exam_obe_settings (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  target_percent numeric(5,2) NOT NULL DEFAULT 60,
  level1 numeric(5,2) NOT NULL DEFAULT 50,
  level2 numeric(5,2) NOT NULL DEFAULT 60,
  level3 numeric(5,2) NOT NULL DEFAULT 70,
  CONSTRAINT exam_obe_settings_range CHECK (target_percent > 0 AND target_percent <= 100 AND level1 > 0 AND level1 < level2 AND level2 < level3 AND level3 <= 100)
);
--> statement-breakpoint
ALTER TABLE public.exam_course_outcomes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.exam_programme_outcomes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.exam_co_po ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.exam_co_exams ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.exam_obe_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY exam_course_outcomes_tenant_isolation ON public.exam_course_outcomes AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY exam_programme_outcomes_tenant_isolation ON public.exam_programme_outcomes AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY exam_co_po_tenant_isolation ON public.exam_co_po AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY exam_co_exams_tenant_isolation ON public.exam_co_exams AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY exam_obe_settings_tenant_isolation ON public.exam_obe_settings AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.exam_course_outcomes, public.exam_programme_outcomes, public.exam_co_po, public.exam_co_exams, public.exam_obe_settings FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.exam_course_outcomes, public.exam_programme_outcomes, public.exam_co_po,
  public.exam_co_exams, public.exam_obe_settings TO campusos_app;
