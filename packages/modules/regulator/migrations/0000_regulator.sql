-- regulator 0000: settings, statutory facts, programme facts, intakes, posts, progressions, account heads (P3-01c, decisions 2160-2164).
-- Rollback (owner): DROP FUNCTION IF EXISTS dpdp_subject.erase_regulator(text);
--   DROP TABLE IF EXISTS public.regulator_account_heads, public.regulator_progressions, public.regulator_posts,
--     public.regulator_intakes, public.regulator_program_facts, public.regulator_staff_facts, public.regulator_student_facts, public.regulator_settings;
--   DELETE FROM public.plugin_migrations WHERE module_id = 'regulator' AND filename = '0000_regulator.sql';
DO $$
BEGIN
  IF to_regclass('public.academic_programs') IS NULL OR to_regnamespace('dpdp_subject') IS NULL
     OR to_regclass('public.regulator_settings') IS NOT NULL THEN
    RAISE EXCEPTION 'regulator 0000 pre-flight failed: install academic first; regulator tables must be absent';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.regulator_settings (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  aishe_code text CHECK (aishe_code ~ '^[UCS]-[0-9]{1,6}$'),
  udise_code text CHECK (udise_code ~ '^[0-9]{11}$'),
  nirf_id text CHECK (length(nirf_id) BETWEEN 3 AND 40),
  nad_org_code text CHECK (length(nad_org_code) BETWEEN 1 AND 40),
  org_name text CHECK (length(trim(org_name)) BETWEEN 1 AND 200),
  state_code text CHECK (state_code ~ '^[A-Z]{2}$'),
  updated_by text REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE public.regulator_student_facts (
  student_id text PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  gender text CHECK (gender IN ('M','F','T')),
  name_as_aadhaar text CHECK (length(trim(name_as_aadhaar)) BETWEEN 1 AND 100),
  religion text CHECK (religion IN ('hindu','muslim','christian','sikh','buddhist','jain','parsi','other','not_stated')),
  pwbd boolean NOT NULL DEFAULT false,
  disability_code smallint CHECK (disability_code BETWEEN 1 AND 21),
  disability_certificate boolean,
  disability_percent smallint CHECK (disability_percent BETWEEN 0 AND 100),
  nationality text NOT NULL DEFAULT 'IN' CHECK (nationality ~ '^[A-Z]{2}$'),
  domicile_state text CHECK (domicile_state ~ '^[A-Z]{2}$'),
  mother_tongue text CHECK (length(trim(mother_tongue)) BETWEEN 1 AND 40),
  pen text CHECK (pen ~ '^[0-9]{6,20}$'),
  rte_admitted boolean NOT NULL DEFAULT false,
  bpl boolean NOT NULL DEFAULT false,
  updated_by text REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT regulator_student_facts_disability CHECK (pwbd OR (disability_code IS NULL AND disability_certificate IS NULL AND disability_percent IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX regulator_student_facts_pen ON public.regulator_student_facts (institution_id, pen) WHERE pen IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.regulator_staff_facts (
  staff_id uuid PRIMARY KEY,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  user_id text REFERENCES public.users(id) ON DELETE SET NULL,
  gender text CHECK (gender IN ('M','F','T')),
  social_category text CHECK (social_category IN ('general','ews','obc','sc','st')),
  religion text CHECK (religion IN ('hindu','muslim','christian','sikh','buddhist','jain','parsi','other','not_stated')),
  pwbd boolean NOT NULL DEFAULT false,
  highest_qualification text CHECK (highest_qualification IN ('below_secondary','secondary','higher_secondary','graduate','post_graduate','mphil','phd','post_doctoral')),
  is_teaching boolean NOT NULL DEFAULT false,
  appointment text CHECK (appointment IN ('regular','contract','guest','part_time')),
  updated_by text REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE public.regulator_program_facts (
  program_id uuid PRIMARY KEY,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, program_id) REFERENCES public.academic_programs (institution_id, id) ON DELETE CASCADE,
  aishe_level text CHECK (aishe_level IN ('phd','mphil','pg','pg_diploma','ug','diploma','certificate','integrated')),
  discipline smallint CHECK (discipline BETWEEN 1 AND 23),
  nirf_type text CHECK (nirf_type IN ('UG3','UG4','PG1','PG2','PG3','PGINT')),
  udise_grade text CHECK (udise_grade IN ('PP3','PP2','PP1','1','2','3','4','5','6','7','8','9','10','11','12')),
  udise_stream smallint CHECK (udise_stream BETWEEN 1 AND 5),
  mode text NOT NULL DEFAULT 'regular' CHECK (mode IN ('regular','distance','online'))
);
--> statement-breakpoint
CREATE TABLE public.regulator_intakes (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  program_id uuid NOT NULL,
  academic_year smallint NOT NULL CHECK (academic_year BETWEEN 2000 AND 2100),
  sanctioned integer NOT NULL CHECK (sanctioned BETWEEN 0 AND 100000),
  PRIMARY KEY (program_id, academic_year),
  FOREIGN KEY (institution_id, program_id) REFERENCES public.academic_programs (institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.regulator_posts (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  academic_year smallint NOT NULL CHECK (academic_year BETWEEN 2000 AND 2100),
  sanctioned_teaching integer NOT NULL CHECK (sanctioned_teaching BETWEEN 0 AND 100000),
  PRIMARY KEY (institution_id, academic_year)
);
--> statement-breakpoint
CREATE TABLE public.regulator_progressions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  academic_year smallint NOT NULL CHECK (academic_year BETWEEN 2000 AND 2100),
  kind text NOT NULL CHECK (kind IN ('higher_studies','qualifying_exam')),
  detail text NOT NULL CHECK (length(trim(detail)) BETWEEN 1 AND 200),
  recorded_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX regulator_progressions_year ON public.regulator_progressions (institution_id, academic_year, kind);
--> statement-breakpoint
CREATE TABLE public.regulator_account_heads (
  account_id uuid PRIMARY KEY,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  head text NOT NULL CHECK (head IN ('capex_library','capex_lab_equipment','capex_workshops','capex_studios','capex_other',
                                     'opex_salaries','opex_maintenance','opex_seminars'))
);
--> statement-breakpoint
ALTER TABLE public.regulator_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_student_facts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_staff_facts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_program_facts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_intakes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_posts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_progressions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.regulator_account_heads ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY regulator_settings_tenant_isolation ON public.regulator_settings AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_student_facts_tenant_isolation ON public.regulator_student_facts AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_staff_facts_tenant_isolation ON public.regulator_staff_facts AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_program_facts_tenant_isolation ON public.regulator_program_facts AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_intakes_tenant_isolation ON public.regulator_intakes AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_posts_tenant_isolation ON public.regulator_posts AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_progressions_tenant_isolation ON public.regulator_progressions AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY regulator_account_heads_tenant_isolation ON public.regulator_account_heads AS PERMISSIVE FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.regulator_settings, public.regulator_student_facts, public.regulator_staff_facts, public.regulator_program_facts, public.regulator_intakes, public.regulator_posts, public.regulator_progressions, public.regulator_account_heads FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.regulator_settings, public.regulator_student_facts, public.regulator_staff_facts, public.regulator_program_facts, public.regulator_intakes, public.regulator_posts, public.regulator_progressions, public.regulator_account_heads TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_regulator(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE a integer; b integer; c integer;
BEGIN
  DELETE FROM public.regulator_student_facts WHERE student_id = who;
  GET DIAGNOSTICS a = ROW_COUNT;
  DELETE FROM public.regulator_staff_facts WHERE user_id = who;
  GET DIAGNOSTICS b = ROW_COUNT;
  UPDATE public.regulator_progressions SET detail = '[erased]' WHERE student_id = who AND detail <> '[erased]';
  GET DIAGNOSTICS c = ROW_COUNT;
  RETURN jsonb_build_object('regulator_student_facts', a, 'regulator_staff_facts', b, 'regulator_progressions', c);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_regulator(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_regulator(text) TO campusos_app;
