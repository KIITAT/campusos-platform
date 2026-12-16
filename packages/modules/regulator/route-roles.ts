import { ADMIN, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). Every regulator write and export is an administrator's (decision 2186);
 * a student reads only their own statutory details.
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /settings': ADMIN,
  'POST /settings': ADMIN,
  'GET /student-facts': [...ADMIN, 'student'],
  'POST /student-facts': ADMIN,
  'GET /student-facts/list': ADMIN,
  'GET /staff-facts': ADMIN,
  'POST /staff-facts': ADMIN,
  'GET /programmes': ADMIN,
  'POST /program-facts': ADMIN,
  'POST /intakes': ADMIN,
  'POST /posts': ADMIN,
  'POST /progressions': ADMIN,
  'POST /progressions/delete': ADMIN,
  'POST /account-heads': ADMIN,
}
