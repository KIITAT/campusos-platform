import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { ADMIN, STAFF, hasRole, type PluginActor } from '@campusos/module-framework'
import { localToday } from '@campusos/module-finance/api'
import { looksLikeCard } from '@campusos/money/offline'
import { posIdempotencyKeys } from '../schema'

export type Actor = PluginActor
export type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]
export { ADMIN, STAFF, looksLikeCard }

type Code = 400 | 403 | 404 | 409

/** The fixed codes and texts of the module (plan 1.4). */
export const MESSAGES = {
  forbidden: [403, 'not permitted'],
  not_appointed: [403, 'you are not appointed to this outlet'],
  not_manager: [403, 'only a manager or administrator can do that'],
  no_outlet: [409, 'set up the outlet first'],
  outlet_exists: [409, 'this release supports one outlet'],
  outlet_not_ready: [409, 'the outlet needs a tax template, a GSTIN in Finance settings and a 14-digit FSSAI number before billing'],
  tax_profile_blocked: [409, 'this tax setup cannot issue tax invoices from the till'],
  limit_reached: [409, 'that is the limit for this release'],
  no_such_record: [404, 'no such record'],
  restock_required: [409, 'an item sold straight from stock goes back into the store with its credit: choose restock, then record it as wastage'],
  no_session: [409, 'open the register first'],
  session_open: [409, 'the register is already open'],
  register_code_taken: [409, 'another register already uses that code; Till 1 (R1, series A) was made with the outlet'],
  register_series_taken: [409, 'another register already uses that series character; Till 1 (R1, series A) was made with the outlet'],
  already_appointed: [409, 'that person already has this role at the outlet'],
  appoint_self: [409, 'you cannot appoint yourself; an administrator needs no appointment'],
  admin_appointment: [409, 'an administrator needs no appointment'],
  not_staff: [409, 'only staff of the institution can be appointed'],
  checkout_pending: [409, 'a payment is waiting on this register'],
  table_busy: [409, 'that table already has an order'],
  bad_state: [409, "that cannot be done in the order's current state"],
  receipt_email_already_requested: [409, 'this receipt is already being sent or has been sent'],
  stale_order: [409, 'the order changed; reload it'],
  need_variant: [400, 'choose a variant'],
  modifier_rules: [400, "the modifier choice breaks the item's rules"],
  combo_allocation: [400, "the combo's component shares must add up to its price"],
  empty_order: [400, 'add an item first'],
  kot_sent: [409, 'that line is already with the kitchen; cancel it instead'],
  approval_needed: [409, 'a manager has to approve this first'],
  approval_expired: [409, 'the approval has expired or was already used'],
  same_person: [403, 'a different person must approve'],
  tender_mismatch: [400, 'the payments must add up to the bill total'],
  bad_tender: [400, 'check the payment lines'],
  duplicate_reference: [409, 'that payment reference was already used'],
  reference_looks_like_card: [400, 'that looks like a card number; enter the slip or UPI reference instead'],
  bill_too_large: [400, 'the bill is over the limit for the till'],
  credit_exceeds: [409, 'that is more than was billed'],
  bill_not_posted: [409, 'the bill has not reached the books yet'],
  refund_method: [400, 'refund by one of the ways the bill was paid'],
  count_first: [409, 'count the cash first'],
  variance_needs_other: [403, 'a different manager must close a session with a difference'],
  snapshot_mismatch: [409, 'the books would show different tax from the bill'],
  period_closed: [409, 'that accounting period is closed'],
  insufficient_points: [409, 'not enough points'],
  bad_phone: [400, 'enter a 10-digit mobile number'],
  inclusive_needs_rounding: [409, 'turn on invoice rounding in Finance settings first'],
  whole_rupees: [400, 'prices must be whole rupees when they include GST'],
  discount_too_large: [400, "that discount is over the outlet's limit"],
  bad_gstin: [400, 'check the GSTIN'],
  recall_window: [409, 'that ticket can no longer be recalled'],
  item_unavailable: [409, 'that item is not available now'],
  too_many_pending: [409, 'your earlier order is still waiting for the staff'],
  menu_changed: [409, 'the menu changed since the guest ordered; reject and ask them to order again'],
  qr_off: [404, 'this table does not take orders online'],
  no_warehouse: [409, 'give the outlet a store in POS setup first'],
  tracked_item: [400, 'this item is kept by batch or serial number; it cannot be used here'],
  unit_mismatch: [400, "use the item's own unit, or g/Kg or ml/Ltr"],
  recipe_conflict: [409, 'this item is sold from stock; remove the stock item first, or the recipe'],
  offline_disabled: [409, 'offline billing is off for this outlet'],
  offline_lease: [409, 'a desktop holds offline billing for this register; end it there or ask a manager to release it'],
  offline_out_of_order: [409, 'offline bills must arrive in number order'],
  offline_unsynced: [409, 'some offline bills have not arrived yet'],
  lease_closed: [409, 'that offline lease has ended'],
  series_move: [400, 'give the last number on paper: above the last one the server has, at most 10,000 above it, and in a year this register bills in'],
  move_tick: [400, 'that skips more than 500 numbers for good: check the outlet, the register and the number, and tick "Skip more than 500 numbers"'],
  restored_tick: [400, 'that is more than 500 past the last number the server has: check it, and tick "The server was restored from a backup" if it was'],
  bill_not_held: [403, 'the server does not hold this bill; only the cashier who billed it or a manager can send it'],
  offline_journal: [409, 'the offline bills on this computer are older than those already received; ask a manager to release it'],
  choose_outlet: [409, 'choose an outlet first'],
  prefix_taken: [409, 'another outlet uses that bill prefix'],
  code_taken: [409, 'another outlet uses that code'],
} as const satisfies Record<string, readonly [Code, string]>

