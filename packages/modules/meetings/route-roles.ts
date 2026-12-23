import { ADMIN, MEMBERS, STAFF, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). The host refuses every other role before the handler runs; each
 * operation also rechecks the caller and the meeting, because a role is only the way in.
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /meetings': MEMBERS,
  'GET /meeting': MEMBERS,
  'POST /meetings': STAFF,
  'POST /meetings/update': STAFF,
  'POST /meetings/cancel': STAFF,
  'GET /student-choices': STAFF,
  'POST /invite': STAFF,
  'POST /uninvite': STAFF,
  'GET /join': MEMBERS,
  'POST /join': MEMBERS,
  'GET /settings': ADMIN,
  'POST /settings': ADMIN,
}
