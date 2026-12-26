import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { fiscalShort, settingsWithin, templatesWithin } from '@campusos/module-finance/api'
import { billTotals, expandCombo, priceLine } from '@campusos/money/bill'
import { chainHash, entryProblem, GENESIS, looksLikeCard, MAX_OFFLINE_MS, MAX_UNSYNCED, type ChainEntry } from '@campusos/money/offline'
import { businessDate, fail, isManager, need, needAt, one, outletById, outletHint, rejectCardNumber, rows, run, sha256, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { sessionAt } from './sessions'
import { billOrder, buildBill, frozenLines, snapshotHash, type BillDraft } from './snapshot'
import { consumeWithin } from './inventory'
import { nextCounter, seriesNumber } from './counters'

/**
 * Offline billing (P2-24b): one desktop at a time holds a register's lease and numbers bills from the register's
 * emergency series. Every function here finds the outlet through the register or the lease (needAt), never through an
 * outlet id, so bills printed at an outlet that has since closed can still arrive (NEW-2091).
 */

type Lease = { id: string; registerId: string; sessionId: string; holderId: string; installId: string; seriesScope: string; firstSeq: number; status: 'active' | 'closed' | 'released'; lastHash: string }
const LEASE = sql`id, register_id as "registerId", session_id as "sessionId", holder_id as "holderId", install_id as "installId", series_scope as "seriesScope", first_seq as "firstSeq", status, last_hash as "lastHash"`
/**
 * A release and an arm of one register take turns here, after their session lock: they can hold different sessions
 * (NEW-2780). `no key update` leaves the foreign-key locks of sales and uploads alone.
 */
const lockRegister = (tx: Tx, registerId: string) => tx.execute(sql`select 1 from pos_registers where id = ${registerId} for no key update`)

const lockLease = async (tx: Tx, id: string) => (await one<Lease>(tx, sql`select ${LEASE} from pos_offline_leases where id = ${id} for update`)) ?? fail('no_such_record')

/** The last number given out of a series, 0 before the first. */
const lastNumber = async (tx: Tx, registerId: string, scope: string) =>
  Number((await one<{ v: number }>(tx, sql`select last_value as v from pos_series_counters where series = 'bill' and counter_key = ${registerId} and scope = ${scope}`))?.v ?? 0)

export async function activeLease(tx: Tx, registerId: string): Promise<boolean> {
  return !!(await one(tx, sql`select 1 as x from pos_offline_leases where register_id = ${registerId} and status = 'active'`))
}

/** The active, available menu as an offline bill needs it, in a fixed order, so an unchanged menu hashes the same. */
async function packMenu(tx: Tx, outlet: Outlet) {
  type Item = { id: string; code: string; name: string; category: string; pricePaise: number; stationId: string; taxTemplateId: string; hsnSac: string; financeItemId: string | null; rev: number }
  const items = await rows<Item>(tx, sql`select id, code, name, category, price_paise::float8 as "pricePaise", station_id as "stationId", coalesce(tax_template_id, ${outlet.taxTemplateId}::uuid) as "taxTemplateId",
      hsn_sac as "hsnSac", finance_item_id as "financeItemId", rev from pos_menu_items where outlet_id = ${outlet.id} and active and available order by position, name, id`)
  const variants = await rows<{ id: string; itemId: string; name: string; pricePaise: number; financeItemId: string | null }>(tx, sql`select v.id, v.item_id as "itemId", v.name, v.price_paise::float8 as "pricePaise", v.finance_item_id as "financeItemId"
      from pos_variants v join pos_menu_items i on i.id = v.item_id where v.active and i.outlet_id = ${outlet.id} order by v.price_paise, v.name, v.id`)
  const groups = await rows<{ id: string; itemId: string; name: string; minSelect: number; maxSelect: number }>(tx, sql`select g.id, ig.item_id as "itemId", g.name, g.min_select as "minSelect", g.max_select as "maxSelect"
      from pos_modifier_groups g join pos_item_groups ig on ig.group_id = g.id where g.outlet_id = ${outlet.id} and g.active order by g.name, g.id`)
  const modifiers = await rows<{ id: string; groupId: string; name: string; deltaPaise: number }>(tx, sql`select m.id, m.group_id as "groupId", m.name, m.delta_paise::float8 as "deltaPaise"
      from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id where m.active and g.outlet_id = ${outlet.id} order by m.name, m.id`)
  // computeInvoice refuses these lines online, so the till must not offer them offline (NEW-1490).
  const unbillable = new Set((await rows<{ id: string }>(tx, sql`select id from finance_items where archived_at is not null or has_serial or has_batch or (is_stock and ${outlet.warehouseId === null})`)).map((r) => r.id))
  const billable = (financeItemId: string | null) => !financeItemId || !unbillable.has(financeItemId)

  const offered = items.flatMap((item) => {
    const own = variants.filter((v) => v.itemId === item.id)
    const left = own.filter((v) => billable(v.financeItemId ?? item.financeItemId))
    if (own.length ? left.length === 0 : !billable(item.financeItemId)) return []
    return [{
      ...item,
      variants: left.map((v) => ({ id: v.id, name: v.name, pricePaise: v.pricePaise, financeItemId: v.financeItemId })),
      groups: groups.filter((g) => g.itemId === item.id).map((g) => ({ id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect,
        modifiers: modifiers.filter((m) => m.groupId === g.id).map((m) => ({ id: m.id, name: m.name, deltaPaise: m.deltaPaise })) })),
    }]
  })

  const combos = await rows<{ id: string; code: string; name: string; pricePaise: number }>(tx, sql`select id, code, name, price_paise::float8 as "pricePaise" from pos_combos where outlet_id = ${outlet.id} and active order by name, id`)
  const parts = await rows<{ comboId: string; itemId: string; variantId: string | null; qty: number; sharePaise: number; name: string }>(tx, sql`select p.combo_id as "comboId", p.item_id as "itemId", p.variant_id as "variantId", p.qty, p.share_paise::float8 as "sharePaise", i.name
      from pos_combo_components p join pos_combos c on c.id = p.combo_id join pos_menu_items i on i.id = p.item_id where c.outlet_id = ${outlet.id} order by p.id`)
  // The same combos freezeItem refuses online.
  const sellable = (p: (typeof parts)[number]) => {
    const item = offered.find((i) => i.id === p.itemId)
    if (!item || item.groups.some((g) => g.minSelect > 0)) return false
    if (p.variantId) return item.variants.some((v) => v.id === p.variantId)
    return !variants.some((v) => v.itemId === p.itemId)
  }
  return {
    items: offered,
    combos: combos.flatMap((c) => {
      const own = parts.filter((p) => p.comboId === c.id)
      if (!own.length || !own.every(sellable)) return []
      return [{ ...c, components: own.map((p) => ({ itemId: p.itemId, variantId: p.variantId, qty: p.qty, sharePaise: p.sharePaise, name: p.name })) }]
    }),
  }
}

/** The issuer as buildBill takes it, read now; a number may have been cleared since the till last asked. */
async function issuerOf(tx: Tx, tenant: string, outlet: Outlet) {
  const s = await settingsWithin(tx, tenant)
  return { settings: s, issuer: { name: s.legalName ?? outlet.name, gstin: s.gstin ?? null, address: s.address ?? null, stateCode: s.stateCode ?? null, fssai: outlet.fssaiNo } }
}

/** Everything an offline bill needs, keys in a fixed order: its hash says whether the till's copy is still current. */
async function packOf(tx: Tx, tenant: string, outletId: string, lease: Pick<Lease, 'registerId' | 'sessionId' | 'seriesScope'>) {
  // Read afresh: the caller's copy may be older than a save that has just committed.
  const outlet = (await outletById(tx, outletId))!
  const { settings, issuer } = await issuerOf(tx, tenant, outlet)
  const register = (await one<{ id: string; code: string; seriesCode: string }>(tx, sql`select id, code, series_code as "seriesCode" from pos_registers where id = ${lease.registerId}`))!
  const session = (await one<{ id: string; businessDate: string }>(tx, sql`select id, business_date::text as "businessDate" from pos_sessions where id = ${lease.sessionId}`))!
  const menu = await packMenu(tx, outlet)
  const templates = await templatesWithin(tx, [...new Set(menu.items.map((i) => i.taxTemplateId))])
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return {
    outlet: { id: outlet.id, name: outlet.name, address: outlet.address, seriesPrefix: outlet.seriesPrefix, billFooter: outlet.billFooter, approvalThresholdPaise: outlet.approvalThresholdPaise,
      maxDiscountBp: outlet.maxDiscountBp, pricesIncludeTax: outlet.pricesIncludeTax, issuer },
    register,
    session,
    fyShort: lease.seriesScope.slice(1),
    seriesScope: lease.seriesScope,
    timeZone: (await one<{ z: string }>(tx, sql`select coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata') as z`))!.z,
    roundInvoices: settings.roundInvoices,
    taxTemplates: [...templates.values()].sort((a, b) => order(a.id, b.id)).map((t) => ({ id: t.id, treatment: t.treatment,
      components: t.components.map((c) => ({ component: c.component, applies: c.applies, rateBp: c.rateBp }))
        .sort((a, b) => order(a.component, b.component) || order(a.applies, b.applies) || a.rateBp - b.rateBp) })),
    menu,
    stations: await rows<{ id: string; code: string; name: string }>(tx, sql`select id, code, name from pos_stations where outlet_id = ${outlet.id} and active order by code, id`),
    tables: await rows<{ id: string; code: string; floor: string }>(tx, sql`select t.id, t.code, f.name as floor from pos_tables t join pos_floors f on f.id = t.floor_id
      where t.outlet_id = ${outlet.id} and t.active and f.active order by f.name, t.code, t.id`),
  }
}
export type OfflinePack = Awaited<ReturnType<typeof packOf>>
const hashOf = (pack: OfflinePack) => sha256(JSON.stringify(pack))

/** The setups in which buildBill refuses every online bill; offline that would only show after the paper was printed (D2380c). */
async function refuseSetup(tx: Tx, tenant: string, outlet: Outlet, pack: OfflinePack) {
  const { settings, issuer } = await issuerOf(tx, tenant, outlet)
  if (!issuer.gstin || !issuer.stateCode || !issuer.fssai || !outlet.taxTemplateId || !outlet.walkinPartyId) fail('outlet_not_ready')
  if (!(await one(tx, sql`select 1 as x from finance_parties where id = ${outlet.walkinPartyId} and archived_at is null`))) fail('outlet_not_ready')
  // The arithmetic rounds to 100 paise.
  if (settings.baseCurrency !== 'INR') fail('outlet_not_ready')
  if (settings.gstScheme === 'composition' && pack.taxTemplates.some((t) => t.treatment === 'taxable' && t.components.some((c) => c.applies !== 'inter' && c.rateBp > 0))) fail('tax_profile_blocked')
  if (outlet.pricesIncludeTax && !settings.roundInvoices) fail('inclusive_needs_rounding')
}

export const armSchema = z.object({ registerId: z.uuid(), installId: z.uuid(), leaseId: z.uuid(), lastSeq: z.number().int().min(0) }).meta({ id: 'PosOfflineArm' })

/** Take the register's lease, or renew the one this desktop holds (D2382, D2394, D2380h). */
export async function armOffline(actor: Actor, input: unknown) {
  return run(actor, armSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_registers', d.registerId)
    const reg = (await one<{ active: boolean; code: string; name: string }>(tx, sql`select active, code, name from pos_registers where id = ${d.registerId}`))!
    if (!outlet.active || !reg.active) fail('bad_state')
    if (!outlet.offlineEnabled) fail('offline_disabled')
    const session = await sessionAt(tx, actor, outlet.id)
    if (!session || session.registerId !== d.registerId) return fail('no_session')
    // The row a count locks, so a lease never starts on a session being counted (NEW-1487). `no key update` leaves an
    // upload's foreign-key locks alone.
    const locked = await one<{ status: string }>(tx, sql`select status from pos_sessions where id = ${session.id} for no key update`)
    if (locked?.status !== 'open') fail('no_session')
    await lockRegister(tx, d.registerId)
    if (await one(tx, sql`select 1 as x from pos_registers where series_code = 'E' limit 1`)) fail('bad_state')

    let lease = await one<Lease>(tx, sql`select ${LEASE} from pos_offline_leases where register_id = ${d.registerId} and status = 'active' for update`)
    const seriesScope = lease?.seriesScope ?? 'E' + (await fiscalShort(tx, tenant, session.businessDate)).short
    await refuseSetup(tx, tenant, outlet, await packOf(tx, tenant, outlet.id, { registerId: d.registerId, sessionId: session.id, seriesScope }))
    const last = await lastNumber(tx, d.registerId, seriesScope)
    if (lease) {
      if (lease.holderId !== actor.id || lease.installId !== d.installId || lease.id !== d.leaseId) fail('offline_lease')
      // This PC's journal is older than what the server holds: it would print numbers that guests already have.
      if (last >= lease.firstSeq && d.lastSeq < last) fail('offline_journal')
      await tx.execute(sql`update pos_offline_leases set renewed_at = now() where id = ${lease.id}`)
    } else {
      if (await one(tx, sql`select 1 as x from pos_offline_leases where id = ${d.leaseId}`)) fail('lease_closed')
      lease = (await one<Lease>(tx, sql`insert into pos_offline_leases (id, institution_id, outlet_id, register_id, session_id, holder_id, install_id, series_scope, first_seq, last_hash)
        values (${d.leaseId}, ${tenant}, ${outlet.id}, ${d.registerId}, ${session.id}, ${actor.id}, ${d.installId}, ${seriesScope}, ${last + 1}, ${GENESIS})
        on conflict (id) do nothing returning ${LEASE}`)) ?? fail('bad_state')
      await writeAudit(tx, actor, 'pos.offline_armed', 'pos_offline_leases', lease.id, null)
    }
    // Hashed after the lease exists: from here the prefix and the series code cannot change (D2380g).
    const packHash = hashOf(await packOf(tx, tenant, outlet.id, lease))
    const serverTime = (await one<{ t: string }>(tx, sql`select now() as t`))!.t
    return { id: lease.id, leaseId: lease.id, seriesScope: lease.seriesScope, nextSeq: last + 1, chainHead: lease.lastHash, packHash, serverTime: new Date(serverTime).toISOString(),
      // For the till to show beside an alert (NEW-2781). Not in the pack, so that a new name flags no bill.
      registerName: `${outlet.name} · ${reg.code} ${reg.name}` }
  })
}

