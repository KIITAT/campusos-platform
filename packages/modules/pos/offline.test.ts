import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { createItem, createWarehouse } from '@campusos/module-finance/api'
import * as api from './api'
import { armDesk, entry, ready as offlineDesk, release, upload } from './offline-support.test'
import { actions, menu, pos, since, till, waitingOn, type Actor, type Menu, type Pos } from './test-support.test'

// P2-24b step a1: the lease, the pack, end and release (D2382 to D2396, D2380a to D2380k).

const code = (e: unknown) => (e as { code?: string }).code
const is = (want: string) => (e: unknown) => code(e) === want
const sqlState = (e: unknown) => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as never) if (x.code && /^\d{5}$/.test(x.code)) return x.code
  return undefined
}

/** The outlet saved again with offline billing on, as the setup page does. */
async function enable(o: Pos, over: Record<string, unknown> = {}) {
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true, ...over })
}

/** An outlet that bills offline, its menu, and `who` with an open session on `register`. */
async function ready(who: (o: Pos) => Actor = (o) => o.cashierA, over: Record<string, unknown> = {}) {
  const o = await pos(over)
  const m = await menu(o)
  await enable(o, over)
  const holder = who(o)
  const session = (await till(o, holder, o.regA)).id
  return { o, m, holder, session }
}

const desktop = () => ({ installId: randomUUID(), leaseId: randomUUID(), lastSeq: 0 })
const arm = (who: Actor, registerId: string, d: ReturnType<typeof desktop>) => api.armOffline(who, { registerId, ...d })

const lease = async (id: string) => (await authDb.execute<{ status: string; renewedAt: string; firstSeq: number; releasedThrough: number | null }>(
  sql`select status, renewed_at::text as "renewedAt", first_seq as "firstSeq", released_through as "releasedThrough" from pos_offline_leases where id = ${id}`)).rows[0]!
const counter = async (registerId: string, scope: string) => Number((await authDb.execute<{ v: number }>(
  sql`select coalesce((select last_value from pos_series_counters where series = 'bill' and counter_key = ${registerId} and scope = ${scope}), 0) as v`)).rows[0]!.v)
const detail = async (o: { id: string }, action: string) => (await authDb.execute<{ detail: Record<string, unknown> }>(
  sql`select detail from audit_log where institution_id = ${o.id} and action = ${action} order by at desc limit 1`)).rows[0]?.detail

/** A stored offline bill of a lease, written as the owner: it advances the emergency counter as an upload does. */
async function stored(o: Pos, leaseId: string, session: string, registerId: string, scope: string, seq: number) {
  const orderId = randomUUID()
  const checkoutId = randomUUID()
  const id = randomUUID()
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`insert into pos_series_counters (institution_id, series, counter_key, scope, last_value) values (${o.id}, 'bill', ${registerId}, ${scope}, 1)
      on conflict (institution_id, series, counter_key, scope) do update set last_value = pos_series_counters.last_value + 1`)
    await tx.execute(sql`insert into pos_orders (id, institution_id, outlet_id, channel, status, business_date, order_no, created_by, opened_session_id)
      values (${orderId}, ${o.id}, ${o.outletId}, 'takeaway', 'billed', current_date, ${1000 + seq}, ${o.admin.id}, ${session})`)
    await tx.execute(sql`insert into pos_checkouts (id, institution_id, outlet_id, order_id, order_version, session_id, register_id, total_paise, status, created_by, closed_at)
      values (${checkoutId}, ${o.id}, ${o.outletId}, ${orderId}, 1, ${session}, ${registerId}, 10500, 'completed', ${o.admin.id}, now())`)
    await tx.execute(sql`insert into pos_bills (id, institution_id, outlet_id, register_id, session_id, order_id, checkout_id, number, series_scope, seq, business_date, issued_by,
        channel, order_no, issuer_name, issuer_gstin, issuer_state_code, fssai_no, place_of_supply, net_paise, tax_paise, rounding_paise, total_paise, snapshot_hash, lease_id, offline_hash, offline_issued_at)
      values (${id}, ${o.id}, ${o.outletId}, ${registerId}, ${session}, ${orderId}, ${checkoutId}, ${'PSAE-' + seq + '-' + id.slice(0, 4).toUpperCase()}, ${scope}, ${seq}, current_date, ${o.admin.id},
        'takeaway', ${1000 + seq}, 'Raw', '29AABCU9603R1ZM', '29', '12345678901234', '29', 10000, 500, 0, 10500, ${'a'.repeat(64)}, ${leaseId}, ${'b'.repeat(64)}, now())`)
    await tx.execute(sql`insert into pos_tenders (institution_id, outlet_id, bill_id, session_id, method, amount_paise, change_paise, recorded_by, match_state)
      values (${o.id}, ${o.outletId}, ${id}, ${session}, 'cash', 10500, 0, ${o.admin.id}, 'na')`)
  })
  return id
}

