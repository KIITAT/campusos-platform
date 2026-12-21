-- KAN-22: the daily register keeps four states -- present, absent, late, on
-- leave -- not two. `status` is nullable and `present` stays written beside it
-- (late is present; absent and leave are not), so every reader that only knows
-- present keeps working. A row with no status is read by its present flag.
--
-- Rollback:
--   ALTER TABLE attendance_daily_marks DROP CONSTRAINT attendance_daily_marks_status;
--   ALTER TABLE attendance_daily_marks DROP COLUMN status;

-- Pre-flight: the register exists (attendance 0005).
DO $$
BEGIN
  IF to_regclass('public.attendance_daily_marks') IS NULL THEN
    RAISE EXCEPTION 'attendance 0005 must be applied first';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "attendance_daily_marks" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "attendance_daily_marks" ADD CONSTRAINT "attendance_daily_marks_status" CHECK (status is null or (status in ('present', 'late') and present) or (status in ('absent', 'leave') and not present));