export const packSchema = z.object({ leaseId: z.uuid() })

export async function offlinePack(actor: Actor, input: unknown) {
  return run(actor, packSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_offline_leases', d.leaseId)
    const lease = (await one<Lease>(tx, sql`select ${LEASE} from pos_offline_leases where id = ${d.leaseId}`))!
    if (lease.holderId !== actor.id) fail('forbidden')
    if (lease.status !== 'active') fail('lease_closed')
    const pack = await packOf(tx, tenant, outlet.id, lease)
    return { ...pack, packHash: hashOf(pack) }
  })
}

export const endSchema = z.object({ leaseId: z.uuid(), installId: z.uuid(), lastSeq: z.number().int().min(0) }).meta({ id: 'PosOfflineEnd' })

/** End a lease whose bills have all arrived, from the PC that holds it: the server cannot see unsent bills (NEW-2092). */
export async function endOffline(actor: Actor, input: unknown) {
  return run(actor, endSchema, input, async (tx, d) => {
    const { cap } = await needAt(tx, actor, 'cashier', 'pos_offline_leases', d.leaseId)
    const lease = await lockLease(tx, d.leaseId)
    if ((lease.holderId !== actor.id && !isManager(cap)) || lease.installId !== d.installId) fail('forbidden')
    if (lease.status !== 'active') fail('lease_closed')
    const got = (await one<{ n: number; max: number | null }>(tx, sql`select count(*)::int as n, max(seq)::int as max from pos_bills where lease_id = ${d.leaseId}`))!
    if (d.lastSeq !== lease.firstSeq - 1 + got.n || (got.n > 0 && got.max !== d.lastSeq)) fail('offline_unsynced')
    await tx.execute(sql`update pos_offline_leases set status = 'closed', closed_at = now() where id = ${d.leaseId}`)
    await writeAudit(tx, actor, 'pos.offline_ended', 'pos_offline_leases', d.leaseId, null)
    return { id: d.leaseId, notice: 'Offline billing ended.' }
  })
}

