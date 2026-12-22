import * as z from 'zod'
import { jsonBody, param, type PluginRoute } from '@campusos/module-framework'
import * as api from './api'

export interface RouteSpec extends PluginRoute { summary: string; body?: z.ZodType; query?: { name: string; format?: string }[] }

/** The named query parameters that were sent, as an object a function can parse. */
const qs = (request: Request, names: string[]) => Object.fromEntries(names.map((n) => [n, param(request, n)]).filter(([, v]) => v !== undefined && v !== null))
const one = (request: Request, name: string) => param(request, name) ?? ''
const get = (path: string, summary: string, query: { name: string; format?: string }[], handler: RouteSpec['handler']): RouteSpec => ({ method: 'GET', path, summary, query, handler })
const post = (path: string, summary: string, body: z.ZodType, fn: (actor: Parameters<RouteSpec['handler']>[0], input: unknown) => Promise<unknown>): RouteSpec =>
  ({ method: 'POST', path, summary, body, handler: async (actor, request) => fn(actor, await jsonBody(request)) })
const names = (...n: string[]) => n.map((name) => ({ name, ...(name.endsWith('Id') || name === 'id' ? { format: 'uuid' } : {}) }))
const listed = (path: string, summary: string, fn: (actor: Parameters<RouteSpec['handler']>[0], input: unknown) => Promise<unknown>, ...n: string[]): RouteSpec =>
  get(path, summary, names(...n), (actor, request) => fn(actor, qs(request, n)))