export type PosCode = keyof typeof MESSAGES

export class PosError extends Error {
  constructor(readonly status: Code, readonly code: string, message: string) { super(message) }
}

export const fail = (code: PosCode): never => {
  const [status, message] = MESSAGES[code]
  throw new PosError(status, code, message)
}

export function rejectCardNumber(text: string | undefined) {
  if (text && looksLikeCard(text)) fail('reference_looks_like_card')
}

export type Cap = 'admin' | 'manager' | 'cashier' | 'kitchen' | 'office'
export type Outlet = {
  active: boolean; id: string; code: string; name: string; address: string | null; fssaiNo: string | null; seriesPrefix: string; taxProfile: string
  taxTemplateId: string | null; walkinPartyId: string | null; warehouseId: string | null; costCenter: string | null
  cashAccountId: string | null; upiAccountId: string | null; cardAccountId: string | null
  approvalThresholdPaise: number; maxDiscountBp: number; billFooter: string | null
  pricesIncludeTax: boolean; kdsWarnMinutes: number; kdsLateMinutes: number; loyaltyEnabled: boolean; earnPointsPer100Rupees: number; redeemValuePaise: number; minRedeemPoints: number; maxRedeemBp: number; pointsExpiryDays: number | null; qrOrdering: boolean; offlineEnabled: boolean; cogsAccountId: string | null; wastageAccountId: string | null
}

const OUTLET_COLUMNS = sql`cogs_account_id as "cogsAccountId", wastage_account_id as "wastageAccountId", qr_ordering as "qrOrdering", offline_enabled as "offlineEnabled", prices_include_tax as "pricesIncludeTax", kds_warn_minutes as "kdsWarnMinutes", kds_late_minutes as "kdsLateMinutes", active, id, code, name, address, fssai_no as "fssaiNo", series_prefix as "seriesPrefix", tax_profile as "taxProfile",
  tax_template_id as "taxTemplateId", walkin_party_id as "walkinPartyId", warehouse_id as "warehouseId", cost_center as "costCenter",
  cash_account_id as "cashAccountId", upi_account_id as "upiAccountId", card_account_id as "cardAccountId",
  approval_threshold_paise::float8 as "approvalThresholdPaise", max_discount_bp as "maxDiscountBp", bill_footer as "billFooter",
  loyalty_enabled as "loyaltyEnabled", earn_points_per_100_rupees as "earnPointsPer100Rupees", redeem_value_paise as "redeemValuePaise",
  min_redeem_points as "minRedeemPoints", max_redeem_bp as "maxRedeemBp", points_expiry_days as "pointsExpiryDays"`

