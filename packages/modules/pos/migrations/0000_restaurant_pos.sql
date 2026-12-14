-- P2-24: restaurant point of sale (decisions D1500 to D1552).
-- campusos:contract the only TRUNCATE here is REVOKE TRUNCATE, which removes a privilege from new tables
-- Rollback (nothing outside this module depends on these objects; keep the applied migration and the data in production):
--   DROP FUNCTION dpdp_subject.erase_pos(text), dpdp_retention.purge_pos(uuid), public.pos_series_gaps(uuid, text, text, uuid);
--   DROP TABLE pos_idempotency_keys, pos_receipt_emails, pos_prints, pos_postings, pos_refunds, pos_credit_taxes, pos_credit_lines,
--     pos_credit_notes, pos_tenders, pos_bill_taxes, pos_bill_lines, pos_bills, pos_checkouts, pos_approvals, pos_cash_movements,
--     pos_sessions, pos_series_counters, pos_kot_lines, pos_kots, pos_order_lines, pos_orders, pos_loyalty_ledger, pos_guests,
--     pos_menu_history, pos_combo_components, pos_combos, pos_item_groups, pos_modifiers, pos_modifier_groups, pos_variants,
--     pos_menu_items, pos_stations, pos_tables, pos_floors, pos_staff, pos_registers, pos_outlets;
--   DROP FUNCTION pos_immutable(), pos_tender_guard(), pos_counter_guard(), pos_bill_balanced(), pos_tender_balanced(), pos_credit_cap(), pos_credit_line_cap(),
--     pos_ledger_guard(), pos_ledger_immutable(), pos_order_guard(), pos_order_line_guard(), pos_approval_guard(), pos_credit_approval_guard(), pos_refund_guard();
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND left(relname, 4) = 'pos_'
  ) THEN
    RAISE EXCEPTION 'the pos tables already exist';
  END IF;
  IF to_regnamespace('dpdp_subject') IS NULL OR to_regnamespace('dpdp_retention') IS NULL OR to_regclass('public.audit_chain') IS NULL THEN
    RAISE EXCEPTION 'core migrations 0008, 0012 and 0016 must be applied first';
  END IF;
  IF to_regclass('public.finance_invoices') IS NULL OR to_regclass('public.finance_payments') IS NULL
     OR to_regclass('public.finance_parties') IS NULL OR to_regclass('public.finance_tax_templates') IS NULL
     OR to_regclass('public.finance_accounts') IS NULL OR to_regclass('public.finance_warehouses') IS NULL
     OR to_regclass('public.finance_items') IS NULL THEN
    RAISE EXCEPTION 'the finance module must be installed first';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE public.pos_outlets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9]{2,8}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  address text CHECK (address IS NULL OR length(address) <= 200),
  fssai_no text CHECK (fssai_no IS NULL OR fssai_no ~ '^[0-9]{14}$'),
  series_prefix text NOT NULL DEFAULT 'PS' CHECK (series_prefix ~ '^[A-Z0-9]{1,2}$'),
  tax_profile text NOT NULL DEFAULT 'regular_5_no_itc' CHECK (tax_profile IN ('regular_5_no_itc','regular_18_specified')),
  tax_template_id uuid REFERENCES public.finance_tax_templates(id) ON DELETE RESTRICT,
  walkin_party_id uuid REFERENCES public.finance_parties(id) ON DELETE RESTRICT,
  warehouse_id uuid REFERENCES public.finance_warehouses(id) ON DELETE RESTRICT,
  cost_center text,
  cash_account_id uuid REFERENCES public.finance_accounts(id) ON DELETE RESTRICT,
  upi_account_id uuid REFERENCES public.finance_accounts(id) ON DELETE RESTRICT,
  card_account_id uuid REFERENCES public.finance_accounts(id) ON DELETE RESTRICT,
  approval_threshold_paise bigint NOT NULL DEFAULT 0 CHECK (approval_threshold_paise >= 0),
  max_discount_bp integer NOT NULL DEFAULT 5000 CHECK (max_discount_bp BETWEEN 0 AND 10000),
  bill_footer text CHECK (bill_footer IS NULL OR length(bill_footer) <= 120),
  loyalty_enabled boolean NOT NULL DEFAULT false,
  earn_points_per_100_rupees integer NOT NULL DEFAULT 1 CHECK (earn_points_per_100_rupees BETWEEN 0 AND 100),
  redeem_value_paise integer NOT NULL DEFAULT 100 CHECK (redeem_value_paise BETWEEN 1 AND 10000),
  min_redeem_points integer NOT NULL DEFAULT 10 CHECK (min_redeem_points BETWEEN 1 AND 10000),
  max_redeem_bp integer NOT NULL DEFAULT 5000 CHECK (max_redeem_bp BETWEEN 0 AND 10000),
  points_expiry_days integer CHECK (points_expiry_days IS NULL OR points_expiry_days BETWEEN 30 AND 3650),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, code), UNIQUE (institution_id, series_prefix)
);
--> statement-breakpoint
CREATE TABLE public.pos_registers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9]{1,8}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  series_code text NOT NULL CHECK (series_code ~ '^[A-Z0-9]$'),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, code), UNIQUE (institution_id, outlet_id, series_code),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  capability text NOT NULL CHECK (capability IN ('cashier','manager')),
  appointed_by text REFERENCES public.users(id) ON DELETE SET NULL,
  appointed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, outlet_id, user_id),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_floors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  position integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, name),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  floor_id uuid NOT NULL,
  code text NOT NULL CHECK (length(btrim(code)) BETWEEN 1 AND 8),
  seats integer NOT NULL DEFAULT 2 CHECK (seats BETWEEN 1 AND 40),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, code),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, floor_id) REFERENCES public.pos_floors(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_stations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9]{1,8}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  active boolean NOT NULL DEFAULT true,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, code),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9-]{1,12}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  category text NOT NULL CHECK (length(btrim(category)) BETWEEN 1 AND 30),
  price_paise bigint NOT NULL CHECK (price_paise BETWEEN 0 AND 10000000),
  station_id uuid NOT NULL,
  tax_template_id uuid REFERENCES public.finance_tax_templates(id) ON DELETE RESTRICT,
  hsn_sac text NOT NULL DEFAULT '9963' CHECK (hsn_sac ~ '^[0-9]{4,8}$'),
  finance_item_id uuid REFERENCES public.finance_items(id) ON DELETE RESTRICT,
  active boolean NOT NULL DEFAULT true,
  position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 999),
  rev integer NOT NULL DEFAULT 1,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, code),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, station_id) REFERENCES public.pos_stations(institution_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE public.pos_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 30),
  price_paise bigint NOT NULL CHECK (price_paise BETWEEN 0 AND 10000000),
  finance_item_id uuid REFERENCES public.finance_items(id) ON DELETE RESTRICT,
  active boolean NOT NULL DEFAULT true,
  rev integer NOT NULL DEFAULT 1,
  UNIQUE (institution_id, id), UNIQUE (institution_id, item_id, name),
  FOREIGN KEY (institution_id, item_id) REFERENCES public.pos_menu_items(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_modifier_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  min_select integer NOT NULL DEFAULT 0 CHECK (min_select BETWEEN 0 AND 5),
  max_select integer NOT NULL DEFAULT 1 CHECK (max_select BETWEEN 1 AND 10),
  active boolean NOT NULL DEFAULT true,
  rev integer NOT NULL DEFAULT 1,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, name), CHECK (min_select <= max_select),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_modifiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  group_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 30),
  delta_paise bigint NOT NULL DEFAULT 0 CHECK (delta_paise BETWEEN 0 AND 1000000),
  active boolean NOT NULL DEFAULT true,
  rev integer NOT NULL DEFAULT 1,
  UNIQUE (institution_id, id), UNIQUE (institution_id, group_id, name),
  FOREIGN KEY (institution_id, group_id) REFERENCES public.pos_modifier_groups(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_item_groups (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  group_id uuid NOT NULL,
  PRIMARY KEY (item_id, group_id),
  FOREIGN KEY (institution_id, item_id) REFERENCES public.pos_menu_items(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, group_id) REFERENCES public.pos_modifier_groups(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_combos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9-]{1,12}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  price_paise bigint NOT NULL CHECK (price_paise BETWEEN 0 AND 10000000),
  active boolean NOT NULL DEFAULT true,
  rev integer NOT NULL DEFAULT 1,
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, code),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_combo_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  combo_id uuid NOT NULL,
  item_id uuid NOT NULL,
  variant_id uuid,
  qty integer NOT NULL CHECK (qty BETWEEN 1 AND 20),
  share_paise bigint NOT NULL CHECK (share_paise >= 0),
  CHECK (share_paise % qty = 0),
  FOREIGN KEY (institution_id, combo_id) REFERENCES public.pos_combos(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, item_id) REFERENCES public.pos_menu_items(institution_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (institution_id, variant_id) REFERENCES public.pos_variants(institution_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE public.pos_menu_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  entity text NOT NULL CHECK (entity IN ('item','variant','group','modifier','combo')),
  entity_id uuid NOT NULL,
  rev integer NOT NULL,
  snapshot jsonb NOT NULL,
  changed_by text REFERENCES public.users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, entity, entity_id, rev)
);
--> statement-breakpoint
CREATE INDEX pos_menu_history_page ON public.pos_menu_history (institution_id, changed_at DESC, id DESC);
--> statement-breakpoint
CREATE TABLE public.pos_guests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  phone_norm text NOT NULL CHECK (phone_norm ~ '^[6-9][0-9]{9}$'),
  name text CHECK (name IS NULL OR length(btrim(name)) BETWEEN 1 AND 60),
  email text CHECK (email IS NULL OR (length(email) BETWEEN 3 AND 254 AND email = lower(email))),
  user_id text REFERENCES public.users(id) ON DELETE SET NULL,
  loyalty_consent boolean NOT NULL DEFAULT false,
  loyalty_consent_at timestamptz,
  loyalty_consent_by text REFERENCES public.users(id) ON DELETE SET NULL,
  marketing_consent boolean NOT NULL DEFAULT false,
  marketing_consent_at timestamptz,
  marketing_consent_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, phone_norm)
);
--> statement-breakpoint
CREATE TABLE public.pos_loyalty_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  guest_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('earn','redeem','reverse_earn','restore_redeem','expire')),
  points integer NOT NULL,
  bill_id uuid,
  credit_id uuid,
  created_by text REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('earn','restore_redeem') AND points > 0) OR (kind IN ('redeem','reverse_earn','expire') AND points < 0)),
  FOREIGN KEY (institution_id, guest_id) REFERENCES public.pos_guests(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX pos_loyalty_ledger_guest ON public.pos_loyalty_ledger (guest_id, created_at DESC);
--> statement-breakpoint
CREATE TABLE public.pos_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  register_id uuid NOT NULL,
  opened_by text NOT NULL REFERENCES public.users(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  business_date date NOT NULL,
  opening_float_paise bigint NOT NULL CHECK (opening_float_paise BETWEEN 0 AND 10000000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','counting','closed')),
  counted_cash_paise bigint,
  expected_cash_paise bigint,
  variance_paise bigint,
  counted_by text REFERENCES public.users(id),
  counted_at timestamptz,
  variance_reason text CHECK (variance_reason IS NULL OR length(variance_reason) BETWEEN 5 AND 200),
  variance_approved_by text REFERENCES public.users(id),
  closed_by text REFERENCES public.users(id),
  closed_at timestamptz,
  close_warnings jsonb,
  UNIQUE (institution_id, id),
  CHECK (status = 'open' OR (counted_cash_paise IS NOT NULL AND expected_cash_paise IS NOT NULL AND variance_paise IS NOT NULL AND counted_by IS NOT NULL)),
  CHECK (status <> 'closed' OR (closed_by IS NOT NULL AND closed_at IS NOT NULL AND (variance_paise = 0 OR
    (variance_approved_by IS NOT NULL AND variance_approved_by <> counted_by AND variance_reason IS NOT NULL)))),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, register_id) REFERENCES public.pos_registers(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX pos_sessions_one_per_register ON public.pos_sessions (institution_id, register_id) WHERE status IN ('open','counting');
--> statement-breakpoint
CREATE UNIQUE INDEX pos_sessions_one_per_user ON public.pos_sessions (institution_id, opened_by) WHERE status IN ('open','counting');
--> statement-breakpoint
CREATE TABLE public.pos_cash_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pay_in','pay_out','deposit')),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 10000000),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 120),
  by_user text NOT NULL REFERENCES public.users(id),
  at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (institution_id, session_id) REFERENCES public.pos_sessions(institution_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE public.pos_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  opened_session_id uuid,
  channel text NOT NULL CHECK (channel IN ('dine_in','takeaway','delivery')),
  table_id uuid,
  covers integer CHECK (covers IS NULL OR covers BETWEEN 1 AND 99),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','held','paying','billed','cancelled')),
  version integer NOT NULL DEFAULT 1,
  business_date date NOT NULL,
  order_no integer NOT NULL CHECK (order_no >= 1),
  guest_id uuid,
  guest_name text CHECK (guest_name IS NULL OR length(btrim(guest_name)) BETWEEN 1 AND 60),
  guest_phone text CHECK (guest_phone IS NULL OR guest_phone ~ '^[0-9+ -]{8,15}$'),
  guest_address text CHECK (guest_address IS NULL OR length(btrim(guest_address)) BETWEEN 1 AND 200),
  promised_at timestamptz,
  delivery_state text CHECK (delivery_state IS NULL OR delivery_state IN ('ready','handed_off')),
  discount_bp integer NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
  discount_kind text CHECK (discount_kind IS NULL OR discount_kind IN ('manual','loyalty')),
  discount_approval_id uuid,
  loyalty_points integer NOT NULL DEFAULT 0 CHECK (loyalty_points >= 0),
  cancel_reason text CHECK (cancel_reason IS NULL OR length(cancel_reason) BETWEEN 3 AND 120),
  cancelled_by text REFERENCES public.users(id),
  cancelled_at timestamptz,
  created_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, business_date, order_no),
  CHECK ((channel = 'dine_in') = (table_id IS NOT NULL)),
  CHECK (channel <> 'delivery' OR status IN ('billed','cancelled') OR (guest_name IS NOT NULL AND guest_phone IS NOT NULL AND guest_address IS NOT NULL AND promised_at IS NOT NULL)),
  CHECK (status <> 'cancelled' OR (cancel_reason IS NOT NULL AND cancelled_by IS NOT NULL)),
  CHECK ((discount_bp = 0) = (discount_kind IS NULL)),
  CHECK (discount_kind IS DISTINCT FROM 'loyalty' OR loyalty_points > 0),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, table_id) REFERENCES public.pos_tables(institution_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (institution_id, opened_session_id) REFERENCES public.pos_sessions(institution_id, id) ON DELETE SET NULL (opened_session_id),
  FOREIGN KEY (institution_id, guest_id) REFERENCES public.pos_guests(institution_id, id) ON DELETE SET NULL (guest_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX pos_orders_one_per_table ON public.pos_orders (institution_id, outlet_id, table_id)
  WHERE table_id IS NOT NULL AND status IN ('open','held','paying');
--> statement-breakpoint
CREATE INDEX pos_orders_status ON public.pos_orders (institution_id, outlet_id, status, created_at DESC);
--> statement-breakpoint
CREATE TABLE public.pos_order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  seq integer NOT NULL,
  menu_item_id uuid,
  variant_id uuid,
  combo_id uuid,
  combo_group uuid,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 140),
  qty integer NOT NULL CHECK (qty BETWEEN 1 AND 99),
  unit_rate_paise bigint NOT NULL CHECK (unit_rate_paise >= 0),
  modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
  note text CHECK (note IS NULL OR length(note) <= 80),
  station_id uuid NOT NULL,
  tax_template_id uuid,
  hsn_sac text NOT NULL,
  finance_item_id uuid,
  item_rev integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')),
  kot_sent boolean NOT NULL DEFAULT false,
  cancel_sent boolean NOT NULL DEFAULT false,
  created_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (order_id, seq),
  CHECK (status <> 'void' OR kot_sent),
  FOREIGN KEY (institution_id, order_id) REFERENCES public.pos_orders(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_kots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  order_id uuid NOT NULL,
  station_id uuid NOT NULL,
  business_date date NOT NULL,
  kot_no integer NOT NULL CHECK (kot_no >= 1),
  kind text NOT NULL CHECK (kind IN ('new','amend')),
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','ready','served')),
  table_code text,
  channel text NOT NULL,
  order_no integer NOT NULL,
  register_code text,
  created_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  status_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, outlet_id, business_date, kot_no),
  FOREIGN KEY (institution_id, order_id) REFERENCES public.pos_orders(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, station_id) REFERENCES public.pos_stations(institution_id, id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE TABLE public.pos_kot_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  kot_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('add','cancel')),
  qty integer NOT NULL CHECK (qty BETWEEN 1 AND 99),
  name text NOT NULL,
  detail text,
  FOREIGN KEY (institution_id, kot_id) REFERENCES public.pos_kots(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, order_line_id) REFERENCES public.pos_order_lines(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_series_counters (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  series text NOT NULL CHECK (series IN ('bill','credit','kot','token')),
  counter_key uuid NOT NULL,
  scope text NOT NULL CHECK (length(scope) BETWEEN 1 AND 10),
  last_value integer NOT NULL CHECK (last_value >= 1),
  PRIMARY KEY (institution_id, series, counter_key, scope)
);
--> statement-breakpoint
CREATE TABLE public.pos_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('discount','cancel','credit')),
  target_id uuid NOT NULL,
  binding jsonb NOT NULL,
  binding_hash text NOT NULL CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
  amount_paise bigint NOT NULL CHECK (amount_paise >= 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','used')),
  requested_by text NOT NULL REFERENCES public.users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by text REFERENCES public.users(id),
  decided_at timestamptz,
  decision_note text CHECK (decision_note IS NULL OR length(decision_note) <= 200),
  used_at timestamptz,
  UNIQUE (institution_id, id),
  CHECK ((status = 'pending') = (decided_by IS NULL)),
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CHECK ((status = 'used') = (used_at IS NOT NULL)),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_checkouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_version integer NOT NULL,
  session_id uuid NOT NULL,
  register_id uuid NOT NULL,
  total_paise bigint NOT NULL CHECK (total_paise >= 1),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','completed','abandoned')),
  abandon_reason text CHECK (abandon_reason IS NULL OR length(abandon_reason) BETWEEN 3 AND 120),
  created_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (institution_id, id),
  CHECK ((status = 'pending') = (closed_at IS NULL)),
  FOREIGN KEY (institution_id, order_id) REFERENCES public.pos_orders(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, session_id) REFERENCES public.pos_sessions(institution_id, id) ON DELETE CASCADE,
  FOREIGN KEY (institution_id, register_id) REFERENCES public.pos_registers(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX pos_checkouts_one_pending ON public.pos_checkouts (institution_id, order_id) WHERE status = 'pending';
--> statement-breakpoint
CREATE TABLE public.pos_bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  register_id uuid NOT NULL,
  session_id uuid NOT NULL,
  order_id uuid NOT NULL,
  checkout_id uuid NOT NULL,
  number text NOT NULL CHECK (number ~ '^[A-Z0-9/-]{1,16}$'),
  series_scope text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  business_date date NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  issued_by text NOT NULL REFERENCES public.users(id),
  channel text NOT NULL,
  order_no integer NOT NULL,
  table_code text,
  issuer_name text NOT NULL,
  issuer_gstin text NOT NULL,
  issuer_address text,
  issuer_state_code text NOT NULL,
  fssai_no text NOT NULL CHECK (fssai_no ~ '^[0-9]{14}$'),
  place_of_supply text NOT NULL,
  discount_bp integer NOT NULL DEFAULT 0,
  discount_paise bigint NOT NULL DEFAULT 0,
  net_paise bigint NOT NULL CHECK (net_paise >= 0),
  tax_paise bigint NOT NULL CHECK (tax_paise >= 0),
  rounding_paise bigint NOT NULL,
  total_paise bigint NOT NULL CHECK (total_paise BETWEEN 1 AND 100000000),
  bill_footer text,
  loyalty_points_earned integer NOT NULL DEFAULT 0 CHECK (loyalty_points_earned >= 0),
  loyalty_points_redeemed integer NOT NULL DEFAULT 0 CHECK (loyalty_points_redeemed >= 0),
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (institution_id, id), UNIQUE (institution_id, number), UNIQUE (institution_id, order_id),
  UNIQUE (institution_id, register_id, series_scope, seq),
  CHECK (net_paise + tax_paise + rounding_paise = total_paise),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id),
  FOREIGN KEY (institution_id, register_id) REFERENCES public.pos_registers(institution_id, id),
  FOREIGN KEY (institution_id, session_id) REFERENCES public.pos_sessions(institution_id, id),
  FOREIGN KEY (institution_id, order_id) REFERENCES public.pos_orders(institution_id, id),
  FOREIGN KEY (institution_id, checkout_id) REFERENCES public.pos_checkouts(institution_id, id)
);
--> statement-breakpoint
CREATE INDEX pos_bills_page ON public.pos_bills (institution_id, issued_at DESC, id DESC);
--> statement-breakpoint
CREATE TABLE public.pos_bill_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  seq integer NOT NULL,
  name text NOT NULL,
  detail text,
  hsn_sac text NOT NULL,
  qty_milli integer NOT NULL CHECK (qty_milli > 0),
  rate_paise bigint NOT NULL CHECK (rate_paise >= 0),
  discount_bp integer NOT NULL DEFAULT 0,
  taxable_paise bigint NOT NULL CHECK (taxable_paise >= 0),
  tax_template_id uuid,
  finance_item_id uuid,
  UNIQUE (institution_id, id), UNIQUE (bill_id, seq),
  FOREIGN KEY (institution_id, bill_id) REFERENCES public.pos_bills(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_bill_taxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  template_id uuid NOT NULL,
  component text NOT NULL,
  rate_bp integer NOT NULL,
  taxable_paise bigint NOT NULL,
  tax_paise bigint NOT NULL,
  FOREIGN KEY (institution_id, bill_id) REFERENCES public.pos_bills(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_tenders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  bill_id uuid NOT NULL,
  session_id uuid NOT NULL,
  method text NOT NULL CHECK (method IN ('cash','upi','card')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  change_paise bigint NOT NULL DEFAULT 0 CHECK (change_paise >= 0),
  reference text CHECK (reference IS NULL OR reference ~ '^[A-Za-z0-9/_-]{4,40}$'),
  recorded_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  match_state text NOT NULL DEFAULT 'na' CHECK (match_state IN ('na','unmatched','matched','exception')),
  matched_by text REFERENCES public.users(id),
  matched_at timestamptz,
  match_note text CHECK (match_note IS NULL OR length(match_note) BETWEEN 3 AND 200),
  UNIQUE (institution_id, id),
  CHECK (method = 'cash' OR change_paise = 0),
  CHECK (change_paise < amount_paise),
  CHECK (method = 'cash' OR reference IS NOT NULL),
  CHECK ((method = 'cash') = (match_state = 'na')),
  FOREIGN KEY (institution_id, bill_id) REFERENCES public.pos_bills(institution_id, id),
  FOREIGN KEY (institution_id, session_id) REFERENCES public.pos_sessions(institution_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX pos_tenders_reference ON public.pos_tenders (institution_id, outlet_id, method, reference) WHERE reference IS NOT NULL;
--> statement-breakpoint
CREATE TABLE public.pos_credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  bill_id uuid NOT NULL,
  register_id uuid NOT NULL,
  session_id uuid,
  number text NOT NULL CHECK (number ~ '^[A-Z0-9/-]{1,16}$'),
  series_scope text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  business_date date NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  issued_by text NOT NULL REFERENCES public.users(id),
  approval_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 300),
  net_paise bigint NOT NULL CHECK (net_paise >= 0),
  tax_paise bigint NOT NULL CHECK (tax_paise >= 0),
  rounding_paise bigint NOT NULL,
  total_paise bigint NOT NULL CHECK (total_paise >= 1),
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (institution_id, id), UNIQUE (institution_id, number), UNIQUE (institution_id, register_id, series_scope, seq),
  CHECK (net_paise + tax_paise + rounding_paise = total_paise),
  FOREIGN KEY (institution_id, bill_id) REFERENCES public.pos_bills(institution_id, id),
  FOREIGN KEY (institution_id, register_id) REFERENCES public.pos_registers(institution_id, id),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id),
  FOREIGN KEY (institution_id, session_id) REFERENCES public.pos_sessions(institution_id, id),
  FOREIGN KEY (institution_id, approval_id) REFERENCES public.pos_approvals(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_credit_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  credit_id uuid NOT NULL,
  bill_line_id uuid NOT NULL,
  qty_milli integer NOT NULL CHECK (qty_milli > 0),
  taxable_paise bigint NOT NULL CHECK (taxable_paise >= 0),
  FOREIGN KEY (institution_id, credit_id) REFERENCES public.pos_credit_notes(institution_id, id),
  FOREIGN KEY (institution_id, bill_line_id) REFERENCES public.pos_bill_lines(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_credit_taxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  credit_id uuid NOT NULL,
  template_id uuid NOT NULL,
  component text NOT NULL,
  rate_bp integer NOT NULL,
  taxable_paise bigint NOT NULL,
  tax_paise bigint NOT NULL,
  FOREIGN KEY (institution_id, credit_id) REFERENCES public.pos_credit_notes(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  credit_id uuid NOT NULL,
  session_id uuid,
  method text NOT NULL CHECK (method IN ('cash','upi','card')),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL CHECK (status IN ('paid','pending_external')),
  reference text CHECK (reference IS NULL OR reference ~ '^[A-Za-z0-9/_-]{4,40}$'),
  recorded_by text NOT NULL REFERENCES public.users(id),
  paid_by text REFERENCES public.users(id),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, id), UNIQUE (institution_id, credit_id),
  CHECK (method <> 'cash' OR status = 'paid'),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK (method = 'cash' OR status = 'pending_external' OR reference IS NOT NULL),
  FOREIGN KEY (institution_id, credit_id) REFERENCES public.pos_credit_notes(institution_id, id)
);
--> statement-breakpoint
CREATE TABLE public.pos_postings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  outlet_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('bill','credit','refund')),
  source_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','posted','exception')),
  attempts integer NOT NULL DEFAULT 0,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  exception_code text,
  exception_message text CHECK (exception_message IS NULL OR length(exception_message) <= 300),
  finance_invoice_id uuid REFERENCES public.finance_invoices(id) ON DELETE RESTRICT,
  finance_payment_ids uuid[] NOT NULL DEFAULT '{}',
  post_date_override date,
  override_by text REFERENCES public.users(id),
  override_reason text CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 10 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  posted_at timestamptz,
  UNIQUE (institution_id, id), UNIQUE (institution_id, source_kind, source_id),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL)),
  FOREIGN KEY (institution_id, outlet_id) REFERENCES public.pos_outlets(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX pos_postings_queue ON public.pos_postings (institution_id, status, next_try_at);
--> statement-breakpoint
CREATE TABLE public.pos_prints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  subject_kind text NOT NULL CHECK (subject_kind IN ('receipt','kot','estimate')),
  subject_id uuid NOT NULL,
  copy_no integer NOT NULL CHECK (copy_no >= 1),
  printed_by text NOT NULL REFERENCES public.users(id),
  printed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, subject_kind, subject_id, copy_no)
);
--> statement-breakpoint
CREATE TABLE public.pos_receipt_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  bill_id uuid NOT NULL,
  address text CHECK (address IS NULL OR (length(address) BETWEEN 3 AND 254 AND address = lower(address))),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 200),
  requested_by text NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (institution_id, bill_id),
  CHECK (address IS NOT NULL OR status <> 'pending'),
  FOREIGN KEY (institution_id, bill_id) REFERENCES public.pos_bills(institution_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE public.pos_idempotency_keys (
  institution_id uuid NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
  actor_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  operation text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  result_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_idempotency_keys_pkey PRIMARY KEY (institution_id, actor_id, operation, key),
  CONSTRAINT pos_idempotency_keys_key CHECK (key ~ '^[A-Za-z0-9._:-]{8,128}$')
);
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_outlets','pos_registers','pos_staff','pos_floors','pos_tables','pos_stations','pos_menu_items','pos_variants',
    'pos_modifier_groups','pos_modifiers','pos_item_groups','pos_combos','pos_combo_components','pos_menu_history','pos_guests','pos_loyalty_ledger',
    'pos_orders','pos_order_lines','pos_kots','pos_kot_lines','pos_series_counters','pos_sessions','pos_cash_movements','pos_approvals',
    'pos_checkouts','pos_bills','pos_bill_lines','pos_bill_taxes','pos_tenders','pos_credit_notes','pos_credit_lines','pos_credit_taxes',
    'pos_refunds','pos_postings','pos_prints','pos_receipt_emails','pos_idempotency_keys'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO campusos_app USING (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid) WITH CHECK (institution_id = nullif(current_setting(''app.institution_id'', true), '''')::uuid)', t || '_tenant_isolation', t);
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, campusos_app', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.pos_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'issued documents are immutable' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_cash_movements','pos_bills','pos_bill_lines','pos_bill_taxes','pos_credit_notes','pos_credit_lines','pos_credit_taxes'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.pos_immutable()', t || '_immutable', t);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.pos_tender_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(OLD) - ARRAY['match_state','matched_by','matched_at','match_note'])
     = (to_jsonb(NEW) - ARRAY['match_state','matched_by','matched_at','match_note']) AND OLD.method <> 'cash' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'issued documents are immutable' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_tenders_guard BEFORE UPDATE OR DELETE ON public.pos_tenders FOR EACH ROW EXECUTE FUNCTION public.pos_tender_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_approval_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'pending' AND NEW.decided_at IS NULL AND NEW.decision_note IS NULL THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  ELSIF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected') AND NEW.decided_at IS NOT NULL
      AND (to_jsonb(OLD) - ARRAY['status','decided_by','decided_at','decision_note'])
        = (to_jsonb(NEW) - ARRAY['status','decided_by','decided_at','decision_note']) THEN
    RETURN NEW;
  ELSIF OLD.status = 'approved' AND NEW.status = 'used'
      AND (to_jsonb(OLD) - ARRAY['status','used_at']) = (to_jsonb(NEW) - ARRAY['status','used_at']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'approval requests and decisions cannot be rewritten' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_approvals_guard BEFORE INSERT OR UPDATE OR DELETE ON public.pos_approvals FOR EACH ROW EXECUTE FUNCTION public.pos_approval_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_credit_approval_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE approver text;
BEGIN
  SELECT decided_by INTO approver FROM pos_approvals
    WHERE institution_id = NEW.institution_id AND id = NEW.approval_id
      AND kind = 'credit' AND target_id = NEW.bill_id AND status IN ('approved', 'used');
  IF approver IS NULL OR approver = NEW.issued_by THEN
    RAISE EXCEPTION 'credit approval must be for this bill and decided by another person' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_credit_notes_approval_guard BEFORE INSERT ON public.pos_credit_notes FOR EACH ROW EXECUTE FUNCTION public.pos_credit_approval_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_refund_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE approver text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'issued documents are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NOT (
    OLD.status = 'pending_external' AND NEW.status = 'paid'
    AND (to_jsonb(OLD) - ARRAY['status','reference','paid_by','paid_at'])
      = (to_jsonb(NEW) - ARRAY['status','reference','paid_by','paid_at'])
    AND NEW.reference IS NOT NULL AND NEW.paid_by IS NOT NULL AND NEW.paid_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'issued documents are immutable' USING ERRCODE = '23514';
  END IF;
  SELECT a.decided_by INTO approver
    FROM pos_credit_notes c JOIN pos_approvals a ON (a.institution_id, a.id) = (c.institution_id, c.approval_id)
    WHERE (c.institution_id, c.id) = (NEW.institution_id, NEW.credit_id);
  IF approver IS NULL OR approver IN (NEW.recorded_by, NEW.paid_by) THEN
    RAISE EXCEPTION 'refund approver cannot record or settle the refund' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_refunds_guard BEFORE INSERT OR UPDATE OR DELETE ON public.pos_refunds FOR EACH ROW EXECUTE FUNCTION public.pos_refund_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_counter_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'a number series is never reset' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_value <> OLD.last_value + 1 OR (NEW.institution_id, NEW.series, NEW.counter_key, NEW.scope) IS DISTINCT FROM (OLD.institution_id, OLD.series, OLD.counter_key, OLD.scope) THEN
    RAISE EXCEPTION 'a number series moves forward by one' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_series_counters_guard BEFORE UPDATE OR DELETE ON public.pos_series_counters FOR EACH ROW EXECUTE FUNCTION public.pos_counter_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_bill_balanced() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE paid bigint;
BEGIN
  SELECT coalesce(sum(amount_paise - change_paise), 0) INTO paid FROM pos_tenders WHERE bill_id = NEW.id;
  IF paid <> NEW.total_paise THEN
    RAISE EXCEPTION 'tenders must equal the bill total' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER pos_bills_balanced AFTER INSERT ON public.pos_bills DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.pos_bill_balanced();
--> statement-breakpoint
-- A tender added to a bill in a later transaction must not unbalance it: the same check, run for the tender's bill.
CREATE FUNCTION public.pos_tender_balanced() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE paid bigint; total bigint;
BEGIN
  SELECT total_paise INTO total FROM pos_bills WHERE id = NEW.bill_id;
  SELECT coalesce(sum(amount_paise - change_paise), 0) INTO paid FROM pos_tenders WHERE bill_id = NEW.bill_id;
  IF total IS NULL OR paid <> total THEN
    RAISE EXCEPTION 'tenders must equal the bill total' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER pos_tenders_balanced AFTER INSERT ON public.pos_tenders DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.pos_tender_balanced();
--> statement-breakpoint
CREATE FUNCTION public.pos_credit_cap() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE b pos_bills%ROWTYPE; n bigint; t bigint;
BEGIN
  SELECT * INTO b FROM pos_bills WHERE id = NEW.bill_id FOR UPDATE;
  SELECT coalesce(sum(net_paise), 0), coalesce(sum(tax_paise), 0) INTO n, t FROM pos_credit_notes WHERE bill_id = NEW.bill_id;
  IF n + NEW.net_paise > b.net_paise OR t + NEW.tax_paise > b.tax_paise THEN
    RAISE EXCEPTION 'credit exceeds the bill' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_credit_notes_cap BEFORE INSERT ON public.pos_credit_notes FOR EACH ROW EXECUTE FUNCTION public.pos_credit_cap();
--> statement-breakpoint
CREATE FUNCTION public.pos_credit_line_cap() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE q integer; used bigint;
BEGIN
  PERFORM 1 FROM pos_bills b JOIN pos_bill_lines l ON l.bill_id = b.id WHERE l.id = NEW.bill_line_id FOR UPDATE OF b;
  SELECT qty_milli INTO q FROM pos_bill_lines WHERE id = NEW.bill_line_id;
  SELECT coalesce(sum(qty_milli), 0) INTO used FROM pos_credit_lines WHERE bill_line_id = NEW.bill_line_id;
  IF used + NEW.qty_milli > q THEN
    RAISE EXCEPTION 'credit exceeds the bill line' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_credit_lines_cap BEFORE INSERT ON public.pos_credit_lines FOR EACH ROW EXECUTE FUNCTION public.pos_credit_line_cap();
--> statement-breakpoint
CREATE FUNCTION public.pos_ledger_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.kind IN ('redeem','expire') THEN
    PERFORM 1 FROM pos_guests WHERE id = NEW.guest_id FOR UPDATE;
    IF (SELECT coalesce(sum(points), 0) FROM pos_loyalty_ledger WHERE guest_id = NEW.guest_id) + NEW.points < 0 THEN
      RAISE EXCEPTION 'insufficient points' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_loyalty_ledger_guard BEFORE INSERT ON public.pos_loyalty_ledger FOR EACH ROW EXECUTE FUNCTION public.pos_ledger_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_ledger_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'the points ledger is append-only' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_loyalty_ledger_immutable BEFORE UPDATE OR DELETE ON public.pos_loyalty_ledger FOR EACH ROW EXECUTE FUNCTION public.pos_ledger_immutable();
--> statement-breakpoint
CREATE FUNCTION public.pos_order_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'an order is never deleted' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('billed','cancelled') AND pg_trigger_depth() = 1 AND
     (to_jsonb(OLD) - ARRAY['guest_id','guest_name','guest_phone','guest_address','updated_at','delivery_state'])
     IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['guest_id','guest_name','guest_phone','guest_address','updated_at','delivery_state']) THEN
    RAISE EXCEPTION 'a closed order is not edited' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_orders_guard BEFORE UPDATE OR DELETE ON public.pos_orders FOR EACH ROW EXECUTE FUNCTION public.pos_order_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_order_line_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  IF OLD.kot_sent THEN RAISE EXCEPTION 'a line with the kitchen is cancelled, not deleted' USING ERRCODE = '23514'; END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER pos_order_lines_guard BEFORE DELETE ON public.pos_order_lines FOR EACH ROW EXECUTE FUNCTION public.pos_order_line_guard();
--> statement-breakpoint
CREATE FUNCTION public.pos_series_gaps(outlet uuid, series_name text, scope_name text, reg uuid) RETURNS SETOF integer
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF series_name = 'bill' THEN
    RETURN QUERY SELECT g FROM pos_series_counters c, generate_series(1, c.last_value) g
      WHERE c.series = 'bill' AND c.counter_key = reg AND c.scope = scope_name
        AND NOT EXISTS (SELECT 1 FROM pos_bills b WHERE b.outlet_id = outlet AND b.register_id = reg AND b.series_scope = scope_name AND b.seq = g)
      ORDER BY g;
  ELSIF series_name = 'credit' THEN
    RETURN QUERY SELECT g FROM pos_series_counters c, generate_series(1, c.last_value) g
      WHERE c.series = 'credit' AND c.counter_key = reg AND c.scope = scope_name
        AND NOT EXISTS (SELECT 1 FROM pos_credit_notes n WHERE n.outlet_id = outlet AND n.register_id = reg AND n.series_scope = scope_name AND n.seq = g)
      ORDER BY g;
  END IF;
END $$;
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
-- The credit caps lock documents without changing them.
GRANT UPDATE (id) ON public.pos_bills, public.pos_bill_lines TO campusos_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_refunds TO campusos_app;
--> statement-breakpoint
GRANT DELETE ON public.pos_guests TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_subject.erase_pos(who text) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE a integer; g integer;
BEGIN
  DELETE FROM pos_staff WHERE user_id = who;
  GET DIAGNOSTICS a = ROW_COUNT;
  DELETE FROM pos_guests WHERE user_id = who;
  GET DIAGNOSTICS g = ROW_COUNT;
  RETURN jsonb_build_object('pos_staff', a, 'pos_guests', g);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_subject.erase_pos(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_subject.erase_pos(text) TO campusos_app;
--> statement-breakpoint
CREATE FUNCTION dpdp_retention.purge_pos(inst uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE o integer; e integer; g integer;
BEGIN
  UPDATE pos_orders SET guest_name = NULL, guest_phone = NULL, guest_address = NULL
   WHERE institution_id = inst AND status IN ('billed','cancelled') AND updated_at <= now() - interval '30 days'
     AND (guest_name IS NOT NULL OR guest_phone IS NOT NULL OR guest_address IS NOT NULL);
  GET DIAGNOSTICS o = ROW_COUNT;
  UPDATE pos_receipt_emails SET address = NULL, status = CASE WHEN status = 'pending' THEN 'failed' ELSE status END
   WHERE institution_id = inst AND address IS NOT NULL AND created_at <= now() - interval '30 days';
  GET DIAGNOSTICS e = ROW_COUNT;
  DELETE FROM pos_guests gu WHERE gu.institution_id = inst AND gu.created_at <= now() - interval '730 days'
     AND NOT EXISTS (SELECT 1 FROM pos_loyalty_ledger l WHERE l.guest_id = gu.id AND l.created_at > now() - interval '730 days')
     AND NOT EXISTS (SELECT 1 FROM pos_orders od WHERE od.guest_id = gu.id AND od.created_at > now() - interval '730 days');
  GET DIAGNOSTICS g = ROW_COUNT;
  RETURN jsonb_build_object('pos_orders', o, 'pos_receipt_emails', e, 'pos_guests', g);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION dpdp_retention.purge_pos(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dpdp_retention.purge_pos(uuid) TO campusos_app;
