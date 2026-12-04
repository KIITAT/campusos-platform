-- campusos:contract the TRUNCATE revoke applies to the table this file creates; no existing code uses it
-- P2-25a1: audit trail of the on-prem assistant (one row per question, tool
-- read and answer; commitments only, never prompts or results). New objects
-- only, so no existing row can violate anything.
--
-- Rollback (owner, flag off, after exporting rows still inside retention; also
-- remove the 0021 row from the drizzle journal), as a forward compensation
-- migration, never on a live service:
--   DROP FUNCTION dpdp_retention.purge_assistant(uuid);
--   DROP FUNCTION dpdp_subject.erase_assistant(text);
--   DROP TABLE public.assistant_events;
DO $$
BEGIN
  IF to_regclass('public.assistant_events') IS NOT NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.institutions') IS NULL
     OR to_regprocedure('public.campusos_erase_subject(text)') IS NULL
     OR to_regprocedure('public.campusos_purge_expired(uuid)') IS NULL
     OR to_regprocedure('dpdp_subject.erase_assistant(text)') IS NOT NULL
     OR to_regprocedure('dpdp_retention.purge_assistant(uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'core 0021 pre-flight failed: apply 0020 and check assistant_events is absent';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "assistant_events" (
	"institution_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"turn_id" uuid NOT NULL,
	"ordinal" smallint NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"tool" text,
	"source" text,
	"row_count" integer,
	"key_version" smallint DEFAULT 1 NOT NULL,
	"commitment" text NOT NULL,
	CONSTRAINT "assistant_events_institution_id_turn_id_ordinal_pk" PRIMARY KEY("institution_id","turn_id","ordinal"),
	CONSTRAINT "assistant_ordinal" CHECK (ordinal between 0 and 63),
	CONSTRAINT "assistant_kind" CHECK (kind in ('question','tool','answer')),
	CONSTRAINT "assistant_status" CHECK (status in ('received','started','ok','unavailable','denied','limited','busy','cancelled','failed','changed','csv','print')),
	CONSTRAINT "assistant_tool" CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "assistant_source" CHECK (source ~ '^/[a-z0-9/-]{1,63}$'),
	CONSTRAINT "assistant_row_count" CHECK (row_count between 0 and 2000),
	CONSTRAINT "assistant_commitment" CHECK (commitment ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "assistant_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "assistant_events" ADD CONSTRAINT "assistant_events_institution_id_institutions_id_fk" FOREIGN KEY ("institution_id") REFERENCES "public"."institutions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "assistant_events" ADD CONSTRAINT "assistant_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_one_question" ON "assistant_events" USING btree ("institution_id","turn_id") WHERE kind = 'question';
--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_one_answer" ON "assistant_events" USING btree ("institution_id","turn_id") WHERE kind = 'answer';
--> statement-breakpoint
CREATE INDEX "assistant_event_expiry" ON "assistant_events" USING btree ("institution_id","occurred_at");
--> statement-breakpoint
CREATE INDEX "assistant_event_subject" ON "assistant_events" USING btree ("institution_id","actor_id");
--> statement-breakpoint
CREATE POLICY "assistant_read" ON "assistant_events" AS PERMISSIVE FOR SELECT TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY "assistant_write" ON "assistant_events" AS PERMISSIVE FOR INSERT TO "campusos_app" WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid and exists (select 1 from public.users u
  where u.id = assistant_events.actor_id and u.institution_id = assistant_events.institution_id
    and u.erased_at is null));
--> statement-breakpoint
CREATE POLICY "assistant_erase" ON "assistant_events" AS PERMISSIVE FOR DELETE TO "campusos_app" USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid and exists (select 1 from public.users u
  where u.id = assistant_events.actor_id and u.institution_id = assistant_events.institution_id
    and u.erased_at is not null));
--> statement-breakpoint
REVOKE ALL ON public.assistant_events FROM PUBLIC;
--> statement-breakpoint
REVOKE UPDATE, TRUNCATE ON public.assistant_events FROM campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.assistant_events TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_assistant(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.assistant_events e
   WHERE e.actor_id = who
     AND e.institution_id = nullif(current_setting('app.institution_id', true), '')::uuid
     AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = who
       AND u.institution_id = e.institution_id AND u.erased_at IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('assistant_events', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_assistant(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_assistant(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_assistant(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.assistant_events
   WHERE institution_id = inst AND occurred_at < statement_timestamp() - interval '30 days';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('assistant_events', n);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_assistant(uuid) FROM PUBLIC;
