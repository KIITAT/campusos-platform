-- P2-39 e, part A: units, pages, links and "I have read this" (D2940 to D2945).
-- Rollback (owner, dump first):
--   DROP FUNCTION dpdp_retention.purge_learning_material(uuid), dpdp_subject.erase_learning_material(text);
--   DROP TABLE learn_reads, learn_items, learn_units;
--   DROP FUNCTION learn_unit_guard(), learn_item_guard(), learn_read_guard();
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.learn_spaces') IS NULL OR to_regclass('public.learn_units') IS NOT NULL THEN
    RAISE EXCEPTION 'learning 0000 must be applied and the material migration must not'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.learn_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  space_id uuid NOT NULL,
  title text NOT NULL,
  position smallint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT learn_units_tenant_id UNIQUE (institution_id, id),
  CONSTRAINT learn_units_space FOREIGN KEY (institution_id, space_id) REFERENCES public.learn_spaces (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT learn_units_text CHECK (length(btrim(title)) BETWEEN 1 AND 120 AND position BETWEEN 1 AND 999));
--> statement-breakpoint
CREATE INDEX learn_units_order ON public.learn_units (space_id, position, created_at) WHERE removed_at IS NULL;
--> statement-breakpoint
CREATE TABLE public.learn_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  unit_id uuid NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  link_url text,
  position smallint NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  CONSTRAINT learn_items_tenant_id UNIQUE (institution_id, id),
  CONSTRAINT learn_items_unit FOREIGN KEY (institution_id, unit_id) REFERENCES public.learn_units (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT learn_items_text CHECK (length(btrim(title)) BETWEEN 1 AND 120 AND length(body) <= 20000 AND position BETWEEN 1 AND 999),
  CONSTRAINT learn_items_shape CHECK (
    (kind = 'page' AND link_url IS NULL AND length(btrim(body)) > 0)
    -- IS NOT NULL: without it a link with no address makes the whole rule unknown, which a CHECK lets through (NEW-2505).
    OR (kind = 'link' AND link_url IS NOT NULL AND link_url ~ '^https://' AND length(link_url) <= 2000 AND length(body) <= 1000)
    -- Removed long ago: the clean-up keeps the line and empties it (NEW-2542).
    OR (removed_at IS NOT NULL AND body = '' AND link_url IS NULL)));
--> statement-breakpoint
CREATE INDEX learn_items_order ON public.learn_items (unit_id, position, created_at) WHERE removed_at IS NULL;
--> statement-breakpoint
CREATE TABLE public.learn_reads (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, user_id),
  CONSTRAINT learn_reads_item FOREIGN KEY (institution_id, item_id) REFERENCES public.learn_items (institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE INDEX learn_reads_user ON public.learn_reads (user_id);
--> statement-breakpoint
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['learn_units','learn_items','learn_reads'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK
      (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.learn_unit_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a unit is removed, not deleted' USING ERRCODE = '23514', CONSTRAINT = 'learn_unit_kept';
  END IF;
  IF OLD.removed_at IS NOT NULL OR (NEW.id, NEW.institution_id, NEW.space_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.space_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a unit keeps its class, and a removed one is final' USING ERRCODE = '23514', CONSTRAINT = 'learn_unit_fixed';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_unit_guard BEFORE UPDATE OR DELETE ON public.learn_units FOR EACH ROW EXECUTE FUNCTION public.learn_unit_guard();
--> statement-breakpoint
CREATE FUNCTION public.learn_item_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'material is removed, not deleted' USING ERRCODE = '23514', CONSTRAINT = 'learn_item_kept';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM learn_units n WHERE n.id = NEW.unit_id AND n.institution_id = NEW.institution_id AND n.removed_at IS NULL) THEN
      RAISE EXCEPTION 'this unit was removed' USING ERRCODE = '23514', CONSTRAINT = 'learn_item_unit';
    END IF;
    NEW.revision := 1;
    RETURN NEW;
  END IF;
  -- The one change removed material takes: the clean-up, as the owner, empties it.
  IF OLD.removed_at IS NOT NULL AND NEW.title = 'Removed' AND NEW.body = '' AND NEW.link_url IS NULL
     AND to_jsonb(NEW) - 'title' - 'body' - 'link_url' = to_jsonb(OLD) - 'title' - 'body' - 'link_url'
     AND pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF OLD.removed_at IS NOT NULL OR (NEW.id, NEW.institution_id, NEW.unit_id, NEW.kind, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.unit_id, OLD.kind, OLD.created_at) THEN
    RAISE EXCEPTION 'material keeps its unit and kind, and removed material is final' USING ERRCODE = '23514', CONSTRAINT = 'learn_item_fixed';
  END IF;
  -- The order alone is not a new version.
  IF (NEW.title, NEW.body, NEW.link_url) IS DISTINCT FROM (OLD.title, OLD.body, OLD.link_url) THEN NEW.revision := OLD.revision + 1;
  ELSE NEW.revision := OLD.revision; END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_item_guard BEFORE INSERT OR UPDATE OR DELETE ON public.learn_items FOR EACH ROW EXECUTE FUNCTION public.learn_item_guard();
--> statement-breakpoint
CREATE FUNCTION public.learn_read_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE now_at integer;
BEGIN
  SELECT i.revision INTO now_at FROM learn_items i JOIN learn_units n ON n.id = i.unit_id
   WHERE i.id = NEW.item_id AND i.removed_at IS NULL AND n.removed_at IS NULL;
  IF now_at IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.user_id AND u.institution_id = NEW.institution_id
       AND u.role = 'student' AND u.erased_at IS NULL) THEN
    RAISE EXCEPTION 'only a current student confirms live material' USING ERRCODE = '23514', CONSTRAINT = 'learn_read_target';
  END IF;
  NEW.revision := now_at;
  NEW.read_at := clock_timestamp();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER learn_read_guard BEFORE INSERT OR UPDATE ON public.learn_reads FOR EACH ROW EXECUTE FUNCTION public.learn_read_guard();
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_learning_material(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer;
BEGIN
  DELETE FROM learn_reads r WHERE r.user_id = who AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.erased_at IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('learn_reads', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_learning_material(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_learning_material(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_learning_material(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; m integer;
BEGIN
  DELETE FROM learn_reads WHERE institution_id = inst AND read_at < now() - interval '400 days';
  GET DIAGNOSTICS n = ROW_COUNT;
  -- What went with its unit long ago is removed too.
  UPDATE learn_items i SET removed_at = u.removed_at FROM learn_units u
   WHERE u.id = i.unit_id AND i.institution_id = inst AND i.removed_at IS NULL AND u.removed_at < now() - interval '400 days';
  -- The words of removed pages and links go after 400 days, as the bytes of files do. The audit log keeps its own copy.
  UPDATE learn_items SET title = 'Removed', body = '', link_url = NULL
   WHERE institution_id = inst AND removed_at < now() - interval '400 days'
     AND (title, body, link_url) IS DISTINCT FROM ('Removed', '', NULL);
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN jsonb_build_object('learn_reads', n, 'learn_items', m);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_learning_material(uuid) FROM PUBLIC, campusos_app;