/** Rows of a raw query, typed by the caller. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const rows = async <T = Record<string, any>>(tx: Tx, query: ReturnType<typeof sql>) => (await tx.execute(query)).rows as unknown as T[]
export const one = async <T>(tx: Tx, query: ReturnType<typeof sql>) => (await rows<T>(tx, query))[0]

export const tenantOf = (actor: Actor): string => {
  if (!actor.institutionId) fail('forbidden')
  return actor.institutionId!
}

/** Shape, state prefix and the mod-36 check digit (D2343). */
export function validGstin(s: string): boolean {
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(s)) return false
  const state = Number(s.slice(0, 2))
  if (!((state >= 1 && state <= 38) || state === 97)) return false
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let sum = 0
  for (let i = 0; i < 14; i++) {
    const p = A.indexOf(s[i]!) * (i % 2 ? 2 : 1)
    sum += Math.floor(p / 36) + (p % 36)
  }
  return s[14] === A[(36 - (sum % 36)) % 36]
}

/** The optional outlet a list or create call names (D2331); calls on a record use the record's own outlet. */
export const outletHint = { outletId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()) }

/** Validate, then run in the actor's tenant transaction. A malformed id or body is a 400 from zod, never a database error. */
export async function run<S extends z.ZodType, R>(actor: Actor, schema: S, input: unknown, fn: (tx: Tx, data: z.infer<S>, tenant: string) => Promise<R>): Promise<R> {
  const tenant = tenantOf(actor)
  if (!hasRole(actor.role, STAFF)) fail('forbidden')
  return withTenant(tenant, async (tx) => {
    // Who you are comes before what you sent: a stranger learns nothing from a validation message.
    if (!(await appointedAnywhere(tx, actor))) fail('not_appointed')
    return fn(tx, schema.parse(input), tenant)
  })
}

export async function outletById(tx: Tx, id: string): Promise<Outlet | null> {
  return (await one<Outlet>(tx, sql`select ${OUTLET_COLUMNS} from pos_outlets where id = ${id}`)) ?? null
}

/** The outlet of a record the call names, else no_such_record. `table` is a literal of this module. */
export async function outletIdOf(tx: Tx, table: string, id: string): Promise<string> {
  const r = await one<{ outletId: string }>(tx, sql`select outlet_id as "outletId" from ${sql.raw(table)} where id = ${id}`)
  return r ? r.outletId : fail('no_such_record')
}

/** The active outlets the actor may act at: all of them for an administrator or the accounts office, else those they are appointed to. */
export async function outletsOf(tx: Tx, actor: Actor) {
  const wide = hasRole(actor.role, ADMIN) || actor.role === 'accounts_staff'
  return rows<{ id: string; code: string; name: string }>(tx, wide
    ? sql`select id, code, name from pos_outlets where active order by code`
    : sql`select o.id, o.code, o.name from pos_outlets o join pos_staff s on s.outlet_id = o.id where o.active and s.user_id = ${actor.id} order by o.code`)
}

/** D2329: the named outlet, else that of the actor's open session, else the only one they may act at. */
export async function resolveOutlet(tx: Tx, actor: Actor, hint?: string | null): Promise<Outlet> {
  if (hint) {
    const o = await outletById(tx, hint)
    return o && o.active ? o : fail('no_such_record')
  }
  const s = await one<{ outletId: string }>(tx, sql`select outlet_id as "outletId" from pos_sessions where opened_by = ${actor.id} and status in ('open','counting') limit 1`)
  if (s) return (await outletById(tx, s.outletId))!
  const all = await outletsOf(tx, actor)
  if (all.length === 0) return fail('no_outlet')
  if (all.length > 1) return fail('choose_outlet')
  return (await outletById(tx, all[0]!.id))!
}

