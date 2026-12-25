-- P2-34: a register saved while offline arrives with an id, possibly more than once.
-- attendance_idempotency_keys holds one claim per id (as fees 0007); attendance_daily_submissions is
-- what the claim points at: who saved, when on their device, when here, and the answer they were given.
--
-- Rollback: a later migration dropping both tables. They hold no marks; the marks stay.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'attendance_daily_marks' AND column_name = 'status') THEN
    RAISE EXCEPTION 'attendance 0006 must be applied first';
  END IF;
  IF to_regclass('public.attendance_daily_submissions') IS NOT NULL THEN
    RAISE EXCEPTION 'attendance_daily_submissions already exists';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "attendance_idempotency_keys" (
	"institution_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"operation" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"result_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_idempotency_keys_pkey" PRIMARY KEY("institution_id","actor_id","operation","key"),
	CONSTRAINT "attendance_idempotency_keys_key" CHECK (key ~ '^[A-Za-z0-9._:-]{8,128}$')
);
--> statement-breakpoint
ALTER TABLE "attendance_idempotency_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "attendance_idempotency_keys" ADD CONSTRAINT "attendance_idempotency_keys_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "attendance_idempotency_keys" ADD CONSTRAINT "attendance_idempotency_keys_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE POLICY "attendance_idempotency_keys_tenant_isolation" ON "attendance_idempotency_keys" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE TABLE "attendance_daily_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"institution_id" uuid NOT NULL,
	"section_id" uuid NOT NULL,
	"on_date" date NOT NULL,
	"marked_by" text,
	"captured_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"result" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attendance_daily_submissions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "attendance_daily_submissions" ADD CONSTRAINT "attendance_daily_submissions_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "attendance_daily_submissions" ADD CONSTRAINT "attendance_daily_submissions_section_id_academic_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."academic_sections"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "attendance_daily_submissions" ADD CONSTRAINT "attendance_daily_submissions_marked_by_users_id_fk" FOREIGN KEY ("marked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "attendance_daily_submissions_day" ON "attendance_daily_submissions" ("section_id", "on_date");
--> statement-breakpoint
-- What was answered is evidence: the application may add and read, never change (NARROWED in the web's migrate.mjs repeats this).
REVOKE UPDATE, DELETE ON "attendance_daily_submissions" FROM campusos_app;
--> statement-breakpoint
CREATE POLICY "attendance_daily_submissions_tenant_isolation" ON "attendance_daily_submissions" AS PERMISSIVE FOR ALL TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid) WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