const fromForm = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v)
export const releaseSchema = z.object({ leaseId: z.uuid(), lastPrintedSeq: z.preprocess(fromForm, z.number().int().min(0)), restored: z.preprocess(ticked, z.boolean()).default(false), reason: z.string().trim().min(10).max(300) }).meta({ id: 'PosOfflineRelease' })

/**
 * How far above the server's counter a release may be told the last printed number is (NEW-2578). After a restore the
 * counter can lie behind the paper by everything billed since the backup: twenty full leases of MAX_UNSYNCED bills
 * cover many days. A number further off is taken for a typing mistake, which could never be undone.
 */
const MAX_AHEAD = 20 * MAX_UNSYNCED

/**
 * Give up on a lost desktop (D2395): the numbers up to MAX_UNSYNCED past the last one it printed are counted and set
 * aside, so no later lease can reuse one that the lost PC has printed or may still print. What it did print is accepted
 * as `late`. On a restored server the last printed number can be far above the counter (NEW-2578), or below it where
 * another release of the register has already passed it (NEW-2711). A server that was not restored is never more than
 * MAX_UNSYNCED behind a till, so more than that needs the person to say it was restored (NEW-2713).
 */
export async function releaseOffline(actor: Actor, input: unknown) {
  return run(actor, releaseSchema, input, async (tx, d, tenant) => {
    const { cap } = await needAt(tx, actor, 'manager', 'pos_offline_leases', d.leaseId)
    rejectCardNumber(d.reason)
    // The session before the lease, as arm takes them, or an end, a release and an arm at once can deadlock (NEW-2281).
    // A lease never changes its session, so it is read before either lock.
    const session = (await one<{ status: string }>(tx, sql`select status from pos_sessions where id = (select session_id from pos_offline_leases where id = ${d.leaseId}) for no key update`))!
    await lockRegister(tx, (await one<{ registerId: string }>(tx, sql`select register_id as "registerId" from pos_offline_leases where id = ${d.leaseId}`))!.registerId)
    const lease = await lockLease(tx, d.leaseId)
    // An administrator may release their own, or a one-person shop could never count its register again (NEW-2093).
    const self = lease.holderId === actor.id
    if (self && cap !== 'admin') fail('same_person')
    const newest = async () => !(await one(tx, sql`select 1 as x from pos_offline_leases a join pos_offline_leases b on b.register_id = a.register_id and b.armed_at > a.armed_at where a.id = ${lease.id} limit 1`))
    const from = await lastNumber(tx, lease.registerId, lease.seriesScope)
    // A number given too low can be raised while no later lease exists (NEW-2714). The lease row keeps the first release.
    const again = lease.status === 'released'
    if (again) {
      if (d.lastPrintedSeq <= from || !(await newest())) fail('lease_closed')
    } else if (lease.status !== 'active') {
      // A desktop that ended with too low a number still holds bills (NEW-2178). The session is locked as arm locks it, so
      // no later lease can start beside this release, and with none the series counter is still this lease's.
      const open = lease.status === 'closed' && session.status === 'open'
      if (!open || !(await newest())) fail('lease_closed')
    }
    if (d.lastPrintedSeq > from + MAX_AHEAD) fail('bad_state')
    if (d.lastPrintedSeq > from + MAX_UNSYNCED && !d.restored) fail('restored_tick')
    const to = Math.max(from, d.lastPrintedSeq) + MAX_UNSYNCED
    for (let seq = from + 1; seq <= to; seq++) {
      if ((await nextCounter(tx, tenant, 'bill', lease.registerId, lease.seriesScope)) !== seq) throw new Error('the emergency series moved during a release')
    }
    await tx.execute(sql`insert into pos_offline_lost (institution_id, lease_id, register_id, series_scope, seq, declared_by, reason)
      select ${tenant}, ${lease.id}, ${lease.registerId}, ${lease.seriesScope}, g, ${actor.id}, ${d.reason} from generate_series(${from + 1}::int, ${to}::int) g`)
    if (!again) await tx.execute(sql`update pos_offline_leases set status = 'released', released_by = ${actor.id}, release_reason = ${d.reason}, released_through = ${to}, closed_at = coalesce(closed_at, now()) where id = ${lease.id}`)
    await writeAudit(tx, actor, 'pos.offline_released', 'pos_offline_leases', lease.id, d.reason, { from: from + 1, to, counter: from, lastPrintedSeq: d.lastPrintedSeq, ...(d.restored ? { restored: true } : {}), ...(again ? { again: true } : {}), ...(self ? { self: true } : {}) })
    return { id: lease.id, notice: 'Offline billing released.' }
  })
}

