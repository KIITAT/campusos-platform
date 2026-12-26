-- P2-24b: numbers an administrator skipped when moving an online series forward after a restore (NEW-2185).
-- Rollback (only while nothing has been skipped; it stops otherwise). Run the whole block as the owner:
--   DO $undo$
--   BEGIN
--     IF EXISTS (SELECT 1 FROM public.pos_series_skips) THEN
--       RAISE EXCEPTION 'skipped numbers are recorded: pos 0007 cannot be undone';
--     END IF;
--     DROP TABLE public.pos_series_skips;
--   END $undo$;
DO $$
BEGIN
  IF to_regclass('public.pos_offline_lost') IS NULL THEN RAISE EXCEPTION 'pos migration 0006 must be applied first'; END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.pos_series_skips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  register_id uuid NOT NULL,
  series text NOT NULL CHECK (series IN ('bill','credit')),
  series_scope text NOT NULL CHECK (series_scope ~ '^([0-9]{2}|[0-9]{4})$'),
  from_seq integer NOT NULL CHECK (from_seq >= 1),
  to_seq integer NOT NULL,
  declared_by text NOT NULL REFERENCES public.users(id),
  declared_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL CHECK (length(reason) BETWEEN 10 AND 300),
  CHECK (to_seq >= from_seq),
  FOREIGN KEY (institution_id, register_id) REFERENCES public.pos_registers(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX pos_series_skips_register ON public.pos_series_skips (institution_id, register_id, series, series_scope);
--> statement-breakpoint
ALTER TABLE public.pos_series_skips ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pos_series_skips_tenant_isolation ON public.pos_series_skips TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.pos_series_skips FROM PUBLIC, campusos_app;
--> statement-breakpoint
CREATE TRIGGER pos_series_skips_immutable BEFORE UPDATE OR DELETE ON public.pos_series_skips FOR EACH ROW EXECUTE FUNCTION public.pos_immutable();
--> statement-breakpoint
GRANT SELECT, INSERT ON public.pos_series_skips TO campusos_app;
