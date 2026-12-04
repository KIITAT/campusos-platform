-- P2-22de review fixes (NEW-360, NEW-362): mess plans of one student cannot overlap, and an approved rebate
-- records what was posted to Fees and when. NEW-390: this migration is the last of 0006, 0007 and 0008 to run and
-- redefines dpdp_subject.erase_hostel and dpdp_retention.purge_hostel over every hostel table (hostel 0005, 0006,
-- 0007 and this one), because 0006 and 0007 each replaced both functions with a body that knew only its own tables.
--
-- Pre-flight: hostel 0006 and hostel 0007 (the ticket tables). Existing mess subscriptions that overlap for one student would violate the new
-- constraint; the check below lists how many and stops, so they are corrected by hand first (end or delete
-- the later plan and cancel its Fees charge). On a database that never held 0006 data there are none.
--
-- Rollback (in one transaction, in this order; the two privacy functions first, restored to the bodies of hostel 0007 (tickets only)
-- or, with 0006 and 0007 both rolled back, hostel 0005):
--   (re-run the CREATE OR REPLACE FUNCTION statements of hostel 0007 for dpdp_subject.erase_hostel(text) and dpdp_retention.purge_hostel(uuid))
--   ALTER TABLE hostel_mess_rebates DROP CONSTRAINT hostel_mess_rebates_posted;
--   ALTER TABLE hostel_mess_rebates DROP COLUMN postings, DROP COLUMN posted_by, DROP COLUMN posted_at;
--   ALTER TABLE hostel_mess_subscriptions DROP CONSTRAINT hostel_mess_subs_no_overlap;
-- Credit notes already posted stay in Fees (they are append-only); the rebate rows that name them go with the columns.
DO $$
DECLARE
  n integer;
BEGIN
  IF to_regclass('public.hostel_mess_subscriptions') IS NULL THEN
    RAISE EXCEPTION 'hostel migration 0006 must be applied first';
  END IF;
  IF to_regclass('public.hostel_tickets') IS NULL THEN
    RAISE EXCEPTION 'hostel migration 0007 (tickets) must be applied first';
  END IF;
  SELECT count(*) INTO n FROM hostel_mess_subscriptions a JOIN hostel_mess_subscriptions b
    ON a.student_id = b.student_id AND a.id < b.id
   AND daterange(a.from_on, a.to_on, '[)') && daterange(b.from_on, b.to_on, '[)');
  IF n > 0 THEN
    RAISE EXCEPTION '% pairs of mess subscriptions overlap for one student; correct them before this migration', n;
  END IF;
END $$;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE hostel_mess_subscriptions
  ADD CONSTRAINT hostel_mess_subs_no_overlap EXCLUDE USING gist (student_id WITH =, daterange(from_on, to_on, '[)') WITH &&);
--> statement-breakpoint
-- Posting an approved rebate to Fees is a separate administrator step (D1376 revised): when it ran, by whom, and
-- one entry per term it touched (a shrunk charge or a credit note, with its amount).
ALTER TABLE hostel_mess_rebates ADD COLUMN posted_at timestamptz;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ADD COLUMN posted_by text REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ADD COLUMN postings jsonb;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ADD CONSTRAINT hostel_mess_rebates_posted CHECK ((posted_at IS NULL) = (postings IS NULL) AND (posted_at IS NULL OR status = 'approved'));
--> statement-breakpoint
-- NEW-390: the one erase and the one purge, over every hostel table. Erase: leave reasons, check-in notes, visitor
-- details, late-pass reasons, mess rating comments and rebate reasons, room request reasons, condition notes,
-- discipline reasons, and the words of maintenance tickets go; presence and curfew rows are deleted.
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
  n_hostel_mess_ratings integer := 0;
  n_hostel_mess_rebates integer := 0;
  n_hostel_room_requests integer := 0;
  n_hostel_condition_checks integer := 0;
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
  UPDATE hostel_mess_ratings SET comment = NULL WHERE student_id = who AND comment IS NOT NULL;
  GET DIAGNOSTICS n_hostel_mess_ratings = ROW_COUNT;
  UPDATE hostel_mess_rebates SET reason = '[erased]', decision_note = NULL
   WHERE student_id = who AND (reason <> '[erased]' OR decision_note IS NOT NULL);
  GET DIAGNOSTICS n_hostel_mess_rebates = ROW_COUNT;
  UPDATE hostel_room_requests SET reason = '[erased]', decision_reason = CASE WHEN decision_reason IS NULL THEN NULL ELSE '[erased]' END
   WHERE student_id = who AND (reason <> '[erased]' OR (decision_reason IS NOT NULL AND decision_reason <> '[erased]'));
  GET DIAGNOSTICS n_hostel_room_requests = ROW_COUNT;
  UPDATE hostel_condition_checks SET note = NULL, damage_reason = CASE WHEN damage_reason IS NULL THEN NULL ELSE '[erased]' END
   WHERE student_id = who AND (note IS NOT NULL OR (damage_reason IS NOT NULL AND damage_reason <> '[erased]'));
  GET DIAGNOSTICS n_hostel_condition_checks = ROW_COUNT;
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
    'hostel_mess_ratings', n_hostel_mess_ratings, 'hostel_mess_rebates', n_hostel_mess_rebates,
    'hostel_room_requests', n_hostel_room_requests, 'hostel_condition_checks', n_hostel_condition_checks,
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
  n_ratings integer;
  n_requests integer;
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
  -- A meal rating and its comment are of use for a year, not for the rest of a person's life (D1389).
  DELETE FROM hostel_mess_ratings WHERE institution_id = inst AND on_date < current_date - 365;
  GET DIAGNOSTICS n_ratings = ROW_COUNT;
  -- A decided room request has served its purpose once its term is long over; an open one is kept.
  DELETE FROM hostel_room_requests WHERE institution_id = inst AND status <> 'requested' AND created_at < now() - interval '730 days';
  GET DIAGNOSTICS n_requests = ROW_COUNT;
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
    'hostel_mess_ratings', n_ratings, 'hostel_room_requests', n_requests, 'hostel_ticket_photos', n_photos, 'hostel_tickets', n_tickets);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_hostel(uuid) FROM PUBLIC;