/** What the actor is at this outlet: an administrator, an appointed manager or cashier, or the accounts office (read only). */
export async function capOf(tx: Tx, actor: Actor, outletId: string): Promise<Cap | null> {
  if (hasRole(actor.role, ADMIN)) return 'admin'
  if (!hasRole(actor.role, STAFF)) return null
  const s = await one<{ capability: 'manager' | 'cashier' | 'kitchen' }>(tx, sql`select capability from pos_staff where user_id = ${actor.id} and outlet_id = ${outletId}`)
  if (s) return s.capability
  return actor.role === 'accounts_staff' ? 'office' : null
}

/** Who may come in at all: an administrator, the accounts office, or anyone appointed at some outlet. */
export async function appointedAnywhere(tx: Tx, actor: Actor): Promise<boolean> {
  if (hasRole(actor.role, ADMIN)) return true
  if (!hasRole(actor.role, STAFF)) return false
  return actor.role === 'accounts_staff' || !!(await one(tx, sql`select 1 as x from pos_staff where user_id = ${actor.id} limit 1`))
}

export async function gate(tx: Tx, actor: Actor): Promise<string> {
  const tenant = tenantOf(actor)
  if (!(await appointedAnywhere(tx, actor))) fail(hasRole(actor.role, STAFF) ? 'not_appointed' : 'forbidden')
  return tenant
}

export type Need = 'kitchen' | 'cashier' | 'manager' | 'admin' | 'read' | 'any'
const OK: Record<Need, Cap[]> = { kitchen: ['kitchen', 'cashier', 'manager', 'admin'], cashier: ['cashier', 'manager', 'admin'], manager: ['manager', 'admin'], admin: ['admin'], read: ['manager', 'admin', 'office'], any: ['cashier', 'manager', 'admin', 'office'] }

type Granted = { tenant: string; cap: Cap; outlet: Outlet }

function grant(tenant: string, cap: Cap | null, min: Need, outlet: Outlet): Granted {
  if (!cap) return fail('not_appointed')
  if (!OK[min].includes(cap)) {
    if (cap === 'office' || cap === 'kitchen' || min === 'admin') return fail('forbidden')
    if (min === 'manager') return fail('not_manager')
    return fail('forbidden')
  }
  return { tenant, cap, outlet }
}

/** For list and create calls: the outlet the caller names or the one that resolves (D2329). */
export async function need(tx: Tx, actor: Actor, min: Need, hint?: string | null): Promise<Granted> {
  const tenant = await gate(tx, actor)
  const outlet = await resolveOutlet(tx, actor, hint)
  return grant(tenant, await capOf(tx, actor, outlet.id), min, outlet)
}

/** For a call on a record: the capability at the record's outlet, even a closed one (D2331). */
export async function needAt(tx: Tx, actor: Actor, min: Need, table: string, id: string): Promise<Granted> {
  const tenant = await gate(tx, actor)
  const outlet = (await outletById(tx, await outletIdOf(tx, table, id)))!
  return grant(tenant, await capOf(tx, actor, outlet.id), min, outlet)
}

/** A report names one outlet, or `all` for an administrator or the accounts office (D2333). */
export const scopeHint = { outletId: z.preprocess((v) => (v === '' ? undefined : v), z.union([z.uuid(), z.literal('all')]).optional()) }

export async function resolveScope(tx: Tx, actor: Actor, outletId: string | undefined, min: Need = 'read') {
  await gate(tx, actor)
  if (outletId !== 'all') {
    const { outlet } = await need(tx, actor, min, outletId)
    return { all: false, outlets: [{ id: outlet.id, code: outlet.code }] }
  }
  if (!hasRole(actor.role, ADMIN) && actor.role !== 'accounts_staff') fail('forbidden')
  // An appointed accounts user holds that capability at the outlet, so only the unappointed ones are 'office' everywhere.
  const outlets = await rows<{ id: string; code: string }>(tx, sql`select id, code from pos_outlets order by code`)
  for (const o of outlets) if (!OK[min].includes((await capOf(tx, actor, o.id))!)) fail('forbidden')
  return { all: true, outlets }
}

