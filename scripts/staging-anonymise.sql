-- Anonymise a restored copy for staging (P1-11, decision 389). Run as the owner, in one
-- transaction: PGOPTIONS='-c campusos.anonymise=staging' psql -1 -f this-file.
-- Never on production: it overwrites every person.
DO $$
BEGIN
  IF coalesce(current_setting('campusos.anonymise', true), '') <> 'staging' THEN
    RAISE EXCEPTION 'refusing to anonymise: set campusos.anonymise=staging';
  END IF;
END $$;

-- Offline work (P2-34): device keys, and waiting entries with names and amounts. None is copied.
DELETE FROM public.offline_held;
DELETE FROM public.offline_devices;

CREATE TEMP TABLE staging_people ON COMMIT DROP AS
  SELECT id FROM public.users WHERE erased_at IS NULL;

UPDATE public.users SET erased_at = now() WHERE id IN (SELECT id FROM staging_people);
-- Both functions work per institution: forget_credentials needs app.institution_id set to the person's.
DO $$
DECLARE u record;
BEGIN
  FOR u IN SELECT id, institution_id FROM public.users LOOP
    PERFORM public.campusos_erase_subject(u.id);
    IF u.institution_id IS NOT NULL THEN
      PERFORM set_config('app.institution_id', u.institution_id::text, true);
      PERFORM public.campusos_forget_credentials(u.id);
    END IF;
  END LOOP;
  PERFORM set_config('app.institution_id', '', true);
END $$;
-- Staging needs no production sign-in at all; this also covers people without an institution.
DELETE FROM public.sessions;
DELETE FROM public.accounts;
UPDATE public.users
   SET name = 'Person ' || left(id, 8),
       email = 'person+' || id || '@staging.invalid',
       "emailVerified" = NULL, image = NULL, date_of_birth = NULL, erased_at = NULL
 WHERE id IN (SELECT id FROM staging_people);
UPDATE public.users SET email = 'person+' || id || '@staging.invalid' WHERE id NOT IN (SELECT id FROM staging_people);

-- Assistant events are a disposable trail of production questions (P2-25a1): none is copied.
TRUNCATE public.assistant_events;
DELETE FROM public.device_tokens;
-- The assistant's proposals carry text from the records (P2-31): none is copied, the agents are off, and a request
-- that waited for one of them is closed.
UPDATE public.workflow_requests SET status = 'withdrawn', closed_at = now() WHERE doc_type LIKE 'ai\_%' AND status IN ('pending', 'approved');
DELETE FROM public.ai_proposals;
DELETE FROM public.ai_runs;
UPDATE public.ai_settings SET enabled = false;
DELETE FROM public."verificationToken";
-- An invitation nobody accepted is linked to no user, so the erasure never reached it.
UPDATE public.invitations SET email = 'person+' || id || '@staging.invalid';

-- POS guests (P2-24c). The module may not be installed, and a statement is only planned when it runs.
DO $$
BEGIN
  IF to_regclass('public.pos_guests') IS NOT NULL THEN
    -- The points ledger goes with the profile and the orders forget the guest, as an erasure does.
    DELETE FROM public.pos_guests;
    -- An open delivery order must keep a name, phone and address.
    UPDATE public.pos_orders
       SET guest_name = CASE WHEN guest_name IS NOT NULL THEN 'Guest' END,
           guest_phone = CASE WHEN guest_phone IS NOT NULL THEN '9000000000' END,
           guest_address = CASE WHEN guest_address IS NOT NULL THEN 'Staging address' END
     WHERE guest_name IS NOT NULL OR guest_phone IS NOT NULL OR guest_address IS NOT NULL;
    UPDATE public.pos_receipt_emails SET address = NULL, status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END
     WHERE address IS NOT NULL;
  END IF;
  IF to_regclass('public.pos_table_orders') IS NOT NULL THEN
    UPDATE public.pos_table_orders SET guest_name = NULL WHERE guest_name IS NOT NULL;
  END IF;
END $$;

SET LOCAL session_replication_role = replica;
-- Offline billing releases (P2-24b): the reason is staff-written text. Its tables refuse updates, hence the role above.
DO $$
BEGIN
  IF to_regclass('public.pos_offline_leases') IS NOT NULL THEN
    UPDATE public.pos_offline_leases SET release_reason = 'redacted for staging' WHERE release_reason IS NOT NULL;
    UPDATE public.pos_offline_lost SET reason = 'redacted for staging';
  END IF;
END $$;
UPDATE public.audit_log SET detail = NULL, actor_email = NULL, reason = 'redacted for staging';
UPDATE public.platform_audit_log SET detail = NULL, actor_email = NULL, reason = 'redacted for staging';
-- A teacher's words name people, and a withdrawn post is final, so its triggers are off here too.
DO $$
BEGIN
  IF to_regclass('public.learn_posts') IS NOT NULL THEN
    UPDATE public.learn_posts SET title = 'Removed for staging', body = '', link_url = NULL,
      withdraw_reason = CASE WHEN withdraw_reason IS NOT NULL THEN 'removed for staging' END;
  END IF;
  IF to_regclass('public.learn_submissions') IS NOT NULL THEN
    UPDATE public.learn_submissions SET body = 'Removed for staging', feedback = CASE WHEN feedback IS NOT NULL THEN 'Removed for staging' END;
  END IF;
END $$;
-- Staff training (P2-39 g): titles, texts, links, groups, names, notes and reasons are all typed by people. A closed
-- training and a finished record are final, so this runs with the triggers off too.
DO $$
BEGIN
  IF to_regclass('public.learn_enrolments') IS NOT NULL THEN
    UPDATE public.learn_spaces SET title = 'Training' WHERE kind = 'training';
    UPDATE public.learn_trainings SET body = '', link_url = NULL;
    DELETE FROM public.learn_training_groups;
    UPDATE public.learn_enrolments SET person_name = 'Person', note = CASE WHEN note IS NOT NULL THEN 'removed' END,
      cancel_reason = CASE WHEN cancel_reason IS NOT NULL THEN 'removed for staging' END;
  END IF;
END $$;
SET LOCAL session_replication_role = origin;

-- A copy must not be able to take money (P2-20, D2643): no gateway keys, every connection stopped.
DO $$
BEGIN
  IF to_regclass('public.payments_connections') IS NOT NULL THEN
    -- The name of a connection and the closing note of a payment are typed by a person (NEW-2302).
    EXECUTE 'UPDATE public.payments_connections SET sealed = NULL, sealed_pending = NULL, settings_pending = NULL, state = ''stopped'', label = ''Staging connection''';
    EXECUTE 'UPDATE public.payments_captures SET resolution = ''redacted for staging'' WHERE resolution IS NOT NULL';
    -- The token opens production's pay page and checkout_url a real checkout.
    EXECUTE 'UPDATE public.payments_attempts SET token = gen_random_uuid()::text, checkout_url = NULL, next_check_at = NULL';
  END IF;
END $$;
