import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { pages } from './pages'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
const is = (c: string) => (e: unknown) => code(e) === c
const id = async (p: Promise<unknown>) => ((await p) as { id: string }).id
const q = async <T = Record<string, unknown>>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as unknown as T[]
const today = async () => (await q<{ d: string }>(sql`select (now() at time zone 'Asia/Kolkata')::date::text as d`))[0]!.d

const cityInput = (templateId: string) => ({ name: 'City Cafe', code: 'CITY', address: '2 Test Road', fsaiNo: '12345678901234', taxTemplateId: templateId, seriesPrefix: 'PC' })

/** pos() at CAFE with a menu, then a second outlet CITY with its own floor, table, station, item and register. */
async function two() {
  const o = await pos()
  const m = await menu(o)
  const city = await id(api.saveOutlet(o.admin, cityInput(o.templateId)))
  const floor = await id(api.saveFloor(o.admin, { outletId: city, name: 'City floor' }))
  const table = await id(api.saveTable(o.admin, { floorId: floor, code: 'C1' }))
  const station = await id(api.saveStation(o.admin, { outletId: city, code: 'KIT', name: 'City kitchen' }))
  const soup = await id(api.saveItem(o.admin, { outletId: city, code: 'SOUP', name: 'Soup', category: 'Mains', pricePaise: 8000, stationId: station }))
  const combo = await id(api.saveCombo(o.admin, { outletId: city, code: 'CMEAL', name: 'City meal', pricePaise: 8000, components: [{ itemId: soup, qty: 1, sharePaise: 8000 }] }))
  const reg = (await api.getOutlet(o.admin, { outletId: city })).registers[0]!.id
  return { ...o, m, city, cfloor: floor, ctable: table, cstation: station, soup, ccombo: combo, creg: reg }
}
const appoint = (o: { admin: Parameters<typeof api.appointStaff>[0] }, who: { id: string }, capability: string, outletId: string) => api.appointStaff(o.admin, { userId: who.id, capability, outletId })

test('an admin creates a second outlet with its own register and walk-in party', async () => {
  const o = await two()
  const city = await api.getOutlet(o.admin, { outletId: o.city })
  assert.equal(city.outlet.code, 'CITY')
  assert.deepEqual(city.registers.map((r) => [r.code, r.seriesCode]), [['R1', 'A']])
  const party = await q(sql`select 1 from finance_parties where institution_id = ${o.id} and code = 'POS-CITY'`)
  assert.equal(party.length, 1)
  await assert.rejects(api.saveOutlet(o.admin, { ...cityInput(o.templateId), code: 'THRD' }), is('prefix_taken'))
  await assert.rejects(api.saveOutlet(o.admin, { ...cityInput(o.templateId), seriesPrefix: 'QQ' }), is('code_taken'))
  await assert.rejects(api.getOutlet(o.admin), is('choose_outlet'))
  assert.deepEqual((await api.listOutlets(o.admin)).map((x) => x.code), ['CAFE', 'CITY'])
  assert.deepEqual((await api.listOutlets(o.cashierA)).map((x) => x.code), ['CAFE'])
  await till(o, o.cashierA, o.regA)
  await assert.rejects(api.saveOutlet(o.admin, { ...cityInput(o.templateId), id: o.outletId, code: 'CAFE', seriesPrefix: 'PS', active: false }), is('bad_state'))
})

test('a 21st outlet is refused', async () => {
  const o = await pos()
  for (let i = 2; i <= 20; i++) await api.saveOutlet(o.admin, { ...cityInput(o.templateId), code: 'O' + i, seriesPrefix: i.toString(36).toUpperCase().padStart(2, 'Z') })
  await assert.rejects(api.saveOutlet(o.admin, { ...cityInput(o.templateId), code: 'O21', seriesPrefix: 'Y1' }), is('limit_reached'))
})

test('a person at two outlets chooses, and an open session decides', async () => {
  const o = await two()
  await appoint(o, o.cashierA, 'cashier', o.city)
  await assert.rejects(api.getMenu(o.cashierA), is('choose_outlet'))
  assert.deepEqual((await api.getMenu(o.cashierA, { outletId: o.city })).items.map((i) => i.code), ['SOUP'])
  await till(o, o.cashierA, o.creg)
  assert.deepEqual((await api.getMenu(o.cashierA)).items.map((i) => i.code), ['SOUP'])
  await assert.rejects(api.getMenu(o.cashierB, { outletId: o.city }), is('not_appointed'))
})

