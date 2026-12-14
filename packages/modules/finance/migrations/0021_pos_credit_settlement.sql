-- P2-24: allow a POS credit note to carry the credit that its refund settles.
-- Pre-flight: a POS credit note must not already have a positive balance.
-- Rollback: once all POS credit notes have a zero balance, restore the
-- finance_party_ledger_settles() definition from 0006_parties_and_documents.sql.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.finance_invoices i
    JOIN public.finance_party_ledger p ON p.against_id = i.id AND p.party_id = i.party_id
    WHERE i.kind = 'sales' AND i.is_return AND i.source_module = 'pos' AND i.source_ref LIKE 'credit:%'
    GROUP BY i.id HAVING sum(p.amount_fc) > 0
  ) THEN
    RAISE EXCEPTION 'a POS credit note has a positive party ledger balance';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.finance_party_ledger_settles() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  left_fc bigint;
  pos_credit boolean;
BEGIN
  IF NEW.against_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(p.amount_fc), 0) INTO left_fc
    FROM finance_party_ledger p
   WHERE p.against_id = NEW.against_id AND p.party_id = NEW.party_id;
  IF left_fc = 0 THEN
    RETURN NULL;
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM finance_invoices i WHERE i.id = NEW.against_id AND i.party_id = NEW.party_id
      AND i.kind = 'sales' AND i.is_return AND i.source_module = 'pos' AND i.source_ref LIKE 'credit:%'
  ) INTO pos_credit;
  IF (pos_credit AND left_fc > 0) OR (NOT pos_credit AND left_fc < 0) THEN
    RAISE EXCEPTION 'more would be settled against that invoice than it is for'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'finance_party_ledger_oversettled',
            HINT = 'cancel the payments and credit notes against it first';
  END IF;
  RETURN NULL;
END;
$$;
