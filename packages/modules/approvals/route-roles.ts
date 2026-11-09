import { ADMIN, STAFF, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). The host refuses every other role
 * before the handler runs; the operation keeps its own check, because page
 * loaders and other modules call it in-process. A new route without an entry
 * here fails at load (`withRouteRoles`).
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /inbox': STAFF,
  'POST /decide': STAFF,
  'GET /rules': ADMIN,
  'POST /rules': ADMIN,
  'POST /rules/remove': ADMIN,
  'GET /delegations': STAFF,
  'POST /delegations': STAFF,
  'POST /delegations/revoke': STAFF,
}
