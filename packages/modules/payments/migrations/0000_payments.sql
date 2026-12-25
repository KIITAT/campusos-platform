-- P2-20 cut b1: online payments through the institution's own gateway (section 2.9).
-- campusos:contract the only TRUNCATE here is REVOKE TRUNCATE, which removes a privilege from new tables
-- Rollback (only while payments_captures is empty, otherwise restore the backup; nothing outside this module depends on these):
--   DROP FUNCTION dpdp_subject.erase_payments(text);
--   DROP TABLE public.payments_captures, public.payments_attempts, public.payments_connections;
--   DROP FUNCTION public.payments_capture_fixed();
--   DROP FUNCTION public.payments_attempt_fixed();
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND left(relname, 9) = 'payments_'
  ) THEN
    RAISE EXCEPTION 'the payments tables already exist';
  END IF;
  IF to_regnamespace('dpdp_subject') IS NULL THEN
    RAISE EXCEPTION 'core migration 0012 must be applied first';
  END IF;
  IF to_regclass('public.finance_accounts') IS NULL THEN
    RAISE EXCEPTION 'the finance module must be installed first';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.payments_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  -- Lower case only: "Razorpay" beside "razorpay" would get one payment two receipts.
  gateway text NOT NULL CONSTRAINT payments_connections_gateway CHECK (gateway ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  mode text NOT NULL CONSTRAINT payments_connections_mode CHECK (mode IN ('test', 'live')),
  label text NOT NULL CONSTRAINT payments_connections_label CHECK (length(label) BETWEEN 1 AND 80),
  settings jsonb NOT NULL DEFAULT '{}',
  sealed text,
  sealed_pending text,
  settings_pending jsonb,
  state text NOT NULL DEFAULT 'draft' CONSTRAINT payments_connections_state CHECK (state IN ('draft', 'submitted', 'waiting', 'active', 'stopped')),
  clearing_account_id uuid CONSTRAINT payments_connections_clearing_fk REFERENCES public.finance_accounts(id),
  set_by text CONSTRAINT payments_connections_set_by_fk REFERENCES public.users(id) ON DELETE SET NULL,
  approved_by text CONSTRAINT payments_connections_approved_by_fk REFERENCES public.users(id) ON DELETE SET NULL,
  set_at timestamptz,
  approved_at timestamptz,
  active_from timestamptz,
  site_origin text,
  probed_at timestamptz,
  last_job_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_connections_clearing CHECK (mode <> 'live' OR state NOT IN ('waiting', 'active') OR clearing_account_id IS NOT NULL),
  -- The targets of the composite keys below: a row cannot hang on another institution's connection, or name a
  -- mode or gateway that is not its connection's. So a connection that has been used keeps its mode.
  CONSTRAINT payments_connections_tenant_mode UNIQUE (institution_id, id, mode),
  CONSTRAINT payments_connections_tenant_gateway UNIQUE (institution_id, id, gateway, mode)
);
--> statement-breakpoint
CREATE UNIQUE INDEX payments_connections_live ON public.payments_connections (institution_id, gateway) WHERE mode = 'live' AND state = 'active';
--> statement-breakpoint
CREATE TABLE public.payments_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  mode text NOT NULL CONSTRAINT payments_attempts_mode CHECK (mode IN ('test', 'live')),
  kind text NOT NULL CONSTRAINT payments_attempts_kind CHECK (kind IN ('fee', 'invoice')),
  student_id text CONSTRAINT payments_attempts_student_fk REFERENCES public.users(id),
  term_id uuid,
  invoice_id uuid,
  amount bigint NOT NULL CONSTRAINT payments_attempts_amount CHECK (amount > 0),
  currency text NOT NULL CONSTRAINT payments_attempts_currency CHECK (currency ~ '^[A-Z]{3}$'),
  token text NOT NULL CONSTRAINT payments_attempts_token UNIQUE,
  gateway_ref text,
  checkout_url text,
  state text NOT NULL DEFAULT 'new' CONSTRAINT payments_attempts_state
    CHECK (state IN ('new', 'creating', 'open', 'processing', 'paid', 'attention', 'expired', 'failed')),
  state_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  next_check_at timestamptz,
  asked_at timestamptz,
  checks integer NOT NULL DEFAULT 0,
  problem text,
  started_by text CONSTRAINT payments_attempts_started_by_fk REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A fee attempt names a student and a term, an invoice attempt only its invoice. An unknown kind is payments_attempts_kind's.
  CONSTRAINT payments_attempts_subject CHECK (CASE kind
    WHEN 'fee' THEN student_id IS NOT NULL AND term_id IS NOT NULL AND invoice_id IS NULL
    WHEN 'invoice' THEN invoice_id IS NOT NULL AND student_id IS NULL AND term_id IS NULL END),
  CONSTRAINT payments_attempts_gateway_ref CHECK (state NOT IN ('open', 'processing') OR gateway_ref IS NOT NULL),
  CONSTRAINT payments_attempts_connection_fk FOREIGN KEY (institution_id, connection_id, mode) REFERENCES public.payments_connections(institution_id, id, mode),
  CONSTRAINT payments_attempts_tenant_connection UNIQUE (institution_id, id, connection_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX payments_attempts_one_open ON public.payments_attempts (institution_id, student_id, term_id)
  WHERE mode = 'live' AND kind = 'fee' AND state IN ('new', 'creating', 'open', 'processing');
--> statement-breakpoint
CREATE INDEX payments_attempts_due ON public.payments_attempts (institution_id, next_check_at) WHERE next_check_at IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.payments_captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  attempt_id uuid,
  gateway text NOT NULL,
  mode text NOT NULL CONSTRAINT payments_captures_mode CHECK (mode IN ('test', 'live')),
  student_id text CONSTRAINT payments_captures_student_fk REFERENCES public.users(id),
  term_id uuid,
  invoice_id uuid,
  gateway_payment_id text NOT NULL,
  amount bigint NOT NULL CONSTRAINT payments_captures_amount CHECK (amount > 0),
  currency text NOT NULL CONSTRAINT payments_captures_currency CHECK (currency ~ '^[A-Z]{3}$'),
  paid_at timestamptz NOT NULL,
  method text NOT NULL CONSTRAINT payments_captures_method CHECK (method IN ('upi', 'card', 'bank_transfer', 'other')),
  receipt_id uuid,
  problem text,
  flag text CONSTRAINT payments_captures_flag CHECK (flag IN ('second_payment', 'not_due', 'maybe_double')),
  resolved_at timestamptz,
  resolved_by text CONSTRAINT payments_captures_resolved_by_fk REFERENCES public.users(id) ON DELETE SET NULL,
  resolution text CONSTRAINT payments_captures_resolution CHECK (length(resolution) BETWEEN 5 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- D2614: test money never reaches the books.
  CONSTRAINT payments_captures_test_receipt CHECK (mode <> 'test' OR receipt_id IS NULL),
  CONSTRAINT payments_captures_resolved CHECK ((resolved_at IS NULL) = (resolution IS NULL)),
  -- Not per connection: the same merchant entered again as a new connection must not get a second receipt.
  CONSTRAINT payments_captures_payment UNIQUE (institution_id, gateway, mode, gateway_payment_id),
  CONSTRAINT payments_captures_connection_fk FOREIGN KEY (institution_id, connection_id, gateway, mode) REFERENCES public.payments_connections(institution_id, id, gateway, mode),
  CONSTRAINT payments_captures_attempt_fk FOREIGN KEY (institution_id, attempt_id, connection_id) REFERENCES public.payments_attempts(institution_id, id, connection_id)
);
--> statement-breakpoint
CREATE INDEX payments_captures_waiting ON public.payments_captures (institution_id) WHERE receipt_id IS NULL AND resolved_at IS NULL;
--> statement-breakpoint
CREATE INDEX payments_captures_attempt ON public.payments_captures (attempt_id);
--> statement-breakpoint
CREATE FUNCTION public.payments_capture_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
     (NEW.amount, NEW.currency, NEW.gateway_payment_id, NEW.connection_id, NEW.gateway, NEW.mode, NEW.paid_at, NEW.method)
       IS DISTINCT FROM (OLD.amount, OLD.currency, OLD.gateway_payment_id, OLD.connection_id, OLD.gateway, OLD.mode, OLD.paid_at, OLD.method)
     -- An empty attempt may be filled in later, also after the receipt (D2636).
     OR (OLD.attempt_id IS NOT NULL AND NEW.attempt_id IS DISTINCT FROM OLD.attempt_id)
     -- A gateway receipt is never voided (D2625), so an emptied or swapped one could only mean a second posting.
     OR (OLD.receipt_id IS NOT NULL AND (NEW.receipt_id, NEW.student_id, NEW.term_id, NEW.invoice_id)
       IS DISTINCT FROM (OLD.receipt_id, OLD.student_id, OLD.term_id, OLD.invoice_id))) THEN
    RAISE EXCEPTION 'what was paid never changes' USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_capture_fixed';
  END IF;
  -- One family's money is never receipted to another: an omitted student, term or invoice differs too.
  IF NEW.attempt_id IS NOT NULL AND EXISTS (SELECT 1 FROM payments_attempts a WHERE a.id = NEW.attempt_id
     AND (a.student_id, a.term_id, a.invoice_id) IS DISTINCT FROM (NEW.student_id, NEW.term_id, NEW.invoice_id)) THEN
    RAISE EXCEPTION 'a payment is for whoever its attempt names' USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_captures_subject';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER payments_capture_fixed BEFORE INSERT OR UPDATE ON public.payments_captures FOR EACH ROW EXECUTE FUNCTION public.payments_capture_fixed();