const count = (who: Actor, sessionId: string, cash = 0) => api.countSession(who, { sessionId, countedCashPaise: cash })

test('arm is refused while offline billing is off', async () => {
  const o = await pos()
  await till(o, o.cashierA, o.regA)
  await assert.rejects(arm(o.cashierA, o.regA, desktop()), is('offline_disabled'))
  await enable(o)
  assert.equal((await api.getOutlet(o.admin)).outlet.offlineEnabled, true)
  await arm(o.cashierA, o.regA, desktop())
})

test("arm needs the caller's open session on that register", async () => {
  const o = await pos()
  await enable(o)
  await assert.rejects(arm(o.cashierA, o.regA, desktop()), is('no_session'))
  await till(o, o.cashierA, o.regB)
  await assert.rejects(arm(o.cashierA, o.regA, desktop()), is('no_session'))
  // A session at another outlet is not a session here.
  const other = (await api.saveOutlet(o.admin, { name: 'Other', code: 'OTHR', seriesPrefix: 'QQ', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true })) as { id: string }
  const reg = (await api.getOutlet(o.admin, { outletId: other.id })).registers[0]!.id
  await api.appointStaff(o.admin, { userId: o.cashierA.id, capability: 'cashier', outletId: other.id })
  await assert.rejects(arm(o.cashierA, reg, desktop()), is('no_session'))
})

test('arm makes one lease and renews it for the same desktop', async () => {
  const { o, holder } = await ready()
  const d = desktop()
  const from = await since()
  const first = await arm(holder, o.regA, d)
  assert.equal(first.leaseId, d.leaseId)
  assert.equal(first.id, d.leaseId)
  assert.equal(first.nextSeq, 1)
  assert.match(first.seriesScope, /^E\d{4}$/)
  assert.equal(first.chainHead, '0'.repeat(64))
  assert.match(first.packHash, /^[0-9a-f]{64}$/)
  assert.ok(Math.abs(Date.parse(first.serverTime) - Date.now()) < 60_000)
  const before = (await lease(d.leaseId)).renewedAt
  const second = await arm(holder, o.regA, d)
  assert.equal(second.leaseId, first.leaseId)
  assert.equal(second.packHash, first.packHash)
  assert.notEqual((await lease(d.leaseId)).renewedAt, before)
  assert.deepEqual(await actions(o, from), ['pos.offline_armed'])
})

test('a second desktop cannot take a held register', async () => {
  const { o, holder } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  await assert.rejects(arm(holder, o.regA, desktop()), is('offline_lease'))
  await assert.rejects(arm(holder, o.regA, { ...d, installId: randomUUID() }), is('offline_lease'))
  // A wiped PC that kept its installId but lost the lease id.
  await assert.rejects(arm(holder, o.regA, { ...d, leaseId: randomUUID() }), is('offline_lease'))
})

