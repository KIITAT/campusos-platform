-- P2-24b: offline billing leases, lost numbers and offline bill columns.
-- Rollback (only before any offline bill exists and with no live lease; it stops otherwise). Run the whole block as the owner:
--   DO $undo$
--   BEGIN
--     IF EXISTS (SELECT 1 FROM public.pos_bills WHERE lease_id IS NOT NULL) OR EXISTS (SELECT 1 FROM public.pos_offline_lost)
--       OR EXISTS (SELECT 1 FROM public.pos_offline_leases WHERE status = 'active') THEN
--       RAISE EXCEPTION 'offline bills, set-aside numbers or a live lease exist: pos 0006 cannot be undone';
--     END IF;
--     ALTER TABLE public.pos_bills DROP COLUMN offline_flags, DROP COLUMN offline_issued_at, DROP COLUMN offline_hash, DROP COLUMN lease_id;
--     DROP TABLE public.pos_offline_lost;
--     DROP TABLE public.pos_offline_leases;
--     DROP FUNCTION public.pos_offline_lease_guard();
--     ALTER TABLE public.pos_outlets DROP COLUMN offline_enabled;
--   END $undo$;
DO $$
BEGIN
  IF to_regclass('public.pos_recipe_lines') IS NULL THEN RAISE EXCEPTION 'pos migration 0005 must be applied first'; END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_outlets ADD COLUMN offline_enabled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE public.pos_offline_leases (
  id uuid PRIMARY KEY,
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  register_id uuid NOT NULL,
  session_id uuid NOT NULL,
  holder_id text NOT NULL REFERENCES public.users(id),
  install_id uuid NOT NULL,
  series_scope text NOT NULL CHECK (series_scope ~ '^E([0-9]{2}|[0-9]{4})$'),
  first_seq integer NOT NULL CHECK (first_seq >= 1),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','released')),
  last_hash text NOT NULL CHECK (last_hash ~ '^[0-9a-f]{64}$'),
  armed_at timestamptz NOT NULL DEFAULT now(),
  renewed_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  released_by text REFERENCES public.users(id),
  release_reason text CHECK (release_reason IS NULL OR length(release_reason) BETWEEN 10 AND 300),
  released_through integer,
  UNIQUE (institution_id, id),
  CHECK ((status = 'active') = (closed_at IS NULL)),
  CHECK ((status = 'released') = (released_by IS NOT NULL AND release_reason IS NOT NULL AND released_through IS NOT NULL)),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, register_id) REFERENCES public.pos_registers(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, session_id) REFERENCES public.pos_sessions(institution_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX pos_offline_leases_one_active ON public.pos_offline_leases (institution_id, register_id) WHERE status = 'active';
--> statement-breakpoint
CREATE INDEX pos_offline_leases_outlet ON public.pos_offline_leases (institution_id, outlet_id, armed_at);
--> statement-breakpoint
CREATE FUNCTION public.pos_offline_lease_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE moving text[] := ARRAY['status','last_hash','renewed_at','closed_at','released_by','release_reason','released_through'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'an offline lease is never deleted' USING ERRCODE = '23514';
  END IF;
  -- An ended lease changes once more only when it is released (NEW-2178).
  IF (OLD.status <> 'active' AND NOT (OLD.status = 'closed' AND NEW.status = 'released')) OR (to_jsonb(OLD) - moving) IS DISTINCT FROM (to_jsonb(NEW) - moving) THEN
    RAISE EXCEPTION 'an ended offline lease does not change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_offline_leases_guard BEFORE UPDATE OR DELETE ON public.pos_offline_leases
  FOR EACH ROW EXECUTE FUNCTION public.pos_offline_lease_guard();
--> statement-breakpoint
CREATE TABLE public.pos_offline_lost (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  lease_id uuid NOT NULL,
  register_id uuid NOT NULL,
  series_scope text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  declared_by text NOT NULL REFERENCES public.users(id),
  declared_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL CHECK (length(reason) BETWEEN 10 AND 300),
  PRIMARY KEY (institution_id, register_id, series_scope, seq),
  FOREIGN KEY (institution_id, lease_id) REFERENCES public.pos_offline_leases(institution_id, id)
);
--> statement-breakpoint
ALTER TABLE public.pos_bills
  ADD COLUMN lease_id uuid,
  ADD COLUMN offline_hash text CHECK (offline_hash IS NULL OR offline_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN offline_issued_at timestamptz,
  ADD COLUMN offline_flags text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT pos_bills_offline_set CHECK (num_nonnulls(lease_id, offline_hash, offline_issued_at) IN (0, 3)),
  ADD CONSTRAINT pos_bills_offline_flags CHECK (offline_flags <@ ARRAY['menu_changed','item_inactive','tax_differs','discount_over_limit','duplicate_reference','reference_masked','clock_skew','chain_broken','late','after_count','stock_counted','entry_differs','past_limit']::text[]),
  ADD CONSTRAINT pos_bills_lease_fk FOREIGN KEY (institution_id, lease_id) REFERENCES public.pos_offline_leases(institution_id, id);
--> statement-breakpoint
CREATE INDEX pos_bills_lease ON public.pos_bills (institution_id, lease_id, seq) WHERE lease_id IS NOT NULL;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_offline_leases','pos_offline_lost'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, campusos_app', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM campusos_app', t);
  END LOOP;
  CREATE TRIGGER pos_offline_lost_immutable BEFORE UPDATE OR DELETE ON public.pos_offline_lost
    FOR EACH ROW EXECUTE FUNCTION public.pos_immutable();
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.pos_offline_leases TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON public.pos_offline_lost TO campusos_app;
