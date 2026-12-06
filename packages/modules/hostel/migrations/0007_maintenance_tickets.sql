-- P2-22c: maintenance tickets with service times, an escalation chain, an append-only event log and photos.
-- Numbered 0007 because 0006 is reserved for P2-22de (mess and room requests); the runner applies by file name, so this does not need 0006.
-- Pre-flight: no data to check (new tables). The DO block checks hostel 0005 (hostel_discipline) and core 0012 and 0016 (the replaced erase and purge functions).
-- Rollback:
--   DROP TABLE hostel_ticket_photos; DROP TABLE hostel_ticket_events; DROP TABLE hostel_tickets; DROP TABLE hostel_ticket_categories;
--   DROP FUNCTION hostel_ticket_events_guard();
--   (restore dpdp_retention.purge_hostel and dpdp_subject.erase_hostel to the bodies in hostel migration 0005)
DO $$
BEGIN
  IF to_regclass('public.hostel_discipline') IS NULL THEN
    RAISE EXCEPTION 'hostel migration 0005 (hostel_discipline) must be applied first';
  END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regprocedure('public.campusos_erasure_allows(text, jsonb, jsonb, text[])') IS NULL THEN
    RAISE EXCEPTION 'core migration 0012 (dpdp_subject) must be applied first';
  END IF;
  IF to_regnamespace('dpdp_retention') IS NULL THEN
    RAISE EXCEPTION 'core migration 0016 (retention) must be applied first';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE hostel_ticket_categories (
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  code text NOT NULL,
  label text NOT NULL,
  resolve_minutes integer NOT NULL,
  escalate_after_minutes integer NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (institution_id, code),
  CONSTRAINT hostel_ticket_categories_code CHECK (code ~ '^[a-z][a-z_]{1,29}$'),
  CONSTRAINT hostel_ticket_categories_label CHECK (length(trim(label)) BETWEEN 2 AND 60),
  CONSTRAINT hostel_ticket_categories_times CHECK (resolve_minutes BETWEEN 30 AND 43200 AND escalate_after_minutes BETWEEN 15 AND resolve_minutes)
);
--> statement-breakpoint
CREATE TABLE hostel_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  category text NOT NULL,
  priority text NOT NULL DEFAULT 'normal',
  title text NOT NULL,
  description text NOT NULL,
  raised_by text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id text REFERENCES users(id) ON DELETE CASCADE,
  block_id uuid NOT NULL REFERENCES hostel_blocks(id) ON DELETE CASCADE,
  room_id uuid REFERENCES hostel_rooms(id) ON DELETE SET NULL,
  floor smallint NOT NULL,
  status text NOT NULL DEFAULT 'open',
  level smallint NOT NULL DEFAULT 0,
  assigned_to text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  level_due_at timestamptz NOT NULL,
  acknowledged_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,
  resolution_note text,
  closed_reason text,
  rating smallint,
  rating_comment text,
  reopen_count smallint NOT NULL DEFAULT 0,
  CONSTRAINT hostel_tickets_priority CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  CONSTRAINT hostel_tickets_status CHECK (status IN ('open', 'acknowledged', 'in_progress', 'resolved', 'closed', 'cancelled')),
  CONSTRAINT hostel_tickets_level CHECK (level BETWEEN 0 AND 4),
  CONSTRAINT hostel_tickets_title CHECK (length(trim(title)) BETWEEN 3 AND 120),
  CONSTRAINT hostel_tickets_description CHECK (length(trim(description)) BETWEEN 5 AND 2000),
  CONSTRAINT hostel_tickets_resolved CHECK (status <> 'resolved' OR (resolved_at IS NOT NULL AND resolution_note IS NOT NULL)),
  CONSTRAINT hostel_tickets_closed CHECK ((status IN ('closed', 'cancelled')) = (closed_at IS NOT NULL AND closed_reason IS NOT NULL)),
  CONSTRAINT hostel_tickets_closed_reason CHECK (closed_reason IS NULL OR closed_reason IN ('confirmed', 'auto', 'cancelled')),
  CONSTRAINT hostel_tickets_rating CHECK (rating IS NULL OR (rating BETWEEN 1 AND 5 AND closed_reason IS NOT DISTINCT FROM 'confirmed')),
  CONSTRAINT hostel_tickets_rating_comment CHECK (rating_comment IS NULL OR (rating IS NOT NULL AND length(rating_comment) <= 500))
);
--> statement-breakpoint
CREATE INDEX hostel_tickets_active ON hostel_tickets (institution_id, level_due_at) WHERE status IN ('open', 'acknowledged', 'in_progress');
--> statement-breakpoint
CREATE INDEX hostel_tickets_place ON hostel_tickets (block_id, floor, status);
--> statement-breakpoint
CREATE INDEX hostel_tickets_room ON hostel_tickets (room_id) WHERE status NOT IN ('closed', 'cancelled');
--> statement-breakpoint
CREATE INDEX hostel_tickets_person ON hostel_tickets (raised_by);
--> statement-breakpoint
CREATE INDEX hostel_tickets_student ON hostel_tickets (student_id);
--> statement-breakpoint
CREATE INDEX hostel_tickets_resolved ON hostel_tickets (resolved_at) WHERE status = 'resolved';
--> statement-breakpoint
CREATE TABLE hostel_ticket_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL REFERENCES hostel_tickets(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id text REFERENCES users(id) ON DELETE SET NULL,
  kind text NOT NULL,
  from_level smallint,
  to_level smallint,
  from_status text,
  to_status text,
  reason text,
  detail jsonb NOT NULL DEFAULT '{}',
  CONSTRAINT hostel_ticket_events_kind CHECK (kind IN ('created', 'acknowledged', 'status_changed', 'assigned', 'escalated_manual', 'escalated_auto', 'sla_breached_final', 'resolved', 'reopened', 'cancelled', 'rated', 'closed', 'photo_added')),
  CONSTRAINT hostel_ticket_events_reason CHECK (reason IS NULL OR length(reason) BETWEEN 3 AND 500)
);
--> statement-breakpoint
CREATE INDEX hostel_ticket_events_ticket ON hostel_ticket_events (ticket_id, at);
--> statement-breakpoint
CREATE FUNCTION hostel_ticket_events_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  -- A cascade from deleting the ticket or the institution runs inside the
  -- foreign key's trigger, so it arrives at depth 2 or more.
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() >= 2 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'hostel_ticket_events is append-only' USING ERRCODE = 'check_violation';
  END IF;
  -- Two updates are allowed, and nothing else may change with them:
  -- ON DELETE SET NULL of actor_id (a cascade, depth 2 or more), and the
  -- erasure of a person's own typed reason (reason becomes [erased]).
  IF (to_jsonb(NEW) - 'actor_id' - 'reason') = (to_jsonb(OLD) - 'actor_id' - 'reason')
     AND (NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id OR (NEW.actor_id IS NULL AND pg_trigger_depth() >= 2))
     AND (NEW.reason IS NOT DISTINCT FROM OLD.reason OR NEW.reason = '[erased]') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'hostel_ticket_events is append-only' USING ERRCODE = 'check_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER hostel_ticket_events_guard BEFORE UPDATE OR DELETE ON hostel_ticket_events FOR EACH ROW EXECUTE FUNCTION hostel_ticket_events_guard();
