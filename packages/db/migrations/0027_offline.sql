-- P2-34: offline work. offline_settings is the switch (off unless a row says on). offline_devices holds, per person
-- and browser, the key that encrypts what that browser keeps, so a forgotten PIN loses nothing. offline_held is a
-- record of a command the server refused and its author could not resolve: read and settled by a person, never executed.
--
-- New tables, their guards and their part of erasure and export. Rollback: a forward migration dropping
-- dpdp_subject.erase_offline, dpdp_subject.offline_about, the three tables and the two guard functions, starting with
-- a "-- campusos:contract <reason>" line, after every row of offline_held is settled. Dropping offline_devices makes unsent commands on devices unreadable.
-- The foreign keys lock users and institutions against writes: give up rather than queue sign-ins (NEW-1787).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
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
--> statement-breakpoint
-- A device row records when it was seen and that it was removed; a removal is not undone. Its owner, code and key
-- never change (NEW-1784): another key would make the entries waiting on that browser unreadable. The label goes when
-- the owner is erased. Guards, not column grants: the web host's migrate grants every table again.
CREATE FUNCTION offline_devices_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE o jsonb := to_jsonb(OLD); n jsonb := to_jsonb(NEW);
BEGIN
  IF o - '{last_seen_at,revoked_at,label}'::text[] = n - '{last_seen_at,revoked_at,label}'::text[]
     AND (OLD.revoked_at IS NULL OR NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at)
     AND (NEW.label = OLD.label OR (NEW.label = 'erased' AND public.campusos_erasure_allows(OLD.user_id, o, n, '{label,revoked_at}')))
  THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a device keeps its owner, code, key and label' USING ERRCODE = 'check_violation', CONSTRAINT = 'offline_devices_fixed';
END $$;
--> statement-breakpoint
CREATE TRIGGER offline_devices_guard BEFORE UPDATE ON "offline_devices" FOR EACH ROW EXECUTE FUNCTION offline_devices_guard();
--> statement-breakpoint
-- A held row is settled once and then never changes; while open, what was sent stays as sent (NEW-1784).
CREATE FUNCTION offline_held_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE o jsonb := to_jsonb(OLD); n jsonb := to_jsonb(NEW); ref text;
BEGIN
  IF o = n THEN RETURN NEW; END IF;
  -- A foreign key's "set null", once the row it named is gone.
  FOREACH ref IN ARRAY '{author_id,handed_by,settled_by,device_id}'::text[] LOOP
    IF n ->> ref IS NULL AND o - ref = n - ref THEN
      IF ref = 'device_id' THEN
        IF NOT EXISTS (SELECT 1 FROM public.offline_devices d WHERE d.id = OLD.device_id) THEN RETURN NEW; END IF;
      ELSIF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = o ->> ref) THEN
        RETURN NEW;
      END IF;
    END IF;
  END LOOP;
  IF OLD.outcome IS NULL THEN
    IF NEW.outcome IS NOT NULL THEN
      IF o - '{outcome,settled_by,settled_at,settled_note,body,summary,message}'::text[]
         = n - '{outcome,settled_by,settled_at,settled_note,body,summary,message}'::text[] THEN RETURN NEW; END IF;
    -- The erasure of a person the entry names: the words and the free text go, the entry stays to be settled.
    ELSIF NEW.summary = 'erased' AND NEW.message = '' AND (NEW.body = OLD.body OR NEW.body = OLD.body - 'notes') AND EXISTS (
      SELECT 1 FROM public.users u WHERE pg_catalog.strpos(OLD.body::text, to_jsonb(u.id)::text) > 0
         AND public.campusos_erasure_allows(u.id, o, n, '{summary,message,body}')) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'a held entry keeps what was sent, and a settled one never changes' USING ERRCODE = 'check_violation', CONSTRAINT = 'offline_held_fixed';
END $$;
--> statement-breakpoint
CREATE TRIGGER offline_held_guard BEFORE UPDATE ON "offline_held" FOR EACH ROW EXECUTE FUNCTION offline_held_guard();
--> statement-breakpoint
-- Erasure and export (NEW-1789, P1-08a). An open entry that names the person loses its words; the ids and the figures
-- stay, as it may be the only record of money taken. Their own devices lose the label and are removed; the key stays,
-- so that what is still waiting on the browser can be handed to the office.
CREATE FUNCTION dpdp_subject.erase_offline(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE n_held integer; n_devices integer;
BEGIN
  UPDATE public.offline_held SET summary = 'erased', message = '', body = body - 'notes'
   WHERE body IS NOT NULL AND pg_catalog.strpos(body::text, to_jsonb(who)::text) > 0
     AND (summary <> 'erased' OR message <> '' OR body ? 'notes');
  GET DIAGNOSTICS n_held = ROW_COUNT;
  UPDATE public.offline_devices SET label = 'erased', revoked_at = coalesce(revoked_at, now())
   WHERE user_id = who AND label <> 'erased';
  GET DIAGNOSTICS n_devices = ROW_COUNT;
  RETURN jsonb_build_object('offline_held', n_held, 'offline_devices', n_devices);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_offline(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_offline(text) TO campusos_app;
--> statement-breakpoint
-- A held entry that names the person only inside what was sent. A register names other pupils, so no body or words.
CREATE VIEW dpdp_subject.offline_about WITH (security_invoker = true) AS
  SELECT u.id AS subject_id, 'offline_held'::text AS source, to_jsonb(h) - 'body' - 'summary' - 'message' AS row_data
    FROM public.users u
    JOIN public.offline_held h ON h.institution_id = u.institution_id AND pg_catalog.strpos(h.body::text, to_jsonb(u.id)::text) > 0;
--> statement-breakpoint
REVOKE ALL ON dpdp_subject.offline_about FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON dpdp_subject.offline_about TO campusos_app;