/** The keys of a value, recursively; an array stands for the union of its elements. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) {
    const all = v.map(shape)
    return [all.reduce((a, b) => (a && typeof a === 'object' && b && typeof b === 'object' ? merge(a as Record<string, unknown>, b as Record<string, unknown>) : a ?? b), null)]
  }
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]))
  return null
}
function merge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out = { ...a }
  for (const [k, v] of Object.entries(b)) {
    const have = out[k]
    if (Array.isArray(have) && Array.isArray(v)) out[k] = [have[0] && v[0] ? merge(have[0] as Record<string, unknown>, v[0] as Record<string, unknown>) : have[0] ?? v[0]]
    else out[k] = have ?? v
  }
  return out
}

test('the pack carries all an offline bill needs', async () => {
  const { o, m, holder } = await ready((x) => x.cashierA, { billFooter: 'Thank you', approvalThresholdPaise: 100_000 })
  const d = desktop()
  const armed = await arm(holder, o.regA, d)
  const pack = await api.offlinePack(holder, { leaseId: d.leaseId })
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/offline-pack.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(pack), [...Object.keys(fixture), 'packHash'])
  const rest: Record<string, unknown> = { ...pack }
  delete rest.packHash
  assert.equal(JSON.stringify(shape(rest)), JSON.stringify(shape(fixture)), 'same keys in the same order')
  assert.equal(pack.packHash, armed.packHash)
  assert.equal((await arm(holder, o.regA, d)).packHash, pack.packHash)

  assert.ok(pack.menu.items.every((i) => i.taxTemplateId && i.hsnSac))
  assert.ok(pack.menu.combos.every((c) => c.components.length === 2 && c.components.every((p) => p.name)))
  const ids = pack.taxTemplates.map((t) => t.id)
  assert.ok(pack.menu.items.every((i) => ids.includes(i.taxTemplateId)))
  assert.equal(pack.register.id, o.regA)
  assert.equal(pack.outlet.issuer.gstin, '29AABCU9603R1ZM')

  const hash = async () => (await api.offlinePack(holder, { leaseId: d.leaseId })).packHash
  await api.saveItem(o.admin, { id: m.tea, code: 'TEA', name: 'Tea', category: 'Drinks', pricePaise: 11000, stationId: o.kit })
  const afterItem = await hash()
  assert.notEqual(afterItem, pack.packHash)
  await api.saveVariant(o.admin, { id: m.large, itemId: m.burger, name: 'Large', pricePaise: 19000 })
  const afterVariant = await hash()
  assert.notEqual(afterVariant, afterItem)
  await api.saveModifier(o.admin, { id: m.cheese, groupId: m.group, name: 'Cheese', deltaPaise: 2500 })
  assert.notEqual(await hash(), afterVariant)

  await api.setAvailability(o.admin, { itemId: m.cola, available: false })
  const now = await api.offlinePack(holder, { leaseId: d.leaseId })
  assert.ok(!now.menu.items.some((i) => i.id === m.cola))
  assert.ok(!now.menu.combos.some((c) => c.id === m.combo))

  await assert.rejects(api.offlinePack(o.managerA, { leaseId: d.leaseId }), is('forbidden'))
})

test('arm refuses a setup that cannot bill', async () => {
  const refused = async (want: string, spoil: (o: Pos, m: Menu) => Promise<unknown>, over: Record<string, unknown> = {}) => {
    const { o, m, holder } = await ready((x) => x.cashierA, over)
    await spoil(o, m)
    await assert.rejects(arm(holder, o.regA, desktop()), is(want))
  }
  await refused('outlet_not_ready', (o) => authDb.execute(sql`update pos_outlets set fssai_no = null where id = ${o.outletId}`))
  await refused('inclusive_needs_rounding', (o) => authDb.execute(sql`update finance_settings set round_invoices = false where institution_id = ${o.id}`), { pricesIncludeTax: true })
  await refused('bad_state', (o) => authDb.execute(sql`insert into pos_registers (institution_id, outlet_id, code, name, series_code) values (${o.id}, ${o.outletId}, 'RE', 'Old E', 'E')`))
  await refused('outlet_not_ready', (o) => authDb.execute(sql`update finance_parties set archived_at = now() where id = (select walkin_party_id from pos_outlets where id = ${o.outletId})`))
  await refused('outlet_not_ready', (o) => authDb.execute(sql`update finance_settings set base_currency = 'USD' where institution_id = ${o.id}`))
  await refused('tax_profile_blocked', (o) => authDb.execute(sql`update finance_settings set gst_scheme = 'composition', composition_rate_bp = 500, gst_filing = 'quarterly' where institution_id = ${o.id}`))
})

test('count and close are refused while a lease is active', async () => {
  const { o, holder, session } = await ready()
  await arm(holder, o.regA, desktop())
  await assert.rejects(count(holder, session), is('offline_lease'))
  // A lease that appears after the count (only by hand) still stops the close.
  await authDb.execute(sql`update pos_sessions set status = 'counting', counted_cash_paise = 0, expected_cash_paise = 0, variance_paise = 0, counted_by = ${holder.id}, counted_at = now() where id = ${session}`)
  await assert.rejects(api.closeSession(holder, { sessionId: session }), is('offline_lease'))
})

test('end needs every bill', async () => {
  const { o, holder, session } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  for (const who of [holder, o.managerA]) {
    await assert.rejects(api.endOffline(who, { leaseId: d.leaseId, installId: randomUUID(), lastSeq: 0 }), is('forbidden'))
  }
  assert.equal((await lease(d.leaseId)).status, 'active')
  await assert.rejects(api.endOffline(o.cashierB, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 }), is('forbidden'))
  await assert.rejects(api.endOffline(holder, { leaseId: d.leaseId, installId: d.installId, lastSeq: 1 }), is('offline_unsynced'))
  const from = await since()
  await api.endOffline(holder, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 })
  assert.equal((await lease(d.leaseId)).status, 'closed')
  assert.deepEqual(await actions(o, from), ['pos.offline_ended'])
  await assert.rejects(api.endOffline(holder, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 }), is('lease_closed'))
  await assert.rejects(arm(holder, o.regA, d), is('lease_closed'))

  // With bills in, every one of them.
  const again = desktop()
  const armed = await arm(holder, o.regA, again)
  await stored(o, again.leaseId, session, o.regA, armed.seriesScope, 1)
  await stored(o, again.leaseId, session, o.regA, armed.seriesScope, 2)
  const end = (lastSeq: number) => api.endOffline(o.managerA, { leaseId: again.leaseId, installId: again.installId, lastSeq })
  await assert.rejects(end(0), is('offline_unsynced'))
  await assert.rejects(end(1), is('offline_unsynced'))
  await assert.rejects(end(3), is('offline_unsynced'))
  await end(2)
  await count(holder, session, 21000)
})

test('release sets numbers aside to 500 past the last printed one and needs a different person', async () => {
  const { o, holder, session } = await ready((x) => x.managerA)
  const d = desktop()
  const armed = await arm(holder, o.regA, d)
  const release = (who: Actor) => api.releaseOffline(who, { leaseId: d.leaseId, lastPrintedSeq: 3, reason: 'the till computer was stolen' })
  await assert.rejects(release(holder), is('same_person'))
  await assert.rejects(release(o.cashierA), is('not_manager'))
  await assert.rejects(api.releaseOffline(o.managerB, { leaseId: d.leaseId, lastPrintedSeq: 3, reason: 'card 4111111111111111 was lost' }), is('reference_looks_like_card'))
  await release(o.managerB)
  const l = await lease(d.leaseId)
  assert.deepEqual([l.status, l.releasedThrough], ['released', 503])
  assert.equal(await counter(o.regA, armed.seriesScope), 503)
  const lost = (await authDb.execute<{ n: number; lo: number; hi: number }>(sql`select count(*)::int as n, min(seq)::int as lo, max(seq)::int as hi from pos_offline_lost where lease_id = ${d.leaseId}`)).rows[0]!
  assert.deepEqual([lost.n, lost.lo, lost.hi], [503, 1, 503])
  assert.deepEqual(await detail(o, 'pos.offline_released'), { from: 1, to: 503, counter: 0, lastPrintedSeq: 3 })
  await assert.rejects(release(o.managerB), is('lease_closed'))
  const next = await arm(holder, o.regA, desktop())
  assert.equal(next.nextSeq, 504)
  await assert.rejects(count(holder, session), is('offline_lease'))
})

test('release refuses a statement outside the range', async () => {
  const { o, holder } = await ready()
  const d = desktop()
  const armed = await arm(holder, o.regA, d)
  await assert.rejects(api.releaseOffline(o.managerA, { leaseId: d.leaseId, lastPrintedSeq: 10001, reason: 'the till computer was stolen' }), is('bad_state'))
  assert.equal((await lease(d.leaseId)).status, 'active')
  assert.equal(await counter(o.regA, armed.seriesScope), 0)
  assert.equal(Number((await authDb.execute<{ n: number }>(sql`select count(*)::int as n from pos_offline_lost where institution_id = ${o.id}`)).rows[0]!.n), 0)
})

test("another outlet's cashier or manager cannot arm, end or release", async () => {
  const { o, holder } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  const other = (await api.saveOutlet(o.admin, { name: 'Other', code: 'OTHR', seriesPrefix: 'QQ', taxTemplateId: o.templateId })) as { id: string }
  await api.appointStaff(o.admin, { userId: o.outsider.id, capability: 'manager', outletId: other.id })
  await assert.rejects(arm(o.outsider, o.regA, desktop()), is('not_appointed'))
  await assert.rejects(api.endOffline(o.outsider, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 }), is('not_appointed'))
  await assert.rejects(api.releaseOffline(o.outsider, { leaseId: d.leaseId, lastPrintedSeq: 0, reason: 'the till computer was stolen' }), is('not_appointed'))
})

test('the two new tables are isolated by tenant and narrowed', async () => {
  const { o, holder } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  await api.releaseOffline(o.managerA, { leaseId: d.leaseId, lastPrintedSeq: 0, reason: 'the till computer was stolen' })
  const other = await pos()
  const seen = (id: string) => withTenant(id, async (tx) => (await tx.execute(sql`select (select count(*) from pos_offline_leases)::int as l, (select count(*) from pos_offline_lost)::int as s`)).rows[0] as { l: number; s: number })
  assert.deepEqual(await seen(o.id), { l: 1, s: 500 })
  assert.deepEqual(await seen(other.id), { l: 0, s: 0 })
  await assert.rejects(api.endOffline(other.admin, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 }), is('no_such_record'))
  const may = async (table: string, what: string) => (await authDb.execute<{ h: boolean }>(sql`select has_table_privilege('campusos_app', ${'public.' + table}, ${what}) as h`)).rows[0]!.h
  assert.equal(await may('pos_offline_leases', 'DELETE'), false)
  assert.equal(await may('pos_offline_lost', 'UPDATE'), false)
  assert.equal(await may('pos_offline_lost', 'DELETE'), false)
})

test('a fiscal year inside one calendar year arms', async () => {
  const { o, holder } = await ready()
  await authDb.execute(sql`delete from finance_fiscal_years where institution_id = ${o.id}`)
  await authDb.execute(sql`update finance_settings set fiscal_year_start_month = 1 where institution_id = ${o.id}`)
  const armed = await arm(holder, o.regA, desktop())
  assert.match(armed.seriesScope, /^E\d{2}$/)
})

/** Hold a session's row as a count or an arm does, until released. */
async function held(sessionId: string, mode: ReturnType<typeof sql>, then?: ReturnType<typeof sql>) {
  let release!: () => void
  let locked!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const ready = new Promise<void>((r) => { locked = r })
  const done = authDb.transaction(async (tx) => {
    await tx.execute(sql`select 1 from pos_sessions where id = ${sessionId} ${mode}`)
    if (then) await tx.execute(then)
    locked()
    await gate
  })
  await Promise.race([ready, done])
  return { release: async () => { release(); await done } }
}