// Upload (Step a3). The entry's shape and types only, never coerced and never trimmed: a changed value would change its
// hash. `entryProblem` holds the rules of the database and the books (D2380b).
const hex = z.string().regex(/^[0-9a-f]{64}$/)
const n = z.number().int()
const text = z.string().max(1000)
export const entrySchema = z.strictObject({
  id: z.uuid(), seq: n, issuedAt: z.iso.datetime(), packHash: hex, channel: z.enum(['dine_in', 'takeaway']), tableId: z.uuid().nullable(), localToken: n, discountBp: n,
  lines: z.array(z.strictObject({
    menuItemId: z.uuid(), variantId: z.uuid().nullable(), comboId: z.uuid().nullable(), name: text, detail: text.nullable(), qty: n, ratePaise: n, hsnSac: text,
    taxTemplateId: z.uuid(), financeItemId: z.uuid().nullable(), stationId: z.uuid(),
    modifiers: z.array(z.strictObject({ groupId: z.uuid(), modifierId: z.uuid(), name: text, deltaPaise: n })).max(20),
    comboGroup: z.uuid().nullable(), billLines: z.array(z.strictObject({ qty: n, ratePaise: n, taxablePaise: n, menuAmountPaise: n, discountPaise: n })).max(2), itemRev: n,
  })).max(100),
  tenders: z.array(z.strictObject({ method: z.enum(['cash', 'upi', 'card']), amountPaise: n, changePaise: n, reference: text.nullable() })).max(4),
  totals: z.strictObject({ netPaise: n, taxPaise: n, roundingPaise: n, totalPaise: n, discountPaise: n }),
  taxes: z.array(z.strictObject({ templateId: z.uuid(), component: z.enum(['cgst', 'sgst', 'utgst', 'igst', 'cess', 'other']), rateBp: n, taxablePaise: n, taxPaise: n })).max(400),
  pricesIncludeTax: z.boolean(), copies: n,
  prevHash: hex, hash: hex,
})
type Sent = z.infer<typeof entrySchema>
export const uploadSchema = z.object({ leaseId: z.uuid(), installId: z.uuid(), bills: z.array(entrySchema).min(1).max(25) }).meta({ id: 'PosOfflineUpload' })

/** How long before the lease and after the server's clock a printed time is still believed (D2399). */
const SKEW_MS = 10 * 60_000

type Accepted = { id: string; number: string; flags: string[]; replayed?: boolean }
type ToPost = { postingId: string; consumptionPostingId: string | null }
type Upload = { tx: Tx; tenant: string; actor: Actor; outlet: Outlet; lease: Lease; armedAt: number; renewedAt: number; pack: OfflinePack; nowHash: string; issuer: Awaited<ReturnType<typeof issuerOf>> }

const pgError = (e: unknown) => {
  for (let x = e as { code?: unknown; constraint?: string; cause?: unknown } | undefined; x; x = x.cause as never) {
    if (typeof x.code === 'string' && /^[0-9A-Z]{5}$/.test(x.code)) return x as { code: string; constraint?: string }
  }
  return undefined
}

/**
 * Whether the server, given the same order now, would charge something else (D2386). A refusal says so too; a database
 * error is not an answer and is thrown.
 */
