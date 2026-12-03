import { ADMIN, HOSTEL, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). The host refuses every other role
 * before the handler runs; the operation keeps its own check, because page
 * loaders and other modules call it in-process. A new route without an entry
 * here fails at load (`withRouteRoles`).
 */
export const routeRoles: Record<string, readonly Role[]> = {
  'GET /blocks': HOSTEL,
  'POST /blocks': HOSTEL,
  'GET /rooms': HOSTEL,
  'POST /rooms': HOSTEL,
  'POST /rooms/fee': ADMIN,
  'POST /charges': ADMIN,
  'POST /allocations': HOSTEL,
  'POST /allocations/vacate': HOSTEL,
  'POST /leave': HOSTEL,
  'GET /rollcall': HOSTEL,
  'GET /rollcall/qr': HOSTEL,
  'POST /rollcall/scan': [...HOSTEL, 'student'],
  'POST /rollcall/mark': HOSTEL,
  'GET /visitors': HOSTEL,
  'POST /visitors': HOSTEL,
  'POST /visitors/out': HOSTEL,
  'GET /me': [...HOSTEL, 'student'],
  'GET /presence/cases': HOSTEL,
  'POST /presence/cases/resolve': HOSTEL,
  'GET /presence/student': HOSTEL,
  'GET /late-stay/windows': HOSTEL,
  'POST /late-stay/windows': HOSTEL,
  'POST /late-stay/windows/cancel': HOSTEL,
  'GET /late-stay/passes': [...HOSTEL, 'student'],
  'POST /late-stay/passes': ['student'],
  'POST /late-stay/passes/decide': HOSTEL,
  'GET /night': HOSTEL,
  'GET /dashboard': HOSTEL,
  'GET /residents/view': HOSTEL,
  'GET /rooms/view': HOSTEL,
  'POST /discipline': HOSTEL,
  'POST /discipline/withdraw': HOSTEL,
  'GET /policy': HOSTEL,
  'PUT /policy': ADMIN,
  'POST /blocks/curfew': ADMIN,
  'GET /scopes': ADMIN,
  'POST /scopes': ADMIN,
  'POST /scopes/remove': ADMIN,
}