test('a count that has started stops an arm', async () => {
  const { o, holder, session } = await ready()
  const h = await held(session, sql`for update`, sql`update pos_sessions set status = 'counting', counted_cash_paise = 0, expected_cash_paise = 0, variance_paise = 0, counted_by = ${holder.id}, counted_at = now() where id = ${session}`)
  const d = desktop()
  const armed = assert.rejects(arm(holder, o.regA, d), is('no_session'))
  try { await waitingOn('%pos_sessions%') } finally { await h.release() }
  await armed
  assert.equal((await authDb.execute(sql`select 1 from pos_offline_leases where id = ${d.leaseId}`)).rows.length, 0)
})

test('two arms for one register at once make one lease', async () => {
  const { o, holder, session } = await ready()
  const h = await held(session, sql`for no key update`)
  const a = arm(holder, o.regA, desktop()).then(() => 'armed', code)
  let b: Promise<unknown> | undefined
  try {
    await waitingOn('%pos_sessions%')
    b = arm(holder, o.regA, desktop()).then(() => 'armed', code)
    await waitingOn('%pos_sessions%', 2)
  } finally { await h.release() }
  assert.deepEqual([await a, await b].sort(), ['armed', 'offline_lease'])
  assert.equal((await authDb.execute(sql`select 1 from pos_offline_leases where register_id = ${o.regA}`)).rows.length, 1)
})

