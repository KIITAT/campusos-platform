-- P2-28a: chat conversations, messages, versions and change notifications (decisions 1950 to 1960).
-- campusos:contract the only TRUNCATE here is REVOKE TRUNCATE on new tables
-- Rollback (nothing else depends on these; keep the applied migration and dump first in production):
--   DROP FUNCTION dpdp_subject.erase_chat(text), dpdp_retention.purge_chat(uuid);
--   DROP TABLE chat_message_versions, chat_messages, chat_members, chat_conversations, chat_settings;
--   DROP FUNCTION chat_message_guard(), chat_version_guard(), chat_conversation_guard(), chat_owner_acts(regclass), chat_notify_message(), chat_notify_member();
DO $$ BEGIN
  IF to_regclass('public.chat_conversations') IS NOT NULL THEN RAISE EXCEPTION 'the chat tables already exist'; END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regnamespace('dpdp_retention') IS NULL
     OR to_regprocedure('public.campusos_erasure_allows(text, jsonb, jsonb, text[])') IS NULL THEN
    RAISE EXCEPTION 'core migrations 0012 and 0016 must be applied first'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.chat_settings (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  retention_days integer NOT NULL DEFAULT 365 CHECK (retention_days BETWEEN 30 AND 3650),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text REFERENCES public.users(id));
--> statement-breakpoint
CREATE TABLE public.chat_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('channel','private_channel','dm','group','guardian','meeting')),
  name text CHECK (name IS NULL OR length(btrim(name)) BETWEEN 1 AND 80),
  topic text CHECK (topic IS NULL OR length(topic) <= 250),
  created_by text NOT NULL REFERENCES public.users(id),
  student_id text REFERENCES public.users(id),
  dm_key text,
  safeguarded boolean NOT NULL DEFAULT false,
  last_seq bigint NOT NULL DEFAULT 0,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id),
  CHECK ((kind IN ('channel','private_channel')) = (name IS NOT NULL)),
  CHECK ((kind = 'guardian') = (student_id IS NOT NULL)),
  CHECK ((kind IN ('dm','guardian')) = (dm_key IS NOT NULL)),
  CHECK (kind <> 'guardian' OR safeguarded));
