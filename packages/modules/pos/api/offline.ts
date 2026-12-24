import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fiscalShort, settingsWithin, templatesWithin } from '@campusos/module-finance/api'
import { GENESIS, MAX_UNSYNCED } from '@campusos/money/offline'
import { fail, isManager, needAt, one, outletById, rejectCardNumber, rows, run, sha256, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { nextCounter } from './counters'
import { sessionAt } from './sessions'

/**
 * Offline billing (P2-24b): one desktop at a time holds a register's lease and numbers bills from the register's
 * emergency series. Every function here finds the outlet through the register or the lease (needAt), never through an
 * outlet id, so bills printed at an outlet that has since closed can still arrive (NEW-2091).
 */

type Lease = { id: string; registerId: string; sessionId: string; holderId: string; installId: string; seriesScope: string; firstSeq: number; status: 'active' | 'closed' | 'released'; lastHash: string }
const LEASE = sql`id, register_id as "registerId", session_id as "sessionId", holder_id as "holderId", install_id as "installId", series_scope as "seriesScope", first_seq as "firstSeq", status, last_hash as "lastHash"`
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
    const reg = (await one<{ active: boolean }>(tx, sql`select active from pos_registers where id = ${d.registerId}`))!
    if (!outlet.active || !reg.active) fail('bad_state')
    if (!outlet.offlineEnabled) fail('offline_disabled')
    const session = await sessionAt(tx, actor, outlet.id)
    if (!session || session.registerId !== d.registerId) return fail('no_session')
    // The row a count locks, so a lease never starts on a session being counted (NEW-1487). `no key update` leaves an
    // upload's foreign-key locks alone. It also lines up two arms of one register, which has one open session.
    const locked = await one<{ status: string }>(tx, sql`select status from pos_sessions where id = ${session.id} for no key update`)
    if (locked?.status !== 'open') fail('no_session')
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
    return { id: lease.id, leaseId: lease.id, seriesScope: lease.seriesScope, nextSeq: last + 1, chainHead: lease.lastHash, packHash, serverTime: new Date(serverTime).toISOString() }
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
export const releaseSchema = z.object({ leaseId: z.uuid(), lastPrintedSeq: z.preprocess(fromForm, z.number().int().min(0)), reason: z.string().trim().min(10).max(300) }).meta({ id: 'PosOfflineRelease' })

/**
 * Give up on a lost desktop (D2395): the next MAX_UNSYNCED numbers are counted and set aside, so no later lease can
 * reuse one that the lost PC may still print. What it did print is accepted as `late`.
 */
export async function releaseOffline(actor: Actor, input: unknown) {
  return run(actor, releaseSchema, input, async (tx, d, tenant) => {
    const { cap } = await needAt(tx, actor, 'manager', 'pos_offline_leases', d.leaseId)
    rejectCardNumber(d.reason)
    const lease = await lockLease(tx, d.leaseId)
    // An administrator may release their own, or a one-person shop could never count its register again (NEW-2093).
    const self = lease.holderId === actor.id
    if (self && cap !== 'admin') fail('same_person')
    if (lease.status !== 'active') fail('lease_closed')
    const from = await lastNumber(tx, lease.registerId, lease.seriesScope)
    const to = from + MAX_UNSYNCED
    if (d.lastPrintedSeq < from || d.lastPrintedSeq > to) fail('bad_state')
    for (let seq = from + 1; seq <= to; seq++) {
      if ((await nextCounter(tx, tenant, 'bill', lease.registerId, lease.seriesScope)) !== seq) throw new Error('the emergency series moved during a release')
    }
    await tx.execute(sql`insert into pos_offline_lost (institution_id, lease_id, register_id, series_scope, seq, declared_by, reason)
      select ${tenant}, ${lease.id}, ${lease.registerId}, ${lease.seriesScope}, g, ${actor.id}, ${d.reason} from generate_series(${from + 1}::int, ${to}::int) g`)
    await tx.execute(sql`update pos_offline_leases set status = 'released', released_by = ${actor.id}, release_reason = ${d.reason}, released_through = ${to}, closed_at = now() where id = ${lease.id}`)
    await writeAudit(tx, actor, 'pos.offline_released', 'pos_offline_leases', lease.id, d.reason, { from: from + 1, to, lastPrintedSeq: d.lastPrintedSeq, ...(self ? { self: true } : {}) })
    return { id: lease.id, notice: 'Offline billing released.' }
  })
}
