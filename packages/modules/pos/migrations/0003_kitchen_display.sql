-- P2-24c cut d: kitchen capability, KDS timers, item availability (D2345-D2349).
-- Rollback: DROP INDEX public.pos_kot_lines_kot; DROP INDEX public.pos_kots_kds; ALTER TABLE pos_menu_items DROP COLUMN available;
--   ALTER TABLE pos_outlets DROP CONSTRAINT pos_outlets_kds_order, DROP COLUMN kds_warn_minutes, DROP COLUMN kds_late_minutes;
--   DELETE FROM pos_staff WHERE capability = 'kitchen'; ALTER TABLE pos_staff DROP CONSTRAINT pos_staff_capability_v2,
--   ADD CONSTRAINT pos_staff_capability_check CHECK (capability IN ('cashier','manager'));
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_bills' AND column_name = 'hash_version') THEN
    RAISE EXCEPTION 'pos migration 0002 must be applied first';
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'public.pos_staff'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%capability%' LOOP
    EXECUTE format('ALTER TABLE public.pos_staff DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_staff ADD CONSTRAINT pos_staff_capability_v2 CHECK (capability IN ('cashier','manager','kitchen'));
--> statement-breakpoint
ALTER TABLE public.pos_outlets
  ADD COLUMN kds_warn_minutes integer NOT NULL DEFAULT 10 CHECK (kds_warn_minutes BETWEEN 1 AND 120),
  ADD COLUMN kds_late_minutes integer NOT NULL DEFAULT 20 CHECK (kds_late_minutes BETWEEN 2 AND 240),
  ADD CONSTRAINT pos_outlets_kds_order CHECK (kds_late_minutes > kds_warn_minutes);
--> statement-breakpoint
ALTER TABLE public.pos_menu_items ADD COLUMN available boolean NOT NULL DEFAULT true;
--> statement-breakpoint
CREATE INDEX pos_kots_kds ON public.pos_kots (institution_id, outlet_id, status, created_at);
--> statement-breakpoint
CREATE INDEX pos_kot_lines_kot ON public.pos_kot_lines (institution_id, kot_id);