--> statement-breakpoint
CREATE TABLE hostel_ticket_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL REFERENCES hostel_tickets(id) ON DELETE CASCADE,
  name text NOT NULL,
  type text NOT NULL,
  size integer NOT NULL,
  sha256 text NOT NULL,
  content bytea NOT NULL,
  added_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_ticket_photos_type CHECK (type IN ('image/png', 'image/jpeg')),
  CONSTRAINT hostel_ticket_photos_size CHECK (size = octet_length(content) AND size BETWEEN 1 AND 5242880),
  CONSTRAINT hostel_ticket_photos_name CHECK (length(trim(name)) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE INDEX hostel_ticket_photos_ticket ON hostel_ticket_photos (ticket_id);
--> statement-breakpoint
ALTER TABLE hostel_ticket_categories ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hostel_ticket_categories_tenant_isolation" ON "hostel_ticket_categories" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE hostel_tickets ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hostel_tickets_tenant_isolation" ON "hostel_tickets" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE hostel_ticket_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hostel_ticket_events_tenant_isolation" ON "hostel_ticket_events" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE hostel_ticket_photos ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hostel_ticket_photos_tenant_isolation" ON "hostel_ticket_photos" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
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
  n_hostel_tickets integer := 0;
  n_hostel_ticket_photos integer := 0;
  n_hostel_ticket_events integer := 0;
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
  -- Maintenance tickets (P2-22c): the words go, the ticket, its times and its event trail stay for the accreditation record.
  DELETE FROM hostel_ticket_photos WHERE ticket_id IN (SELECT id FROM hostel_tickets WHERE raised_by = who OR student_id = who);
  GET DIAGNOSTICS n_hostel_ticket_photos = ROW_COUNT;
  UPDATE hostel_tickets
     SET title = '[erased]', description = '[erased]',
         resolution_note = CASE WHEN resolution_note IS NULL THEN NULL ELSE '[erased]' END,
         rating_comment = CASE WHEN rating_comment IS NULL THEN NULL ELSE '[erased]' END
   WHERE (raised_by = who OR student_id = who)
     AND (title <> '[erased]' OR description <> '[erased]' OR (resolution_note IS NOT NULL AND resolution_note <> '[erased]') OR (rating_comment IS NOT NULL AND rating_comment <> '[erased]'));
  GET DIAGNOSTICS n_hostel_tickets = ROW_COUNT;
  UPDATE hostel_ticket_events SET reason = '[erased]' WHERE actor_id = who AND reason IS NOT NULL AND reason <> '[erased]';
  GET DIAGNOSTICS n_hostel_ticket_events = ROW_COUNT;
  RETURN jsonb_build_object(
    'hostel_leaves', n_hostel_leaves, 'hostel_check_ins', n_hostel_check_ins, 'hostel_visitors', n_hostel_visitors,
    'hostel_presence_log', n_hostel_presence_log, 'hostel_curfew_cases', n_hostel_curfew_cases, 'hostel_late_passes', n_hostel_late_passes,
    'hostel_discipline', n_hostel_discipline, 'hostel_tickets', n_hostel_tickets, 'hostel_ticket_photos', n_hostel_ticket_photos,
    'hostel_ticket_events', n_hostel_ticket_events);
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
  n_photos integer;
  n_tickets integer;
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
  -- Maintenance tickets (P2-22c, D1383): photos 365 days after closure, the ticket and its events 3 years after.
  DELETE FROM hostel_ticket_photos WHERE institution_id = inst AND ticket_id IN (
    SELECT id FROM hostel_tickets WHERE institution_id = inst AND status IN ('closed', 'cancelled') AND closed_at < now() - interval '365 days');
  GET DIAGNOSTICS n_photos = ROW_COUNT;
  DELETE FROM hostel_tickets WHERE institution_id = inst AND status IN ('closed', 'cancelled') AND closed_at < now() - interval '3 years';
  GET DIAGNOSTICS n_tickets = ROW_COUNT;
  RETURN jsonb_build_object('hostel_presence_log', n_log, 'hostel_curfew_cases', n_cases, 'hostel_late_passes', n_passes, 'hostel_discipline', n_discipline,
    'hostel_ticket_photos', n_photos, 'hostel_tickets', n_tickets);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_hostel(uuid) FROM PUBLIC;
