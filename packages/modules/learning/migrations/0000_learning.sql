-- P2-39 a: homework, class diary and ticks (D2700 to D2726).
-- Rollback (owner, dump first; nothing else depends on these):
--   DROP FUNCTION dpdp_retention.purge_learning(uuid), dpdp_subject.erase_learning(text);
--   DROP TABLE learn_idempotency_keys, learn_alerts, learn_ticks, learn_posts, learn_spaces;
--   DROP FUNCTION learn_space_guard(), learn_post_guard(), learn_tick_guard();
DO $$ BEGIN
  IF to_regclass('public.learn_spaces') IS NOT NULL THEN RAISE EXCEPTION 'the learning tables already exist'; END IF;
  IF to_regclass('public.academic_offerings') IS NULL OR to_regclass('public.academic_section_members') IS NULL THEN
    RAISE EXCEPTION 'the academic module must be migrated first'; END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regnamespace('dpdp_retention') IS NULL THEN
    RAISE EXCEPTION 'core migrations 0012 and 0016 must be applied first'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.learn_spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  kind text NOT NULL,
  offering_id uuid REFERENCES public.academic_offerings(id),
  section_id uuid REFERENCES public.academic_sections(id),
  title text,
  created_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learn_spaces_tenant_id UNIQUE (institution_id, id),
  CONSTRAINT learn_spaces_shape CHECK (
    (kind = 'class' AND offering_id IS NOT NULL AND section_id IS NULL AND title IS NULL)
    OR (kind = 'section' AND section_id IS NOT NULL AND offering_id IS NULL AND title IS NULL)
    OR (kind = 'training' AND offering_id IS NULL AND section_id IS NULL AND length(btrim(title)) BETWEEN 1 AND 120)));
--> statement-breakpoint
CREATE UNIQUE INDEX learn_spaces_offering ON public.learn_spaces (offering_id) WHERE offering_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX learn_spaces_section ON public.learn_spaces (section_id) WHERE section_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.learn_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  space_id uuid NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  link_url text,
  for_date date NOT NULL,
  due_at timestamptz,
  time_zone text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_by text REFERENCES public.users(id) ON DELETE SET NULL,
  withdraw_reason text,
  CONSTRAINT learn_posts_tenant_id UNIQUE (institution_id, id),
  CONSTRAINT learn_posts_space FOREIGN KEY (institution_id, space_id) REFERENCES public.learn_spaces (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT learn_posts_kind CHECK (kind IN ('homework','diary') AND (kind = 'homework') = (due_at IS NOT NULL)),
  CONSTRAINT learn_posts_text CHECK (length(btrim(title)) BETWEEN 1 AND 120 AND length(body) <= 4000 AND length(time_zone) BETWEEN 1 AND 64),
  CONSTRAINT learn_posts_link CHECK (link_url IS NULL OR (link_url ~ '^https://' AND length(link_url) <= 2000)),
  CONSTRAINT learn_posts_withdrawn CHECK ((withdrawn_at IS NULL) = (withdraw_reason IS NULL)
    AND (withdraw_reason IS NULL OR length(btrim(withdraw_reason)) BETWEEN 5 AND 300)));
--> statement-breakpoint
CREATE INDEX learn_posts_space_day ON public.learn_posts (space_id, for_date DESC, id);
--> statement-breakpoint
CREATE TABLE public.learn_ticks (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  post_id uuid NOT NULL,
  student_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  state text NOT NULL,
  marked_by text, -- no foreign key on purpose (D2745)
  marked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, student_id),
  CONSTRAINT learn_ticks_post FOREIGN KEY (institution_id, post_id) REFERENCES public.learn_posts (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT learn_ticks_state CHECK (state IN ('done','not_done','excused')));
--> statement-breakpoint
CREATE INDEX learn_ticks_student ON public.learn_ticks (student_id);
--> statement-breakpoint
CREATE TABLE public.learn_alerts (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  student_id text PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  alerted_at timestamptz NOT NULL);
--> statement-breakpoint
CREATE TABLE public.learn_idempotency_keys (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  actor_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  operation text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  result_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learn_idempotency_keys_pkey PRIMARY KEY (institution_id, actor_id, operation, key),
  CONSTRAINT learn_idempotency_keys_key CHECK (key ~ '^[A-Za-z0-9._:-]{8,128}$'));
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['learn_spaces','learn_posts','learn_ticks','learn_alerts','learn_idempotency_keys'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
-- A foreign key ignores row security, so the parent's institution is compared here.
CREATE FUNCTION public.learn_space_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a learning space is kept' USING ERRCODE = '23514', CONSTRAINT = 'learn_space_kept';
  END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - ARRAY['title','created_by']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['title','created_by']) THEN
    RAISE EXCEPTION 'a learning space keeps its class' USING ERRCODE = '23514', CONSTRAINT = 'learn_space_fixed';
  END IF;
  IF (NEW.offering_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM academic_offerings o WHERE o.id = NEW.offering_id AND o.institution_id = NEW.institution_id))
     OR (NEW.section_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM academic_sections s WHERE s.id = NEW.section_id AND s.institution_id = NEW.institution_id)) THEN
    RAISE EXCEPTION 'no such class' USING ERRCODE = '23514', CONSTRAINT = 'learn_space_tenant';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_space_guard BEFORE INSERT OR UPDATE OR DELETE ON public.learn_spaces FOR EACH ROW EXECUTE FUNCTION public.learn_space_guard();
--> statement-breakpoint
-- Each deploy grants DELETE back to the application role, so the trigger refuses it and not the grant.
CREATE FUNCTION public.learn_post_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'homework is withdrawn, not deleted' USING ERRCODE = '23514', CONSTRAINT = 'learn_post_kept';
  END IF;
  -- a deleted user only empties the two references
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
  NEW.revision := OLD.revision + 1;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_post_guard BEFORE UPDATE OR DELETE ON public.learn_posts FOR EACH ROW EXECUTE FUNCTION public.learn_post_guard();
--> statement-breakpoint
CREATE FUNCTION public.learn_tick_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM learn_posts p WHERE p.id = NEW.post_id AND p.kind = 'homework' AND p.withdrawn_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.student_id AND u.institution_id = NEW.institution_id AND u.erased_at IS NULL) THEN
    RAISE EXCEPTION 'ticks belong to live homework and a current student' USING ERRCODE = '23514', CONSTRAINT = 'learn_tick_target';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_tick_guard BEFORE INSERT OR UPDATE OF state, student_id, post_id ON public.learn_ticks FOR EACH ROW EXECUTE FUNCTION public.learn_tick_guard();
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_learning(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; m integer;
BEGIN
  DELETE FROM learn_ticks t WHERE t.student_id = who AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM learn_alerts a WHERE a.student_id = who AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL);
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN jsonb_build_object('learn_ticks', n, 'learn_alerts', m);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_learning(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_learning(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_learning(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer;
BEGIN
  DELETE FROM learn_ticks t USING learn_posts p
   WHERE p.id = t.post_id AND t.institution_id = inst AND p.for_date < (now() - interval '400 days')::date;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('learn_ticks', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_learning(uuid) FROM PUBLIC, campusos_app;