--> statement-breakpoint
CREATE UNIQUE INDEX chat_conversations_pair ON public.chat_conversations(institution_id, kind, dm_key) WHERE dm_key IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.chat_members (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE, conversation_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES public.users(id),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  last_read_seq bigint NOT NULL DEFAULT 0,
  notified_at timestamptz,
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (institution_id, conversation_id) REFERENCES public.chat_conversations(institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE INDEX chat_members_user ON public.chat_members(user_id);
--> statement-breakpoint
CREATE TABLE public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE, conversation_id uuid NOT NULL,
  seq bigint NOT NULL,
  author_id text NOT NULL REFERENCES public.users(id),
  thread_root_id uuid,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  version integer NOT NULL DEFAULT 1,
  edited_at timestamptz, deleted_at timestamptz, deleted_by text REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (conversation_id, seq),
  FOREIGN KEY (institution_id, conversation_id) REFERENCES public.chat_conversations(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, thread_root_id) REFERENCES public.chat_messages(institution_id, id) ON DELETE RESTRICT);
--> statement-breakpoint
CREATE INDEX chat_messages_search ON public.chat_messages USING gin (to_tsvector('simple', body));
--> statement-breakpoint
CREATE INDEX chat_messages_thread ON public.chat_messages(thread_root_id, seq) WHERE thread_root_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX chat_messages_age ON public.chat_messages(institution_id, created_at);
--> statement-breakpoint
CREATE INDEX chat_messages_author ON public.chat_messages(author_id);
--> statement-breakpoint
CREATE TABLE public.chat_message_versions (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE, message_id uuid NOT NULL, version integer NOT NULL,
  body text NOT NULL, replaced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, version),
  FOREIGN KEY (institution_id, message_id) REFERENCES public.chat_messages(institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_settings','chat_conversations','chat_members','chat_messages','chat_message_versions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING
      (institution_id=nullif(current_setting(''app.institution_id'',true),'''')::uuid) WITH CHECK
      (institution_id=nullif(current_setting(''app.institution_id'',true),'''')::uuid)',t||'_tenant_isolation',t);
  END LOOP;
END $$;
--> statement-breakpoint
-- The guards below trust no setting and no grant the application role can change: a delete passes only when the
-- acting role is (a member of) the table owner, which is the retention purge, an institution delete and nothing else.
CREATE FUNCTION public.chat_owner_acts(rel regclass) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = rel $$;
--> statement-breakpoint
CREATE FUNCTION public.chat_message_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  -- erasure may blank an unsafeguarded message to the erased marker and nothing else
  IF TG_OP = 'UPDATE' AND NEW.body = '[erased]'
     AND EXISTS (SELECT 1 FROM chat_conversations c WHERE (c.institution_id, c.id) = (OLD.institution_id, OLD.conversation_id) AND NOT c.safeguarded)
     AND public.campusos_erasure_allows(OLD.author_id, to_jsonb(OLD), to_jsonb(NEW), ARRAY['body']) THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' THEN
    IF public.chat_owner_acts(TG_RELID) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'chat messages are kept until retention ends' USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW.institution_id, NEW.conversation_id, NEW.seq, NEW.author_id, NEW.thread_root_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.conversation_id, OLD.seq, OLD.author_id, OLD.thread_root_id, OLD.created_at)
     OR (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.body IS DISTINCT FROM OLD.body)) THEN
    RAISE EXCEPTION 'chat message identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.body IS DISTINCT FROM OLD.body THEN
    INSERT INTO chat_message_versions(institution_id, message_id, version, body) VALUES (OLD.institution_id, OLD.id, OLD.version, OLD.body);
    NEW.version := OLD.version + 1; NEW.edited_at := clock_timestamp();
  ELSIF (NEW.version, NEW.edited_at) IS DISTINCT FROM (OLD.version, OLD.edited_at) THEN
    RAISE EXCEPTION 'chat message version is set by the edit only' USING ERRCODE = '23514';
  END IF;
  -- deleted_by is set once, together with deleted_at
  IF NEW.deleted_by IS DISTINCT FROM OLD.deleted_by
     AND NOT (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.deleted_by IS NOT NULL) THEN
    RAISE EXCEPTION 'chat message deleted_by is set with deleted_at only' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_message_guard BEFORE UPDATE OR DELETE ON public.chat_messages FOR EACH ROW EXECUTE FUNCTION public.chat_message_guard();
--> statement-breakpoint
-- The edit history is append-only for the application role: never updated; deleted only by the owner (retention purge,
-- institution delete) or for a blanked, unsafeguarded message of an erased person (erase_chat).
CREATE FUNCTION public.chat_version_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'chat message history is append-only' USING ERRCODE = '23514'; END IF;
  IF public.chat_owner_acts(TG_RELID) THEN RETURN OLD; END IF;
  IF EXISTS (SELECT 1 FROM chat_messages m JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
              JOIN users u ON u.id = m.author_id
             WHERE (m.institution_id, m.id) = (OLD.institution_id, OLD.message_id) AND NOT c.safeguarded AND m.body = '[erased]'
               AND u.erased_at IS NOT NULL) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'chat message history is kept until retention ends' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_version_guard BEFORE UPDATE OR DELETE ON public.chat_message_versions FOR EACH ROW EXECUTE FUNCTION public.chat_version_guard();
--> statement-breakpoint
-- A conversation is never deleted by the application role and never changes what it is; a safeguard only goes on.
CREATE FUNCTION public.chat_conversation_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.chat_owner_acts(TG_RELID) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'chat conversations are kept until retention ends' USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW.institution_id, NEW.kind, NEW.student_id, NEW.dm_key, NEW.created_by)
     IS DISTINCT FROM (OLD.id, OLD.institution_id, OLD.kind, OLD.student_id, OLD.dm_key, OLD.created_by)
     OR (OLD.safeguarded AND NOT NEW.safeguarded) THEN
    RAISE EXCEPTION 'a chat conversation keeps its kind, people and safeguard' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_conversation_guard BEFORE UPDATE OR DELETE ON public.chat_conversations FOR EACH ROW EXECUTE FUNCTION public.chat_conversation_guard();