/** An order with a sent KOT at CITY, opened by cashierB (appointed only there after removal from CAFE). */
async function cityTrade(o: Awaited<ReturnType<typeof two>>) {
  await appoint(o, o.cashierB, 'cashier', o.city)
  await api.removeStaff(o.admin, { userId: o.cashierB.id, outletId: o.outletId })
  await till(o, o.cashierB, o.creg)
  const ord = await order(o, o.cashierB, [{ itemId: o.soup }], 'dine_in', o.ctable)
  return ord
}

test('a cashier of one outlet cannot act on another outlet\'s records', async () => {
  const o = await two()
  const ord = await cityTrade(o)
  await till(o, o.cashierA, o.regA)
  const sent = (await api.sendKots(o.cashierB, { orderId: ord.id, expectedVersion: ord.version })) as { version: number; kots: { id: string }[] }
  const at = { orderId: ord.id, expectedVersion: sent.version }
  for (const p of [() => api.addLine(o.cashierA, { ...at, itemId: o.soup }), () => api.holdOrder(o.cashierA, at), () => api.sendKots(o.cashierA, at), () => api.beginCheckout(o.cashierA, at),
    () => api.getOrder(o.cashierA, ord.id), () => api.setKotStatus(o.cashierA, { kotId: sent.kots[0]!.id, status: 'ready' }), () => api.printKot(o.cashierA, { kotId: sent.kots[0]!.id }),
    () => api.printEstimate(o.cashierA, { orderId: ord.id }), () => api.cancelOrder(o.cashierA, { ...at, reason: 'wrong table' })]) {
    await assert.rejects(p(), is('not_appointed'))
  }
  await assert.rejects(api.openSession(o.cashierA, { registerId: o.creg }), is('not_appointed'))
})

test('ids of another outlet are refused on a CAFE order, table and setup', async () => {
  const o = await two()
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: o.m.tea }], 'dine_in', o.tables.T1)
  const at = { orderId: ord.id, expectedVersion: ord.version }
  await assert.rejects(api.addLine(o.cashierA, { ...at, itemId: o.soup }), is('no_such_record'))
  await assert.rejects(api.addLine(o.cashierA, { ...at, comboId: o.ccombo }), is('no_such_record'))
  await assert.rejects(api.transferOrder(o.cashierA, { ...at, tableId: o.ctable }), is('no_such_record'))
  await assert.rejects(api.openOrder(o.cashierA, { channel: 'dine_in', tableId: o.ctable }), is('no_such_record'))
  await assert.rejects(api.saveItem(o.admin, { outletId: o.outletId, code: 'X1', name: 'X', category: 'X', pricePaise: 100, stationId: o.cstation }), is('no_such_record'))
  await assert.rejects(api.saveTable(o.admin, { outletId: o.outletId, floorId: o.cfloor, code: 'X1' }), is('no_such_record'))
  await assert.rejects(api.saveCombo(o.admin, { outletId: o.outletId, code: 'X1', name: 'X', pricePaise: 8000, components: [{ itemId: o.soup, qty: 1, sharePaise: 8000 }] }), is('no_such_record'))
  await assert.rejects(api.linkGroups(o.admin, { itemId: o.soup, groupIds: [o.m.group] }), is('no_such_record'))
})

