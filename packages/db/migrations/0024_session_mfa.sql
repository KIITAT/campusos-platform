-- P1-15c.1: browser session creation time, second-factor state and the TOTP
-- factor table (NEW-455, NEW-477). Provisional number: P2-01 is expected to
-- take core 0023 first; whichever of the two merges second renumbers with no
-- gap in the journal (plan P1-15 section 4).
--
-- Pre-flight (the migration refuses, changing nothing, on any of these):
-- sessions or users missing, a session row with no token, expiry or owner,
-- or the new columns / table already present.
--
-- Legacy sessions longer than 30 minutes are clamped to 30 minutes from now,
-- never extended. Older web rollback: fence privileged access and revoke the
-- affected sessions; the additive columns can stay.
DO $$
BEGIN
  IF to_regclass('public.sessions') IS NULL OR to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'core 0024 pre-flight failed: apply 0022 and check sessions and users exist';
  END IF;
  IF to_regclass('public.auth_mfa') IS NOT NULL OR EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'sessions' AND column_name IN ('created_at', 'mfa_verified_at')
  ) THEN
    RAISE EXCEPTION 'core 0024 pre-flight failed: auth_mfa or the session columns already exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.sessions s LEFT JOIN public.users u ON u.id = s."userId"
     WHERE s."sessionToken" IS NULL OR s.expires IS NULL OR u.id IS NULL
  ) THEN
    RAISE EXCEPTION 'core 0024 pre-flight failed: sessions without a token, an expiry or an owner exist';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.sessions
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN mfa_verified_at timestamptz;
--> statement-breakpoint
UPDATE public.sessions SET expires = LEAST(expires, now() + interval '30 minutes')
 WHERE expires > now() + interval '30 minutes';
--> statement-breakpoint
CREATE TABLE public.auth_mfa (
  user_id text PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  institution_id uuid REFERENCES public.institutions(id) ON DELETE CASCADE,
  secret_cipher text NOT NULL,
  enrollment_expires_at timestamptz,
  enabled_at timestamptz,
  last_step bigint,
  CONSTRAINT auth_mfa_enrollment_state CHECK (
    (enabled_at IS NULL AND enrollment_expires_at IS NOT NULL AND last_step IS NULL)
    OR (enabled_at IS NOT NULL AND enrollment_expires_at IS NULL AND last_step IS NOT NULL AND last_step >= 0)
  )
);
--> statement-breakpoint
ALTER TABLE public.auth_mfa ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY auth_mfa_tenant ON public.auth_mfa TO campusos_app
  USING (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid)
  WITH CHECK (institution_id = nullif(current_setting('app.institution_id', true), '')::uuid);
--> statement-breakpoint
REVOKE ALL ON public.auth_mfa FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON public.auth_mfa FROM campusos_app;
--> statement-breakpoint
-- The checked erasure function (owner and ACL kept from 0012) also forgets the factor.
CREATE OR REPLACE FUNCTION public.campusos_forget_credentials(who text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $body$
DECLARE
  inst uuid := nullif(current_setting('app.institution_id', true), '')::uuid;
  n_sessions integer;
  n_accounts integer;
  n_devices integer;
  n_invitations integer;
BEGIN
  IF inst IS NULL OR NOT EXISTS (
    SELECT 1 FROM users WHERE id = who AND institution_id = inst AND erased_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'credentials are removed only for a person erased in this institution'
      USING ERRCODE = 'check_violation';
  END IF;
  DELETE FROM auth_mfa WHERE user_id = who;
  DELETE FROM sessions WHERE "userId" = who;
  GET DIAGNOSTICS n_sessions = ROW_COUNT;
  DELETE FROM accounts WHERE "userId" = who;
  GET DIAGNOSTICS n_accounts = ROW_COUNT;
  DELETE FROM device_tokens WHERE user_id = who AND institution_id = inst;
  GET DIAGNOSTICS n_devices = ROW_COUNT;
  UPDATE invitations SET email = 'erased+' || id || '@invalid'
   WHERE user_id = who AND institution_id = inst AND email NOT LIKE 'erased+%';
  GET DIAGNOSTICS n_invitations = ROW_COUNT;
  RETURN jsonb_build_object('sessions', n_sessions, 'accounts', n_accounts,
                            'device_tokens', n_devices, 'invitations', n_invitations);
END
$body$;

-- ROLLBACK SQL (offline scratch clone to prove old code compatibility, or a reviewed forward correction; never on a live hub):
-- BEGIN;
-- CREATE OR REPLACE FUNCTION public.campusos_forget_credentials(who text) ... (the 0012 body, without the auth_mfa delete);
-- DROP POLICY auth_mfa_tenant ON public.auth_mfa;
-- DROP TABLE public.auth_mfa;
-- ALTER TABLE public.sessions DROP COLUMN mfa_verified_at, DROP COLUMN created_at;
-- COMMIT;
-- Legacy expiry windows stay shortened. MFA factors and verification states need the pre-cutover backup.