async function taxDiffers(tx: Tx, tenant: string, outlet: Outlet, orderId: string, businessDate: string, e: Sent) {
  try {
    const draft = await tx.transaction(async (sp) => buildBill(sp, tenant, outlet, await billOrder(sp, orderId), await frozenLines(sp, orderId), businessDate))
    const printed = e.lines.flatMap((l) => l.billLines)
    return draft.netPaise !== e.totals.netPaise || draft.taxPaise !== e.totals.taxPaise || draft.roundingPaise !== e.totals.roundingPaise || draft.totalPaise !== e.totals.totalPaise
      || draft.lines.length !== printed.length || draft.lines.some((l, i) => l.qtyMilli !== printed[i]!.qty * 1000 || l.ratePaise !== printed[i]!.ratePaise)
  } catch (err) {
    if (pgError(err)) throw err
    return true
  }
}

/** A line as an unchanged pack would give it: what a difference between till and menu would show in. */
const lineKey = (l: { menuItemId: string; variantId: string | null; comboId: string | null; name: string; detail: string | null; qty: number; ratePaise: number; hsnSac: string; taxTemplateId: string; modifiers: { modifierId: string; name: string; deltaPaise: number }[] }) =>
  JSON.stringify([l.menuItemId, l.variantId, l.comboId, l.name, l.detail, l.qty, l.ratePaise, l.hsnSac, l.taxTemplateId, l.modifiers.map((m) => [m.modifierId, m.name, m.deltaPaise])])

/**
 * Whether an entry that names the current pack differs from it in a price, tax class, name, HSN, tax row, bill line or total
 * (NEW-2175, NEW-2278). A till that was not edited can only differ when the menu was changed and changed back while an order was open (D2380e).
 */
function entryDiffers(pack: OfflinePack, e: Sent): boolean {
  try {
    if (e.pricesIncludeTax !== pack.outlet.pricesIncludeTax) return true
    const itemOf = (id: string) => pack.menu.items.find((i) => i.id === id)!
    const got: string[] = []
    const want: string[] = []
    const groups = new Map<string, Sent['lines']>()
    for (const l of e.lines) {
      if (l.comboId || l.comboGroup) {
        groups.set(l.comboGroup!, [...(groups.get(l.comboGroup!) ?? []), l])
        continue
      }
      const item = itemOf(l.menuItemId)
      const variant = l.variantId ? item.variants.find((v) => v.id === l.variantId)! : null
      const picked = l.modifiers.map((m) => {
        const mod = item.groups.find((g) => g.id === m.groupId)!.modifiers.find((x) => x.id === m.modifierId)!
        return { groupId: m.groupId, modifierId: m.modifierId, name: mod.name, deltaPaise: mod.deltaPaise }
      })
      const rules = item.groups.map((g) => ({ id: g.id, minSelect: g.minSelect, maxSelect: g.maxSelect, modifierIds: g.modifiers.map((m) => m.id) }))
      const priced = priceLine({ pricePaise: item.pricePaise, hasVariants: item.variants.length > 0 }, variant, rules, picked, l.qty)
      got.push(lineKey(l))
      want.push(lineKey({ ...l, name: item.name + (variant ? ` ${variant.name}` : ''), detail: picked.map((m) => m.name).join(', ') || null, ratePaise: priced.unitRatePaise,
        hsnSac: item.hsnSac, taxTemplateId: item.taxTemplateId, modifiers: priced.modifiers }))
    }
    // A combo is sold whole: its lines are its components, as many times as the first of them says.
    for (const lines of groups.values()) {
      const combo = pack.menu.combos.find((c) => c.id === lines[0]!.comboId)!
      const first = combo.components.find((c) => c.itemId === lines[0]!.menuItemId && c.variantId === lines[0]!.variantId)!
      got.push(...lines.map(lineKey))
      want.push(...expandCombo(combo, combo.components, lines[0]!.qty / first.qty).map((p) => lineKey({ menuItemId: p.itemId, variantId: p.variantId, comboId: combo.id,
        name: `${combo.name}: ${p.name}`, detail: null, qty: p.qty, ratePaise: p.unitRatePaise, hsnSac: itemOf(p.itemId).hsnSac, taxTemplateId: itemOf(p.itemId).taxTemplateId, modifiers: [] })))
    }
    if (got.sort().join() !== want.sort().join()) return true
    const rowsOf = (taxes: ChainEntry['taxes']) => taxes.map((t) => JSON.stringify([t.templateId, t.component, t.rateBp, t.taxablePaise, t.taxPaise])).sort().join()
    const own = billTotals({ lines: e.lines.map((l) => ({ qty: l.qty, ratePaise: l.ratePaise, taxTemplateId: l.taxTemplateId })), discountBp: e.discountBp,
      pricesIncludeTax: pack.outlet.pricesIncludeTax, roundInvoices: pack.roundInvoices, templates: pack.taxTemplates })
    // The discounts and menu amounts too: with them at 0, a discount over the limit would pass unseen.
    const money = (lines: { billLines: Sent['lines'][number]['billLines'] }[], t: Sent['totals']) => JSON.stringify([
      lines.map((l) => l.billLines.map((b) => [b.qty, b.ratePaise, b.taxablePaise, b.menuAmountPaise, b.discountPaise])),
      [t.netPaise, t.taxPaise, t.roundingPaise, t.totalPaise, t.discountPaise]])
    return rowsOf(e.taxes) !== rowsOf(own.taxes) || money(e.lines, e.totals) !== money(own.lines, own.totals)
  } catch {
    // Something the pack does not have: an item, a variant, a modifier, a combo or a tax class.
    return true
  }
}