test('a prefix and a series code are fixed once a lease exists', async () => {
  const { o, holder } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  const fixed = async () => {
    await assert.rejects(enable(o, { seriesPrefix: 'ZZ' }), is('bad_state'))
    await assert.rejects(api.saveRegister(o.admin, { registerId: o.regA, code: 'R1', name: 'Till 1', seriesCode: 'Z' }), is('bad_state'))
  }
  await fixed()
  await api.endOffline(holder, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 })
  await fixed()
  await api.saveRegister(o.admin, { registerId: o.regB, code: 'R2', name: 'Till 2', seriesCode: 'Y' })
})

test('a lease of a closed outlet is still found', async () => {
  const { o, holder, session } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  await api.releaseOffline(o.managerA, { leaseId: d.leaseId, lastPrintedSeq: 0, reason: 'the till computer was stolen' })
  await count(holder, session)
  await api.closeSession(holder, { sessionId: session })
  await enable(o, { active: false })
  await assert.rejects(api.endOffline(holder, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 }), is('lease_closed'))
})

test('a journal behind the server cannot renew', async () => {
  const { o, holder, session } = await ready()
  const d = desktop()
  const armed = await arm(holder, o.regA, d)
  await stored(o, d.leaseId, session, o.regA, armed.seriesScope, 1)
  await stored(o, d.leaseId, session, o.regA, armed.seriesScope, 2)
  await assert.rejects(arm(holder, o.regA, { ...d, lastSeq: 1 }), is('offline_journal'))
  await assert.rejects(arm(holder, o.regA, { ...d, lastSeq: 0 }), is('offline_journal'))
  assert.equal((await arm(holder, o.regA, { ...d, lastSeq: 2 })).nextSeq, 3)
  await arm(holder, o.regA, { ...d, lastSeq: 5 })

  await api.releaseOffline(o.managerA, { leaseId: d.leaseId, lastPrintedSeq: 2, reason: 'the till computer was stolen' })
  const next = desktop()
  assert.equal((await arm(holder, o.regA, next)).nextSeq, 503)
  await arm(holder, o.regA, next)
})

