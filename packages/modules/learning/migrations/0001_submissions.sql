-- P2-39 c: text hand-ins, extensions, feedback (D2727 to D2731).
-- Rollback (owner, dump first). All of it in ONE transaction, in this order, so clean-up and erasure never see a half state:
--   1. learn_post_guard(), dpdp_subject.erase_learning(text) and dpdp_retention.purge_learning(uuid) as in 0000,
--      each as CREATE OR REPLACE;
--   2. DROP TABLE learn_submissions, learn_extensions;
--   3. DROP FUNCTION learn_submission_guard(), learn_extension_guard();
--   4. ALTER TABLE learn_posts DROP CONSTRAINT learn_posts_accepts, DROP COLUMN accepts, DROP COLUMN cutoff_at;
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.learn_posts') IS NULL OR to_regclass('public.learn_submissions') IS NOT NULL THEN
    RAISE EXCEPTION 'learning 0000 must be applied and 0001 must not'; END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.learn_posts
  ADD COLUMN accepts text NOT NULL DEFAULT 'none',
  ADD COLUMN cutoff_at timestamptz,
  ADD CONSTRAINT learn_posts_accepts CHECK (accepts IN ('none','text','file','text_or_file')
    AND (kind = 'homework' OR accepts = 'none') AND (cutoff_at IS NULL OR (accepts <> 'none' AND cutoff_at >= due_at)));
--> statement-breakpoint
CREATE TABLE public.learn_extensions (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  post_id uuid NOT NULL,
  student_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  due_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 300),
  granted_by text, -- no foreign key on purpose (D2745)
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, student_id),
  FOREIGN KEY (institution_id, post_id) REFERENCES public.learn_posts (institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE TABLE public.learn_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  post_id uuid NOT NULL,
  student_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  attempt smallint NOT NULL,
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 10000),
  handed_in_at timestamptz NOT NULL DEFAULT now(),
  late boolean NOT NULL DEFAULT false,
  feedback text CHECK (feedback IS NULL OR length(feedback) BETWEEN 1 AND 4000),
  again boolean NOT NULL DEFAULT false,
  returned_at timestamptz,
  returned_by text, -- no foreign key on purpose (D2745)
  CONSTRAINT learn_submissions_tenant_id UNIQUE (institution_id, id),
  CONSTRAINT learn_submissions_attempt UNIQUE (post_id, student_id, attempt),
  CONSTRAINT learn_submissions_returned CHECK (returned_at IS NOT NULL OR (feedback IS NULL AND NOT again)),
  FOREIGN KEY (institution_id, post_id) REFERENCES public.learn_posts (institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE INDEX learn_submissions_student ON public.learn_submissions (student_id);
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['learn_extensions','learn_submissions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.learn_submission_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE p record; own timestamptz; prior record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a hand-in is kept' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_kept';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF public.campusos_erasure_allows(OLD.student_id, to_jsonb(OLD), to_jsonb(NEW), ARRAY['body','feedback']) THEN RETURN NEW; END IF;
    IF (NEW.id, NEW.institution_id, NEW.post_id, NEW.student_id, NEW.attempt)
       IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.post_id, OLD.student_id, OLD.attempt) OR OLD.returned_at IS NOT NULL THEN
      RAISE EXCEPTION 'a returned hand-in is final' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_returned';
    END IF;
    IF NEW.returned_at IS NOT NULL THEN
      IF (NEW.body, NEW.handed_in_at, NEW.late) IS DISTINCT FROM (OLD.body, OLD.handed_in_at, OLD.late) THEN
        RAISE EXCEPTION 'returning does not change the work' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_returned';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.student_id AND u.erased_at IS NULL) THEN
        RAISE EXCEPTION 'nothing is written about an erased pupil' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_erased';
      END IF;
      RETURN NEW;
    END IF;
    -- Without new work the late mark changes in one way only: off, when more time, or a later due time of the class,
    -- now covers the hand-in.
    IF NEW.late IS DISTINCT FROM OLD.late AND (to_jsonb(NEW) - 'late') = (to_jsonb(OLD) - 'late') THEN
      IF OLD.late AND (EXISTS (SELECT 1 FROM learn_extensions e WHERE e.post_id = OLD.post_id AND e.student_id = OLD.student_id
             AND e.due_at >= date_trunc('minute', OLD.handed_in_at))
           OR EXISTS (SELECT 1 FROM learn_posts d WHERE d.id = OLD.post_id AND d.due_at >= date_trunc('minute', OLD.handed_in_at)))
      THEN RETURN NEW; END IF;
      RAISE EXCEPTION 'the late mark is the database''s' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_late';
    END IF;
  END IF;
  SELECT * INTO p FROM learn_posts WHERE id = NEW.post_id;
  SELECT e.due_at INTO own FROM learn_extensions e WHERE e.post_id = NEW.post_id AND e.student_id = NEW.student_id;
  IF p.accepts NOT IN ('text','file','text_or_file') OR p.withdrawn_at IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.student_id AND u.institution_id = NEW.institution_id AND u.erased_at IS NULL) THEN
    RAISE EXCEPTION 'nothing is handed in here' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_not_open';
  END IF;
  -- The clock is read after any wait for a lock, so a queued hand-in is judged by when it is written.
  -- Whole milliseconds: the page sends this value back, and a JavaScript date holds no more.
  NEW.handed_in_at := date_trunc('milliseconds', clock_timestamp());
  -- To the end of its minute, as "late" is counted below.
  IF p.cutoff_at IS NOT NULL AND date_trunc('minute', NEW.handed_in_at) > greatest(p.cutoff_at, own) THEN
    RAISE EXCEPTION 'the last time to hand in has passed' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_closed';
  END IF;
  -- Late from the next full minute: a due time is shown without seconds.
  NEW.late := date_trunc('minute', NEW.handed_in_at) > greatest(p.due_at, own);
  IF TG_OP = 'INSERT' THEN
    SELECT s.attempt, s.returned_at, s.again INTO prior FROM learn_submissions s
     WHERE s.post_id = NEW.post_id AND s.student_id = NEW.student_id ORDER BY s.attempt DESC LIMIT 1;
    IF (NOT FOUND AND NEW.attempt <> 1) OR (FOUND AND (prior.returned_at IS NULL OR NOT prior.again OR NEW.attempt <> prior.attempt + 1)) THEN
      RAISE EXCEPTION 'no further attempt is open' USING ERRCODE = '23514', CONSTRAINT = 'learn_submission_attempt';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_submission_guard BEFORE INSERT OR UPDATE OR DELETE ON public.learn_submissions FOR EACH ROW EXECUTE FUNCTION public.learn_submission_guard();
