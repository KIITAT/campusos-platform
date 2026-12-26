import { ADMIN, STAFF, type Role } from '@campusos/module-framework'

/**
 * Who may call each route (decision 192). Every other role is refused before the
 * handler runs. The function behind a STAFF route then checks the capability
 * the person holds at the outlet (cashier, manager, administrator or the
 * accounts office), because a role is only the way in.
 */
const admin = [
  'GET /menu/history', 'GET /staff', 'POST /outlet/save', 'POST /register/save', 'POST /staff/appoint', 'POST /staff/remove',
  'POST /floor/save', 'POST /table/save', 'POST /station/save', 'POST /item/save', 'POST /variant/save', 'POST /group/save',
  'POST /modifier/save', 'POST /item/groups', 'POST /combo/save', 'POST /posting/retry-on-date', 'POST /series/move', 'POST /menu/copy',
]
const staff = [
  'GET /outlets', 'GET /outlet', 'GET /layout', 'GET /menu', 'GET /orders', 'GET /order', 'GET /kots', 'GET /kds', 'GET /bills', 'GET /bill', 'GET /approvals', 'GET /credits',
  'GET /session', 'GET /session/summary', 'GET /rollup', 'GET /postings', 'GET /reports/sales', 'GET /reports/items', 'GET /reports/tenders',
  'GET /reports/tax', 'GET /reports/discounts', 'GET /reports/pending-posting', 'GET /reports/series', 'GET /reports/loyalty',
  'GET /print/kot', 'GET /print/receipt', 'GET /print/estimate', 'GET /guest/lookup', 'GET /guest/export',
  'POST /order/open', 'POST /order/line/add', 'POST /order/line/update', 'POST /order/line/remove', 'POST /order/hold', 'POST /order/reopen',
  'POST /order/transfer', 'POST /order/cancel', 'POST /order/discount', 'POST /order/line/discount', 'POST /order/customer', 'POST /order/delivery', 'POST /order/guest', 'POST /order/loyalty',
  'POST /guest/consent', 'POST /guest/erase', 'POST /kot/send', 'POST /kot/status', 'POST /kot/recall', 'POST /item/availability', 'POST /checkout/begin', 'POST /checkout/abandon',
  'POST /bill/issue', 'POST /approval/request', 'POST /approval/decide', 'POST /credit/create', 'POST /refund/settle', 'POST /session/open',
  'POST /session/cash', 'POST /session/count', 'POST /session/close', 'POST /tender/match', 'POST /posting/retry',
  'GET /table-orders', 'POST /table/qr-rotate', 'POST /table-order/accept', 'POST /table-order/reject',
  'GET /recipe', 'POST /recipe/save', 'POST /wastage/record', 'POST /stock/count', 'GET /stock/low', 'GET /reports/stock', 'GET /reports/food-cost', 'GET /reports/wastage',
  // Offline billing: the capability (and, on the lease, the person and the PC) is checked inside.
  'POST /offline/arm', 'GET /offline/pack', 'POST /offline/upload', 'POST /offline/end', 'POST /offline/release', 'GET /offline/leases', 'GET /offline/flagged',
]
export const routeRoles: Record<string, readonly Role[]> = {
  ...Object.fromEntries(admin.map((k) => [k, ADMIN])),
  ...Object.fromEntries(staff.map((k) => [k, STAFF])),
}
