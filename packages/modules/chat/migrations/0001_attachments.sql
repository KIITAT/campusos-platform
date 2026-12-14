-- P2-28b: chat attachments, and erasure and purge that reach them (decisions 1957, 1961).
-- campusos:contract the only TRUNCATE here is REVOKE TRUNCATE on a new table
-- Rollback (owner, dump first; the files themselves are rows of documents_files with scope 'chat', delete them first):
--   DELETE FROM documents_files WHERE scope = 'chat' (with documents 0001 applied);
--   DROP TABLE public.chat_attachments; DROP FUNCTION public.chat_attachment_guard();
--   then re-run the CREATE FUNCTION texts of dpdp_subject.erase_chat(text) and dpdp_retention.purge_chat(uuid)
--   from 0000_chat.sql as CREATE OR REPLACE.
DO $$ BEGIN
  IF to_regclass('public.chat_attachments') IS NOT NULL THEN RAISE EXCEPTION 'the chat attachments table already exists'; END IF;
  IF to_regclass('public.chat_messages') IS NULL THEN RAISE EXCEPTION 'chat 0000 must be applied first'; END IF;
END $$;
--> statement-breakpoint
-- The file itself is a documents_files row (scope 'chat'); this table says which message carries it and what it was called.
-- No foreign key to documents: chat works on a hub where documents was never installed (it simply has no attachments).
CREATE TABLE public.chat_attachments (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  document_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 140),
  PRIMARY KEY (message_id, document_id),
  FOREIGN KEY (institution_id, message_id) REFERENCES public.chat_messages(institution_id, id) ON DELETE CASCADE);
--> statement-breakpoint
CREATE INDEX chat_attachments_document ON public.chat_attachments(document_id);
--> statement-breakpoint
ALTER TABLE public.chat_attachments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY chat_attachments_tenant_isolation ON public.chat_attachments TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE TRUNCATE ON public.chat_attachments FROM PUBLIC, campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.chat_attachments TO campusos_app;
--> statement-breakpoint
-- The files are part of the kept record (NEW-1010): never updated; deleted only by the owner (retention purge, institution
-- delete) or for an erased author's message in an unsafeguarded conversation (erase_chat). The web host's migrate.mjs
-- revokes UPDATE after its blanket grant; this guard holds even if the grant comes back.
CREATE FUNCTION public.chat_attachment_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'chat attachments are kept as sent' USING ERRCODE = '23514'; END IF;
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
  IF EXISTS (SELECT 1 FROM chat_messages m JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
              JOIN users u ON u.id = m.author_id
             WHERE (m.institution_id, m.id) = (OLD.institution_id, OLD.message_id) AND NOT c.safeguarded AND u.erased_at IS NOT NULL) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'chat attachments are kept until retention ends' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER chat_attachment_guard BEFORE UPDATE OR DELETE ON public.chat_attachments FOR EACH ROW EXECUTE FUNCTION public.chat_attachment_guard();
