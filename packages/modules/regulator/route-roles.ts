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
  'POST /nad/batches': ADMIN,
  'POST /nad/batches/discard': ADMIN,
  'POST /nad/batches/uploaded': ADMIN,
  'POST /nad/batches/close': ADMIN,
  'GET /nad/batches': ADMIN,
  'GET /nad/batches/file': ADMIN,
  'GET /nad/batches/blocked': ADMIN,
  'GET /returns/aishe': ADMIN,
  'GET /returns/aishe/csv': ADMIN,
  'GET /returns/nirf': ADMIN,
  'GET /returns/nirf/csv': ADMIN,
  'GET /returns/udise': ADMIN,
  'GET /returns/udise/csv': ADMIN,
  'GET /returns/naac': ADMIN,
  'GET /returns/naac/csv': ADMIN,
}
