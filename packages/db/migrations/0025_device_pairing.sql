-- P1-15c.3: which kind of client holds a device bearer, and when the browser session that started its pairing
-- passed the second factor (NEW-471). Provisional number: P2-01 is expected to take core 0023 first; whichever of
-- the two merges second renumbers with no gap in the journal (plan P1-15 section 4).
--
-- Both columns are NULL for every existing row: a bearer with no marker keeps working (installed mobile clients
-- send none), and no code ever refuses one for the missing marker alone.
--
-- Pre-flight (the migration refuses, changing nothing): device_tokens missing, a row without an owner or an
-- institution, or either new column already present.
DO $$
BEGIN
  IF to_regclass('public.device_tokens') IS NULL THEN
    RAISE EXCEPTION 'core 0025 pre-flight failed: device_tokens is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'device_tokens' AND column_name IN ('client', 'pairing_mfa_at')) THEN
    RAISE EXCEPTION 'core 0025 pre-flight failed: client or pairing_mfa_at already exists';
  END IF;
  IF EXISTS (SELECT 1 FROM public.device_tokens d
               LEFT JOIN public.users u ON u.id = d.user_id
               LEFT JOIN public.institutions i ON i.id = d.institution_id
              WHERE d.created_at IS NULL OR u.id IS NULL OR i.id IS NULL) THEN
    RAISE EXCEPTION 'core 0025 pre-flight failed: device_tokens rows without a creation time, a user or an institution exist';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.device_tokens
  ADD COLUMN client text,
  ADD COLUMN pairing_mfa_at timestamptz,
  ADD CONSTRAINT device_tokens_client_check CHECK (client IN ('mobile', 'desktop'));

-- ROLLBACK SQL (offline previous-code clone to prove old code compatibility, or a reviewed forward correction; never on a live hub):
-- BEGIN;
-- ALTER TABLE public.device_tokens DROP CONSTRAINT device_tokens_client_check,
--   DROP COLUMN pairing_mfa_at, DROP COLUMN client;
-- COMMIT;
