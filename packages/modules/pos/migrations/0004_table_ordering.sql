-- P2-24c cut e: QR table ordering (D2350-D2357).
-- Rollback (loses guest orders): ALTER TABLE pos_order_lines DROP COLUMN table_order_id; DROP TABLE pos_table_orders; DROP FUNCTION pos_table_order_guard();
--   ALTER TABLE pos_menu_items DROP COLUMN description, DROP COLUMN diet; DROP INDEX pos_tables_qr;
--   ALTER TABLE pos_tables DROP COLUMN qr_token_hash, DROP COLUMN qr_rotated_at; ALTER TABLE pos_outlets DROP COLUMN qr_ordering;
--   and re-create dpdp_retention.purge_pos exactly as in 0000.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_outlets' AND column_name = 'kds_warn_minutes') THEN
    RAISE EXCEPTION 'pos migration 0003 must be applied first';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_outlets ADD COLUMN qr_ordering boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE public.pos_tables
  ADD COLUMN qr_token_hash text CHECK (qr_token_hash IS NULL OR qr_token_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN qr_rotated_at timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX pos_tables_qr ON public.pos_tables (institution_id, qr_token_hash) WHERE qr_token_hash IS NOT NULL;
--> statement-breakpoint
ALTER TABLE public.pos_menu_items
  ADD COLUMN description text CHECK (description IS NULL OR length(description) <= 200),
  ADD COLUMN diet text CHECK (diet IS NULL OR diet IN ('veg','non_veg','egg'));
--> statement-breakpoint
CREATE TABLE public.pos_table_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  table_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','expired')),
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 1 AND 20),
  guest_name text CHECK (guest_name IS NULL OR length(btrim(guest_name)) BETWEEN 1 AND 60),
  ref_hash text NOT NULL CHECK (ref_hash ~ '^[0-9a-f]{64}$'),
  order_id uuid,
  decided_by text REFERENCES public.users(id),
  decided_at timestamptz,
  reject_reason text CHECK (reject_reason IS NULL OR length(btrim(reject_reason)) BETWEEN 3 AND 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, ref_hash),
  CHECK ((status IN ('pending','expired')) = (decided_by IS NULL)),
  CHECK (status <> 'rejected' OR reject_reason IS NOT NULL),
  CHECK ((status = 'accepted') = (order_id IS NOT NULL)),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, table_id) REFERENCES public.pos_tables(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, order_id) REFERENCES public.pos_orders(institution_id, id)
);
--> statement-breakpoint
CREATE INDEX pos_table_orders_queue ON public.pos_table_orders (institution_id, outlet_id, status, created_at);
--> statement-breakpoint
CREATE INDEX pos_table_orders_pending ON public.pos_table_orders (institution_id, table_id) WHERE status = 'pending';
--> statement-breakpoint
ALTER TABLE public.pos_order_lines ADD COLUMN table_order_id uuid,
  ADD CONSTRAINT pos_order_lines_table_order FOREIGN KEY (institution_id, table_order_id) REFERENCES public.pos_table_orders(institution_id, id);
--> statement-breakpoint
CREATE INDEX pos_order_lines_table_order ON public.pos_order_lines (institution_id, table_order_id) WHERE table_order_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE public.pos_table_orders ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pos_table_orders_tenant_isolation ON public.pos_table_orders TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE FUNCTION public.pos_table_order_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 OR OLD.created_at <= now() - interval '90 days' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a guest order is kept for 90 days' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'pending' AND NEW.status IN ('accepted','rejected','expired')
     AND (to_jsonb(OLD) - ARRAY['status','decided_by','decided_at','reject_reason','order_id'])
       = (to_jsonb(NEW) - ARRAY['status','decided_by','decided_at','reject_reason','order_id']) THEN
    RETURN NEW;
  END IF;
  IF NEW.guest_name IS NULL
     AND (to_jsonb(OLD) - ARRAY['guest_name']) = (to_jsonb(NEW) - ARRAY['guest_name']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a guest order is not rewritten' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_table_orders_guard BEFORE UPDATE OR DELETE ON public.pos_table_orders FOR EACH ROW EXECUTE FUNCTION public.pos_table_order_guard();
--> statement-breakpoint
REVOKE ALL ON public.pos_table_orders FROM campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_table_orders TO campusos_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dpdp_retention.purge_pos(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE o integer; e integer; g integer; t integer; td integer;
BEGIN
  UPDATE pos_orders SET guest_name = NULL, guest_phone = NULL, guest_address = NULL
   WHERE institution_id = inst AND status IN ('billed','cancelled') AND updated_at <= now() - interval '30 days'
     AND (guest_name IS NOT NULL OR guest_phone IS NOT NULL OR guest_address IS NOT NULL);
  GET DIAGNOSTICS o = ROW_COUNT;
  UPDATE pos_receipt_emails SET address = NULL, status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END
   WHERE institution_id = inst AND address IS NOT NULL AND created_at <= now() - interval '30 days';
  GET DIAGNOSTICS e = ROW_COUNT;
  DELETE FROM pos_guests gu WHERE gu.institution_id = inst AND gu.created_at <= now() - interval '730 days'
     AND NOT EXISTS (SELECT 1 FROM pos_loyalty_ledger l WHERE l.guest_id = gu.id AND l.created_at > now() - interval '730 days')
     AND NOT EXISTS (SELECT 1 FROM pos_orders od WHERE od.guest_id = gu.id AND od.created_at > now() - interval '730 days');
  GET DIAGNOSTICS g = ROW_COUNT;
  UPDATE pos_table_orders SET guest_name = NULL
   WHERE institution_id = inst AND created_at <= now() - interval '30 days' AND guest_name IS NOT NULL;
  GET DIAGNOSTICS t = ROW_COUNT;
  DELETE FROM pos_table_orders WHERE institution_id = inst AND status <> 'accepted' AND created_at <= now() - interval '90 days';
  GET DIAGNOSTICS td = ROW_COUNT;
  RETURN jsonb_build_object('pos_orders', o, 'pos_receipt_emails', e, 'pos_guests', g, 'pos_table_orders', t + td);
END $$;
