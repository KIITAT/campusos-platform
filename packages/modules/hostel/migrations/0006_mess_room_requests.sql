-- P2-22d and P2-22e: the mess (menus, plans, subscriptions, rebates, ratings) and room requests
-- (change and swap requests, the room condition checklist and the damage charge).
--
-- Pre-flight: hostel 0005 (whose erase and purge functions, with the discipline step, this migration extends), hostel 0004 (the blocks, rooms and allocations these tables refer to) and core 0012 and
-- 0016 (dpdp_subject and dpdp_retention, which the privacy functions below replace). New tables only;
-- nothing existing is altered, so no data can violate a new constraint.
--
-- Rollback, in ONE transaction and functions first: the privacy functions go back to their 0005 bodies (re-run the
-- CREATE OR REPLACE FUNCTION statements of hostel 0005 for dpdp_subject.erase_hostel(text) and
-- dpdp_retention.purge_hostel(uuid)), and only then the drops (the 0006 purge function names hostel_mess_ratings, so a
-- drop on its own breaks purge_hostel). Undo 0008 first if it is applied:
--   DROP TABLE hostel_condition_checks; DROP TABLE hostel_room_requests;
--   DROP TABLE hostel_mess_ratings; DROP TABLE hostel_mess_rebates; DROP TABLE hostel_mess_subscriptions;
--   DROP TABLE hostel_mess_menu; DROP TABLE hostel_mess_plans; DROP TABLE hostel_messes;
-- Fee charges already raised for a mess plan or a damaged item stay in Fees (source module hostel);
-- cancel them there before dropping, or they bill a student for a subscription that no longer exists.
DO $$
BEGIN
  IF to_regclass('public.hostel_allocations') IS NULL OR to_regclass('public.hostel_discipline') IS NULL THEN
    RAISE EXCEPTION 'hostel migration 0005 must be applied first';
  END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regprocedure('public.campusos_erasure_allows(text, jsonb, jsonb, text[])') IS NULL THEN
    RAISE EXCEPTION 'core migration 0012 (dpdp_subject) must be applied first';
  END IF;
  IF to_regnamespace('dpdp_retention') IS NULL THEN
    RAISE EXCEPTION 'core migration 0016 (retention) must be applied first';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE hostel_messes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  -- Null: a campus mess serving every block.
  block_id uuid REFERENCES hostel_blocks(id) ON DELETE SET NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_messes_name CHECK (length(trim(name)) BETWEEN 2 AND 80)
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_messes_name_once ON hostel_messes (institution_id, lower(name));
--> statement-breakpoint
CREATE TABLE hostel_mess_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  mess_id uuid NOT NULL REFERENCES hostel_messes(id) ON DELETE CASCADE,
  name text NOT NULL,
  monthly_fee_paise bigint NOT NULL,
  meals text[] NOT NULL DEFAULT ARRAY['breakfast', 'lunch', 'snacks', 'dinner'],
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_mess_plans_name CHECK (length(trim(name)) BETWEEN 2 AND 60),
  CONSTRAINT hostel_mess_plans_fee CHECK (monthly_fee_paise > 0),
  CONSTRAINT hostel_mess_plans_meals CHECK (cardinality(meals) BETWEEN 1 AND 4 AND meals <@ ARRAY['breakfast', 'lunch', 'snacks', 'dinner'])
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_mess_plans_name_once ON hostel_mess_plans (mess_id, lower(name));
--> statement-breakpoint
CREATE TABLE hostel_mess_menu (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  mess_id uuid NOT NULL REFERENCES hostel_messes(id) ON DELETE CASCADE,
  -- ISO weekday: 1 Monday to 7 Sunday. A weekly menu, not a dated one (D1370).
  weekday smallint NOT NULL,
  meal text NOT NULL,
  diet text NOT NULL,
  items text NOT NULL,
  updated_by text REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_mess_menu_weekday CHECK (weekday BETWEEN 1 AND 7),
  CONSTRAINT hostel_mess_menu_meal CHECK (meal IN ('breakfast', 'lunch', 'snacks', 'dinner')),
  CONSTRAINT hostel_mess_menu_diet CHECK (diet IN ('veg', 'non_veg', 'jain')),
  CONSTRAINT hostel_mess_menu_items CHECK (length(trim(items)) BETWEEN 2 AND 300)
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_mess_menu_slot ON hostel_mess_menu (mess_id, weekday, meal, diet);
--> statement-breakpoint
CREATE TABLE hostel_mess_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES hostel_mess_plans(id) ON DELETE RESTRICT,
  diet text NOT NULL DEFAULT 'veg',
  from_on date NOT NULL,
  -- Exclusive, as a stay's end is in Fees: the last day eaten is the day before. Null while open.
  to_on date,
  created_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_mess_subs_diet CHECK (diet IN ('veg', 'non_veg', 'jain')),
  CONSTRAINT hostel_mess_subs_dates CHECK (to_on IS NULL OR to_on >= from_on)
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_mess_subs_one_open ON hostel_mess_subscriptions (student_id) WHERE to_on IS NULL;
--> statement-breakpoint
CREATE INDEX hostel_mess_subs_plan ON hostel_mess_subscriptions (plan_id);
--> statement-breakpoint
CREATE TABLE hostel_mess_rebates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL REFERENCES hostel_mess_subscriptions(id) ON DELETE CASCADE,
  from_on date NOT NULL,
  to_on date NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'requested',
  -- Worked out when approved; recorded, and posted to Fees only once Fees has a credit note (D1376).
  amount_paise bigint,
  decided_by text REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_mess_rebates_dates CHECK (to_on >= from_on AND to_on - from_on < 31),
  CONSTRAINT hostel_mess_rebates_status CHECK (status IN ('requested', 'approved', 'refused', 'cancelled')),
  CONSTRAINT hostel_mess_rebates_reason CHECK (length(trim(reason)) >= 5),
  CONSTRAINT hostel_mess_rebates_amount CHECK ((status = 'approved') = (amount_paise IS NOT NULL) AND (amount_paise IS NULL OR amount_paise >= 0))
);
--> statement-breakpoint
CREATE INDEX hostel_mess_rebates_student ON hostel_mess_rebates (student_id, from_on);
--> statement-breakpoint
CREATE INDEX hostel_mess_rebates_open ON hostel_mess_rebates (institution_id) WHERE status = 'requested';
--> statement-breakpoint
CREATE TABLE hostel_mess_ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mess_id uuid NOT NULL REFERENCES hostel_messes(id) ON DELETE CASCADE,
  on_date date NOT NULL,
  meal text NOT NULL,
  stars smallint NOT NULL,
  comment text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_mess_ratings_meal CHECK (meal IN ('breakfast', 'lunch', 'snacks', 'dinner')),
  CONSTRAINT hostel_mess_ratings_stars CHECK (stars BETWEEN 1 AND 5),
  CONSTRAINT hostel_mess_ratings_comment CHECK (comment IS NULL OR length(comment) BETWEEN 1 AND 300)
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_mess_ratings_once ON hostel_mess_ratings (student_id, on_date, meal);
--> statement-breakpoint
CREATE INDEX hostel_mess_ratings_mess ON hostel_mess_ratings (mess_id, on_date);
--> statement-breakpoint
CREATE TABLE hostel_room_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  reason text NOT NULL,
  from_allocation_id uuid NOT NULL REFERENCES hostel_allocations(id) ON DELETE CASCADE,
  preferred_block_id uuid REFERENCES hostel_blocks(id) ON DELETE SET NULL,
  preferred_room_id uuid REFERENCES hostel_rooms(id) ON DELETE SET NULL,
  -- A swap: the resident asked, who must accept before a warden decides.
  peer_id text REFERENCES users(id) ON DELETE SET NULL,
  peer_allocation_id uuid REFERENCES hostel_allocations(id) ON DELETE SET NULL,
  peer_status text,
  status text NOT NULL DEFAULT 'requested',
  decided_by text REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_room_requests_kind CHECK (kind IN ('change', 'swap')),
  CONSTRAINT hostel_room_requests_status CHECK (status IN ('requested', 'approved', 'refused', 'cancelled')),
  CONSTRAINT hostel_room_requests_peer_status CHECK (peer_status IS NULL OR peer_status IN ('pending', 'accepted', 'declined')),
  CONSTRAINT hostel_room_requests_swap_shape CHECK ((kind = 'swap') = (peer_status IS NOT NULL) AND (kind = 'swap' OR peer_id IS NULL)),
  CONSTRAINT hostel_room_requests_reason CHECK (length(trim(reason)) >= 5),
  CONSTRAINT hostel_room_requests_decided CHECK ((status = 'requested') = (decided_at IS NULL) OR status = 'cancelled')
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_room_requests_one_open ON hostel_room_requests (student_id) WHERE status = 'requested';
--> statement-breakpoint
CREATE INDEX hostel_room_requests_peer ON hostel_room_requests (peer_id) WHERE status = 'requested';
--> statement-breakpoint
CREATE INDEX hostel_room_requests_queue ON hostel_room_requests (institution_id, created_at) WHERE status = 'requested';
--> statement-breakpoint
CREATE TABLE hostel_condition_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  allocation_id uuid NOT NULL REFERENCES hostel_allocations(id) ON DELETE CASCADE,
  -- Kept beside the allocation so erasing a person does not need a join.
  student_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  phase text NOT NULL,
  item text NOT NULL,
  condition text NOT NULL,
  note text,
  recorded_by text REFERENCES users(id) ON DELETE SET NULL,
  -- A damage charge raised through Fees for this line, once (D1385).
  damage_paise bigint,
  damage_reason text,
  damage_charged_by text REFERENCES users(id) ON DELETE SET NULL,
  damage_charged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hostel_condition_phase CHECK (phase IN ('check_in', 'check_out')),
  CONSTRAINT hostel_condition_item CHECK (length(trim(item)) BETWEEN 2 AND 60),
  CONSTRAINT hostel_condition_condition CHECK (condition IN ('good', 'fair', 'damaged')),
  CONSTRAINT hostel_condition_note CHECK (note IS NULL OR length(note) BETWEEN 1 AND 300),
  CONSTRAINT hostel_condition_damage CHECK (damage_paise IS NULL OR (damage_paise > 0 AND condition = 'damaged' AND phase = 'check_out'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX hostel_condition_once ON hostel_condition_checks (allocation_id, phase, lower(item));
--> statement-breakpoint
ALTER TABLE hostel_messes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_mess_plans ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_mess_menu ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_mess_subscriptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_mess_ratings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_room_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE hostel_condition_checks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "hostel_messes_tenant_isolation" ON "hostel_messes" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_mess_plans_tenant_isolation" ON "hostel_mess_plans" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_mess_menu_tenant_isolation" ON "hostel_mess_menu" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_mess_subscriptions_tenant_isolation" ON "hostel_mess_subscriptions" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_mess_rebates_tenant_isolation" ON "hostel_mess_rebates" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_mess_ratings_tenant_isolation" ON "hostel_mess_ratings" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_room_requests_tenant_isolation" ON "hostel_room_requests" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "hostel_condition_checks_tenant_isolation" ON "hostel_condition_checks" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
-- Privacy: erase and purge for the new tables (D1388, D1389). The earlier steps are hostel 0005's.
--   hostel_mess_ratings: comment becomes NULL (the stars stay, as a figure about a meal, not a person).
--   hostel_mess_rebates: reason and decision_note become [erased] / NULL.
--   hostel_room_requests: reason and decision_reason become [erased]. A request that names someone else as the
--     swap partner keeps only the id; the partner's own erase clears the reason they were named in no row.
--   hostel_condition_checks: note and damage_reason become NULL / [erased]; the line and its amount stay (a charge in Fees refers to it).
--   hostel_mess_subscriptions: kept; they are the basis of a fee charge.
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
  RETURN jsonb_build_object(
    'hostel_leaves', n_hostel_leaves, 'hostel_check_ins', n_hostel_check_ins, 'hostel_visitors', n_hostel_visitors,
    'hostel_presence_log', n_hostel_presence_log, 'hostel_curfew_cases', n_hostel_curfew_cases, 'hostel_late_passes', n_hostel_late_passes,
    'hostel_mess_ratings', n_hostel_mess_ratings, 'hostel_mess_rebates', n_hostel_mess_rebates,
    'hostel_room_requests', n_hostel_room_requests, 'hostel_condition_checks', n_hostel_condition_checks,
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
  n_ratings integer;
  n_requests integer;
  n_discipline integer;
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
  RETURN jsonb_build_object('hostel_presence_log', n_log, 'hostel_curfew_cases', n_cases, 'hostel_late_passes', n_passes, 'hostel_discipline', n_discipline,
    'hostel_mess_ratings', n_ratings, 'hostel_room_requests', n_requests);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_hostel(uuid) FROM PUBLIC;