/** Store one bill the till has already printed, as `issueWithin` would have stored it (D2398). */
async function storeBill(u: Upload, e: Sent): Promise<{ accepted: Accepted; post: ToPost }> {
  const { tx, tenant, outlet, lease } = u
  const flags: string[] = []
  // What the lock below lets through: the next number of a live lease, or a set-aside number of a released one (D2396).
  if (lease.status === 'active') {
    if (e.seq !== (await lastNumber(tx, lease.registerId, lease.seriesScope)) + 1) fail('offline_out_of_order')
    await nextCounter(tx, tenant, 'bill', lease.registerId, lease.seriesScope)
  } else {
    if (lease.status !== 'released' || !(await one(tx, sql`select 1 as x from pos_offline_lost where register_id = ${lease.registerId} and series_scope = ${lease.seriesScope} and seq = ${e.seq}`))) fail('lease_closed')
    // Already filled by a late bill: an older copy of the journal is giving its number to another one (NEW-2093).
    if (await one(tx, sql`select 1 as x from pos_bills where register_id = ${lease.registerId} and series_scope = ${lease.seriesScope} and seq = ${e.seq}`)) fail('bad_state')
    flags.push('late')
  }
  // `for key share` waits for a count that is running.
  const session = (await one<{ status: string; businessDate: string }>(tx, sql`select status, business_date::text as "businessDate" from pos_sessions where id = ${lease.sessionId} for key share`))!
  if (flags.includes('late') && session.status !== 'open') flags.push('after_count')

  if (chainHash(e.prevHash, e) !== e.hash || (lease.status === 'active' && e.prevHash !== lease.lastHash)) flags.push('chain_broken')
  if (e.packHash !== u.nowHash) flags.push('menu_changed')
  else if (entryDiffers(u.pack, e)) flags.push('entry_differs')
  const items = [...new Set(e.lines.map((l) => l.menuItemId))]
  const variants = [...new Set(e.lines.flatMap((l) => (l.variantId ? [l.variantId] : [])))]
  const uuids = (ids: string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)
  const live = async (ids: string[], q: (list: ReturnType<typeof uuids>) => ReturnType<typeof sql>) =>
    ids.length === 0 || Number((await one<{ n: number }>(tx, q(uuids(ids))))!.n) === ids.length
  if (!(await live(items, (list) => sql`select count(*)::int as n from pos_menu_items where outlet_id = ${outlet.id} and active and id in (${list})`))
    || !(await live(variants, (list) => sql`select count(*)::int as n from pos_variants v join pos_menu_items i on i.id = v.item_id where i.outlet_id = ${outlet.id} and v.active and v.id in (${list})`))) flags.push('item_inactive')
  if (e.discountBp > outlet.maxDiscountBp || e.totals.discountPaise > outlet.approvalThresholdPaise) flags.push('discount_over_limit')

  // The paper and a reprint keep the till's time; the reports take it only when it can be true (D2399, NEW-2097).
  const now = new Date((await one<{ t: string }>(tx, sql`select now() as t`))!.t).getTime()
  const printedAt = Date.parse(e.issuedAt)
  const believed = printedAt >= u.armedAt - SKEW_MS && printedAt <= now + SKEW_MS
  if (!believed) flags.push('clock_skew')
  // Only the till stops itself after 12 hours, so a bill printed later is one to look at (NEW-2180).
  else if (printedAt > u.renewedAt + MAX_OFFLINE_MS + SKEW_MS) flags.push('past_limit')
  // The shelf already lacked this sale when it was counted, and posting takes it out again (D2380j).
  if (outlet.warehouseId && (await one(tx, sql`select 1 as x from pos_stock_counts c join pos_outlets o on o.id = c.outlet_id
      where o.warehouse_id = ${outlet.warehouseId} and c.created_at > ${e.issuedAt}::timestamptz limit 1`))) flags.push('stock_counted')

  const tableCode = e.tableId
    ? (await one<{ code: string }>(tx, sql`select code from pos_tables where id = ${e.tableId} and outlet_id = ${outlet.id}`))?.code ?? fail('bad_state')
    : null
  const orderNo = await nextCounter(tx, tenant, 'token', outlet.id, session.businessDate)
  const orderId = (await one<{ id: string }>(tx, sql`insert into pos_orders (institution_id, outlet_id, channel, table_id, status, business_date, order_no, prices_include_tax, discount_bp, discount_kind, created_by, opened_session_id)
    values (${tenant}, ${outlet.id}, ${e.channel}, ${e.tableId}, 'billed', ${session.businessDate}, ${orderNo}, ${e.pricesIncludeTax}, ${e.discountBp}, ${e.discountBp > 0 ? 'manual' : null}, ${lease.holderId}, ${lease.sessionId}) returning id`))!.id
  const lineIds: string[] = []
  for (const [i, l] of e.lines.entries()) {
    lineIds.push((await one<{ id: string }>(tx, sql`insert into pos_order_lines (institution_id, order_id, seq, menu_item_id, variant_id, combo_id, combo_group, name, qty, unit_rate_paise, modifiers,
        station_id, tax_template_id, hsn_sac, finance_item_id, item_rev, kot_sent, created_by)
      values (${tenant}, ${orderId}, ${i + 1}, ${l.menuItemId}, ${l.variantId}, ${l.comboId}, ${l.comboGroup}, ${l.name}, ${l.qty}, ${l.ratePaise}, ${JSON.stringify(l.modifiers)}::jsonb,
        ${l.stationId}, ${l.taxTemplateId}, ${l.hsnSac}, ${l.financeItemId}, ${l.itemRev}, true, ${lease.holderId}) returning id`))!.id)
  }
  const checkoutId = (await one<{ id: string }>(tx, sql`insert into pos_checkouts (institution_id, outlet_id, order_id, order_version, session_id, register_id, total_paise, status, created_by, closed_at)
    values (${tenant}, ${outlet.id}, ${orderId}, 1, ${lease.sessionId}, ${lease.registerId}, ${e.totals.totalPaise}, 'completed', ${lease.holderId}, now()) returning id`))!.id
  if (await taxDiffers(tx, tenant, outlet, orderId, session.businessDate, e)) flags.push('tax_differs')

  // The bill cannot change once inserted, so a reference the outlet already has is found now (D2400).
  const register = (await one<{ seriesCode: string }>(tx, sql`select series_code as "seriesCode" from pos_registers where id = ${lease.registerId}`))!
  const references: (string | null)[] = []
  // Taken: by a bill of the outlet, or by a payment of this bill, one already renamed or one still to be stored.
  const taken = async (method: string, reference: string, at: number) =>
    references.some((r, i) => r === reference && e.tenders[i]!.method === method) || e.tenders.some((t, i) => i > at && t.method === method && t.reference === reference)
      || !!(await one(tx, sql`select 1 as x from pos_tenders where outlet_id = ${outlet.id} and method = ${method} and reference = ${reference}`))
  for (const [i, t] of e.tenders.entries()) {
    let reference = t.reference
    if (reference !== null) {
      const ending = `/${register.seriesCode}${lease.seriesScope}-${e.seq}-${i + 1}`
      const card = looksLikeCard(reference)
      if (card || (await taken(t.method, reference, i))) {
        flags.push(card ? 'reference_masked' : 'duplicate_reference')
        // The next ending until one is free: someone may have typed the first one (NEW-2176).
        let n = 1
        const renamed = () => {
          const suffix = n === 1 ? ending : `${ending}-${n}`
          return card ? 'MASKED' + suffix : t.reference!.slice(0, 40 - suffix.length) + suffix
        }
        while (await taken(t.method, renamed(), i)) n++
        reference = renamed()
      }
    }
    references.push(reference)
  }

  const { issuer } = u.issuer
  const number = seriesNumber(outlet.seriesPrefix, register.seriesCode + 'E', false, lease.seriesScope.slice(1), e.seq)
  let ordered = 0
  const billLines = e.lines.flatMap((l, i) => l.billLines.map((b) => ({ seq: ++ordered, name: l.name, detail: l.detail, hsnSac: l.hsnSac, qtyMilli: b.qty * 1000, ratePaise: b.ratePaise, discountBp: 0,
    taxTemplateId: l.taxTemplateId, financeItemId: l.financeItemId, orderLineId: lineIds[i]!, taxablePaise: b.taxablePaise, menuAmountPaise: b.menuAmountPaise, discountPaise: b.discountPaise })))
  const draft: BillDraft = { lines: billLines, taxes: e.taxes, ...e.totals, manualDiscountPaise: e.totals.discountPaise, pricesIncludeTax: e.pricesIncludeTax, buyer: null,
    issuer: { name: issuer.name, gstin: issuer.gstin!, address: issuer.address, stateCode: issuer.stateCode!, fssai: issuer.fssai! } }
  const unique = [...new Set(flags)]
  await tx.execute(sql`insert into pos_bills (id, institution_id, outlet_id, register_id, session_id, order_id, checkout_id, number, series_scope, seq, business_date, issued_at, issued_by,
      channel, order_no, table_code, issuer_name, issuer_gstin, issuer_address, issuer_state_code, fssai_no, place_of_supply, discount_bp, discount_paise, net_paise, tax_paise, rounding_paise,
      total_paise, bill_footer, snapshot_hash, hash_version, prices_include_tax, lease_id, offline_hash, offline_issued_at, offline_flags)
    values (${e.id}, ${tenant}, ${outlet.id}, ${lease.registerId}, ${lease.sessionId}, ${orderId}, ${checkoutId}, ${number}, ${lease.seriesScope}, ${e.seq}, ${session.businessDate},
      ${believed ? sql`${e.issuedAt}::timestamptz` : sql`now()`}, ${lease.holderId}, ${e.channel}, ${orderNo}, ${tableCode}, ${issuer.name}, ${issuer.gstin}, ${issuer.address}, ${issuer.stateCode}, ${issuer.fssai}, ${issuer.stateCode},
      ${e.discountBp}, ${e.totals.discountPaise}, ${e.totals.netPaise}, ${e.totals.taxPaise}, ${e.totals.roundingPaise}, ${e.totals.totalPaise}, ${outlet.billFooter},
      ${snapshotHash({ number, businessDate: session.businessDate, draft })}, 2, ${e.pricesIncludeTax}, ${lease.id}, ${e.hash}, ${e.issuedAt}::timestamptz,
      ${unique.length ? sql`array[${sql.join(unique.map((f) => sql`${f}`), sql`, `)}]::text[]` : sql`'{}'::text[]`})`)
  for (const l of billLines) {
    await tx.execute(sql`insert into pos_bill_lines (institution_id, bill_id, seq, name, detail, hsn_sac, qty_milli, rate_paise, discount_bp, taxable_paise, tax_template_id, finance_item_id, order_line_id, menu_amount_paise, discount_paise)
      values (${tenant}, ${e.id}, ${l.seq}, ${l.name}, ${l.detail}, ${l.hsnSac}, ${l.qtyMilli}, ${l.ratePaise}, 0, ${l.taxablePaise}, ${l.taxTemplateId}, ${l.financeItemId}, ${l.orderLineId}, ${l.menuAmountPaise}, ${l.discountPaise})`)
  }
  for (const t of e.taxes) {
    await tx.execute(sql`insert into pos_bill_taxes (institution_id, bill_id, template_id, component, rate_bp, taxable_paise, tax_paise) values (${tenant}, ${e.id}, ${t.templateId}, ${t.component}, ${t.rateBp}, ${t.taxablePaise}, ${t.taxPaise})`)
  }
  for (const [i, t] of e.tenders.entries()) {
    await tx.execute(sql`insert into pos_tenders (institution_id, outlet_id, bill_id, session_id, method, amount_paise, change_paise, reference, recorded_by, match_state)
      values (${tenant}, ${outlet.id}, ${e.id}, ${lease.sessionId}, ${t.method}, ${t.amountPaise}, ${t.changePaise}, ${references[i]}, ${lease.holderId}, ${t.method === 'cash' ? 'na' : 'unmatched'})`)
  }
  const postingId = (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, 'bill', ${e.id}) returning id`))!.id
  const consumptionPostingId = await consumeWithin(tx, tenant, outlet.id, e.id, orderId)
  // The till has printed these, so a reprint from the server says DUPLICATE.
  await tx.execute(sql`insert into pos_prints (institution_id, subject_kind, subject_id, copy_no, printed_by)
    select ${tenant}, 'receipt', ${e.id}, g, ${lease.holderId} from generate_series(1, ${Math.max(e.copies, 1)}::int) g`)
  await writeAudit(tx, u.actor, 'pos.offline_bill_received', 'pos_bills', e.id, null, { number, flags: unique })
  if (lease.status === 'active') await tx.execute(sql`update pos_offline_leases set last_hash = ${e.hash} where id = ${lease.id}`)
  return { accepted: { id: e.id, number, flags: unique }, post: { postingId, consumptionPostingId } }
}

/**
 * The bills a till printed without a connection (D2385). Nothing a desktop could have issued on its lease is refused:
 * a conflict is flagged on the bill. One transaction for the request, so a refusal stores nothing.
 */
export async function uploadOffline(actor: Actor, input: unknown) {
  const toPost: ToPost[] = []
  const out = await run(actor, uploadSchema, input, async (tx, d, tenant) => {
    const { cap, outlet } = await needAt(tx, actor, 'cashier', 'pos_offline_leases', d.leaseId)
    const lease = await lockLease(tx, d.leaseId)
    if (lease.installId !== d.installId) fail('forbidden')
    const issuer = await issuerOf(tx, tenant, outlet)
    if (!issuer.issuer.gstin || !issuer.issuer.stateCode || !issuer.issuer.fssai) fail('outlet_not_ready')
    const pack = await packOf(tx, tenant, outlet.id, lease)
    const times = (await one<{ armed: string; renewed: string }>(tx, sql`select armed_at as armed, renewed_at as renewed from pos_offline_leases where id = ${lease.id}`))!
    const u: Upload = { tx, tenant, actor, outlet, lease, armedAt: new Date(times.armed).getTime(), renewedAt: new Date(times.renewed).getTime(), pack, nowHash: hashOf(pack), issuer }

    const accepted: Accepted[] = []
    for (const e of d.bills) {
      const stored = await one<{ leaseId: string | null; hash: string | null; number: string; flags: string[] }>(tx,
        sql`select lease_id as "leaseId", offline_hash as hash, number, offline_flags as flags from pos_bills where id = ${e.id}`)
      if (stored) {
        if (stored.leaseId !== lease.id || stored.hash !== e.hash) fail('bad_state')
        accepted.push({ id: e.id, number: stored.number, flags: stored.flags, replayed: true })
        continue
      }
      // Any cashier of the outlet may ask about a bill the server holds; only the holder or a manager adds one (NEW-2710).
      // Its own answer: a till takes it, and no plain refusal of the person, as the bill being lost.
      if (lease.holderId !== actor.id && !isManager(cap)) fail('bill_not_held')
      const problem = entryProblem(e)
      if (problem) fail(problem)
      const once = () => tx.transaction((sp) => storeBill({ ...u, tx: sp }, e))
      let made
      try {
        made = await once().catch((err) => {
          // A till issued the same reference between the look and the insert: look again (D2400).
          if (pgError(err)?.constraint === 'pos_tenders_reference') return once()
          throw err
        })
      } catch (err) {
        // The id belongs to a bill this institution cannot see (D2397), or two released PCs brought one number at once (NEW-2711).
        if (['pos_bills_pkey', 'pos_bills_institution_id_register_id_series_scope_seq_key', 'pos_bills_institution_id_number_key'].includes(pgError(err)?.constraint ?? '')) fail('bad_state')
        throw err
      }
      accepted.push(made!.accepted)
      toPost.push(made!.post)
      lease.lastHash = e.hash
    }
    return { id: lease.id, leaseStatus: lease.status, accepted, lastSeq: d.bills[d.bills.length - 1]!.seq }
  })
  // After the commit, as issueBill does; a failure leaves the posting for the job (D2398, NEW-2095).
  if (toPost.length) {
    const { postNow } = await import('./posting')
    for (const p of toPost) {
      try {
        if ((await postNow(actor, p.postingId)) === 'posted' && p.consumptionPostingId) await postNow(actor, p.consumptionPostingId)
      } catch {
        // The bill is stored; the job posts it.
      }
    }
  }
  return out
}

// The two lists of the Offline billing page (Step a4). One outlet each.
export const leasesSchema = z.object(outletHint)

export async function listLeases(actor: Actor, input: unknown = {}) {
  return run(actor, leasesSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'read', d.outletId)
    return rows(tx, sql`select l.id, r.code as register, u.name as holder, l.status, l.armed_at as "armedAt", l.renewed_at as "renewedAt",
        (l.status = 'active' or ((l.status = 'released' or (l.status = 'closed' and exists (select 1 from pos_sessions s where s.id = l.session_id and s.status = 'open')))
          and not exists (select 1 from pos_offline_leases n where n.register_id = l.register_id and n.armed_at > l.armed_at))) as releasable,
        (select count(*) from pos_bills b where b.lease_id = l.id)::int as bills, (select max(seq) from pos_bills b where b.lease_id = l.id) as "lastSeq"
      from pos_offline_leases l join pos_registers r on r.id = l.register_id join users u on u.id = l.holder_id
      where l.outlet_id = ${outlet.id} order by l.armed_at desc, l.id limit 100`)
  })
}

const day = z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional())
export const flaggedSchema = z.object({ from: day, to: day, ...outletHint })
const daysBefore = (date: string, n: number) => new Date(Date.parse(date) - n * 86_400_000).toISOString().slice(0, 10)

export async function listFlagged(actor: Actor, input: unknown = {}) {
  return run(actor, flaggedSchema, input ?? {}, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'read', d.outletId)
    const to = d.to ?? (await businessDate(tx, tenant))
    const from = d.from ?? daysBefore(to, 29)
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000
    if (!(days >= 0) || days > 365) fail('bad_state')
    return rows(tx, sql`select id, number, business_date::text as "businessDate", total_paise::float8 as "totalPaise", array_to_string(offline_flags, ', ') as flags,
        concat_ws(', ', case when 'after_count' = any(offline_flags) then 'not in the cash count' end, case when 'stock_counted' = any(offline_flags) then 'count the stock again' end) as note
      from pos_bills where outlet_id = ${outlet.id} and cardinality(offline_flags) > 0 and business_date between ${from}::date and ${to}::date order by issued_at desc, id limit 500`)
  })
}