test('the only administrator can release their own lease', async () => {
  const { o, holder } = await ready((x) => x.admin)
  const d = desktop()
  await arm(holder, o.regA, d)
  await api.releaseOffline(o.admin, { leaseId: d.leaseId, lastPrintedSeq: 0, reason: 'the till computer was reinstalled' })
  assert.equal((await detail(o, 'pos.offline_released'))!.self, true)
})

test('the database keeps a lease as it was', async () => {
  const { o, holder } = await ready()
  const d = desktop()
  await arm(holder, o.regA, d)
  const asApp = (q: ReturnType<typeof sql>) => withTenant(o.id, (tx) => tx.execute(q))
  const moved = sql`update pos_offline_leases set register_id = ${o.regB} where id = ${d.leaseId}`
  const gone = sql`delete from pos_offline_leases where id = ${d.leaseId}`
  await assert.rejects(asApp(moved), (e) => sqlState(e) === '23514')
  await assert.rejects(asApp(gone), (e) => sqlState(e) === '42501')
  // The web host's migrate gives every privilege back on each deploy; the trigger still holds.
  const rollback = new Error('rollback')
  for (const q of [gone, moved]) {
    await assert.rejects(authDb.transaction(async (tx) => {
      await tx.execute(sql`grant all on pos_offline_leases to campusos_app`)
      await tx.execute(sql`set local role campusos_app`)
      await tx.execute(sql`select set_config('app.institution_id', ${o.id}, true)`)
      await tx.execute(q)
      throw rollback
    }), (e) => sqlState(e) === '23514')
  }
  await api.endOffline(holder, { leaseId: d.leaseId, installId: d.installId, lastSeq: 0 })
  await assert.rejects(asApp(sql`update pos_offline_leases set renewed_at = now() where id = ${d.leaseId}`), (e) => sqlState(e) === '23514')
})

test('a stock count warns while a till is silent', async () => {
  const o = await pos()
  const store = ((await createWarehouse(o.admin, { code: 'CST', name: 'Cafe store' })) as { id: string }).id
  const rice = ((await createItem(o.admin, { code: 'RICE', name: 'Rice', uom: 'Kg', nature: 'stock' })) as { id: string }).id
  await enable(o, { warehouseId: store })
  await till(o, o.cashierA, o.regA)
  const d = desktop()
  await arm(o.cashierA, o.regA, d)
  const counted = async () => ((await api.countStock({ ...o.managerA, idempotencyKey: randomUUID() }, { lines: [{ financeItemId: rice, qty: '1', uom: 'Kg' }] })) as { notice: string }).notice
  assert.doesNotMatch(await counted(), /offline till/)
  await authDb.execute(sql`update pos_offline_leases set renewed_at = now() - interval '11 minutes' where id = ${d.leaseId}`)
  assert.match(await counted(), /An offline till has not reported for more than 10 minutes\. Count again after it has synced\./)
})

