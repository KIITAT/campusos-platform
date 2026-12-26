-- P2-39 g, part A: staff training, who must do it, by when, who did it (D2948 to D2957).
-- Rollback (owner, dump first; the dump is the only proof of training afterwards):
--   DROP VIEW dpdp_subject.learning_about;
--   DROP FUNCTION dpdp_retention.purge_learning_training(uuid), dpdp_subject.erase_learning_training(text), learn_entries_of(text);
--   DROP TABLE learn_enrolments, learn_training_groups, learn_trainings;
--   DROP FUNCTION learn_enrolment_guard(), learn_training_guard(), learn_login(uuid, text);
--   DELETE FROM learn_spaces WHERE kind = 'training';
-- Every "today" is the institution's day, campusos_today() of core 0030, never the server's.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.learn_spaces') IS NULL OR to_regclass('public.learn_trainings') IS NOT NULL THEN
    RAISE EXCEPTION 'learning 0000 must be applied and the training migration must not'; END IF;
  IF to_regprocedure('public.campusos_today()') IS NULL THEN
    RAISE EXCEPTION 'core migration 0030 must be applied first'; END IF;
  IF EXISTS (SELECT 1 FROM public.learn_spaces WHERE kind = 'training') THEN
    RAISE EXCEPTION 'training spaces already exist; nothing could have made them'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.learn_trainings (
  space_id uuid PRIMARY KEY,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  body text NOT NULL DEFAULT '',
  link_url text,
  finish text NOT NULL,
  days smallint NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CONSTRAINT learn_trainings_tenant_id UNIQUE (institution_id, space_id),
  CONSTRAINT learn_trainings_space FOREIGN KEY (institution_id, space_id) REFERENCES public.learn_spaces (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT learn_trainings_text CHECK (length(body) <= 4000 AND (link_url IS NULL OR (link_url ~ '^https://' AND length(link_url) <= 2000))),
  CONSTRAINT learn_trainings_finish CHECK (finish IN ('self','recorded')),
  CONSTRAINT learn_trainings_days CHECK (days BETWEEN 1 AND 365));
--> statement-breakpoint
CREATE TABLE public.learn_training_groups (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  training_id uuid NOT NULL,
  kind text NOT NULL,
  value text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (training_id, kind, value),
  CONSTRAINT learn_training_groups_training FOREIGN KEY (institution_id, training_id) REFERENCES public.learn_trainings (institution_id, space_id) ON DELETE CASCADE,
  CONSTRAINT learn_training_groups_kind CHECK (kind IN ('all','department','designation') AND (kind = 'all') = (value = '')
    AND value = lower(btrim(value)) AND length(value) <= 200));
--> statement-breakpoint
CREATE TABLE public.learn_enrolments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  training_id uuid NOT NULL,
  staff_id uuid, -- hr_staff.id; no foreign key: hr may be absent
  user_id text REFERENCES public.users(id) ON DELETE SET NULL,
  person_name text NOT NULL,
  assigned_on date NOT NULL DEFAULT public.campusos_today(),
  due_on date NOT NULL,
  assigned_by text, -- no foreign key on purpose (D2745)
  completed_on date,
  source text,
  completed_revision integer,
  note text,
  recorded_by text, -- no foreign key on purpose (D2745)
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learn_enrolments_training FOREIGN KEY (institution_id, training_id) REFERENCES public.learn_trainings (institution_id, space_id) ON DELETE CASCADE,
  CONSTRAINT learn_enrolments_text CHECK (length(btrim(person_name)) BETWEEN 1 AND 200 AND (note IS NULL OR length(note) BETWEEN 1 AND 300)),
  CONSTRAINT learn_enrolments_done CHECK ((completed_on IS NULL) = (source IS NULL) AND (completed_on IS NULL) = (completed_revision IS NULL)
    AND (source IS NULL OR source IN ('self','recorded')) AND (completed_on IS NOT NULL OR (note IS NULL AND recorded_by IS NULL))),
  CONSTRAINT learn_enrolments_cancelled CHECK ((cancelled_at IS NULL) = (cancel_reason IS NULL)
    AND (cancel_reason IS NULL OR length(btrim(cancel_reason)) BETWEEN 5 AND 300)));
