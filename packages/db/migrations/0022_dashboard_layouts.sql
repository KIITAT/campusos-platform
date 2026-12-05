-- P2-26: one saved dashboard per person (block refs and sizes only). New
-- objects only, so no existing row can violate anything.
--
-- Rollback (owner, never on a live service; layouts are preferences, so loss
-- returns every user to the unchanged default): a forward compensation
-- migration containing DROP TABLE public.dashboard_layouts; and removing the
-- 0022 row from the drizzle journal. A DROP is a contract change, so that
-- compensation file must start with a "-- campusos:contract <reason>" line.
DO $$
BEGIN
  IF to_regclass('public.dashboard_layouts') IS NOT NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.institutions') IS NULL THEN
    RAISE EXCEPTION 'core 0022 pre-flight failed: apply 0021 and check dashboard_layouts is absent';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "dashboard_layouts" (
	"institution_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"layout" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboard_layouts_institution_id_user_id_pk" PRIMARY KEY("institution_id","user_id"),
	CONSTRAINT "dashboard_layout_object" CHECK (jsonb_typeof(layout) = 'object'),
	CONSTRAINT "dashboard_layout_size" CHECK (pg_column_size(layout) <= 8192)
);
--> statement-breakpoint
ALTER TABLE "dashboard_layouts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "dashboard_layouts" ADD CONSTRAINT "dashboard_layouts_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dashboard_layouts" ADD CONSTRAINT "dashboard_layouts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE POLICY "dashboard_layouts_tenant_isolation" ON "dashboard_layouts" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.dashboard_layouts FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.dashboard_layouts TO campusos_app;
