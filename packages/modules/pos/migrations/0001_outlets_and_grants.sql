-- P2-24c cut a: explicit grants (NEW-1104, D2323) and the index for outlet resolution (D2329).
-- Rollback (keep the data): DROP INDEX public.pos_staff_user; privileges stay as narrowed (re-granting full DML is never wanted).
DO $$
BEGIN
  IF to_regclass('public.pos_outlets') IS NULL OR to_regclass('public.pos_idempotency_keys') IS NULL THEN
    RAISE EXCEPTION 'pos migration 0000 must be applied first';
  END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON public.pos_outlets, public.pos_registers, public.pos_staff, public.pos_floors, public.pos_tables, public.pos_stations,
  public.pos_menu_items, public.pos_variants, public.pos_modifier_groups, public.pos_modifiers, public.pos_item_groups, public.pos_combos,
  public.pos_combo_components, public.pos_menu_history, public.pos_guests, public.pos_loyalty_ledger, public.pos_orders, public.pos_order_lines,
  public.pos_kots, public.pos_kot_lines, public.pos_series_counters, public.pos_sessions, public.pos_cash_movements, public.pos_approvals,
  public.pos_checkouts, public.pos_bills, public.pos_bill_lines, public.pos_bill_taxes, public.pos_tenders, public.pos_credit_notes,
  public.pos_credit_lines, public.pos_credit_taxes, public.pos_refunds, public.pos_postings, public.pos_prints, public.pos_receipt_emails,
  public.pos_idempotency_keys FROM campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.pos_outlets, public.pos_registers, public.pos_floors, public.pos_tables, public.pos_stations,
  public.pos_menu_items, public.pos_variants, public.pos_modifier_groups, public.pos_modifiers, public.pos_combos,
  public.pos_orders, public.pos_kots, public.pos_series_counters, public.pos_sessions, public.pos_approvals, public.pos_checkouts,
  public.pos_postings, public.pos_receipt_emails, public.pos_idempotency_keys, public.pos_guests TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_order_lines, public.pos_tenders TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.pos_staff, public.pos_item_groups, public.pos_combo_components, public.pos_loyalty_ledger TO campusos_app;
--> statement-breakpoint
GRANT UPDATE ON public.pos_staff TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON public.pos_menu_history, public.pos_kot_lines, public.pos_cash_movements, public.pos_bills, public.pos_bill_lines,
  public.pos_bill_taxes, public.pos_credit_notes, public.pos_credit_lines, public.pos_credit_taxes, public.pos_prints TO campusos_app;
--> statement-breakpoint
GRANT UPDATE (id) ON public.pos_bills, public.pos_bill_lines TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_refunds TO campusos_app;
--> statement-breakpoint
GRANT DELETE ON public.pos_guests TO campusos_app;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS pos_staff_user ON public.pos_staff (institution_id, user_id);
