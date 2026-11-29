-- P2-22b: scope switch and disciplinary records.
-- Pre-flight: hostel 0004 objects (hostel_policy) and core 0012 and 0016 (the replaced erase and purge functions).
-- Rollback:
--   DROP TABLE hostel_discipline;
--   ALTER TABLE hostel_policy DROP COLUMN scoped_access;
--   (restore dpdp_subject.erase_hostel and dpdp_retention.purge_hostel to the bodies in hostel migration 0004)
DO $$
BEGIN
  IF to_regclass('public.hostel_policy') IS NULL THEN
    RAISE EXCEPTION 'hostel migration 0004 (hostel_policy) must be applied first';
  END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regprocedure('public.campusos_erasure_allows(text, jsonb, jsonb, text[])') IS NULL THEN
    RAISE EXCEPTION 'core migration 0012 (dpdp_subject) must be applied first';
  END IF;
  IF to_regnamespace('dpdp_retention') IS NULL THEN
    RAISE EXCEPTION 'core migration 0016 (retention) must be applied first';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE hostel_policy ADD COLUMN scoped_access boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE hostel_discipline (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points smallint NOT NULL,
  action text NOT NULL,
  reason text NOT NULL,
  recorded_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_by text REFERENCES users(id) ON DELETE SET NULL,
  withdraw_reason text,
  CONSTRAINT hostel_discipline_points CHECK (points BETWEEN 1 AND 20),
  CONSTRAINT hostel_discipline_action CHECK (action IN ('warning', 'written_warning', 'fine', 'suspension', 'other')),
  CONSTRAINT hostel_discipline_reason CHECK (length(trim(reason)) BETWEEN 5 AND 500),
  CONSTRAINT hostel_discipline_withdraw CHECK ((withdrawn_at IS NULL) = (withdraw_reason IS NULL) AND (withdraw_reason IS NULL OR length(trim(withdraw_reason)) BETWEEN 5 AND 300))
);
--> statement-breakpoint
CREATE INDEX hostel_discipline_student ON hostel_discipline (student_id, created_at DESC);
--> statement-breakpoint
ALTER TABLE hostel_discipline ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hostel_discipline_tenant_isolation" ON "hostel_discipline" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dpdp_subject.erase_hostel(who text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  n_hostel_leaves integer := 0;
  n_hostel_check_ins integer := 0;
  n_hostel_visitors integer := 0;
  n_hostel_presence_log integer := 0;
  n_hostel_curfew_cases integer := 0;
  n_hostel_late_passes integer := 0;
  n_hostel_discipline integer := 0;
  n_step integer;
BEGIN
  UPDATE hostel_leaves SET reason = '[erased]' WHERE student_id = who AND reason <> '[erased]';
  GET DIAGNOSTICS n_step = ROW_COUNT;
  n_hostel_leaves := n_hostel_leaves + n_step;
  UPDATE hostel_check_ins SET note = NULL WHERE student_id = who AND note IS NOT NULL;
  GET DIAGNOSTICS n_step = ROW_COUNT;
  n_hostel_check_ins := n_hostel_check_ins + n_step;
  UPDATE hostel_visitors SET name = '[erased]', phone = NULL, relation = NULL, purpose = NULL
   WHERE student_id = who AND (name <> '[erased]' OR phone IS NOT NULL OR relation IS NOT NULL OR purpose IS NOT NULL);
  GET DIAGNOSTICS n_step = ROW_COUNT;
  n_hostel_visitors := n_hostel_visitors + n_step;
  DELETE FROM hostel_presence_log WHERE student_id = who;
  GET DIAGNOSTICS n_hostel_presence_log = ROW_COUNT;
  DELETE FROM hostel_curfew_cases WHERE student_id = who;
  GET DIAGNOSTICS n_hostel_curfew_cases = ROW_COUNT;
  UPDATE hostel_late_passes SET reason = '[erased]' WHERE student_id = who AND reason <> '[erased]';
  GET DIAGNOSTICS n_hostel_late_passes = ROW_COUNT;
  UPDATE hostel_discipline SET reason = '[erased]', withdraw_reason = CASE WHEN withdraw_reason IS NULL THEN NULL ELSE '[erased]' END
   WHERE student_id = who AND (reason <> '[erased]' OR (withdraw_reason IS NOT NULL AND withdraw_reason <> '[erased]'));
  GET DIAGNOSTICS n_hostel_discipline = ROW_COUNT;
  RETURN jsonb_build_object(
    'hostel_leaves', n_hostel_leaves, 'hostel_check_ins', n_hostel_check_ins, 'hostel_visitors', n_hostel_visitors,
    'hostel_presence_log', n_hostel_presence_log, 'hostel_curfew_cases', n_hostel_curfew_cases, 'hostel_late_passes', n_hostel_late_passes,
    'hostel_discipline', n_hostel_discipline);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_hostel(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_hostel(text) TO campusos_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dpdp_retention.purge_hostel(inst uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  keep interval := make_interval(days => coalesce((SELECT presence_retention_days FROM hostel_policy WHERE institution_id = inst), 90));
  n_log integer;
  n_cases integer;
  n_passes integer;
  n_discipline integer;
BEGIN
  DELETE FROM hostel_presence_log WHERE institution_id = inst AND at < now() - keep;
  GET DIAGNOSTICS n_log = ROW_COUNT;
  -- Whatever its state: a case nobody resolved keeps a minor's name and times for no reason once its night is long over.
  DELETE FROM hostel_curfew_cases WHERE institution_id = inst AND ((resolved_at IS NOT NULL AND resolved_at < now() - keep) OR night < (current_date - keep)::date);
  GET DIAGNOSTICS n_cases = ROW_COUNT;
  DELETE FROM hostel_late_passes WHERE institution_id = inst AND ((status <> 'requested' AND created_at < now() - keep) OR night < (current_date - keep)::date);
  GET DIAGNOSTICS n_passes = ROW_COUNT;
  -- Disciplinary records are kept longer than presence data, three years, then they go (D1361).
  DELETE FROM hostel_discipline WHERE institution_id = inst AND created_at < now() - interval '3 years';
  GET DIAGNOSTICS n_discipline = ROW_COUNT;
  RETURN jsonb_build_object('hostel_presence_log', n_log, 'hostel_curfew_cases', n_cases, 'hostel_late_passes', n_passes, 'hostel_discipline', n_discipline);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_hostel(uuid) FROM PUBLIC;
