-- P2-28b: chat attachments in the document store (decision 1961). Chat owns these rows; documents never lists or serves them.
-- campusos:contract widens three CHECK constraints and the immutability guard for chat attachments
-- Rollback (owner, dump first). Nothing else depends on the new values:
--   1. ALTER TABLE public.documents_files DISABLE TRIGGER documents_file_guard;
--      DELETE FROM public.documents_files WHERE scope = 'chat';
--      ALTER TABLE public.documents_files ENABLE TRIGGER documents_file_guard;
--   2. ALTER TABLE public.documents_files DROP CONSTRAINT documents_files_kind, DROP CONSTRAINT documents_files_scope,
--        DROP CONSTRAINT documents_files_kind_scope, DROP CONSTRAINT documents_files_media, DROP CONSTRAINT documents_files_size;
--      ALTER TABLE public.documents_files
--        ADD CONSTRAINT documents_files_kind_check CHECK (kind IN ('record','offer','contract','agreement')),
--        ADD CONSTRAINT documents_files_scope_check CHECK (scope IN ('office','student_academic','signer')),
--        ADD CONSTRAINT documents_files_check CHECK ((kind='record')=(scope<>'signer')),
--        ADD CONSTRAINT documents_files_media_type_check CHECK (media_type IN ('application/pdf','image/png','image/jpeg')),
--        ADD CONSTRAINT documents_files_body_check CHECK (octet_length(body) BETWEEN 1 AND 5242880);
--   3. Re-run the CREATE FUNCTION texts of documents_file_guard(), dpdp_subject.erase_documents(text) and
--      dpdp_retention.purge_documents(uuid) from 0000_document_store.sql as CREATE OR REPLACE.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.documents_files WHERE scope = 'chat') THEN RAISE EXCEPTION 'chat attachments already exist'; END IF;
END $$;
--> statement-breakpoint
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'public.documents_files'::regclass AND contype = 'c' LOOP
    IF c.def LIKE '%kind = ANY%' OR c.def LIKE '%scope = ANY%' OR c.def LIKE '%media_type = ANY%'
       OR c.def LIKE '%octet_length(body)%' OR c.def LIKE '%(kind = ''record''::text) = (scope <> ''signer''::text)%' THEN
      EXECUTE format('ALTER TABLE public.documents_files DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE public.documents_files
  ADD CONSTRAINT documents_files_kind CHECK (kind IN ('record','offer','contract','agreement','attachment')),
  ADD CONSTRAINT documents_files_scope CHECK (scope IN ('office','student_academic','signer','chat')),
  ADD CONSTRAINT documents_files_kind_scope CHECK ((kind = 'attachment') = (scope = 'chat') AND (scope = 'chat' OR (kind = 'record') = (scope <> 'signer'))),
  ADD CONSTRAINT documents_files_media CHECK (media_type IN ('application/pdf','image/png','image/jpeg')
    OR (scope = 'chat' AND media_type IN ('image/webp','text/plain',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'))),
  ADD CONSTRAINT documents_files_size CHECK (octet_length(body) BETWEEN 1 AND CASE WHEN scope = 'chat' THEN 10485760 ELSE 5242880 END);
--> statement-breakpoint
-- The 0000 guard with one branch first in DELETE: a chat attachment goes only with chat's purge or erasure (NEW-1010).
CREATE OR REPLACE FUNCTION public.documents_file_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=public,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id=NEW.subject_user_id
        AND u.institution_id=NEW.institution_id AND u.erased_at IS NULL
        AND (NEW.scope<>'student_academic' OR u.role='student'))
        OR NEW.sha256<>encode(sha256(NEW.body),'hex') THEN
      RAISE EXCEPTION 'invalid document subject or hash' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN
    IF OLD.scope='chat' THEN
      -- chat owns the lifecycle (NEW-1010): the owner (retention purge, institution delete), or an erased author's file in an
      -- unsafeguarded conversation (erase_chat, which deletes the file while its link still exists). Nothing else.
      IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN RETURN OLD; END IF;
      IF to_regclass('public.chat_attachments') IS NOT NULL THEN
        IF EXISTS (SELECT 1 FROM chat_attachments a
            JOIN chat_messages m ON (m.institution_id, m.id) = (a.institution_id, a.message_id)
            JOIN chat_conversations c ON (c.institution_id, c.id) = (m.institution_id, m.conversation_id)
            JOIN users u ON u.id = m.author_id
           WHERE (a.institution_id, a.document_id) = (OLD.institution_id, OLD.id) AND NOT c.safeguarded AND u.erased_at IS NOT NULL) THEN
          RETURN OLD;
        END IF;
      END IF;
      RAISE EXCEPTION 'chat attachments are kept until retention ends' USING ERRCODE='23514';
    END IF;
    IF pg_trigger_depth()>1 THEN RETURN OLD; END IF;
    IF EXISTS (SELECT 1 FROM documents_signatures s
      WHERE (s.institution_id,s.document_id)=(OLD.institution_id,OLD.id)) THEN
      IF OLD.retain_until<=clock_timestamp() THEN RETURN OLD; END IF;
    ELSIF (OLD.kind<>'record' AND OLD.created_at<=clock_timestamp()-interval '90 days') OR EXISTS (
      SELECT 1 FROM users u WHERE u.id=OLD.subject_user_id
        AND u.institution_id=OLD.institution_id AND u.erased_at IS NOT NULL
    ) THEN RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'stored document is immutable' USING ERRCODE='23514';
END $$;
--> statement-breakpoint
-- Documents' own erasure and nightly purge never touch chat attachments (NEW-943): chat's purge_chat and erase_chat do.
CREATE OR REPLACE FUNCTION dpdp_subject.erase_documents(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE n integer;
BEGIN
  DELETE FROM documents_files d WHERE d.subject_user_id=who AND d.scope<>'chat'
    AND EXISTS (SELECT 1 FROM users u WHERE u.id=who AND u.institution_id=d.institution_id AND u.erased_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM documents_signatures s WHERE (s.institution_id,s.document_id)=(d.institution_id,d.id));
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN jsonb_build_object('documents_files',n);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dpdp_retention.purge_documents(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE n integer; m integer;
BEGIN
  PERFORM 1 FROM documents_files d WHERE d.institution_id=inst AND d.scope<>'chat' AND (
    (d.kind<>'record' AND d.created_at<=now()-interval '90 days') OR d.retain_until<=now() OR EXISTS (
      SELECT 1 FROM documents_sign_requests r WHERE (r.institution_id,r.document_id)=(d.institution_id,d.id)
        AND r.status='pending' AND r.code_expires_at<=now())) ORDER BY d.id FOR UPDATE;
  UPDATE documents_sign_requests SET code_digest=NULL,recipient_digest=NULL,code_expires_at=NULL
    WHERE institution_id=inst AND status='pending' AND code_expires_at<=now();
  GET DIAGNOSTICS m=ROW_COUNT;
  DELETE FROM documents_files d WHERE d.institution_id=inst AND d.scope<>'chat' AND (
    (d.retain_until<=now() AND EXISTS (
      SELECT 1 FROM documents_signatures s WHERE (s.institution_id,s.document_id)=(d.institution_id,d.id))) OR
    (d.kind<>'record' AND d.created_at<=now()-interval '90 days' AND NOT EXISTS (
      SELECT 1 FROM documents_signatures s WHERE (s.institution_id,s.document_id)=(d.institution_id,d.id))));
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN jsonb_build_object('documents_files',n,'documents_challenges',m);
END $$;
