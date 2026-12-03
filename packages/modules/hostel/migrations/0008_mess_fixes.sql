-- P2-22de review fixes (NEW-360, NEW-362): mess plans of one student cannot overlap, and an approved rebate
-- records what was posted to Fees and when.
--
-- Pre-flight: hostel 0006. Existing mess subscriptions that overlap for one student would violate the new
-- constraint; the check below lists how many and stops, so they are corrected by hand first (end or delete
-- the later plan and cancel its Fees charge). On a database that never held 0006 data there are none.
--
-- Rollback (in one transaction, in this order):
--   ALTER TABLE hostel_mess_rebates DROP CONSTRAINT hostel_mess_rebates_posted;
--   ALTER TABLE hostel_mess_rebates DROP COLUMN postings, DROP COLUMN posted_by, DROP COLUMN posted_at;
--   ALTER TABLE hostel_mess_subscriptions DROP CONSTRAINT hostel_mess_subs_no_overlap;
-- Credit notes already posted stay in Fees (they are append-only); the rebate rows that name them go with the columns.
DO $$
DECLARE
  n integer;
BEGIN
  IF to_regclass('public.hostel_mess_subscriptions') IS NULL THEN
    RAISE EXCEPTION 'hostel migration 0006 must be applied first';
  END IF;
  SELECT count(*) INTO n FROM hostel_mess_subscriptions a JOIN hostel_mess_subscriptions b
    ON a.student_id = b.student_id AND a.id < b.id
   AND daterange(a.from_on, a.to_on, '[)') && daterange(b.from_on, b.to_on, '[)');
  IF n > 0 THEN
    RAISE EXCEPTION '% pairs of mess subscriptions overlap for one student; correct them before this migration', n;
  END IF;
END $$;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE hostel_mess_subscriptions
  ADD CONSTRAINT hostel_mess_subs_no_overlap EXCLUDE USING gist (student_id WITH =, daterange(from_on, to_on, '[)') WITH &&);
--> statement-breakpoint
-- Posting an approved rebate to Fees is a separate administrator step (D1376 revised): when it ran, by whom, and
-- one entry per term it touched (a shrunk charge or a credit note, with its amount).
ALTER TABLE hostel_mess_rebates ADD COLUMN posted_at timestamptz;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ADD COLUMN posted_by text REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ADD COLUMN postings jsonb;
--> statement-breakpoint
ALTER TABLE hostel_mess_rebates ADD CONSTRAINT hostel_mess_rebates_posted CHECK ((posted_at IS NULL) = (postings IS NULL) AND (posted_at IS NULL OR status = 'approved'));