--> statement-breakpoint
CREATE FUNCTION public.payments_attempt_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.connection_id, NEW.mode, NEW.kind, NEW.student_id, NEW.term_id, NEW.invoice_id, NEW.amount, NEW.currency)
     IS DISTINCT FROM (OLD.connection_id, OLD.mode, OLD.kind, OLD.student_id, OLD.term_id, OLD.invoice_id, OLD.amount, OLD.currency)
     OR (OLD.gateway_ref IS NOT NULL AND NEW.gateway_ref IS DISTINCT FROM OLD.gateway_ref) THEN
    RAISE EXCEPTION 'what was asked for never changes' USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_attempt_fixed';
  END IF;
  -- D2635: an old answer never undoes a new one, and one attempt never creates a second checkout.
  -- processing to open stays possible: a payment that failed may be tried again on the same checkout.
  IF (OLD.state IN ('paid', 'attention') AND NEW.state NOT IN ('paid', 'attention'))
     OR (OLD.state IN ('expired', 'failed') AND NEW.state NOT IN (OLD.state, 'paid', 'attention'))
     OR (OLD.state <> 'new' AND NEW.state = 'new')
     OR (OLD.state IN ('open', 'processing') AND NEW.state = 'creating') THEN
    RAISE EXCEPTION 'an old answer never undoes a new one' USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_attempt_state_back';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER payments_attempt_fixed BEFORE UPDATE ON public.payments_attempts FOR EACH ROW EXECUTE FUNCTION public.payments_attempt_fixed();
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payments_connections', 'payments_attempts', 'payments_captures'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    -- No row is ever deleted by the module; removing an institution cascades as the owner.
    EXECUTE format('REVOKE DELETE, TRUNCATE ON public.%I FROM PUBLIC, campusos_app', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_payments(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE a integer;
BEGIN
  UPDATE payments_attempts SET started_by = NULL WHERE started_by = who;
  GET DIAGNOSTICS a = ROW_COUNT;
  RETURN jsonb_build_object('payments_attempts', a);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_payments(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_payments(text) TO campusos_app;