test('each outlet\'s bill posts with its own walk-in party and lists stay per outlet', async () => {
  const o = await two()
  const cityOrder = await cityTrade(o)
  await till(o, o.cashierA, o.regA)
  const a = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: o.m.tea }]))
  const c = await sell(o, o.cashierB, cityOrder)
  assert.equal(c.postingState, 'posted')
  assert.match(c.number, /^PC/)
  for (const [bill, outlet] of [[a, o.outletId], [c, o.city]] as const) {
    const r = await q<{ ok: boolean }>(sql`select i.party_id = o.walkin_party_id as ok from pos_postings p join finance_invoices i on i.id = p.finance_invoice_id join pos_outlets o on o.id = ${outlet} where p.source_id = ${bill.billId}`)
    assert.deepEqual(r, [{ ok: true }])
  }
  const d = await today()
  const day = { from: d, to: d }
  assert.deepEqual((await api.listBills(o.managerA)).items.map((b) => b.number), [a.number])
  assert.deepEqual((await api.salesReport(o.managerA, day) as { bills: number }[]).map((r) => r.bills), [1])
  assert.equal((await api.rollup(o.managerA, {})).outlet.bills, 1)
  assert.equal((await api.rollup(o.admin, { outletId: 'all' })).outlet.bills, 2)
  assert.deepEqual((await api.salesReport(o.admin, { ...day, outletId: 'all' }) as { outlet: string }[]).map((r) => r.outlet).sort(), ['CAFE', 'CITY'])
  await assert.rejects(api.salesReport(o.managerA, { ...day, outletId: 'all' }), is('forbidden'))
  await assert.rejects(api.salesReport(o.managerA, { ...day, outletId: o.city }), is('not_appointed'))
  assert.deepEqual((await api.itemsReport(o.managerA, day) as { name: string }[]).map((r) => r.name), ['Tea'])
  assert.deepEqual((await api.tendersReport(o.managerA, day)).methods.length, 1)
  assert.equal((await api.listOrders(o.managerA)).length, 0)
  assert.equal((await api.listKots(o.managerA)).length, 0)
  assert.equal((await api.listStaff(o.admin, { outletId: o.city })).length, 1)
  assert.ok((await api.menuHistory(o.admin, { outletId: o.outletId })).every((h) => (h.snapshot as { outlet_id?: string }).outlet_id !== o.city))
  for (const outletId of [o.outletId, o.city]) {
    const series = await api.seriesReport(o.admin, { outletId })
    assert.equal(series.length, 1)
    assert.deepEqual(series.flatMap((s) => s.gaps), [])
  }
  const all = await api.seriesReport(o.admin, { outletId: 'all' })
  assert.deepEqual([all.length, all.flatMap((s) => s.gaps).length], [2, 0])
  assert.equal((await api.getLayout(o.managerA)).tables.length, 4)
  await assert.rejects(api.getBill(o.managerA, c.billId), is('not_appointed'))
  await assert.rejects(api.printReceipt(o.managerA, { billId: c.billId }), is('not_appointed'))
  await assert.rejects(api.queueReceiptEmail(o.managerA, { billId: c.billId, address: 'a@b.test' }), is('not_appointed'))
})

test('a session at one outlet cannot bill another outlet\'s order', async () => {
  const o = await two()
  const ord = await cityTrade(o)
  await till(o, o.admin, o.regA)
  const counters = () => q(sql`select series, scope, last_value from pos_series_counters where institution_id = ${o.id} order by 1, 2`)
  const before = await counters()
  await assert.rejects(api.beginCheckout(o.admin, { orderId: ord.id, expectedVersion: ord.version }), is('no_session'))
  assert.deepEqual(await counters(), before)
})

test('an approval is decided by a manager of its outlet, and removing staff is per outlet', async () => {
  const o = await two()
  await appoint(o, o.managerA, 'manager', o.city)
  await appoint(o, o.managerB, 'manager', o.city)
  await appoint(o, o.managerB, 'cashier', o.outletId)
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: o.m.tea }])
  const sent = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as { version: number }
  const asked = (await api.requestApproval(o.cashierA, { kind: 'cancel', targetId: ord.id, reason: 'guest left early' })) as { approvalId: string }
  await assert.rejects(api.decideApproval(o.managerB, { approvalId: asked.approvalId, decision: 'approve' }), is('not_manager'))
  await api.decideApproval(o.managerA, { approvalId: asked.approvalId, decision: 'approve' })
  await api.cancelOrder(o.cashierA, { orderId: ord.id, expectedVersion: sent.version, reason: 'guest left early', approvalId: asked.approvalId })
  await api.removeStaff(o.admin, { userId: o.managerA.id, outletId: o.outletId })
  assert.deepEqual((await api.listOutlets(o.managerA)).map((x) => x.code), ['CITY'])
})

test('series codes C and E are refused', async () => {
  const o = await pos()
  for (const seriesCode of ['C', 'E']) await assert.rejects(api.saveRegister(o.admin, { code: 'R3', name: 'Till 3', seriesCode }), is('bad_state'))
})

