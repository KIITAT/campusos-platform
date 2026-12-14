-- P2-01: the workflow engine (decisions 526 to 555). New objects only; no
-- existing row can violate anything.
--
-- Rollback (owner; also remove the 0023 entry from meta/_journal.json and the
-- snapshot):
--   DROP SCHEMA workflow_approver_sets CASCADE;
--   DROP TABLE workflow_decisions, workflow_requests, workflow_delegations,
--              workflow_rule_steps, workflow_rules, workflow_doc_types;
--   DROP FUNCTION campusos_workflow_in_set(text, text), campusos_workflow_sets(),
--                 campusos_workflow_kept(), campusos_workflow_decision_guard(),
--                 campusos_workflow_self_ok(uuid, text);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'campusos_app') THEN
    RAISE EXCEPTION 'role campusos_app does not exist. Run docker/init.sql, or the web host''s migrate, first.';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE workflow_doc_types (
  doc_type text PRIMARY KEY CONSTRAINT workflow_doc_type_name CHECK (doc_type ~ '^[a-z][a-z_]{2,40}$'),
  module_id text NOT NULL CONSTRAINT workflow_doc_type_module CHECK (module_id ~ '^[a-z][a-z0-9-]{1,40}$'),
  label text NOT NULL CONSTRAINT workflow_doc_type_label CHECK (length(label) BETWEEN 3 AND 80),
  mandatory boolean NOT NULL DEFAULT false,
  self_check text CONSTRAINT workflow_doc_type_self_check CHECK (self_check IS NULL OR self_check ~ '^[a-z_]{3,60}$')
);
--> statement-breakpoint
CREATE TABLE workflow_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  doc_type text NOT NULL REFERENCES workflow_doc_types(doc_type),
  min_amount_paise bigint NOT NULL CONSTRAINT workflow_rule_amount CHECK (min_amount_paise >= 0),
  created_by text REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_rules_step UNIQUE (institution_id, doc_type, min_amount_paise),
  CONSTRAINT workflow_rules_tenant_id UNIQUE (institution_id, id)
);
--> statement-breakpoint
CREATE TABLE workflow_rule_steps (
  rule_id uuid NOT NULL,
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  seq integer NOT NULL CONSTRAINT workflow_step_seq CHECK (seq BETWEEN 1 AND 5),
  approver_kind text NOT NULL CONSTRAINT workflow_step_kind CHECK (approver_kind IN ('role', 'user', 'set')),
  approver text NOT NULL CONSTRAINT workflow_step_approver CHECK (length(approver) BETWEEN 1 AND 100),
  sla_hours integer CONSTRAINT workflow_step_sla CHECK (sla_hours IS NULL OR sla_hours BETWEEN 1 AND 720),
  escalate_to_role text,
  PRIMARY KEY (rule_id, seq),
  CONSTRAINT workflow_rule_steps_tenant_rule FOREIGN KEY (institution_id, rule_id)
    REFERENCES workflow_rules (institution_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_step_role CHECK (approver_kind <> 'role' OR approver IN
    ('super_admin', 'institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff')),
  CONSTRAINT workflow_step_escalate CHECK (escalate_to_role IS NULL OR escalate_to_role IN
    ('super_admin', 'institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff'))
);
--> statement-breakpoint
CREATE TABLE workflow_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  doc_type text NOT NULL REFERENCES workflow_doc_types(doc_type),
  doc_id text NOT NULL CONSTRAINT workflow_request_doc CHECK (length(doc_id) BETWEEN 1 AND 100),
  fingerprint text NOT NULL,
  amount_paise bigint NOT NULL CONSTRAINT workflow_request_amount CHECK (amount_paise >= 0),
  rule_id uuid,
  steps jsonb NOT NULL CONSTRAINT workflow_request_steps CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 5),
  creator_id text NOT NULL REFERENCES users(id),
  title text NOT NULL CONSTRAINT workflow_request_title CHECK (length(title) BETWEEN 3 AND 200),
  link text NOT NULL CONSTRAINT workflow_request_link CHECK (link ~ '^/m/[a-z0-9-]+'),
  payload jsonb,
  status text NOT NULL DEFAULT 'pending' CONSTRAINT workflow_request_status CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn', 'done')),
  step integer NOT NULL DEFAULT 1 CONSTRAINT workflow_request_step CHECK (step BETWEEN 1 AND 5),
  step_since timestamptz NOT NULL DEFAULT now(),
  notified_step integer NOT NULL DEFAULT 0,
  escalated_step integer NOT NULL DEFAULT 0,
  closed_notified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  CONSTRAINT workflow_request_closed CHECK ((status IN ('pending', 'approved')) = (closed_at IS NULL)),
  CONSTRAINT workflow_requests_tenant_id UNIQUE (institution_id, id),
  CONSTRAINT workflow_requests_tenant_rule FOREIGN KEY (institution_id, rule_id)
    REFERENCES workflow_rules (institution_id, id) ON DELETE SET NULL (rule_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX workflow_requests_live ON workflow_requests (institution_id, doc_type, doc_id) WHERE status IN ('pending', 'approved');
--> statement-breakpoint
CREATE INDEX workflow_requests_doc ON workflow_requests (institution_id, doc_type, doc_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX workflow_requests_open ON workflow_requests (institution_id, status, step_since) WHERE status IN ('pending', 'approved', 'rejected');
--> statement-breakpoint
CREATE TABLE workflow_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  step integer NOT NULL CONSTRAINT workflow_decision_step CHECK (step BETWEEN 1 AND 5),
  decision text NOT NULL CONSTRAINT workflow_decision_kind CHECK (decision IN ('approved', 'rejected')),
  decided_by text NOT NULL REFERENCES users(id),
  on_behalf_of text REFERENCES users(id),
  self_ok boolean NOT NULL DEFAULT false,
  note text CONSTRAINT workflow_decision_note CHECK (note IS NULL OR length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT workflow_decision_reason CHECK (decision = 'approved' OR length(trim(coalesce(note, ''))) >= 3),
  FOREIGN KEY (institution_id, request_id) REFERENCES workflow_requests (institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX workflow_decisions_request ON workflow_decisions (request_id, step);
--> statement-breakpoint
CREATE TABLE workflow_delegations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES institutions(id) ON DELETE CASCADE,
  delegator_id text NOT NULL REFERENCES users(id),
  delegate_id text NOT NULL REFERENCES users(id),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  reason text NOT NULL CONSTRAINT workflow_delegation_reason CHECK (length(trim(reason)) BETWEEN 10 AND 300),
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text REFERENCES users(id),
  CONSTRAINT workflow_delegation_people CHECK (delegator_id <> delegate_id),
  CONSTRAINT workflow_delegation_span CHECK (ends_on >= starts_on AND ends_on - starts_on <= 90),
  CONSTRAINT workflow_delegation_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
--> statement-breakpoint
CREATE INDEX workflow_delegations_delegate ON workflow_delegations (institution_id, delegate_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
ALTER TABLE workflow_rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE workflow_rule_steps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE workflow_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE workflow_decisions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE workflow_delegations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY workflow_rules_tenant_isolation ON workflow_rules AS PERMISSIVE FOR ALL TO campusos_app USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY workflow_rule_steps_tenant_isolation ON workflow_rule_steps AS PERMISSIVE FOR ALL TO campusos_app USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY workflow_requests_tenant_isolation ON workflow_requests AS PERMISSIVE FOR ALL TO campusos_app USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY workflow_decisions_tenant_isolation ON workflow_decisions AS PERMISSIVE FOR ALL TO campusos_app USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY workflow_delegations_tenant_isolation ON workflow_delegations AS PERMISSIVE FOR ALL TO campusos_app USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON workflow_doc_types FROM campusos_app;
--> statement-breakpoint
GRANT SELECT ON workflow_doc_types TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_rules, workflow_rule_steps TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON workflow_requests, workflow_delegations TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON workflow_decisions TO campusos_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION campusos_workflow_kept() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'a % row is kept as it was written', TG_TABLE_NAME
    USING ERRCODE = 'check_violation', CONSTRAINT = 'workflow_decisions_kept';
END $$;
--> statement-breakpoint
CREATE TRIGGER workflow_decisions_kept BEFORE UPDATE OR DELETE ON workflow_decisions
  FOR EACH ROW EXECUTE FUNCTION campusos_workflow_kept();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION campusos_workflow_decision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
DECLARE creator text;
BEGIN
  SELECT r.creator_id INTO creator FROM workflow_requests r WHERE r.id = NEW.request_id FOR UPDATE;
  IF NEW.on_behalf_of = creator OR (NOT NEW.self_ok AND NEW.decided_by = creator) THEN
    RAISE EXCEPTION 'the person who raised a request does not decide it'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'workflow_decider_is_creator';
  END IF;
  IF EXISTS (
    SELECT 1 FROM workflow_decisions d
     WHERE d.request_id = NEW.request_id AND d.decision = 'approved' AND d.step <> NEW.step
       AND ARRAY[d.decided_by, d.on_behalf_of] && ARRAY[NEW.decided_by, NEW.on_behalf_of]) THEN
    RAISE EXCEPTION 'one person approves one step of a request'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'workflow_same_person';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER workflow_decisions_guard BEFORE INSERT ON workflow_decisions
  FOR EACH ROW EXECUTE FUNCTION campusos_workflow_decision_guard();
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS workflow_approver_sets;
--> statement-breakpoint
REVOKE ALL ON SCHEMA workflow_approver_sets FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA workflow_approver_sets TO campusos_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.campusos_workflow_in_set(member text, set_name text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE found boolean;
BEGIN
  IF set_name !~ '^[a-z][a-z0-9_]{2,60}$'
     OR pg_catalog.to_regclass(pg_catalog.format('workflow_approver_sets.%I', set_name)) IS NULL THEN
    RETURN false;
  END IF;
  EXECUTE pg_catalog.format('SELECT true FROM workflow_approver_sets.%I WHERE user_id = $1 LIMIT 1', set_name)
    INTO found USING member;
  RETURN coalesce(found, false);
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.campusos_workflow_sets()
RETURNS TABLE (set_name text, label text) LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT c.relname::text, coalesce(pg_catalog.obj_description(c.oid, 'pg_class'), c.relname::text)
    FROM pg_catalog.pg_class c
   WHERE c.relnamespace = 'workflow_approver_sets'::pg_catalog.regnamespace AND c.relkind = 'v'
   ORDER BY 1
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campusos_workflow_in_set(text, text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campusos_workflow_sets() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.campusos_workflow_in_set(text, text), public.campusos_workflow_sets() TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION public.campusos_workflow_self_ok(tenant uuid, check_name text)
RETURNS boolean LANGUAGE plpgsql STABLE STRICT SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE allowed boolean;
BEGIN
  IF check_name !~ '^[a-z_]{3,60}$' OR to_regprocedure(format('public.%I(uuid)', check_name)) IS NULL THEN
    RETURN false;
  END IF;
  EXECUTE format('SELECT public.%I($1)', check_name) INTO allowed USING tenant;
  RETURN coalesce(allowed, false);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campusos_workflow_self_ok(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.campusos_workflow_self_ok(uuid, text) TO campusos_app;