--> statement-breakpoint
CREATE FUNCTION public.chat_notify_message() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('campusos_chat', json_build_object('i', NEW.institution_id, 'c', NEW.conversation_id, 's', NEW.seq,
    'k', CASE WHEN TG_OP = 'INSERT' THEN 'm' ELSE 'e' END)::text);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_notify_message AFTER INSERT OR UPDATE ON public.chat_messages FOR EACH ROW EXECUTE FUNCTION public.chat_notify_message();
--> statement-breakpoint
CREATE FUNCTION public.chat_notify_member() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE r record;
BEGIN
  IF TG_OP = 'INSERT' THEN r := NEW; ELSE r := OLD; END IF;
  PERFORM pg_notify('campusos_chat', json_build_object('i', r.institution_id, 'c', r.conversation_id, 's', 0,
    'k', CASE WHEN TG_OP = 'INSERT' THEN 'j' ELSE 'l' END, 'u', r.user_id)::text);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_notify_member AFTER INSERT OR DELETE ON public.chat_members FOR EACH ROW EXECUTE FUNCTION public.chat_notify_member();
--> statement-breakpoint
REVOKE TRUNCATE ON public.chat_settings, public.chat_conversations, public.chat_members, public.chat_messages, public.chat_message_versions FROM PUBLIC, campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.chat_settings, public.chat_conversations TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_members TO campusos_app;
--> statement-breakpoint
-- No DELETE on messages: they leave only by the retention purge, which runs as the database owner (NEW-990).
REVOKE DELETE ON public.chat_messages FROM PUBLIC, campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.chat_messages TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.chat_message_versions TO campusos_app;
--> statement-breakpoint
-- The history is never rewritten and conversations never deleted by the application role. The web host's migrate.mjs
-- repeats these two revokes after its blanket grant; the guards above hold even if a grant comes back.
REVOKE DELETE ON public.chat_conversations FROM PUBLIC, campusos_app;
--> statement-breakpoint
REVOKE UPDATE ON public.chat_message_versions FROM PUBLIC, campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_chat(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; v integer;
BEGIN
  UPDATE chat_messages m SET body = '[erased]' FROM chat_conversations c
   WHERE (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
     AND m.author_id = who AND NOT c.safeguarded AND m.body <> '[erased]'
     AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.institution_id = m.institution_id AND u.erased_at IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  DELETE FROM chat_message_versions v WHERE v.message_id IN (
    SELECT m.id FROM chat_messages m JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
     WHERE m.author_id = who AND NOT c.safeguarded AND m.body = '[erased]'
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.institution_id = m.institution_id AND u.erased_at IS NOT NULL));
  GET DIAGNOSTICS v = ROW_COUNT;
  RETURN jsonb_build_object('chat_messages', n, 'chat_message_versions', v);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_chat(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_chat(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_chat(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer := 0; k integer;
BEGIN
  -- replies first, then roots with no reply left
  DELETE FROM chat_messages m USING chat_conversations c
   WHERE c.institution_id = m.institution_id AND c.id = m.conversation_id AND m.institution_id = inst AND m.thread_root_id IS NOT NULL
     AND m.created_at < now() - make_interval(days => CASE WHEN c.safeguarded
       THEN greatest(coalesce((SELECT s.retention_days FROM chat_settings s WHERE s.institution_id = inst), 365), 365)
       ELSE coalesce((SELECT s.retention_days FROM chat_settings s WHERE s.institution_id = inst), 365) END);
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  DELETE FROM chat_messages m USING chat_conversations c
   WHERE c.institution_id = m.institution_id AND c.id = m.conversation_id AND m.institution_id = inst AND m.thread_root_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM chat_messages r WHERE r.institution_id = m.institution_id AND r.thread_root_id = m.id)
     AND m.created_at < now() - make_interval(days => CASE WHEN c.safeguarded
       THEN greatest(coalesce((SELECT s.retention_days FROM chat_settings s WHERE s.institution_id = inst), 365), 365)
       ELSE coalesce((SELECT s.retention_days FROM chat_settings s WHERE s.institution_id = inst), 365) END);
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  RETURN jsonb_build_object('chat_messages', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_chat(uuid) FROM PUBLIC, campusos_app;
