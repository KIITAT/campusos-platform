-- charts 0000: saved chart definitions and an institution chart palette (P2-27 b1).
-- Rollback (rehearsal before release only; after release keep the tables and the ledger, see plan P2-27 section 4):
--   DROP FUNCTION dpdp_retention.purge_charts(uuid), dpdp_subject.erase_charts(text);
--   DROP TABLE public.charts_settings, public.charts_definitions;
--   DELETE FROM public.plugin_migrations WHERE module_id = 'charts' AND filename = '0000_chart_definitions.sql';
DO $$
BEGIN
  IF to_regclass('public.institutions') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.dashboard_layouts') IS NULL
     OR to_regprocedure('public.campusos_erase_subject(text)') IS NULL
     OR to_regprocedure('public.campusos_purge_expired(uuid)') IS NULL
     OR to_regnamespace('dpdp_subject') IS NULL
     OR to_regnamespace('dpdp_retention') IS NULL
     OR to_regclass('public.charts_definitions') IS NOT NULL
     OR to_regclass('public.charts_settings') IS NOT NULL
     OR to_regprocedure('dpdp_subject.erase_charts(text)') IS NOT NULL
     OR to_regprocedure('dpdp_retention.purge_charts(uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'charts 0000 pre-flight failed: install core 0022 and check chart objects are absent';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.charts_definitions (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  id uuid NOT NULL,
  owner_user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  share_role text,
  definition jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (institution_id, id),
  CONSTRAINT charts_definition_object CHECK (jsonb_typeof(definition) = 'object' AND definition @> '{"v":1}'::jsonb),
  CONSTRAINT charts_definition_size CHECK (octet_length(definition::text) <= 8192),
  CONSTRAINT charts_revision_positive CHECK (revision >= 1),
  CONSTRAINT charts_share_role CHECK (share_role IN (
    'institution_admin','super_admin','accounts_staff','hod','faculty','library_staff','hostel_staff'
  ))
);
--> statement-breakpoint
CREATE INDEX charts_definitions_owner ON public.charts_definitions
  (institution_id, owner_user_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX charts_definitions_shared ON public.charts_definitions
  (institution_id, share_role, created_at DESC, id DESC) WHERE share_role IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.charts_settings (
  institution_id uuid PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
  colours text[] NOT NULL DEFAULT '{}',
  CONSTRAINT charts_palette_valid CHECK (
    cardinality(colours) <= 8 AND array_position(colours, NULL) IS NULL
    AND (cardinality(colours) = 0 OR array_to_string(colours, ',') ~ '^#[0-9A-F]{6}(,#[0-9A-F]{6})*$')
  )
);
--> statement-breakpoint
ALTER TABLE public.charts_definitions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.charts_settings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY charts_definitions_tenant ON public.charts_definitions FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (
    institution_id = nullif(current_setting('app.institution_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM public.users u WHERE u.id = owner_user_id
        AND u.institution_id = charts_definitions.institution_id AND u.erased_at IS NULL
    )
  );
--> statement-breakpoint
CREATE POLICY charts_settings_tenant ON public.charts_settings FOR ALL TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.charts_definitions, public.charts_settings FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.charts_definitions, public.charts_settings TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_charts(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.charts_definitions c WHERE c.owner_user_id = who AND EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = who
      AND u.institution_id = c.institution_id AND u.erased_at IS NOT NULL
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('charts_definitions', n);
END $$;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_charts(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.charts_definitions c WHERE c.institution_id = inst AND EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = c.owner_user_id
      AND u.institution_id = c.institution_id AND u.erased_at IS NOT NULL
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('charts_definitions', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_charts(text), dpdp_retention.purge_charts(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_charts(text), dpdp_retention.purge_charts(uuid) TO campusos_app;
