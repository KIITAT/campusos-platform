-- P2-39 d, part A: the teacher's file on a post, the space for files and its switch (D2920 to D2933).
-- Rollback (owner, dump first; before the rollback of the documents migration):
--   DROP FUNCTION dpdp_retention.purge_learning_files(uuid), dpdp_retention.free_learning_files(uuid), dpdp_subject.erase_learning_files(text);
--   DROP TABLE learn_files, learn_settings;  DROP FUNCTION learn_file_guard();
--   then the stored bytes, with step 1 of the rollback of the documents migration.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.learn_posts') IS NULL OR to_regclass('public.learn_files') IS NOT NULL THEN
    RAISE EXCEPTION 'learning 0000 must be applied and the files migration must not'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.learn_settings (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  teacher_files boolean NOT NULL DEFAULT false,
  file_quota_mb integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learn_settings_quota CHECK (file_quota_mb = 0 OR file_quota_mb BETWEEN 100 AND 51200));
--> statement-breakpoint
-- Exactly one parent. submission_id and item_id wait for the cuts that own them: each drops its "none yet" rule and adds its key.
CREATE TABLE public.learn_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  post_id uuid,
  submission_id uuid,
  item_id uuid,
  student_id text REFERENCES public.users(id) ON DELETE CASCADE,
  document_id uuid, -- no foreign key: documents may be absent, and this row outlives the bytes
  name text NOT NULL,
  media_type text NOT NULL,
  size_bytes integer NOT NULL,
  sha256 text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  freed_at timestamptz,
  CONSTRAINT learn_files_post FOREIGN KEY (institution_id, post_id) REFERENCES public.learn_posts (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT learn_files_parent CHECK (num_nonnulls(post_id, submission_id, item_id) = 1),
  CONSTRAINT learn_files_student CHECK ((submission_id IS NULL) = (student_id IS NULL)),
  CONSTRAINT learn_files_no_work_yet CHECK (submission_id IS NULL),
  CONSTRAINT learn_files_no_items_yet CHECK (item_id IS NULL),
  CONSTRAINT learn_files_text CHECK (length(btrim(name)) BETWEEN 1 AND 150 AND sha256 ~ '^[0-9a-f]{64}$' AND size_bytes BETWEEN 1 AND 10485760),
  CONSTRAINT learn_files_freed CHECK ((document_id IS NULL) = (freed_at IS NOT NULL)));
--> statement-breakpoint
CREATE UNIQUE INDEX learn_files_one_per_post ON public.learn_files (post_id) WHERE post_id IS NOT NULL AND removed_at IS NULL AND freed_at IS NULL;
--> statement-breakpoint
CREATE INDEX learn_files_stored ON public.learn_files (institution_id) WHERE document_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX learn_files_document ON public.learn_files (document_id) WHERE document_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX learn_files_student_idx ON public.learn_files (student_id) WHERE student_id IS NOT NULL;
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['learn_settings','learn_files'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.learn_file_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE is_owner boolean := pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE');
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF is_owner OR EXISTS (SELECT 1 FROM users u WHERE u.id = OLD.student_id AND u.erased_at IS NOT NULL) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a file is removed, not deleted' USING ERRCODE = '23514', CONSTRAINT = 'learn_file_kept';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- The application only marks a file as removed. The nightly clean-up, as the owner, frees the bytes.
    IF NOT is_owner AND ((to_jsonb(NEW) - 'removed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'removed_at')
        OR OLD.removed_at IS NOT NULL OR NEW.removed_at IS NULL) THEN
      RAISE EXCEPTION 'a stored file does not change' USING ERRCODE = '23514', CONSTRAINT = 'learn_file_fixed';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM documents_files d WHERE d.id = NEW.document_id AND d.institution_id = NEW.institution_id
       AND d.scope = 'learning' AND d.sha256 = NEW.sha256 AND d.media_type = NEW.media_type AND octet_length(d.body) = NEW.size_bytes)
     OR (NEW.student_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users u
       WHERE u.id = NEW.student_id AND u.institution_id = NEW.institution_id AND u.erased_at IS NULL))
     -- A student's file was uploaded by that student; what a whole class can open was never uploaded by a student.
     OR EXISTS (SELECT 1 FROM documents_files d JOIN users u ON u.id = d.subject_user_id WHERE d.id = NEW.document_id
       AND CASE WHEN NEW.student_id IS NULL THEN u.role = 'student' ELSE u.id <> NEW.student_id END) THEN
    RAISE EXCEPTION 'no such stored file' USING ERRCODE = '23514', CONSTRAINT = 'learn_file_target';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_file_guard BEFORE INSERT OR UPDATE OR DELETE ON public.learn_files FOR EACH ROW EXECUTE FUNCTION public.learn_file_guard();
--> statement-breakpoint
-- Its own function, not a new text of erase_learning: core calls every erase_* by name (core 0012), so no cut overwrites another's.
CREATE FUNCTION dpdp_subject.erase_learning_files(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL) THEN RETURN '{}'::jsonb; END IF;
  -- The bytes first: the document guard allows it only while the row that names the student exists.
  IF to_regclass('public.documents_files') IS NOT NULL THEN
    DELETE FROM documents_files d USING learn_files f WHERE f.student_id = who AND f.document_id = d.id AND d.scope = 'learning';
  END IF;
  DELETE FROM learn_files WHERE student_id = who;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('learn_files', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_learning_files(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_learning_files(text) TO campusos_app;
--> statement-breakpoint
-- Deletes every learning file no row points to: just freed, or left behind when a parent row was deleted.
-- Not named purge_, so core does not call it by itself; the clean-up of each later cut ends with it.
CREATE FUNCTION dpdp_retention.free_learning_files(inst uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM documents_files d WHERE d.institution_id = inst AND d.scope = 'learning'
     AND NOT EXISTS (SELECT 1 FROM learn_files f WHERE f.document_id = d.id);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.free_learning_files(uuid) FROM PUBLIC, campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_learning_files(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer;
BEGIN
  IF to_regclass('public.documents_files') IS NULL THEN RETURN jsonb_build_object('learn_files', 0); END IF;
  -- The lock every upload takes, so the sum an upload reads is never half cleaned.
  PERFORM pg_advisory_xact_lock(hashtextextended('learning:files:' || inst::text, 0));
  UPDATE learn_files f SET document_id = NULL, freed_at = now()
   WHERE f.institution_id = inst AND f.document_id IS NOT NULL
     AND (f.removed_at IS NOT NULL OR (f.post_id IS NOT NULL AND f.created_at < now() - interval '400 days'));
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM dpdp_retention.free_learning_files(inst);
  RETURN jsonb_build_object('learn_files', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_learning_files(uuid) FROM PUBLIC, campusos_app;
