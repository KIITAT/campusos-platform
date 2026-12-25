-- NEW-2076: deleting an institution takes its skill assessments, in whatever order its cascades run.
-- Forward only: the function is replaced, no table or row changes.
-- Rollback: re-run the CREATE OR REPLACE FUNCTION public.skill_assessment_guard() from 0001_dpdp_subject.sql.

-- Pre-flight: 0001 is applied and this change is not.
DO $$
DECLARE body text;
BEGIN
  SELECT prosrc INTO body FROM pg_proc WHERE oid = to_regprocedure('public.skill_assessment_guard()');
  IF body IS NULL OR body NOT LIKE '%campusos_erasure_allows%' THEN
    RAISE EXCEPTION 'skills 0001 must be applied first';
  END IF;
  IF body LIKE '%FROM institutions%' THEN
    RAISE EXCEPTION 'the skill assessment guard already asks about the institution';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.skill_assessment_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  s record;
  student_role text;
  assessor_role text;
BEGIN
  -- An erased person's free text may be overwritten (P1-08a); nothing else changes.
  IF TG_OP = 'UPDATE' AND public.campusos_erasure_allows(OLD.student_id, to_jsonb(OLD), to_jsonb(NEW), ARRAY['evidence']) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    -- Kept while the student and the institution both stand. When the institution is deleted, its row is gone before
    -- any of its cascades runs, so the answer does not depend on whether the student's cascade has run yet.
    IF EXISTS (SELECT 1 FROM users WHERE id = OLD.student_id) AND EXISTS (SELECT 1 FROM institutions WHERE id = OLD.institution_id) THEN
      RAISE EXCEPTION 'a judgement is kept; record a new one instead'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_kept';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- An assessor's account going sets it to null; nothing else moves.
    IF (to_jsonb(NEW) - 'assessor_id') IS DISTINCT FROM (to_jsonb(OLD) - 'assessor_id')
       OR NEW.assessor_id IS NOT NULL AND NEW.assessor_id IS DISTINCT FROM OLD.assessor_id THEN
      RAISE EXCEPTION 'a judgement is kept as written; record a new one instead'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_final';
    END IF;
    RETURN NEW;
  END IF;

  SELECT framework_id, retired_at INTO s FROM skill_skills WHERE id = NEW.skill_id;
  IF s.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'that skill is retired'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_retired';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM skill_levels WHERE framework_id = s.framework_id AND rank = NEW.rank) THEN
    RAISE EXCEPTION 'that level is not on this skill''s scale'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_level';
  END IF;
  SELECT role::text INTO student_role FROM users WHERE id = NEW.student_id;
  IF student_role IS DISTINCT FROM 'student' THEN
    RAISE EXCEPTION 'skills are recorded for students'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_student';
  END IF;
  IF NEW.source = 'self' THEN
    IF NEW.assessor_id IS DISTINCT FROM NEW.student_id THEN
      RAISE EXCEPTION 'a self-assessment is by the student'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_self';
    END IF;
  ELSE
    SELECT role::text INTO assessor_role FROM users WHERE id = NEW.assessor_id;
    IF NEW.assessor_id = NEW.student_id
       OR assessor_role IS NULL
       OR assessor_role NOT IN ('faculty', 'hod', 'institution_admin', 'super_admin') THEN
      RAISE EXCEPTION 'a teacher''s judgement is by a member of staff'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_assessor';
    END IF;
  END IF;
  IF NEW.assessed_on > current_date THEN -- locale-ok: repeats the line of 0000 and 0001
    RAISE EXCEPTION 'a judgement is not dated in the future'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'skill_assessment_date';
  END IF;
  RETURN NEW;
END;
$function$;
