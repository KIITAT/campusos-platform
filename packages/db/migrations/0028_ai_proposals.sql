-- P2-31b: the switch, the runs and the proposals (D2525 to D2529, D2531, D2538, D2539).
-- Rollback, as the owner, after the code is gone, after the rollback of every module migration that added an ai_
-- document type, and with no request of such a type open (needs a contract line; the indented lines are the statements):
--   DROP TABLE public.ai_proposals, public.ai_runs, public.ai_settings;
--   DROP FUNCTION public.campusos_ai_proposal_guard(), public.campusos_ai_proposal_audit();
--   ALTER TABLE public.workflow_doc_types DROP COLUMN decide_in_module;
--   DELETE FROM public.ai_read_allowlist WHERE module_id = 'core';
--   SELECT public.campusos_ai_apply();
--   DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798022516267; -- the journal's "when" of this file
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
BEGIN
  IF to_regproc('public.campusos_ai_apply') IS NULL THEN
    RAISE EXCEPTION 'ai_proposals pre-flight failed: apply the ai_actor migration first';
  END IF;
  IF to_regclass('public.ai_settings') IS NOT NULL OR to_regclass('public.ai_runs') IS NOT NULL
     OR to_regclass('public.ai_proposals') IS NOT NULL THEN
    RAISE EXCEPTION 'ai_proposals pre-flight failed: one of its tables already exists';
  END IF;
  IF EXISTS (SELECT 1 FROM public.workflow_doc_types WHERE doc_type LIKE 'ai\_%') THEN
    RAISE EXCEPTION 'ai_proposals pre-flight failed: a document type beginning with ai_ already exists';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.workflow_doc_types ADD COLUMN decide_in_module boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE public.ai_settings (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  agent text NOT NULL CONSTRAINT ai_settings_agent CHECK (agent ~ '^[a-z][a-z_]{2,36}$'),
  enabled boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (institution_id, agent)
);
--> statement-breakpoint
CREATE TABLE public.ai_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  agent text NOT NULL CONSTRAINT ai_runs_agent CHECK (agent ~ '^[a-z][a-z_]{2,36}$'),
  trigger_kind text NOT NULL CONSTRAINT ai_runs_trigger CHECK (trigger_kind IN ('person', 'schedule')),
  started_by text NOT NULL REFERENCES public.users(id),
  code_version text NOT NULL CONSTRAINT ai_runs_code CHECK (length(code_version) BETWEEN 1 AND 60),
  model text CONSTRAINT ai_runs_model CHECK (length(model) BETWEEN 1 AND 100),
  model_digest text CONSTRAINT ai_runs_model_digest CHECK (model_digest ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'running' CONSTRAINT ai_runs_status CHECK (status IN ('running', 'finished', 'failed')),
  outcome text CONSTRAINT ai_runs_outcome CHECK (outcome ~ '^[a-z_]{1,40}$'),
  proposals integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (institution_id, id),
  CONSTRAINT ai_runs_model_pair CHECK ((model IS NULL) = (model_digest IS NULL)),
  CONSTRAINT ai_runs_ended CHECK ((status = 'running') = (finished_at IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX ai_runs_one_running ON public.ai_runs (institution_id, agent) WHERE status = 'running';
--> statement-breakpoint
CREATE TABLE public.ai_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  kind text NOT NULL CONSTRAINT ai_proposals_kind CHECK (kind ~ '^ai_[a-z][a-z_]{2,36}$'),
  subject text NOT NULL CONSTRAINT ai_proposals_subject CHECK (length(subject) BETWEEN 1 AND 100),
  inputs jsonb NOT NULL CONSTRAINT ai_proposals_inputs CHECK (jsonb_typeof(inputs) = 'array' AND octet_length(inputs::text) <= 65536),
  inputs_digest text NOT NULL CONSTRAINT ai_proposals_digest CHECK (inputs_digest ~ '^[0-9a-f]{64}$'),
  command jsonb NOT NULL CONSTRAINT ai_proposals_command CHECK (jsonb_typeof(command) = 'object' AND octet_length(command::text) <= 16384),
  reason text NOT NULL CONSTRAINT ai_proposals_reason CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  code_version text NOT NULL CONSTRAINT ai_proposals_code CHECK (length(code_version) BETWEEN 1 AND 60),
  status text NOT NULL DEFAULT 'new' CONSTRAINT ai_proposals_status
    CHECK (status IN ('new', 'waiting', 'carried_out', 'refused', 'stale', 'withdrawn', 'invalid')),
  request_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  FOREIGN KEY (institution_id, run_id) REFERENCES public.ai_runs (institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, request_id) REFERENCES public.workflow_requests (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_proposals_closed CHECK ((status IN ('new', 'waiting')) = (closed_at IS NULL)),
  CONSTRAINT ai_proposals_requested CHECK (status IN ('new', 'withdrawn', 'invalid') OR request_id IS NOT NULL)
);
--> statement-breakpoint
-- The same proposal once, unless the earlier one was overtaken by events (D2538).
CREATE UNIQUE INDEX ai_proposals_once ON public.ai_proposals (institution_id, kind, inputs_digest) WHERE status NOT IN ('withdrawn', 'stale', 'invalid');
--> statement-breakpoint
CREATE INDEX ai_proposals_run ON public.ai_proposals (institution_id, run_id);
--> statement-breakpoint
CREATE INDEX ai_proposals_open ON public.ai_proposals (institution_id, kind, subject) WHERE status IN ('new', 'waiting');
--> statement-breakpoint
ALTER TABLE public.ai_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ai_runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ai_proposals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY ai_settings_tenant ON public.ai_settings FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY ai_runs_see ON public.ai_runs FOR SELECT TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY ai_runs_start ON public.ai_runs FOR INSERT TO campusos_app
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY ai_runs_end ON public.ai_runs FOR UPDATE TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
-- The application reads proposals and moves their state. It has no policy to add or delete one.
CREATE POLICY ai_proposals_see ON public.ai_proposals FOR SELECT TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY ai_proposals_move ON public.ai_proposals FOR UPDATE TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE FUNCTION public.campusos_ai_proposal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['status', 'request_id', 'closed_at'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'request_id', 'closed_at']) THEN
    RAISE EXCEPTION 'what was proposed cannot be changed'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'ai_proposal_fixed';
  END IF;
  IF NOT ((OLD.status = 'new' AND NEW.status IN ('waiting', 'withdrawn', 'invalid'))
       OR (OLD.status = 'waiting' AND NEW.status IN ('carried_out', 'refused', 'stale', 'withdrawn')
           AND NEW.request_id = OLD.request_id)) THEN
    RAISE EXCEPTION 'a proposal cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'ai_proposal_state';
  END IF;
  IF NEW.status = 'carried_out' AND NOT EXISTS (
       SELECT 1 FROM public.workflow_requests q
        WHERE q.id = NEW.request_id AND q.doc_type = NEW.kind AND q.doc_id = NEW.id::text AND q.status = 'done') THEN
    RAISE EXCEPTION 'a proposal is carried out only after its approval is complete'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'ai_proposal_unapproved';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ai_proposals_guard BEFORE UPDATE ON public.ai_proposals
  FOR EACH ROW EXECUTE FUNCTION public.campusos_ai_proposal_guard();
--> statement-breakpoint
-- The AI login has no right on audit_log. This writes the row for it, in the same transaction as the proposal.
CREATE FUNCTION public.campusos_ai_proposal_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- A broken or hostile worker could fill the table and the audit chain: a run adds at most 1000. The lock on the run
  -- makes two sessions count one after the other.
  PERFORM 1 FROM public.ai_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM public.ai_proposals p WHERE p.institution_id = NEW.institution_id AND p.run_id = NEW.run_id) > 1000 THEN
    RAISE EXCEPTION 'a run can add at most 1000 proposals'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'ai_proposal_limit';
  END IF;
  INSERT INTO public.audit_log (institution_id, actor_id, actor_email, module_id, action, entity, entity_id, reason, detail)
  SELECT NEW.institution_id, NULL, 'ai:' || r.agent, 'core', NEW.kind || '.proposed', NEW.kind, NEW.id::text, NEW.reason,
         jsonb_build_object('runId', r.id, 'trigger', r.trigger_kind, 'startedBy', r.started_by, 'codeVersion', NEW.code_version,
                            'model', r.model, 'modelDigest', r.model_digest, 'subject', NEW.subject,
                            'inputsDigest', NEW.inputs_digest, 'command', NEW.command)
    FROM public.ai_runs r WHERE r.id = NEW.run_id AND r.institution_id = NEW.institution_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'a proposal needs its run'; END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campusos_ai_proposal_guard(), public.campusos_ai_proposal_audit() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER ai_proposals_audit AFTER INSERT ON public.ai_proposals
  FOR EACH ROW EXECUTE FUNCTION public.campusos_ai_proposal_audit();
--> statement-breakpoint
REVOKE ALL ON public.ai_settings, public.ai_runs, public.ai_proposals FROM PUBLIC, campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.ai_settings, public.ai_runs TO campusos_app;
--> statement-breakpoint
GRANT SELECT, UPDATE ON public.ai_proposals TO campusos_app;
--> statement-breakpoint
INSERT INTO public.ai_read_allowlist (table_name, module_id, columns) VALUES
  ('ai_settings', 'core', ARRAY['institution_id', 'agent', 'enabled']),
  ('ai_runs', 'core', ARRAY['institution_id', 'id', 'agent', 'status']);
--> statement-breakpoint
SELECT public.campusos_ai_apply();
