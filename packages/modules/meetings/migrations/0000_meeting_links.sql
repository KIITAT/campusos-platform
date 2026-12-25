-- P2-40 cut a: links to meetings held at Zoom, Google Meet or Teams (decisions 2760 to 2787).
-- campusos:contract the only TRUNCATE here is REVOKE TRUNCATE on new tables
-- Rollback (nothing else depends on these; dump first in production):
--   DROP FUNCTION dpdp_subject.erase_meetings(text), dpdp_retention.purge_meetings(uuid);
--   DROP TABLE meetings_opens, meetings_invites, meetings, meetings_settings;
-- Also delete the row of this file in plugin_migrations, or installing again would skip it.
DO $$ BEGIN
  IF to_regclass('public.meetings') IS NOT NULL OR to_regclass('public.meetings_settings') IS NOT NULL
     OR to_regclass('public.meetings_invites') IS NOT NULL OR to_regclass('public.meetings_opens') IS NOT NULL THEN
    RAISE EXCEPTION 'meetings tables already exist: a test build of P2-28 was installed here; remove it first'; END IF;
  IF to_regclass('public.academic_sections') IS NULL THEN RAISE EXCEPTION 'the academic module must be installed first'; END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regnamespace('dpdp_retention') IS NULL THEN
    RAISE EXCEPTION 'core migrations 0012 and 0016 must be applied first'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.meetings_settings (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES public.users(id));
--> statement-breakpoint
CREATE TABLE public.meetings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 140),
  note text CHECK (note IS NULL OR length(note) <= 1000),
  host_id text NOT NULL REFERENCES public.users(id),
  provider text NOT NULL CHECK (provider IN ('zoom','google_meet','teams')),
  url text CHECK (url IS NULL OR (length(url) <= 2000 AND
    url ~ '^https://(([a-z0-9-]+\.)*zoom\.us/j/|meet\.google\.com/|teams\.microsoft\.com/(l/meetup-join|meet)/)')),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled')),
  safeguarded boolean NOT NULL DEFAULT false,
  reminded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '12 hours'),
  CHECK (status = 'scheduled' OR url IS NULL));
--> statement-breakpoint
CREATE INDEX meetings_window ON public.meetings(institution_id, ends_at);
--> statement-breakpoint
CREATE INDEX meetings_host ON public.meetings(host_id);
--> statement-breakpoint
CREATE INDEX meetings_due ON public.meetings(institution_id, starts_at) WHERE reminded_at IS NULL AND status = 'scheduled';
--> statement-breakpoint
CREATE TABLE public.meetings_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  meeting_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('user','all_staff','section','section_parents','student_parents')),
  user_id text REFERENCES public.users(id),
  section_id uuid REFERENCES public.academic_sections(id) ON DELETE CASCADE,
  student_id text REFERENCES public.users(id),
  added_by text NOT NULL REFERENCES public.users(id),
  added_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'user') = (user_id IS NOT NULL)),
  CHECK ((kind IN ('section','section_parents')) = (section_id IS NOT NULL)),
  CHECK ((kind = 'student_parents') = (student_id IS NOT NULL)),
  FOREIGN KEY (institution_id, meeting_id) REFERENCES public.meetings(institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE UNIQUE INDEX meetings_invites_once ON public.meetings_invites
  (meeting_id, kind, coalesce(user_id, ''), coalesce(section_id::text, ''), coalesce(student_id, ''));
--> statement-breakpoint
CREATE INDEX meetings_invites_user ON public.meetings_invites(user_id) WHERE user_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX meetings_invites_student ON public.meetings_invites(student_id) WHERE student_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX meetings_invites_section ON public.meetings_invites(section_id) WHERE section_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.meetings_opens (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  meeting_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES public.users(id),
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  times integer NOT NULL DEFAULT 1,
  PRIMARY KEY (meeting_id, user_id),
  FOREIGN KEY (institution_id, meeting_id) REFERENCES public.meetings(institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE INDEX meetings_opens_user ON public.meetings_opens(user_id);
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['meetings_settings','meetings','meetings_invites','meetings_opens'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id=nullif(current_setting(''app.institution_id'',true),'''')::uuid) WITH CHECK
      (institution_id=nullif(current_setting(''app.institution_id'',true),'''')::uuid)', t||'_tenant_isolation', t);
  END LOOP;
END $$;
--> statement-breakpoint
REVOKE TRUNCATE ON public.meetings_settings, public.meetings, public.meetings_invites, public.meetings_opens FROM PUBLIC, campusos_app;
--> statement-breakpoint
REVOKE DELETE ON public.meetings_settings, public.meetings FROM PUBLIC, campusos_app;
--> statement-breakpoint
REVOKE UPDATE ON public.meetings_invites FROM PUBLIC, campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.meetings_settings, public.meetings TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.meetings_invites TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.meetings_opens TO campusos_app;
--> statement-breakpoint
-- An erased person: their own meetings are ended and emptied; a title that may name them goes too.
CREATE FUNCTION dpdp_subject.erase_meetings(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; i integer; o integer;
BEGIN
  -- As erase_chat: only for a person who is erased already, so the application role cannot empty a living person's meetings.
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL) THEN
    RETURN jsonb_build_object('meetings', 0, 'meetings_invites', 0, 'meetings_opens', 0);
  END IF;
  UPDATE meetings m SET title = '[erased]', note = NULL
   WHERE (m.host_id = who OR EXISTS (SELECT 1 FROM meetings_invites x WHERE x.meeting_id = m.id AND x.student_id = who))
     AND (m.title <> '[erased]' OR m.note IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE meetings SET status = 'cancelled', url = NULL WHERE host_id = who AND status = 'scheduled' AND ends_at > now();
  UPDATE meetings SET url = NULL WHERE host_id = who AND url IS NOT NULL;
  DELETE FROM meetings_invites WHERE user_id = who OR student_id = who;
  GET DIAGNOSTICS i = ROW_COUNT;
  DELETE FROM meetings_opens WHERE user_id = who;
  GET DIAGNOSTICS o = ROW_COUNT;
  RETURN jsonb_build_object('meetings', n, 'meetings_invites', i, 'meetings_opens', o);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_meetings(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_meetings(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_meetings(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE l integer; o integer; m integer;
BEGIN
  UPDATE meetings SET url = NULL WHERE institution_id = inst AND url IS NOT NULL AND ends_at < now() - interval '24 hours';
  GET DIAGNOSTICS l = ROW_COUNT;
  DELETE FROM meetings_opens WHERE institution_id = inst AND last_at < now() - interval '90 days';
  GET DIAGNOSTICS o = ROW_COUNT;
  DELETE FROM meetings WHERE institution_id = inst AND ends_at < now() - interval '400 days';
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN jsonb_build_object('meetings_links', l, 'meetings_opens', o, 'meetings', m);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_meetings(uuid) FROM PUBLIC, campusos_app;
