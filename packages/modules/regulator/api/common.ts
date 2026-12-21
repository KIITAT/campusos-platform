import { sql } from 'drizzle-orm'
import { audit, type withTenant } from '@campusos/db'
import { ADMIN, type Role, type ViewerScope } from '@campusos/module-framework'
import { RegulatorError } from './errors'

export interface Actor extends ViewerScope {
  id: string
  email?: string | null
  role: Role
  institutionId: string | null
}

export type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

export const MODULE = 'regulator'

/** Every regulator write and export is an administrator's (decision 2186). */
export function requireAdmin(actor: Actor): string {
  if (!ADMIN.includes(actor.role)) throw new RegulatorError(403, 'forbidden', 'not permitted')
  if (!actor.institutionId) throw new RegulatorError(400, 'no_institution', 'no institution for this session')
  return actor.institutionId
}

export function requireMember(actor: Actor): string {
  if (!actor.institutionId) throw new RegulatorError(400, 'no_institution', 'no institution for this session')
  return actor.institutionId
}

export function auditReg(
  tx: Tx,
  actor: Actor,
  tenant: string,
  action: string,
  entity: string,
  entityId: string,
  reason: string,
  detail: Record<string, unknown>,
): Promise<void> {
  return audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action,
    entity,
    entityId,
    reason,
    detail,
  })
}

/** The gap marker: a cell the system cannot fill (decision 2181). */
export const GAP = 'not held in CampusOS'

/** Does a soft provider's table exist? A separate, earlier statement: a table named in a statement must exist when it is planned (decision 2160). */
export async function hasTable(tx: Tx, name: string): Promise<boolean> {
  const r = await tx.execute(sql`select to_regclass(${'public.' + name}) is not null as present`)
  return (r.rows[0] as { present: boolean }).present
}

/**
 * A list of ids as one bound parameter, for `= any(...)`. Never an `IN (...)` list: every id would be a bind
 * parameter and a real batch passes Postgres's limit of 65,535 (NEW-1240).
 */
export const anyText = (ids: readonly string[]) => sql`any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`
export const anyUuid = (ids: readonly string[]) => sql`any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid))`