--> statement-breakpoint
-- Erasure: the files and names of the person's messages in unsafeguarded conversations go with the text; a safeguarded
-- conversation keeps its messages and so its files until retention ends. The channels and groups the person opened lose
-- their free-text label and topic (NEW-996); the conversation rows stay.
CREATE OR REPLACE FUNCTION dpdp_subject.erase_chat(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer; v integer; f integer := 0; l integer;
BEGIN
  IF EXISTS (SELECT 1 FROM chat_attachments) THEN
    DELETE FROM documents_files d WHERE d.scope = 'chat' AND d.id IN (
      SELECT a.document_id FROM chat_attachments a
        JOIN chat_messages m ON (m.institution_id, m.id) = (a.institution_id, a.message_id)
        JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
       WHERE m.author_id = who AND NOT c.safeguarded
         AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.institution_id = m.institution_id AND u.erased_at IS NOT NULL));
    DELETE FROM chat_attachments a USING chat_messages m, chat_conversations c
     WHERE (m.institution_id, m.id) = (a.institution_id, a.message_id)
       AND (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
       AND m.author_id = who AND NOT c.safeguarded
       AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.institution_id = m.institution_id AND u.erased_at IS NOT NULL);
    GET DIAGNOSTICS f = ROW_COUNT;
  END IF;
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
  UPDATE chat_conversations c SET topic = NULL, name = CASE WHEN c.kind IN ('channel', 'private_channel') THEN '[erased]' ELSE c.name END
   WHERE c.created_by = who AND NOT c.safeguarded AND c.kind IN ('channel', 'private_channel', 'group')
     AND (c.topic IS NOT NULL OR (c.kind <> 'group' AND c.name <> '[erased]'))
     AND EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.institution_id = c.institution_id AND u.erased_at IS NOT NULL);
  GET DIAGNOSTICS l = ROW_COUNT;
  RETURN jsonb_build_object('chat_messages', n, 'chat_message_versions', v, 'chat_attachments', f, 'chat_channel_labels', l);
END $$;
--> statement-breakpoint
-- Retention: a purged message takes its files with it (replies first, then roots with no reply left, as before).
CREATE OR REPLACE FUNCTION dpdp_retention.purge_chat(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE n integer := 0; k integer; f integer := 0; g integer;
        rd integer := coalesce((SELECT s.retention_days FROM chat_settings s WHERE s.institution_id = inst), 365);
BEGIN
  IF EXISTS (SELECT 1 FROM chat_attachments WHERE institution_id = inst) THEN
    DELETE FROM documents_files d WHERE d.scope = 'chat' AND d.institution_id = inst AND d.id IN (
      SELECT a.document_id FROM chat_attachments a
        JOIN chat_messages m ON (m.institution_id, m.id) = (a.institution_id, a.message_id)
        JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
       WHERE m.institution_id = inst AND m.thread_root_id IS NOT NULL
         AND m.created_at < now() - make_interval(days => CASE WHEN c.safeguarded THEN greatest(rd, 365) ELSE rd END));
    GET DIAGNOSTICS f = ROW_COUNT;
  END IF;
  DELETE FROM chat_messages m USING chat_conversations c
   WHERE c.institution_id = m.institution_id AND c.id = m.conversation_id AND m.institution_id = inst AND m.thread_root_id IS NOT NULL
     AND m.created_at < now() - make_interval(days => CASE WHEN c.safeguarded THEN greatest(rd, 365) ELSE rd END);
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  IF EXISTS (SELECT 1 FROM chat_attachments WHERE institution_id = inst) THEN
    DELETE FROM documents_files d WHERE d.scope = 'chat' AND d.institution_id = inst AND d.id IN (
      SELECT a.document_id FROM chat_attachments a
        JOIN chat_messages m ON (m.institution_id, m.id) = (a.institution_id, a.message_id)
        JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
       WHERE m.institution_id = inst AND m.thread_root_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM chat_messages r WHERE r.institution_id = m.institution_id AND r.thread_root_id = m.id)
         AND m.created_at < now() - make_interval(days => CASE WHEN c.safeguarded THEN greatest(rd, 365) ELSE rd END));
    GET DIAGNOSTICS g = ROW_COUNT; f := f + g;
  END IF;
  DELETE FROM chat_messages m USING chat_conversations c
   WHERE c.institution_id = m.institution_id AND c.id = m.conversation_id AND m.institution_id = inst AND m.thread_root_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM chat_messages r WHERE r.institution_id = m.institution_id AND r.thread_root_id = m.id)
     AND m.created_at < now() - make_interval(days => CASE WHEN c.safeguarded THEN greatest(rd, 365) ELSE rd END);
  GET DIAGNOSTICS k = ROW_COUNT; n := n + k;
  RETURN jsonb_build_object('chat_messages', n, 'chat_attachments', f);
END $$;