test('a menu is copied once into an empty outlet', async () => {
  const o = await two()
  const empty = await id(api.saveOutlet(o.admin, { ...cityInput(o.templateId), code: 'NEW', seriesPrefix: 'PN' }))
  await api.copyMenu(o.admin, { fromOutletId: o.outletId, toOutletId: empty })
  const counts = async (outletId: string) => (await q(sql`select
    (select count(*)::int from pos_stations where outlet_id = ${outletId}) as stations,
    (select count(*)::int from pos_menu_items where outlet_id = ${outletId}) as items,
    (select count(*)::int from pos_variants v join pos_menu_items i on i.id = v.item_id where i.outlet_id = ${outletId}) as variants,
    (select count(*)::int from pos_modifier_groups where outlet_id = ${outletId}) as groups,
    (select count(*)::int from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id where g.outlet_id = ${outletId}) as modifiers,
    (select count(*)::int from pos_item_groups ig join pos_menu_items i on i.id = ig.item_id where i.outlet_id = ${outletId}) as links,
    (select count(*)::int from pos_combos where outlet_id = ${outletId}) as combos,
    (select count(*)::int from pos_combo_components cc join pos_combos c on c.id = cc.combo_id where c.outlet_id = ${outletId}) as components`))[0]
  assert.deepEqual(await counts(empty), await counts(o.outletId))
  const revs = await q(sql`select distinct rev from pos_menu_items where outlet_id = ${empty}`)
  assert.deepEqual(revs, [{ rev: 1 }])
  const hist = await q<{ n: number }>(sql`select count(*)::int as n from pos_menu_history where outlet_id = ${empty}`)
  assert.equal(hist[0]!.n, 3 + 2 + 1 + 2 + 1)
  await assert.rejects(api.copyMenu(o.admin, { fromOutletId: o.outletId, toOutletId: empty }), is('bad_state'))
})

test('points expiry uses one tenant value across outlets (NEW-1445)', async () => {
  const o = await pos({ loyaltyEnabled: true, pointsExpiryDays: 30 })
  await api.saveOutlet(o.admin, { ...cityInput(o.templateId), loyaltyEnabled: true, pointsExpiryDays: 90 })
  const guest = async (phone: string, days: number) => {
    const g = (await q<{ id: string }>(sql`insert into pos_guests (institution_id, phone_norm) values (${o.id}, ${phone}) returning id`))[0]!.id
    await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, created_at) values (${o.id}, ${g}, 'earn', 100, now() - make_interval(days => ${days}))`)
    return g
  }
  await guest('9876500040', 40)
  const old = await guest('9876500100', 100)
  assert.equal(await withTenant(o.id, (tx) => api.expirePoints(tx, o.id)), 1)
  assert.equal(await withTenant(o.id, (tx) => api.expirePoints(tx, o.id)), 0)
  assert.deepEqual(await q(sql`select guest_id, points from pos_loyalty_ledger where institution_id = ${o.id} and kind = 'expire'`), [{ guest_id: old, points: -100 }])
})

test('every page of the second outlet loads its own records and its links stay there', async () => {
  const o = await two()
  const open = async (path: string, query = '') => {
    const page = pages.find((p) => p.path === path)!
    const data = await page.load(o.admin, new Request(`https://cafe.test/m/pos${path}?outletId=${o.city}${query}`))
    return { data, sections: page.sections(data) }
  }
  for (const page of pages) await open(page.path)
  // A range reaches back 365 days at most, so the start is counted from today.
  await open('/reports', `&from=${new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)}`)
  const menuPage = await open('/menu', `&itemId=${o.soup}`)
  assert.deepEqual((menuPage.data.items as { code: string }[]).map((i) => i.code), ['SOUP'])
  const links = menuPage.sections.flatMap((s) => (s.kind === 'table' ? s.columns.flatMap((c) => ((c as { href?: string }).href ? [(c as { href: string }).href] : [])) : []))
  assert.ok(links.length > 0 && links.every((h) => h.endsWith(`&outletId=${o.city}`)), links.join(' '))
  assert.deepEqual(((await open('/setup')).data.registers as { id: string }[]).map((r) => r.id), [o.creg])
})