export const isManager = (cap: Cap) => cap === 'manager' || cap === 'admin'

/** The trading day of the institution's clock. */
export const businessDate = (tx: Tx, tenant: string) => localToday(tx, tenant)

export async function lockOrder(tx: Tx, orderId: string, expectedVersion?: number) {
  const o = await one<{ id: string; status: string; version: number; channel: string; tableId: string | null; outletId: string; businessDate: string; guestId: string | null; discountBp: number; discountKind: string | null; loyaltyPoints: number; discountApprovalId: string | null; orderNo: number; openedSessionId: string | null }>(
    tx,
    sql`select id, status, version, channel, table_id as "tableId", outlet_id as "outletId", business_date::text as "businessDate", guest_id as "guestId",
      discount_bp as "discountBp", discount_kind as "discountKind", loyalty_points as "loyaltyPoints", discount_approval_id as "discountApprovalId",
      order_no as "orderNo", opened_session_id as "openedSessionId" from pos_orders where id = ${orderId} for update`,
  )
  if (!o) return fail('no_such_record')
  if (expectedVersion !== undefined && o.version !== expectedVersion) return fail('stale_order')
  return o
}

export async function bump(tx: Tx, orderId: string) {
  await tx.execute(sql`update pos_orders set version = version + 1, updated_at = now() where id = ${orderId}`)
  return (await one<{ version: number }>(tx, sql`select version from pos_orders where id = ${orderId}`))!.version
}

export const writeAudit = (tx: Tx, actor: Actor, action: string, entity: string, entityId: string, reason: string | null, detail?: Record<string, unknown>) =>
  audit(tx, { institutionId: actor.institutionId!, actorId: actor.id, actorEmail: null, moduleId: 'pos', action, entity, entityId, reason: reason ?? '', detail })

/** Revision history for a menu row (D1506): called with the row after it was saved. */
export async function history(tx: Tx, actor: Actor, outletId: string, entity: 'item' | 'variant' | 'group' | 'modifier' | 'combo', row: { id: string; rev: number } & Record<string, unknown>) {
  await tx.execute(sql`insert into pos_menu_history (institution_id, outlet_id, entity, entity_id, rev, snapshot, changed_by)
    values (${actor.institutionId}, ${outletId}, ${entity}, ${row.id}, ${row.rev}, ${JSON.stringify(row)}::jsonb, ${actor.id})`)
}

/** A uuid in a query string or body is checked before it reaches the database. */
export const uuid = z.uuid()
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** The date a request names, `yyyy-mm-dd`. */
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** Run a money-moving act once per Idempotency-Key (D1534); a replay reads back what the first call made. */
export async function idem<T extends { id: string }>(tx: Tx, actor: Actor, operation: string, request: unknown, runFn: () => Promise<T>, replay: (id: string) => Promise<T | undefined>) {
  const r = await withIdempotencyKey(tx, posIdempotencyKeys, { institutionId: actor.institutionId!, actorId: actor.id, operation, key: actor.idempotencyKey, request }, runFn, replay)
  return r.replayed ? { ...r.value, replayed: true } : r.value
}

export const hasAdmin = (role: string) => hasRole(role as never, ADMIN)

/** A form posts lines as text, one `billLineId:thousandths` per line; JSON clients send the array itself. */
export const lineList = (v: unknown) =>
  typeof v === 'string'
    ? v.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).map((s) => ({ billLineId: s.split(':')[0], qtyMilli: Number(s.split(':')[1]) }))
    : v
/** A form posts ids as text, one per line. */
export const idList = (v: unknown) => (typeof v === 'string' ? v.split(/[\s,;]+/).filter(Boolean) : v)

