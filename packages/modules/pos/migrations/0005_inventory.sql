-- P2-24c cut f: recipes, frozen consumption, wastage, stock counts and their postings (D2358-D2367).
-- Rollback (only before any posting of kind consumption, restock, wastage or count exists):
--   DROP TABLE pos_stock_count_lines, pos_stock_counts, pos_wastage, pos_bill_consumption, pos_recipe_lines;
--   ALTER TABLE pos_postings DROP CONSTRAINT pos_postings_source_kind_v2, DROP COLUMN finance_stock_entry_id,
--     ADD CONSTRAINT pos_postings_source_kind_check CHECK (source_kind IN ('bill','credit','refund'));
--   ALTER TABLE pos_credit_notes DROP COLUMN restock; ALTER TABLE pos_outlets DROP COLUMN cogs_account_id, DROP COLUMN wastage_account_id;
DO $$
BEGIN
  IF to_regclass('public.pos_table_orders') IS NULL THEN RAISE EXCEPTION 'pos migration 0004 must be applied first'; END IF;
  IF to_regclass('public.finance_stock_entries') IS NULL THEN RAISE EXCEPTION 'the finance stock tables are missing'; END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_outlets
  ADD COLUMN cogs_account_id uuid REFERENCES public.finance_accounts(id) ON DELETE RESTRICT,
  ADD COLUMN wastage_account_id uuid REFERENCES public.finance_accounts(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE public.pos_credit_notes ADD COLUMN restock boolean NOT NULL DEFAULT false;
--> statement-breakpoint
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'public.pos_postings'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%source_kind%' LOOP
    EXECUTE format('ALTER TABLE public.pos_postings DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_postings
  ADD CONSTRAINT pos_postings_source_kind_v2 CHECK (source_kind IN ('bill','credit','refund','consumption','restock','wastage','count')),
  ADD COLUMN finance_stock_entry_id uuid REFERENCES public.finance_stock_entries(id) ON DELETE RESTRICT;
--> statement-breakpoint
CREATE TABLE public.pos_recipe_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  target_kind text NOT NULL CHECK (target_kind IN ('item','variant','modifier')),
  target_id uuid NOT NULL,
  finance_item_id uuid NOT NULL REFERENCES public.finance_items(id) ON DELETE RESTRICT,
  qty_milli bigint NOT NULL CHECK (qty_milli BETWEEN 1 AND 100000000),
  created_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, target_kind, target_id, finance_item_id),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_bill_consumption (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  finance_item_id uuid NOT NULL REFERENCES public.finance_items(id) ON DELETE RESTRICT,
  qty_milli bigint NOT NULL CHECK (qty_milli > 0),
  UNIQUE (institution_id, id), UNIQUE (bill_id, order_line_id, finance_item_id),
  FOREIGN KEY (institution_id, bill_id) REFERENCES public.pos_bills(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_wastage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  finance_item_id uuid NOT NULL REFERENCES public.finance_items(id) ON DELETE RESTRICT,
  qty_milli bigint NOT NULL CHECK (qty_milli > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 120),
  business_date date NOT NULL,
  recorded_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_stock_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  business_date date NOT NULL,
  counted_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_stock_count_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  count_id uuid NOT NULL,
  finance_item_id uuid NOT NULL REFERENCES public.finance_items(id) ON DELETE RESTRICT,
  qty_milli bigint NOT NULL CHECK (qty_milli >= 0),
  -- Counted less what the store will hold once everything queued before the count has posted (NEW-1453).
  diff_milli bigint NOT NULL,
  UNIQUE (count_id, finance_item_id),
  FOREIGN KEY (institution_id, count_id) REFERENCES public.pos_stock_counts(institution_id, id)
);
--> statement-breakpoint
CREATE INDEX pos_recipe_target ON public.pos_recipe_lines (institution_id, target_kind, target_id);
--> statement-breakpoint
CREATE INDEX pos_wastage_day ON public.pos_wastage (institution_id, outlet_id, business_date);
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_recipe_lines','pos_bill_consumption','pos_wastage','pos_stock_counts','pos_stock_count_lines'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM campusos_app', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['pos_bill_consumption','pos_wastage','pos_stock_counts','pos_stock_count_lines'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.pos_immutable()', t || '_immutable', t);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.pos_recipe_lines TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON public.pos_bill_consumption, public.pos_wastage, public.pos_stock_counts, public.pos_stock_count_lines TO campusos_app;