--> statement-breakpoint
-- One open enrolment per person and training, whichever of the two ids names the person.
CREATE UNIQUE INDEX learn_enrolments_open_staff ON public.learn_enrolments (training_id, staff_id)
  WHERE staff_id IS NOT NULL AND completed_on IS NULL AND cancelled_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX learn_enrolments_open_user ON public.learn_enrolments (training_id, user_id)
  WHERE user_id IS NOT NULL AND completed_on IS NULL AND cancelled_at IS NULL;
--> statement-breakpoint
CREATE INDEX learn_enrolments_training_idx ON public.learn_enrolments (training_id);
--> statement-breakpoint
CREATE INDEX learn_enrolments_user ON public.learn_enrolments (user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX learn_enrolments_staff ON public.learn_enrolments (staff_id) WHERE staff_id IS NOT NULL;
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['learn_trainings','learn_training_groups','learn_enrolments'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.learn_training_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a training is closed, not deleted' USING ERRCODE = '23514', CONSTRAINT = 'learn_training_kept';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM learn_spaces s WHERE s.id = NEW.space_id AND s.institution_id = NEW.institution_id AND s.kind = 'training') THEN
      RAISE EXCEPTION 'not a training space' USING ERRCODE = '23514', CONSTRAINT = 'learn_training_space';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.closed_at IS NOT NULL OR (NEW.space_id, NEW.institution_id, NEW.created_at) IS DISTINCT FROM (OLD.space_id, OLD.institution_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a closed training is final' USING ERRCODE = '23514', CONSTRAINT = 'learn_training_fixed';
  END IF;
  -- The version rises by one with the text or the link. The title lives in learn_spaces, so the code asks for a rise itself. It never falls.
  IF (NEW.body, NEW.link_url) IS DISTINCT FROM (OLD.body, OLD.link_url) OR NEW.revision > OLD.revision THEN NEW.revision := OLD.revision + 1;
  ELSE NEW.revision := OLD.revision; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_training_guard BEFORE INSERT OR UPDATE OR DELETE ON public.learn_trainings FOR EACH ROW EXECUTE FUNCTION public.learn_training_guard();
--> statement-breakpoint
-- Whose entry it is (NEW-2417, NEW-2418): where there is a staff record, its present login decides, and user_id
-- counts without one. A record that has no login any more leaves its finished and cancelled entries with user_id,
-- but not an open one (NEW-2475). hr may be absent, so its table is looked for when this runs.
CREATE FUNCTION public.learn_login(staff uuid, own text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE theirs text;
BEGIN
  IF staff IS NOT NULL AND to_regclass('public.hr_staff') IS NOT NULL THEN
    SELECT s.user_id INTO theirs FROM hr_staff s WHERE s.id = staff;
    IF FOUND THEN RETURN theirs; END IF;
  END IF;
  RETURN own;
END $$;
--> statement-breakpoint
-- The same rule, the other way round: the entries of one login, for the erasure and the export.
CREATE FUNCTION public.learn_entries_of(who text) RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF to_regclass('public.hr_staff') IS NULL THEN
    RETURN QUERY SELECT e.id FROM learn_enrolments e WHERE e.user_id = who;
  ELSE
    RETURN QUERY
      SELECT e.id FROM learn_enrolments e WHERE e.staff_id IN (SELECT s.id FROM hr_staff s WHERE s.user_id = who)
      UNION ALL
      SELECT e.id FROM learn_enrolments e WHERE e.user_id = who AND NOT EXISTS (SELECT 1 FROM hr_staff s WHERE s.id = e.staff_id
        AND (s.user_id IS NOT NULL OR (e.completed_on IS NULL AND e.cancelled_at IS NULL)));
  END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.learn_login(uuid, text), public.learn_entries_of(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.learn_login(uuid, text), public.learn_entries_of(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION public.learn_enrolment_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE known boolean := false; present text; free_cols text[] := ARRAY['note','cancel_reason','cancelled_at','user_id'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a training record is kept' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_kept';
  END IF;
  IF NEW.user_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.user_id IS DISTINCT FROM OLD.user_id) AND NOT EXISTS (
       SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.institution_id = NEW.institution_id AND u.erased_at IS NULL
         AND u.role NOT IN ('student','parent','pending')) THEN
    RAISE EXCEPTION 'training is for staff of this institution' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_person';
  END IF;
  -- Both ids must name the same person: at the start, and when a login is added later.
  IF TG_OP = 'INSERT' OR (NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    IF NEW.staff_id IS NULL THEN known := NEW.user_id IS NOT NULL;
    ELSIF to_regclass('public.hr_staff') IS NOT NULL THEN
      known := EXISTS (SELECT 1 FROM hr_staff s WHERE s.id = NEW.staff_id AND s.institution_id = NEW.institution_id
        AND (NEW.user_id IS NULL OR s.user_id = NEW.user_id));
    END IF;
    IF NOT known THEN
      RAISE EXCEPTION 'training is for staff of this institution' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_person';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.completed_on IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NOT EXISTS (
         SELECT 1 FROM learn_trainings t WHERE t.space_id = NEW.training_id AND t.closed_at IS NULL) THEN
      RAISE EXCEPTION 'this training is closed' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_closed';
    END IF;
    RETURN NEW;
  END IF;
  -- A deleted user only empties the reference. While the user exists nobody may, or the record could be given to somebody else.
  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = OLD.user_id) AND (to_jsonb(NEW) - 'user_id') = (to_jsonb(OLD) - 'user_id') THEN RETURN NEW; END IF;
  -- The erasure of the person's account blanks free text and may end an open entry.
  IF public.campusos_erasure_allows(coalesce(public.learn_login(OLD.staff_id, OLD.user_id),
      CASE WHEN OLD.completed_on IS NOT NULL OR OLD.cancelled_at IS NOT NULL THEN OLD.user_id END), to_jsonb(OLD), to_jsonb(NEW), ARRAY['note','cancel_reason','cancelled_at']) THEN RETURN NEW; END IF;
  -- An open entry lets go of a login its staff record no longer has, or takes the record's present one.
  present := public.learn_login(OLD.staff_id, OLD.user_id);
  IF (NEW.id, NEW.institution_id, NEW.training_id, NEW.staff_id, NEW.person_name, NEW.assigned_on, NEW.due_on, NEW.assigned_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.training_id, OLD.staff_id, OLD.person_name, OLD.assigned_on, OLD.due_on, OLD.assigned_by, OLD.created_at)
     OR (OLD.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id AND NOT (
           OLD.completed_on IS NULL AND OLD.cancelled_at IS NULL AND present IS DISTINCT FROM OLD.user_id
           AND (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM present))) THEN
    RAISE EXCEPTION 'a training record keeps its person and dates' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_fixed';
  END IF;
  -- Finished stays finished: afterwards it can only be cancelled, with a reason, and a cancelled one is final.
  IF OLD.cancelled_at IS NOT NULL OR (OLD.completed_on IS NOT NULL AND (to_jsonb(NEW) - free_cols) IS DISTINCT FROM (to_jsonb(OLD) - free_cols))
     OR (OLD.completed_on IS NOT NULL AND NEW.note IS DISTINCT FROM OLD.note) THEN
    RAISE EXCEPTION 'a finished training record is final' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_final';
  END IF;
  -- The version comes from the database.
  IF OLD.completed_on IS NULL AND NEW.completed_on IS NOT NULL THEN
    IF NEW.completed_on > public.campusos_today() THEN
      RAISE EXCEPTION 'nobody has finished in the future' USING ERRCODE = '23514', CONSTRAINT = 'learn_enrolment_day';
    END IF;
    NEW.completed_revision := (SELECT t.revision FROM learn_trainings t WHERE t.space_id = NEW.training_id);
  END IF;
  -- An entry that ends keeps the login it ends under, so that it stays theirs if the record loses it (NEW-2475).
  IF NEW.user_id IS NULL AND OLD.completed_on IS NULL AND (NEW.completed_on IS NOT NULL OR NEW.cancelled_at IS NOT NULL) THEN
    NEW.user_id := (SELECT u.id FROM users u WHERE u.id = public.learn_login(NEW.staff_id, NULL) AND u.institution_id = NEW.institution_id
      AND u.erased_at IS NULL AND u.role NOT IN ('student','parent','pending'));
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_enrolment_guard BEFORE INSERT OR UPDATE OR DELETE ON public.learn_enrolments FOR EACH ROW EXECUTE FUNCTION public.learn_enrolment_guard();
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_learning_training(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; m integer; k integer := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL) THEN RETURN '{}'::jsonb; END IF;
  -- An open entry of a person who is not employed ends with the account: one known only by the account, and one of
  -- a leaver, from the leaving day on (NEW-2477).
  UPDATE learn_enrolments SET cancelled_at = now(), cancel_reason = 'account erased'
   WHERE user_id = who AND staff_id IS NULL AND completed_on IS NULL AND cancelled_at IS NULL;
  GET DIAGNOSTICS m = ROW_COUNT;
  IF to_regclass('public.hr_staff') IS NOT NULL THEN
    UPDATE learn_enrolments e SET cancelled_at = now(), cancel_reason = 'account erased'
     WHERE e.completed_on IS NULL AND e.cancelled_at IS NULL AND EXISTS (SELECT 1 FROM hr_staff s
       WHERE s.id = e.staff_id AND s.user_id = who AND s.left_on <= public.campusos_today());
    GET DIAGNOSTICS k = ROW_COUNT;
  END IF;
  UPDATE learn_enrolments SET note = CASE WHEN note IS NULL THEN NULL ELSE '[erased]' END,
         cancel_reason = CASE WHEN cancel_reason IS NULL OR cancel_reason = 'account erased' THEN cancel_reason ELSE '[erased]' END
   WHERE id IN (SELECT public.learn_entries_of(who)) AND (note <> '[erased]' OR cancel_reason NOT IN ('[erased]', 'account erased'));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('learn_enrolments', n + m + k);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_learning_training(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_learning_training(text) TO campusos_app;
--> statement-breakpoint
-- The person's records by the rule above; the export does not follow user_id on its own.
CREATE VIEW dpdp_subject.learning_about WITH (security_invoker = true) AS
  SELECT u.id AS subject_id, 'learn_enrolments'::text AS source, to_jsonb(e) AS row_data
    FROM public.users u CROSS JOIN LATERAL public.learn_entries_of(u.id) AS mine(id)
    JOIN public.learn_enrolments e ON e.id = mine.id;
--> statement-breakpoint
GRANT SELECT ON dpdp_subject.learning_about TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_learning_training(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; k integer := 0;
BEGIN
  -- Only what proves nothing: cancelled without ever being finished. In an open training the row keeps the daily job
  -- from adding the person again, so it goes there only when nobody could: a login without a staff record that is
  -- erased or gone (NEW-2423). Finished records stay (D2957).
  DELETE FROM learn_enrolments e WHERE e.institution_id = inst AND e.completed_on IS NULL AND e.cancelled_at < now() - interval '400 days'
     AND (EXISTS (SELECT 1 FROM learn_trainings t WHERE t.space_id = e.training_id AND t.closed_at IS NOT NULL)
          OR (e.staff_id IS NULL AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = e.user_id AND u.erased_at IS NULL)));
  GET DIAGNOSTICS n = ROW_COUNT;
  -- Nor can a leaver be added again: the name goes when their login is erased (NEW-2477).
  IF to_regclass('public.hr_staff') IS NOT NULL THEN
    DELETE FROM learn_enrolments e WHERE e.institution_id = inst AND e.completed_on IS NULL AND e.cancelled_at < now() - interval '400 days'
       AND EXISTS (SELECT 1 FROM hr_staff s JOIN users u ON u.id = coalesce(s.user_id, e.user_id)
         WHERE s.id = e.staff_id AND s.left_on <= public.campusos_today() AND u.erased_at IS NOT NULL);
    GET DIAGNOSTICS k = ROW_COUNT;
  END IF;
  RETURN jsonb_build_object('learn_enrolments', n + k);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_learning_training(uuid) FROM PUBLIC, campusos_app;