export const specs: RouteSpec[] = [
  get('/outlets', 'The outlets the caller may act at', [], (actor) => api.listOutlets(actor)),
  listed('/outlet', 'The outlet, its registers and what the caller may do', api.getOutlet, 'outletId'),
  listed('/layout', 'Floors, tables with occupancy, and kitchen stations', api.getLayout, 'outletId'),
  listed('/menu', 'The active menu with variants, modifier groups and combos', api.getMenu, 'outletId'),
  listed('/menu/history', 'Revision history of menu rows', api.menuHistory, 'entity', 'id', 'outletId'),
  listed('/staff', 'Staff appointed at the outlet', api.listStaff, 'outletId'),
  listed('/orders', 'Open, held and paying orders', api.listOrders, 'status', 'registerId', 'outletId'),
  get('/order', 'One order with its frozen lines', names('id'), (actor, request) => api.getOrder(actor, one(request, 'id'))),
  listed('/kds', 'The kitchen screen feed', api.getKds, 'stationId', 'outletId'),
  listed('/kots', 'Kitchen tickets', api.listKots, 'status', 'sinceMinutes', 'outletId'),
  listed('/bills', 'Issued bills, newest first', api.listBills, 'q', 'from', 'to', 'registerId', 'channel', 'before', 'outletId'),
  get('/bill', 'One bill with lines, taxes, tenders and credit notes', names('id'), (actor, request) => api.getBill(actor, one(request, 'id'))),
  listed('/approvals', 'Approval requests', api.listApprovals, 'status', 'outletId'),
  listed('/credits', 'Credit notes and their refunds', api.listCredits, 'billId', 'outletId'),
  listed('/session', 'The caller\'s register session, with cash expectations hidden until the count', api.getSession, 'registerId', 'outletId'),
  listed('/session/summary', 'A register session summary', api.sessionSummary, 'sessionId'),
  listed('/rollup', 'The outlet day across registers', api.rollup, 'date', 'outletId'),
  listed('/postings', 'Postings to the books that are not done', api.listPostings, 'status', 'outletId'),
  listed('/reports/sales', 'Sales by day, channel and register, net of credits', api.salesReport, 'from', 'to', 'registerId', 'outletId'),
  listed('/reports/items', 'Net quantity and value by item', api.itemsReport, 'from', 'to', 'registerId', 'outletId'),
  listed('/reports/tenders', 'Tenders by session and method, with cash variance', api.tendersReport, 'from', 'to', 'registerId', 'outletId'),
  listed('/reports/tax', 'Tax by rate and component, net of credits', api.taxReport, 'from', 'to', 'registerId', 'outletId'),
  listed('/reports/discounts', 'Discounts and refunds', api.discountsReport, 'from', 'to', 'registerId', 'outletId'),
  listed('/reports/pending-posting', 'Postings not yet in the books', api.pendingPostingReport, 'outletId'),
  listed('/reports/series', 'Number series and any gaps', api.seriesReport, 'registerId', 'outletId'),
  listed('/reports/loyalty', 'Points earned, redeemed, expired and outstanding', api.loyaltyReport, 'from', 'to'),
  listed('/print/kot', 'Print data for a kitchen ticket', api.printKot, 'kotId'),
  listed('/print/receipt', 'Print data for a receipt, marked DUPLICATE after the first', api.printReceipt, 'billId'),
  listed('/print/estimate', 'Print data for an order estimate (not a tax invoice)', api.printEstimate, 'orderId'),
  listed('/guest/lookup', 'Find a guest by phone', api.lookupGuest, 'phone', 'outletId'),
  listed('/guest/export', 'Export one guest\'s data', api.exportGuest, 'id', 'outletId'),
  post('/order/line/discount', 'Discount one line of an order', api.lineDiscountSchema, api.discountLine),
  post('/order/customer', 'Name the business the bill is for', api.customerSchema, api.setCustomer),
  post('/outlet/save', 'Create or update an outlet', api.outletSchema, api.saveOutlet),
  post('/menu/copy', 'Copy one outlet\'s menu into another that has none', api.copyMenuSchema, api.copyMenu),
  post('/register/save', 'Create or update a register', api.registerSchema, api.saveRegister),
  post('/staff/appoint', 'Appoint a cashier or manager', api.appointSchema, api.appointStaff),
  post('/staff/remove', 'Remove an appointment', api.removeStaffSchema, api.removeStaff),
  post('/floor/save', 'Create or update a floor', api.floorSchema, api.saveFloor),
  post('/table/save', 'Create or update a table', api.tableSchema, api.saveTable),
  post('/station/save', 'Create or update a kitchen station', api.stationSchema, api.saveStation),
  post('/item/save', 'Create or update a menu item', api.itemSchema, api.saveItem),
  post('/variant/save', 'Create or update an item variant', api.variantSchema, api.saveVariant),
  post('/group/save', 'Create or update a modifier group', api.groupSchema, api.saveGroup),
  post('/modifier/save', 'Create or update a modifier', api.modifierSchema, api.saveModifier),
  post('/item/groups', 'Link modifier groups to an item', api.linkSchema, api.linkGroups),
  post('/combo/save', 'Create or update a fixed combo', api.comboSchema, api.saveCombo),
  post('/order/open', 'Open an order', api.openOrderSchema, api.openOrder),
  post('/order/line/add', 'Add an item or combo to an order', api.addLineSchema, api.addLine),
  post('/order/line/update', 'Change an unsent line', api.updateLineSchema, api.updateLine),
  post('/order/line/remove', 'Remove or cancel a line', api.removeLineSchema, api.removeLine),
  post('/order/hold', 'Hold an order', api.versionOnly, api.holdOrder),
  post('/order/reopen', 'Reopen a held order', api.versionOnly, api.reopenOrder),
  post('/order/transfer', 'Move an order to a free table', api.transferSchema, api.transferOrder),
  post('/order/cancel', 'Cancel an order', api.cancelSchema, api.cancelOrder),
  post('/order/discount', 'Apply or clear the order discount', api.discountSchema, api.applyDiscount),
  post('/order/delivery', 'Set the delivery state or promised time', api.deliverySchema, api.setDelivery),
  post('/order/guest', 'Attach a guest by phone', api.attachSchema, api.attachGuest),
  post('/order/loyalty', 'Redeem points as a discount', api.redeemSchema, api.requestRedemption),
  post('/guest/consent', 'Record or withdraw a consent', api.consentSchema, api.recordConsent),
  post('/guest/erase', 'Erase a guest profile', api.eraseSchema, api.eraseGuest),
  post('/kot/send', 'Send new and cancelled lines to the stations', api.sendSchema, api.sendKots),
  post('/kot/recall', 'Take a ready ticket back', api.recallSchema, api.recallKot),
  post('/item/availability', 'Mark a menu item available or not', api.availabilitySchema, api.setAvailability),
  post('/kot/status', 'Move a kitchen ticket forward', api.kotStatusSchema, api.setKotStatus),
  post('/checkout/begin', 'Start taking payment for an order', api.beginSchema, api.beginCheckout),
  post('/checkout/abandon', 'Abandon a payment that was not taken', api.abandonSchema, api.abandonCheckout),
  post('/bill/issue', 'Issue the bill with its tenders', api.issueSchema, api.issueBill),
  post('/approval/request', 'Ask a manager to approve', api.requestSchema, api.requestApproval),
  post('/approval/decide', 'Approve or reject a request', api.decideSchema, api.decideApproval),
  post('/credit/create', 'Issue a credit note with its refund', api.creditSchema, api.createCredit),
  post('/refund/settle', 'Record the reference of a digital refund', api.settleSchema, api.settleRefund),
  post('/session/open', 'Open a register', api.openSchema, api.openSession),
  post('/session/cash', 'Record cash in, out or a deposit', api.cashSchema, api.moveCash),
  post('/session/count', 'Count the drawer', api.countSchema, api.countSession),
  post('/session/close', 'Close a counted register', api.closeSchema, api.closeSession),
  post('/tender/match', 'Mark a digital tender matched or an exception', api.matchSchema, api.matchTender),
  post('/posting/retry', 'Try a posting to the books again', api.retrySchema, api.retryPosting),
  post('/posting/retry-on-date', 'Post on a chosen open date, with a reason', api.redateSchema, api.retryOnDate),
]
export const routes: PluginRoute[] = specs
