import { ADMIN, MEMBERS, STAFF, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). The host refuses every other role before the handler runs; each
 * operation also rechecks the caller and the meeting, because a role is only the way in.
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /meetings': MEMBERS,
  'GET /meeting': MEMBERS,
  'POST /meetings': STAFF,
  'GET /settings': ADMIN,
  'POST /settings': ADMIN,
}
