import { withTenant } from '@campusos/db'
import { ADMIN, STAFF, type PluginActor, type Role } from '@campusos/module-framework'

export { ADMIN, STAFF }
export type Actor = PluginActor
export type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

export class DomainError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** The actor's institution, or a refusal when the role is not one of `roles`. */
export function tenant(actor: Actor, roles: readonly Role[] = STAFF) {
  if (!actor.institutionId) throw new DomainError(400, 'no_institution', 'An institution is required.')
  if (!roles.includes(actor.role)) throw new DomainError(403, 'forbidden', 'not permitted')
  return actor.institutionId
}
