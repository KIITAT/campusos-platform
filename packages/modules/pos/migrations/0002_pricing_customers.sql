-- P2-24c cut c: inclusive prices, line and fixed discounts, buyers on bills, hash version (D2326, D2335-D2343).
-- Rollback (only before any bill with hash_version 2 exists):
--   ALTER TABLE pos_bill_lines DROP COLUMN order_line_id, DROP COLUMN menu_amount_paise, DROP COLUMN discount_paise;
--   ALTER TABLE pos_bills DROP COLUMN hash_version, DROP COLUMN prices_include_tax, DROP COLUMN buyer_party_id, DROP COLUMN buyer_name,
--     DROP COLUMN buyer_gstin, DROP COLUMN buyer_state_code, DROP COLUMN buyer_address;
--   ALTER TABLE pos_order_lines DROP COLUMN discount_bp;
--   ALTER TABLE pos_orders DROP CONSTRAINT pos_orders_discount_kind_v2, DROP CONSTRAINT pos_orders_discount_shape, DROP CONSTRAINT pos_orders_fixed_shape,
--     DROP COLUMN prices_include_tax, DROP COLUMN discount_amount_paise, DROP COLUMN buyer_party_id;
--   then re-add 0000's two checks: CHECK (discount_kind IS NULL OR discount_kind IN ('manual','loyalty')), CHECK ((discount_bp = 0) = (discount_kind IS NULL));
--   ALTER TABLE pos_outlets DROP COLUMN prices_include_tax;
DO $$
BEGIN
  IF to_regclass('public.pos_staff_user') IS NULL THEN RAISE EXCEPTION 'pos migration 0001 must be applied first'; END IF;
  IF EXISTS (SELECT 1 FROM public.pos_orders WHERE discount_kind IS NOT NULL AND discount_kind NOT IN ('manual','loyalty')) THEN
    RAISE EXCEPTION 'unexpected discount kinds on pos_orders';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_outlets ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false;
--> statement-breakpoint
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'public.pos_orders'::regclass AND contype = 'c'
    AND (pg_get_constraintdef(oid) LIKE '%discount_kind%manual%loyalty%' OR pg_get_constraintdef(oid) LIKE '%(discount_bp = 0) = (discount_kind IS NULL)%') LOOP
    EXECUTE format('ALTER TABLE public.pos_orders DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE public.pos_orders
  ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false,
  ADD COLUMN discount_amount_paise bigint NOT NULL DEFAULT 0 CHECK (discount_amount_paise BETWEEN 0 AND 10000000),
  ADD COLUMN buyer_party_id uuid REFERENCES public.finance_parties(id) ON DELETE RESTRICT,
  ADD CONSTRAINT pos_orders_discount_kind_v2 CHECK (discount_kind IS NULL OR discount_kind IN ('manual','loyalty','fixed')),
  ADD CONSTRAINT pos_orders_discount_shape CHECK ((discount_kind IS NULL) = (discount_bp = 0 AND discount_amount_paise = 0)),
  ADD CONSTRAINT pos_orders_fixed_shape CHECK ((discount_kind = 'fixed') = (discount_amount_paise > 0) AND (discount_kind IS DISTINCT FROM 'fixed' OR discount_bp = 0));
--> statement-breakpoint
ALTER TABLE public.pos_order_lines ADD COLUMN discount_bp integer NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000);
--> statement-breakpoint
ALTER TABLE public.pos_bills
  ADD COLUMN hash_version smallint NOT NULL DEFAULT 1 CHECK (hash_version IN (1, 2)),
  ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false,
  ADD COLUMN buyer_party_id uuid REFERENCES public.finance_parties(id) ON DELETE RESTRICT,
  ADD COLUMN buyer_name text CHECK (buyer_name IS NULL OR length(btrim(buyer_name)) BETWEEN 1 AND 200),
  ADD COLUMN buyer_gstin text CHECK (buyer_gstin IS NULL OR buyer_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  ADD COLUMN buyer_state_code text CHECK (buyer_state_code IS NULL OR buyer_state_code ~ '^[0-9]{2}$'),
  ADD COLUMN buyer_address text CHECK (buyer_address IS NULL OR length(buyer_address) <= 200),
  ADD CONSTRAINT pos_bills_buyer_shape CHECK ((buyer_gstin IS NULL) = (buyer_party_id IS NULL) AND (buyer_name IS NULL) = (buyer_party_id IS NULL) AND (buyer_party_id IS NULL OR buyer_state_code IS NOT NULL));
--> statement-breakpoint
ALTER TABLE public.pos_bill_lines
  ADD COLUMN order_line_id uuid,
  ADD COLUMN menu_amount_paise bigint CHECK (menu_amount_paise IS NULL OR menu_amount_paise >= 0),
  ADD COLUMN discount_paise bigint NOT NULL DEFAULT 0 CHECK (discount_paise >= 0);
