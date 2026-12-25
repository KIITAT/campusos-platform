-- P2-30 cut a: one organisation profile per institution, read only, and the three functions that read it (D2480 to D2483).
-- Pre-flight: none. Adds only. Nobody can write the table until the next profile migration.
-- Rollback, as the owner, web first. A later migrate applies only what is newer than the newest row it holds, so this file
-- also comes off before an older core migration is rolled back to be applied again (the indented lines are the statements;
-- scripts/migration-upgrade.test.mjs runs them). A DROP is a contract change, so a forward compensation file must start
-- with a "-- campusos:contract <reason>" line.
--   DROP FUNCTION public.campusos_today(), public.campusos_zone(), public.campusos_profile();
--   DROP TABLE public.institution_profile;
--   DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 1798113745878; -- the journal's "when" of this file
CREATE TABLE "institution_profile" (
	"institution_id" uuid PRIMARY KEY NOT NULL,
	"country" text DEFAULT 'IN' NOT NULL,
	"time_zone" text DEFAULT 'Asia/Kolkata' NOT NULL,
	"base_currency" text DEFAULT 'INR' NOT NULL,
	"fiscal_year_start_month" smallint DEFAULT 4 NOT NULL,
	"locale" text DEFAULT 'en-IN' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "institution_profile_country" CHECK (country ~ '^[A-Z]{2}$'),
	CONSTRAINT "institution_profile_zone" CHECK (length(time_zone) between 1 and 64),
	CONSTRAINT "institution_profile_currency" CHECK (base_currency ~ '^[A-Z]{3}$'),
	CONSTRAINT "institution_profile_fy_month" CHECK (fiscal_year_start_month between 1 and 12),
	CONSTRAINT "institution_profile_locale" CHECK (locale ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$')
);
--> statement-breakpoint
ALTER TABLE "institution_profile" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "institution_profile" ADD CONSTRAINT "institution_profile_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE POLICY "institution_profile_tenant_isolation" ON "institution_profile" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
-- Tables made by the owner give the application role all four rights by default (docker/init.sql), so take them back first.
REVOKE ALL ON "institution_profile" FROM campusos_app;
--> statement-breakpoint
GRANT SELECT ON "institution_profile" TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION public.campusos_profile()
RETURNS TABLE (country text, time_zone text, base_currency text, fiscal_year_start_month smallint, locale text)
LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, public AS $$
DECLARE
  tenant uuid := nullif(current_setting('app.institution_id', true), '')::uuid;
BEGIN
  SELECT p.country, p.time_zone, p.base_currency, p.fiscal_year_start_month, p.locale
    INTO country, time_zone, base_currency, fiscal_year_start_month, locale
    FROM public.institution_profile p WHERE p.institution_id = tenant;
  IF NOT FOUND THEN
    country := 'IN'; time_zone := 'Asia/Kolkata'; base_currency := 'INR'; fiscal_year_start_month := 4; locale := 'en-IN';
  END IF;
  -- Until finance keeps the two in step (trigger institution_profile_mirror), what finance says is what counts.
  IF to_regclass('public.finance_settings') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.institution_profile'::regclass AND tgname = 'institution_profile_mirror'
  ) THEN
    EXECUTE 'SELECT s.time_zone, s.base_currency, s.fiscal_year_start_month FROM public.finance_settings s WHERE s.institution_id = $1'
      INTO time_zone, base_currency, fiscal_year_start_month USING tenant;
    time_zone := coalesce(time_zone, 'Asia/Kolkata');
    base_currency := coalesce(base_currency, 'INR');
    fiscal_year_start_month := coalesce(fiscal_year_start_month, 4);
  END IF;
  RETURN NEXT;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.campusos_zone() RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, public AS $$ SELECT p.time_zone FROM public.campusos_profile() p $$;
--> statement-breakpoint
CREATE FUNCTION public.campusos_today() RETURNS date
LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, public AS $$ SELECT (now() AT TIME ZONE public.campusos_zone())::date $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.campusos_profile(), public.campusos_zone(), public.campusos_today() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.campusos_profile(), public.campusos_zone(), public.campusos_today() TO campusos_app;
