import { TEACHING, type Role } from '@campusos/module-framework'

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
}
