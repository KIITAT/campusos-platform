import { ADMIN, STAFF, TEACHING, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). The host refuses every other role before the handler runs; the operation
 * keeps its own check, because page loaders and other modules call it in-process.
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /classes': TEACHING,
  'GET /posts': TEACHING,
  'POST /posts': TEACHING,
  'POST /posts/update': TEACHING,
  'POST /posts/withdraw': TEACHING,
  'POST /ticks': TEACHING,
  'POST /submissions': ['student'],
  'POST /submissions/return': TEACHING,
  'POST /extensions': TEACHING,
  'GET /submission': [...TEACHING, 'student', 'parent'],
  'GET /me': ['student'],
  'GET /post': [...TEACHING, 'student', 'parent'],
  'GET /link': [...TEACHING, 'student', 'parent'],
  'POST /files': TEACHING,
  'POST /files/remove': TEACHING,
  'GET /file': [...TEACHING, 'student', 'parent'],
  'GET /settings': ADMIN,
  'POST /settings': ADMIN,
  'POST /settings/space': ['super_admin'],
  'GET /training': STAFF,
  'POST /training/finish': STAFF,
  'GET /training/one': STAFF,
  'GET /training/link': STAFF,
  'GET /training/groups': ADMIN,
  'GET /training/list': ADMIN,
  'GET /training/register': ADMIN,
  'POST /training/add': ADMIN,
  'POST /training/change': ADMIN,
  'POST /training/close': ADMIN,
  'POST /training/assign': ADMIN,
  'POST /training/assign-people': ADMIN,
  'POST /training/record': ADMIN,
  'POST /training/cancel': ADMIN,
}
