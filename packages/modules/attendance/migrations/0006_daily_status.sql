-- KAN-22: the daily register keeps four states -- present, absent, late, on
-- leave -- not two. `status` is nullable and `present` stays written beside it
-- (late is present; absent and leave are not), so every reader that only knows
-- present keeps working. A row with no status is read by its present flag.
--
-- Rollback (before redeploying code older than this change): drop the COLUMN, which
-- takes the constraint with it. Dropping only the constraint leaves stale statuses
-- that older code, writing present alone, does not correct and the new code reads.
-- Then delete this file's plugin_migrations row, or the next upgrade skips it and
-- the register fails on the missing column.
--   ALTER TABLE attendance_daily_marks DROP COLUMN status;
--   DELETE FROM plugin_migrations WHERE module_id = 'attendance' AND filename = '0006_daily_status.sql';

SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Pre-flight: the register exists (attendance 0005).
DO $$
BEGIN
  IF to_regclass('public.attendance_daily_marks') IS NULL THEN
    RAISE EXCEPTION 'attendance 0005 must be applied first';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "attendance_daily_marks" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "attendance_daily_marks" ADD CONSTRAINT "attendance_daily_marks_status" CHECK (status is null or (status in ('present', 'late') and present) or (status in ('absent', 'leave') and not present)) NOT VALID;--> statement-breakpoint
ALTER TABLE "attendance_daily_marks" VALIDATE CONSTRAINT "attendance_daily_marks_status";
