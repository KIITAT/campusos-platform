-- NEW-906 (P1-15 review 1bc): the worker's security audit watches every active institution, not only those with a
-- worker job binding. The app role cannot read `institutions` (core 0005), so a definer function lists the ids.
-- Pre-flight: none (one function; no data changes at upgrade).
-- Rollback: DROP FUNCTION campusos_audit_tenants(); and run the previous web, whose worker counts bound tenants only.
CREATE FUNCTION campusos_audit_tenants()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT i.id FROM institutions i WHERE i.suspended_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION campusos_audit_tenants() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION campusos_audit_tenants() TO campusos_app;