test('leases and flagged bills show one outlet only', async () => {
  const { o, m, d } = await offlineDesk()
  const e = entry(d, [{ itemId: m.tea }])
  await upload(d, [{ ...e, localToken: e.localToken + 1 }])
  const other = (await api.saveOutlet(o.admin, { name: 'Other', code: 'OTHR', seriesPrefix: 'QQ', fsaiNo: '12345678901234', taxTemplateId: o.templateId })) as { id: string }
  const leases = (await api.listLeases(o.admin, { outletId: o.outletId })) as Record<string, unknown>[]
  assert.equal(leases.length, 1)
  assert.deepEqual([leases[0]!.id, leases[0]!.register, leases[0]!.holder, leases[0]!.status, leases[0]!.bills, leases[0]!.lastSeq], [d.leaseId, 'R1', 'CashierA', 'active', 1, 1])
  const flagged = (await api.listFlagged(o.managerA, {})) as Record<string, unknown>[]
  assert.deepEqual(flagged.map((b) => [b.id, b.totalPaise, b.flags, b.note]), [[e.id, e.totals.totalPaise, 'chain_broken', '']])
  assert.deepEqual(await api.listLeases(o.admin, { outletId: other.id }), [])
  assert.deepEqual(await api.listFlagged(o.admin, { outletId: other.id }), [])
  await assert.rejects(api.listFlagged(o.cashierA, {}), (x) => ['not_manager', 'forbidden'].includes(String(code(x))))
  await assert.rejects(api.listFlagged(o.managerA, { from: '2024-01-01', to: '2025-06-01' }), is('bad_state'))
  assert.deepEqual(await api.listFlagged(o.managerA, { from: '2024-01-01', to: '2024-02-01' }), [])
})

test('a released lease notes what is outside the cash count and what to count again', async () => {
  const { o, m, d, session } = await offlineDesk()
  await release(d, 0)
  await api.countSession(o.cashierA, { sessionId: session, countedCashPaise: 0 })
  await upload(d, [entry(d, [{ itemId: m.tea }])])
  assert.deepEqual(((await api.listFlagged(o.managerA, {})) as Record<string, unknown>[]).map((b) => b.note), ['not in the cash count'])
})

const emergency = async (o: Pos) => ((await api.seriesReport(o.admin, { registerId: o.regA })) as { series: string; scope: string; last: number; gaps: number[]; lost: number[] }[]).find((r) => r.series === 'bill' && r.scope.startsWith('E'))!
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

// NEW-2578. A restored server has lost a release (which set 500 numbers aside) and the lease that followed it. The till
// still holds that lease's bills, numbered from 501, and the server's counter is at 0.
test('a release sets numbers aside past the last printed one, so the bills of a lease a restore lost get in', async () => {
  const { o, m, d } = await offlineDesk()
  d.seq = 501
  const bills = span(501, 510).map(() => entry(d, [{ itemId: m.tea }]))
  await assert.rejects(upload(d, [bills[0]!]), is('offline_out_of_order'))
  await release(d, 510)
  for (const b of bills) assert.equal((await upload(d, [b])).accepted[0]!.number, `PSAE-${d.pack.seriesScope.slice(1)}-${String(b.seq).padStart(6, '0')}`)
  assert.deepEqual(await detail(o, 'pos.offline_released'), { from: 1, to: 1010, counter: 0, lastPrintedSeq: 510 })
  assert.equal((await lease(d.leaseId)).releasedThrough, 1010)
  // Set aside and still not used: listed as such by the series report, not as gaps.
  const report = await emergency(o)
  assert.deepEqual([report.last, report.gaps, report.lost], [1010, [], [...span(1, 500), ...span(511, 1010)]])
  assert.equal((await armDesk(o, o.cashierA, o.regA)).seq, 1011)
})

test('a release refuses a last number below the counter, or more than 10000 above it', async () => {
  const { o, m, d } = await offlineDesk()
  await upload(d, [entry(d, [{ itemId: m.tea }]), entry(d, [{ itemId: m.tea }])])
  await assert.rejects(release(d, 1), is('bad_state'))
  await assert.rejects(release(d, 10003), is('bad_state'))
  assert.equal((await lease(d.leaseId)).status, 'active')
  const started = Date.now()
  await release(d, 10002)
  console.log(`# release of 10500 numbers took ${Date.now() - started} ms`)
  assert.deepEqual(await detail(o, 'pos.offline_released'), { from: 3, to: 10502, counter: 2, lastPrintedSeq: 10002 })
})
