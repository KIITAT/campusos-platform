-- P2-34: offline work. offline_settings is the switch (off unless a row says on). offline_devices holds, per person
-- and browser, the key that encrypts what that browser keeps, so a forgotten PIN loses nothing. offline_held is a
-- record of a command the server refused and its author could not resolve: read and settled by a person, never executed.
--
-- New tables only. Rollback: a forward migration dropping the three, starting with a "-- campusos:contract <reason>"
-- line, after every row of offline_held is settled. Dropping offline_devices makes unsent commands on devices unreadable.
DO $$ BEGIN
  IF to_regclass('public.users') IS NULL OR to_regclass('public.institutions') IS NULL
     OR to_regclass('public.offline_devices') IS NOT NULL THEN
    RAISE EXCEPTION 'offline pre-flight failed: core must be migrated and offline_devices absent';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "offline_settings" (
	"institution_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "offline_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"data_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "offline_devices_code" UNIQUE("institution_id","code"),
	CONSTRAINT "offline_devices_shape" CHECK (code ~ '^[A-Z2-9]{4}$' AND length(label) BETWEEN 1 AND 60 AND data_key ~ '^[A-Za-z0-9+/]{43}=$')
);
--> statement-breakpoint
CREATE TABLE "offline_held" (
	"institution_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"device_id" uuid,
	"author_id" text,
	"handed_by" text,
	"kind" text NOT NULL,
	"summary" text NOT NULL,
	"slip_ref" text,
	"body" jsonb,
	"code" text NOT NULL,
	"message" text NOT NULL,
	"uncertain" boolean NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"outcome" text,
	"settled_by" text,
	"settled_at" timestamp with time zone,
	"settled_note" text,
	CONSTRAINT "offline_held_pkey" PRIMARY KEY("institution_id","id"),
	CONSTRAINT "offline_held_shape" CHECK (kind ~ '^[a-z]+\.[a-z_]+$' AND length(summary) <= 300 AND length(code) <= 80 AND length(message) <= 500 AND (body IS NULL OR pg_column_size(body) <= 131072)),
	CONSTRAINT "offline_held_settled" CHECK (
		(outcome IS NULL AND settled_at IS NULL AND settled_note IS NULL AND body IS NOT NULL)
		OR (outcome IN ('recorded', 'not_needed', 'kept_server') AND settled_at IS NOT NULL AND settled_note IS NOT NULL AND length(btrim(settled_note)) >= 5 AND body IS NULL))
);
--> statement-breakpoint
ALTER TABLE "offline_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "offline_devices" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "offline_held" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "offline_settings" ADD CONSTRAINT "offline_settings_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_settings" ADD CONSTRAINT "offline_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_devices" ADD CONSTRAINT "offline_devices_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_devices" ADD CONSTRAINT "offline_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_held" ADD CONSTRAINT "offline_held_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_held" ADD CONSTRAINT "offline_held_device_id_offline_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."offline_devices"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_held" ADD CONSTRAINT "offline_held_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_held" ADD CONSTRAINT "offline_held_handed_by_users_id_fk" FOREIGN KEY ("handed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "offline_held" ADD CONSTRAINT "offline_held_settled_by_users_id_fk" FOREIGN KEY ("settled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "offline_devices_user" ON "offline_devices" ("user_id");
--> statement-breakpoint
CREATE INDEX "offline_held_open" ON "offline_held" ("institution_id", "received_at") WHERE outcome IS NULL;
--> statement-breakpoint
CREATE POLICY "offline_settings_tenant_isolation" ON "offline_settings" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "offline_devices_tenant_isolation" ON "offline_devices" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "offline_held_tenant_isolation" ON "offline_held" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.offline_settings, public.offline_devices, public.offline_held FROM PUBLIC, campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.offline_settings, public.offline_devices, public.offline_held TO campusos_app;