--> statement-breakpoint
CREATE FUNCTION public.learn_extension_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.student_id AND u.institution_id = NEW.institution_id AND u.erased_at IS NULL) THEN
    RAISE EXCEPTION 'an extension is for a current student' USING ERRCODE = '23514', CONSTRAINT = 'learn_extension_student';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_extension_guard BEFORE INSERT OR UPDATE ON public.learn_extensions FOR EACH ROW EXECUTE FUNCTION public.learn_extension_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dpdp_subject.erase_learning(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; m integer; s integer; e integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL) THEN RETURN '{}'::jsonb; END IF;
  DELETE FROM learn_ticks WHERE student_id = who; GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM learn_alerts WHERE student_id = who; GET DIAGNOSTICS m = ROW_COUNT;
  UPDATE learn_submissions SET body = '[erased]', feedback = CASE WHEN feedback IS NULL THEN NULL ELSE '[erased]' END
   WHERE student_id = who AND (body <> '[erased]' OR feedback <> '[erased]'); GET DIAGNOSTICS s = ROW_COUNT;
  DELETE FROM learn_extensions WHERE student_id = who; GET DIAGNOSTICS e = ROW_COUNT;
  RETURN jsonb_build_object('learn_ticks', n, 'learn_alerts', m, 'learn_submissions', s, 'learn_extensions', e);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dpdp_retention.purge_learning(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; s integer; e integer; old_day date := (now() - interval '400 days')::date;
BEGIN
  DELETE FROM learn_ticks t USING learn_posts p WHERE p.id = t.post_id AND t.institution_id = inst AND p.for_date < old_day;
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM learn_submissions t USING learn_posts p WHERE p.id = t.post_id AND t.institution_id = inst AND p.for_date < old_day;
  GET DIAGNOSTICS s = ROW_COUNT;
  DELETE FROM learn_extensions t USING learn_posts p WHERE p.id = t.post_id AND t.institution_id = inst AND p.for_date < old_day;
  GET DIAGNOSTICS e = ROW_COUNT;
  RETURN jsonb_build_object('learn_ticks', n, 'learn_submissions', s, 'learn_extensions', e);
END $$;
--> statement-breakpoint
-- learn_post_guard() of 0000 with one more rule, the cut-off (D2747).
CREATE OR REPLACE FUNCTION public.learn_post_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'homework is withdrawn, not deleted' USING ERRCODE = '23514', CONSTRAINT = 'learn_post_kept';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['created_by','withdrawn_by']) = (to_jsonb(OLD) - ARRAY['created_by','withdrawn_by']) THEN RETURN NEW; END IF;
  IF OLD.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'withdrawn homework is final' USING ERRCODE = '23514', CONSTRAINT = 'learn_post_withdrawn';
  END IF;
  IF (NEW.id, NEW.institution_id, NEW.space_id, NEW.kind, NEW.time_zone, NEW.created_at, NEW.for_date)
     IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.space_id, OLD.kind, OLD.time_zone, OLD.created_at, OLD.for_date) THEN
    RAISE EXCEPTION 'a post keeps its class, kind and lesson day' USING ERRCODE = '23514', CONSTRAINT = 'learn_post_fixed';
  END IF;
  IF NEW.due_at < OLD.due_at THEN
    RAISE EXCEPTION 'the due time only moves later' USING ERRCODE = '23514', CONSTRAINT = 'learn_post_due_later';
  END IF;
  IF OLD.accepts <> 'none' AND NEW.cutoff_at IS NOT NULL AND (OLD.cutoff_at IS NULL OR NEW.cutoff_at < OLD.cutoff_at) THEN
    RAISE EXCEPTION 'the cut-off only moves later' USING ERRCODE = '23514', CONSTRAINT = 'learn_post_cutoff_later';
  END IF;
  NEW.revision := OLD.revision + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
