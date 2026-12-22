import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { cancelStockEntry, createAccount, createItem, createStockEntry, createWarehouse, updateSettings } from '@campusos/module-finance/api'
import * as api from './api'
import { __testHooks } from './api/posting'
import { menu, order, pos, sell, till, type Actor } from './test-support.test'

const is = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const q = async <T>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]
const idOf = async (p: Promise<unknown>) => ((await p) as { id: string }).id
const day = async (offset: number) => (await q<{ d: string }>(sql`select ((now() at time zone 'Asia/Kolkata')::date + ${offset}::int)::text as d`))[0]!.d

/** An outlet with a store, expense accounts, stock received yesterday and a Paneer Tikka recipe. */
async function ready() {
  const o = await pos()
  const m = await menu(o)
  const store = await idOf(createWarehouse(o.admin, { code: 'KST', name: 'Kitchen store' }))
  const cogs = await idOf(createAccount(o.admin, { code: '5901', name: 'Food cost', type: 'expense' }))
  const waste = await idOf(createAccount(o.admin, { code: '5902', name: 'Wastage', type: 'expense' }))
  const outlet = { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId }
  await api.saveOutlet(o.admin, { ...outlet, warehouseId: store, cogsAccountId: cogs, wastageAccountId: waste })
  const stock = async (code: string, uom: string, reorderLevel?: string) => idOf(createItem(o.admin, { code, name: code, uom, nature: 'stock', reorderLevel }))
  const [rice, paneer, oil, cup, cheese] = [await stock('RICE', 'Kg', '5'), await stock('PANEER', 'Kg'), await stock('OIL', 'Ltr'), await stock('CUP', 'Nos'), await stock('CHEESE', 'Kg')]
  const receive = async (lines: [string, string, string][], date?: string) => createStockEntry(o.admin, { kind: 'receipt', postingDate: date ?? (await day(-1)), submit: true, lines: lines.map(([itemId, qty, rate]) => ({ itemId, qty, rate, toWarehouseId: store })) })
  await receive([[rice!, '20', '50'], [paneer!, '5', '300'], [oil!, '10', '150'], [cheese!, '2', '400']])
  const tikka = await idOf(api.saveItem(o.admin, { code: 'PANEER-TIKKA', name: 'Paneer Tikka', category: 'Mains', pricePaise: 25000, stationId: o.kit }))
  const recipe = (targetKind: 'item' | 'variant' | 'modifier', targetId: string, lines: { financeItemId: string; qty: string; uom?: string }[], who: Actor = o.managerA) =>
    api.saveRecipe(who, { targetKind, targetId, lines })
  await recipe('item', tikka, [{ financeItemId: paneer!, qty: '150', uom: 'g' }, { financeItemId: oil!, qty: '20', uom: 'ml' }])
  return { o, m, store, cogs, waste, rice: rice!, paneer: paneer!, oil: oil!, cup: cup!, cheese: cheese!, tikka, recipe, receive, outlet: { ...outlet, warehouseId: store, cogsAccountId: cogs, wastageAccountId: waste } }
}
type Ready = Awaited<ReturnType<typeof ready>>
const bin = async (r: Ready, item: string) => Number((await q<{ q: string }>(sql`select qty_milli as q from finance_stock_bins where item_id = ${item} and warehouse_id = ${r.store}`))[0]?.q ?? 0)
const debit = async (r: Ready, account: string) => Number((await q<{ d: string }>(sql`select coalesce(sum(debit_paise - credit_paise), 0) as d from finance_journal_lines where account_id = ${account} and institution_id = ${r.o.id}`))[0]!.d)
const postings = async (r: Ready) => q<{ id: string; kind: string; status: string; code: string | null; entry: string | null }>(sql`select id, source_kind as kind, status, exception_code as code, finance_stock_entry_id as entry
  from pos_postings where institution_id = ${r.o.id} order by created_at, id`)
const posting = async (r: Ready, kind: string) => (await postings(r)).find((p) => p.kind === kind)!
const consumed = async (r: Ready, billId: string) => Object.fromEntries((await q<{ code: string; q: string }>(sql`select i.code, sum(c.qty_milli) as q from pos_bill_consumption c join finance_items i on i.id = c.finance_item_id where c.bill_id = ${billId} group by i.code`)).map((x) => [x.code, Number(x.q)]))
/** The money side of the newest posting of a kind, less its stock account: [account, debit minus credit]. */
async function lineSums(r: Ready, kind: string) {
  const entry = (await postings(r)).filter((p) => p.kind === kind).at(-1)!.entry
  return (await q<{ a: string; v: string }>(sql`select l.account_id as a, sum(l.debit_paise - l.credit_paise) as v from finance_journal_lines l join finance_journal_entries e on e.id = l.entry_id
    join finance_accounts x on x.id = l.account_id where e.source_ref = ${'stock_entry:' + entry} and x.type = 'expense' group by 1 order by 1`)).map((x) => [x.a, Number(x.v)] as const)
}
async function sellTikka(r: Ready, qty: number) {
  return sell(r.o, r.o.cashierA, await order(r.o, r.o.cashierA, [{ itemId: r.tikka, qty }]))
}
async function creditOf(r: Ready, billId: string, qtyMilli: number, restock: boolean) {
  const lines = (await q<{ id: string }>(sql`select id from pos_bill_lines where bill_id = ${billId} order by seq limit 1`)).map((l) => ({ billLineId: l.id, qtyMilli }))
  const a = (await api.requestApproval(r.o.cashierA, { kind: 'credit', targetId: billId, reason: 'guest complaint', lines })) as { approvalId: string }
  await api.decideApproval(r.o.managerA, { approvalId: a.approvalId, decision: 'approve' })
  return api.createCredit(r.o.cashierA, { billId, lines, reason: 'guest complaint about the dish', approvalId: a.approvalId, refundMethod: 'cash', restock }) as Promise<{ creditId: string }>
}

test('a recipe converts units into the item own unit', async () => {
  const r = await ready()
  const got = (await api.getRecipe(r.o.managerA, { targetKind: 'item', targetId: r.tikka })) as { financeItemId: string; qtyMilli: number }[]
  assert.deepEqual(Object.fromEntries(got.map((l) => [l.financeItemId, l.qtyMilli])), { [r.paneer]: 150, [r.oil]: 20 })
  await assert.rejects(r.recipe('item', r.tikka, [{ financeItemId: r.paneer, qty: '1' }], r.o.cashierA), is('not_manager'))
  await r.recipe('item', r.tikka, [])
  assert.deepEqual(await api.getRecipe(r.o.managerA, { targetKind: 'item', targetId: r.tikka }), [])
})

test('a unit that cannot be converted is refused, and a recipe needs a store', async () => {
  const r = await ready()
  await assert.rejects(r.recipe('item', r.tikka, [{ financeItemId: r.rice, qty: '1', uom: 'Nos' }]), is('unit_mismatch'))
  await assert.rejects(r.recipe('item', r.tikka, [{ financeItemId: r.cup, qty: '1', uom: 'g' }]), is('unit_mismatch'))
  await q(sql`update pos_outlets set warehouse_id = null where id = ${r.o.outletId}`)
  await assert.rejects(r.recipe('item', r.tikka, [{ financeItemId: r.rice, qty: '1' }]), is('no_warehouse'))
})

test('an item kept by batch or serial number cannot be used', async () => {
  const r = await ready()
  const batched = await idOf(createItem(r.o.admin, { code: 'MILK', name: 'Milk', uom: 'Ltr', nature: 'stock', hasBatch: true }))
  await assert.rejects(r.recipe('item', r.tikka, [{ financeItemId: batched, qty: '1' }]), is('tracked_item'))
  await assert.rejects(api.recordWastage(r.o.managerA, { financeItemId: batched, qty: '1', reason: 'spilt' }), is('tracked_item'))
})

test('a first count of an item never received posts with the rest', async () => {
  const r = await ready()
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.cup, qty: '40' }, { financeItemId: r.rice, qty: '12' }] })
  assert.equal((await posting(r, 'count')).status, 'posted')
  assert.deepEqual([await bin(r, r.cup), await bin(r, r.rice)], [40000, 12000])
})

test('an item is sold from stock or by recipe, never both', async () => {
  const r = await ready()
  const item = { code: 'CUP', name: 'Cup', category: 'Drinks', pricePaise: 1000, stationId: r.o.kit }
  const cup = await idOf(api.saveItem(r.o.admin, { ...item, financeItemId: r.cup }))
  await assert.rejects(r.recipe('item', cup, [{ financeItemId: r.rice, qty: '1' }]), is('recipe_conflict'))
  await assert.rejects(api.saveItem(r.o.admin, { id: r.tikka, code: 'PANEER-TIKKA', name: 'Paneer Tikka', category: 'Mains', pricePaise: 25000, stationId: r.o.kit, financeItemId: r.cup }), is('recipe_conflict'))
  // A variant sold from stock under an item with a recipe would take stock twice.
  await assert.rejects(api.saveVariant(r.o.admin, { itemId: r.tikka, name: 'Boxed', pricePaise: 1000, financeItemId: r.cup }), is('recipe_conflict'))
  const stocked = await idOf(api.saveVariant(r.o.admin, { itemId: r.m.burger, name: 'Boxed', pricePaise: 1000, financeItemId: r.cup }))
  await assert.rejects(r.recipe('item', r.m.burger, [{ financeItemId: r.rice, qty: '1' }]), is('recipe_conflict'))
  await assert.rejects(r.recipe('variant', stocked, [{ financeItemId: r.rice, qty: '1' }]), is('recipe_conflict'))
  await assert.rejects(r.recipe('variant', r.m.small, []).then(() => r.recipe('item', cup, [{ financeItemId: r.rice, qty: '1' }])), is('recipe_conflict'))
})

test('a bill freezes its consumption and posts it after the bill', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  const b = await sellTikka(r, 2)
  assert.deepEqual(await consumed(r, b.billId), { PANEER: 300, OIL: 40 })
  assert.deepEqual((await postings(r)).map((p) => [p.kind, p.status]).sort(), [['bill', 'posted'], ['consumption', 'posted']])
  assert.ok((await posting(r, 'consumption')).entry)
  assert.equal(await bin(r, r.paneer), 4700)
  assert.equal(await debit(r, r.cogs), 9600)
  // The frozen rows do not move with the recipe.
  await r.recipe('item', r.tikka, [{ financeItemId: r.paneer, qty: '1' }])
  assert.deepEqual(await consumed(r, b.billId), { PANEER: 300, OIL: 40 })
  await assert.rejects(q(sql`delete from pos_bill_consumption where bill_id = ${b.billId}`))
})

test('a variant recipe replaces the item recipe, modifiers add, and a combo uses its components', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  await r.recipe('item', r.m.burger, [{ financeItemId: r.paneer, qty: '150', uom: 'g' }])
  await r.recipe('variant', r.m.small, [{ financeItemId: r.paneer, qty: '80', uom: 'g' }])
  await r.recipe('modifier', r.m.cheese, [{ financeItemId: r.cheese, qty: '30', uom: 'g' }, { financeItemId: r.paneer, qty: '10', uom: 'g' }])
  const small = await sell(r.o, r.o.cashierA, await order(r.o, r.o.cashierA, [{ itemId: r.m.burger, variantId: r.m.small, modifierIds: [r.m.cheese] }]))
  assert.deepEqual(await consumed(r, small.billId), { PANEER: 90, CHEESE: 30 })
  // The combo sells the large burger, which has no recipe of its own.
  const meal = await sell(r.o, r.o.cashierA, await order(r.o, r.o.cashierA, [{ comboId: r.m.combo, qty: 2 }]))
  assert.deepEqual(await consumed(r, meal.billId), { PANEER: 300 })
})

test('a shortage never blocks the bill, a credit or the close, and posts after a receipt', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { allowNegativeStock: false })
  const session = await till(r.o, r.o.cashierA, r.o.regA)
  // The trading day is yesterday, so the receipt below is dated after the bill.
  await q(sql`update pos_sessions set business_date = ${await day(-1)} where id = ${session.id}`)
  await r.recipe('item', r.tikka, [{ financeItemId: r.paneer, qty: '3' }])
  const b = await sellTikka(r, 2)
  assert.equal((await posting(r, 'bill')).status, 'posted')
  assert.equal((await posting(r, 'consumption')).status, 'exception')
  assert.equal(await bin(r, r.paneer), 5000)
  await creditOf(r, b.billId, 1000, true)
  assert.equal((await posting(r, 'credit')).status, 'posted')
  assert.deepEqual([(await posting(r, 'restock')).status, (await posting(r, 'restock')).code], ['exception', 'consumption_not_posted'])
  const counted = (await api.countSession(r.o.cashierA, { sessionId: session.id, countedCashPaise: 0 })) as { expectedCashPaise: number }
  assert.ok(counted.expectedCashPaise > 0)
  await r.receive([[r.paneer, '5', '300']], await day(0))
  await api.retryPosting(r.o.managerA, { postingId: (await posting(r, 'consumption')).id })
  await api.retryPosting(r.o.managerA, { postingId: (await posting(r, 'restock')).id })
  const after = await postings(r)
  assert.deepEqual(after.filter((p) => p.status !== 'posted'), [])
  const [entry] = await q<{ d: string }>(sql`select posting_date::text as d from finance_stock_entries where id = ${(await posting(r, 'consumption')).entry}`)
  assert.equal(entry!.d, await day(0))
  assert.equal(await bin(r, r.paneer), 10000 - 6000 + 3000)
})

test('a credit returns stock at the rate it left at, only when asked', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  const b = await sellTikka(r, 2)
  await creditOf(r, b.billId, 1000, false)
  assert.equal((await postings(r)).filter((p) => p.kind === 'restock').length, 0)
  assert.equal(await bin(r, r.paneer), 4700)
  await creditOf(r, b.billId, 1000, true)
  assert.equal((await posting(r, 'restock')).status, 'posted')
  assert.deepEqual([await bin(r, r.paneer), await bin(r, r.oil)], [4850, 9980])
  // What came back is credited to the account it was charged to.
  assert.equal(await debit(r, r.cogs), 4800)
  const [value] = await q<{ v: string }>(sql`select sum(value_change_paise) as v from finance_stock_ledger where voucher_id = ${(await posting(r, 'restock')).entry}`)
  assert.equal(Number(value!.v), 4800)
})

test('a credit must say whether the food goes back', async () => {
  const r = await ready()
  await assert.rejects(api.createCredit(r.o.managerA, { billId: r.tikka, lines: [{ billLineId: r.tikka, qtyMilli: 1 }], reason: 'guest complaint about the dish', approvalId: r.tikka, refundMethod: 'cash' }), (e) => (e as Error).name === 'ZodError')
})

test('wastage leaves the store and goes to its expense account', async () => {
  const r = await ready()
  await assert.rejects(api.recordWastage(r.o.cashierA, { financeItemId: r.rice, qty: '1', reason: 'spilt' }), is('not_manager'))
  await api.recordWastage(r.o.managerA, { financeItemId: r.rice, qty: '500', uom: 'g', reason: 'spilt' })
  assert.equal((await posting(r, 'wastage')).status, 'posted')
  assert.equal(await bin(r, r.rice), 19500)
  assert.equal(await debit(r, r.waste), 2500)
  const rows = await api.wastageReport(r.o.managerA, { from: await day(0), to: await day(0) }) as { code: string; qtyMilli: number; reason: string; valuePaise: number }[]
  assert.deepEqual(rows.map((x) => [x.code, x.qtyMilli, x.reason, x.valuePaise]), [['RICE', 500, 'spilt', 2500]])
})

test('a stock take sets the store to what was counted', async () => {
  const r = await ready()
  await assert.rejects(api.countStock(r.o.managerA, { lines: [{ financeItemId: r.rice, qty: '1' }, { financeItemId: r.rice, qty: '2' }] }), (e) => (e as Error).name === 'ZodError')
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.rice, qty: '12' }] })
  assert.equal((await posting(r, 'count')).status, 'posted')
  assert.equal(await bin(r, r.rice), 12000)
})

test('the food cost report sets consumption against net sales', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  const b = await sellTikka(r, 2)
  const range = { from: await day(0), to: await day(0) }
  type Report = { items: { name: string; netSalesPaise: number; consumptionPaise: number; foodCostPct: number | null }[]; total: { netSalesPaise: number; consumptionPaise: number; foodCostPct: number | null } }
  const full = (await api.foodCostReport(r.o.managerA, range)) as Report
  assert.deepEqual(full.items.map((i) => [i.name, i.netSalesPaise, i.consumptionPaise, i.foodCostPct]), [['Paneer Tikka', 50000, 9600, 19.2]])
  await creditOf(r, b.billId, 1000, true)
  const net = (await api.foodCostReport(r.o.managerA, range)) as Report
  assert.deepEqual([net.total.netSalesPaise, net.total.consumptionPaise, net.total.foodCostPct], [25000, 4800, 19.2])
  const stock = (await api.stockReport(r.o.managerA, {})) as { code: string; qtyMilli: number; valuePaise: number; low: boolean }[]
  assert.deepEqual(stock.find((s) => s.code === 'PANEER'), { ...stock.find((s) => s.code === 'PANEER')!, qtyMilli: 4850, valuePaise: 145500, low: false })
})

test('low stock is listed for the kitchen', async () => {
  const r = await ready()
  await api.appointStaff(r.o.admin, { userId: r.o.outsider.id, capability: 'kitchen' })
  assert.deepEqual(await api.lowStock(r.o.outsider, {}), [])
  await api.recordWastage(r.o.managerA, { financeItemId: r.rice, qty: '16', reason: 'spoiled sack' })
  const low = (await api.lowStock(r.o.outsider, {})) as { code: string; qtyMilli: number }[]
  assert.deepEqual(low.map((x) => [x.code, x.qtyMilli]), [['RICE', 4000]])
})

test('copying a menu copies the recipes', async () => {
  const r = await ready()
  await r.recipe('modifier', r.m.cheese, [{ financeItemId: r.cheese, qty: '30', uom: 'g' }])
  await r.recipe('variant', r.m.small, [{ financeItemId: r.paneer, qty: '80', uom: 'g' }])
  const city = await idOf(api.saveOutlet(r.o.admin, { name: 'City', code: 'CITY', seriesPrefix: 'CT', taxTemplateId: r.o.templateId }))
  await api.copyMenu(r.o.admin, { fromOutletId: r.o.outletId, toOutletId: city })
  const copied = await q<{ kind: string; n: number }>(sql`select target_kind as kind, count(*)::int as n from pos_recipe_lines where outlet_id = ${city} group by 1 order by 1`)
  assert.deepEqual(copied, [{ kind: 'item', n: 2 }, { kind: 'modifier', n: 1 }, { kind: 'variant', n: 1 }])
})

test('a queue of short stock never starves a bill (NEW-1447)', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { allowNegativeStock: false })
  await till(r.o, r.o.cashierA, r.o.regA)
  // More failing stock postings than one run takes, all older than the bill.
  for (let i = 0; i < 25; i++) await api.recordWastage(r.o.managerA, { financeItemId: r.cup, qty: '1', reason: 'broken cup' })
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  let b: Awaited<ReturnType<typeof sellTikka>>
  try { b = await sellTikka(r, 1) } finally { __testHooks.afterInvoice = () => {} }
  await q(sql`update pos_postings set next_try_at = now() - interval '1 minute' where institution_id = ${r.o.id} and status <> 'posted'`)
  await withTenant(r.o.id, (tx) => api.postPending(tx, r.o.id))
  assert.equal((await q<{ status: string }>(sql`select status from pos_postings where id = ${b.postingId}`))[0]!.status, 'posted')
})

test('a posting that has failed for days waits an hour and does not stop the queue (NEW-1452)', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { allowNegativeStock: false })
  await api.recordWastage(r.o.managerA, { financeItemId: r.cup, qty: '1', reason: 'broken cup' })
  await q(sql`update pos_postings set attempts = 31, next_try_at = now() - interval '1 minute' where institution_id = ${r.o.id}`)
  await withTenant(r.o.id, (tx) => api.postPending(tx, r.o.id))
  const [p] = await q<{ attempts: number; mins: number }>(sql`select attempts, round(extract(epoch from next_try_at - updated_at) / 60)::int as mins from pos_postings where institution_id = ${r.o.id}`)
  assert.deepEqual([Number(p!.attempts), Number(p!.mins)], [32, 60])
})

async function postAll(r: Ready) {
  for (let i = 0; i < 2; i++) {
    await q(sql`update pos_postings set next_try_at = now() - interval '1 minute' where institution_id = ${r.o.id} and status <> 'posted'`)
    await withTenant(r.o.id, (tx) => api.postPending(tx, r.o.id))
  }
  assert.deepEqual((await postings(r)).filter((p) => p.status !== 'posted'), [])
}

test('a count taken while a sale waits for stock ends at what was counted (NEW-1453)', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { allowNegativeStock: false })
  await till(r.o, r.o.cashierA, r.o.regA)
  await r.recipe('item', r.tikka, [{ financeItemId: r.paneer, qty: '3' }])
  await sellTikka(r, 2)
  assert.equal((await posting(r, 'consumption')).status, 'exception')
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.paneer, qty: '8' }] })
  await postAll(r)
  assert.equal(await bin(r, r.paneer), 8000)
})

test('a count that posts late keeps later movements and is not applied twice (NEW-1453)', async () => {
  const r = await ready()
  // Without its adjustment account a count cannot post, so it waits.
  const adjust = (at: string | null) => q(sql`update finance_accounts set archived_at = ${at}::timestamptz where institution_id = ${r.o.id} and code = '5420'`)
  await adjust(new Date().toISOString())
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.rice, qty: '12' }] })
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.rice, qty: '11' }] })
  assert.equal(await bin(r, r.rice), 20000)
  await adjust(null)
  await api.recordWastage(r.o.managerA, { financeItemId: r.rice, qty: '2', reason: 'spilt' })
  await postAll(r)
  assert.equal(await bin(r, r.rice), 9000)
})

test('a count includes a bill and a credit that have not reached the books (NEW-1453)', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  await r.receive([[r.cup, '100', '5']])
  const cup = await idOf(api.saveItem(r.o.admin, { code: 'CUP', name: 'Cup', category: 'Drinks', pricePaise: 1000, stationId: r.o.kit, financeItemId: r.cup }))
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  try { await sell(r.o, r.o.cashierA, await order(r.o, r.o.cashierA, [{ itemId: cup, qty: 2 }])) } finally { __testHooks.afterInvoice = () => {} }
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.cup, qty: '98' }] })
  await postAll(r)
  assert.equal(await bin(r, r.cup), 98000)
})

test('a restock credits the account the sale debited (NEW-1454)', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  // With no food cost account, an issue debits each item's own expense account.
  await api.saveOutlet(r.o.admin, { ...r.outlet, cogsAccountId: undefined })
  const b = await sellTikka(r, 2)
  const sold = await lineSums(r, 'consumption')
  assert.equal(sold.length, 1)
  await api.saveOutlet(r.o.admin, r.outlet)
  await creditOf(r, b.billId, 2000, true)
  assert.deepEqual(await lineSums(r, 'restock'), sold.map(([account, paise]) => [account, -paise!]))

  // The account set at the sale is kept when the outlet's changes before the credit.
  const second = await sellTikka(r, 1)
  await api.saveOutlet(r.o.admin, { ...r.outlet, cogsAccountId: r.waste })
  await creditOf(r, second.billId, 1000, true)
  assert.equal(await debit(r, r.cogs), 0)
  assert.equal(await debit(r, r.waste), 0)
})

test('an item sold straight from stock cannot be credited without taking it back (NEW-1455)', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  await r.receive([[r.cup, '100', '5']])
  const cup = await idOf(api.saveItem(r.o.admin, { code: 'CUP', name: 'Cup', category: 'Drinks', pricePaise: 1000, stationId: r.o.kit, financeItemId: r.cup }))
  const b = await sell(r.o, r.o.cashierA, await order(r.o, r.o.cashierA, [{ itemId: cup, qty: 2 }]))
  await assert.rejects(creditOf(r, b.billId, 1000, false), is('restock_required'))
  assert.equal(await bin(r, r.cup), 98000)
  await creditOf(r, b.billId, 1000, true)
  assert.equal(await bin(r, r.cup), 99000)
})

test('wastage and a count repeated with one Idempotency-Key happen once (NEW-1456)', async () => {
  const r = await ready()
  const keyed = (idempotencyKey: string) => ({ ...r.o.managerA, idempotencyKey })
  const waste = () => api.recordWastage(keyed('waste-key-1'), { financeItemId: r.rice, qty: '1', reason: 'spilt' })
  const first = await waste()
  assert.equal((await waste()).id, first.id)
  assert.equal(await bin(r, r.rice), 19000)
  const count = () => api.countStock(keyed('count-key-1'), { lines: [{ financeItemId: r.rice, qty: '12' }] })
  const counted = await count()
  await api.recordWastage(r.o.managerA, { financeItemId: r.rice, qty: '1', reason: 'spilt' })
  assert.equal((await count()).id, counted.id)
  assert.equal(await bin(r, r.rice), 11000)
  await assert.rejects(api.recordWastage(keyed('waste-key-1'), { financeItemId: r.rice, qty: '2', reason: 'spilt' }))
})

const notice = async (p: Promise<unknown>) => ((await p) as { notice: string }).notice
/** Poll until another backend waits for a lock, so a race is run in a known order. */
async function blocked(n = 1) {
  for (let i = 0; i < 200; i++) {
    if ((await q(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`)).length >= n) return
    await new Promise((done) => setTimeout(done, 20))
  }
  throw new Error('nothing waits for a lock')
}

test('a cancelled stock entry has nothing to return (NEW-1462, NEW-1468)', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  await r.recipe('item', r.tikka, [{ financeItemId: r.paneer, qty: '3' }])
  const b = await sellTikka(r, 1)
  await cancelStockEntry(r.o.admin, { stockEntryId: (await posting(r, 'consumption')).entry, reason: 'entered by mistake' })
  await creditOf(r, b.billId, 1000, true)
  await q(sql`update pos_postings set status = 'pending', posted_at = null where institution_id = ${r.o.id} and source_kind = 'restock'`)
  // The restock waits: it will move nothing, so the count does not allow for it.
  for (let i = 0; i < 3; i++) {
    await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.paneer, qty: '4' }] })
    assert.equal(await bin(r, r.paneer), 4000)
  }
  await postAll(r)
  assert.equal(await bin(r, r.paneer), 4000)
})

test('the answer of a count says how many postings still wait, and again on a repeat (NEW-1468)', async () => {
  const r = await ready()
  const session = await till(r.o, r.o.cashierA, r.o.regA)
  await q(sql`update pos_sessions set business_date = ${await day(-1)} where id = ${session.id}`)
  await r.receive([[r.cup, '100', '5']])
  const cup = await idOf(api.saveItem(r.o.admin, { code: 'CUP', name: 'Cup', category: 'Drinks', pricePaise: 1000, stationId: r.o.kit, financeItemId: r.cup }))
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  try { await sell(r.o, r.o.cashierA, await order(r.o, r.o.cashierA, [{ itemId: cup, qty: 2 }])) } finally { __testHooks.afterInvoice = () => {} }
  const waits = 'Count recorded. 1 posting for these items still waits; see Posting exceptions.'
  const keyed = { ...r.o.managerA, idempotencyKey: 'count-key-2' }
  const lines = [{ financeItemId: r.cup, qty: '90' }]
  assert.equal(await notice(api.countStock(keyed, { lines })), waits)
  assert.equal(await notice(api.countStock(keyed, { lines })), waits)
  assert.equal(await notice(api.countStock(r.o.managerA, { lines })), waits)
  assert.equal(await notice(api.countStock(r.o.managerA, { lines: [{ financeItemId: r.rice, qty: '12' }] })), 'Count recorded.')
  await api.retryOnDate(r.o.admin, { postingId: (await posting(r, 'bill')).id, date: await day(0), reason: 'the store was counted today' })
  assert.equal(await bin(r, r.cup), 90000)
})

test('a count of an item with no store row is not changed by a posting that lands meanwhile (NEW-1474)', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { allowNegativeStock: false })
  await api.recordWastage(r.o.managerA, { financeItemId: r.cup, qty: '1', reason: 'broken' })
  let counting: Promise<unknown> | undefined
  // Holding the items table stops the count part way; the waiting posting then "lands".
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`lock table finance_items in access exclusive mode`)
    counting = api.countStock(r.o.managerA, { lines: [{ financeItemId: r.cup, qty: '10' }] })
    await blocked()
    // The ledger trigger is not under test here.
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(sql`insert into finance_stock_bins (institution_id, item_id, warehouse_id, qty_milli) values (${r.o.id}, ${r.cup}, ${r.store}, -1000)`)
    await tx.execute(sql`update pos_postings set status = 'posted', posted_at = now() where institution_id = ${r.o.id} and source_kind = 'wastage'`)
  })
  await counting
  const [line] = await q<{ d: string }>(sql`select diff_milli as d from pos_stock_count_lines where institution_id = ${r.o.id}`)
  assert.equal(Number(line!.d), 11000)
})

test('a count that loses a deadlock is run once more (NEW-1469)', async () => {
  const r = await ready()
  const [low, high] = [r.rice, r.paneer].sort()
  const lock = (item: string) => sql`select 1 from finance_stock_bins where item_id = ${item} and warehouse_id = ${r.store} for update`
  let counting: Promise<unknown> | undefined
  await authDb.transaction(async (tx) => {
    await tx.execute(lock(high!))
    counting = api.countStock(r.o.managerA, { lines: [{ financeItemId: r.rice, qty: '12' }, { financeItemId: r.paneer, qty: '4' }] })
    counting.catch(() => {})
    await blocked()
    await tx.execute(lock(low!))
  })
  await counting
  assert.deepEqual([await bin(r, r.rice), await bin(r, r.paneer)], [12000, 4000])
})

test('with no food cost account a restock follows the sale after the item changes account (NEW-1454)', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  await api.saveOutlet(r.o.admin, { ...r.outlet, cogsAccountId: undefined })
  await r.recipe('item', r.tikka, [{ financeItemId: r.paneer, qty: '3' }])
  await q(sql`update finance_items set expense_account_id = ${r.cogs} where id = ${r.paneer}`)
  const b = await sellTikka(r, 1)
  await q(sql`update finance_items set expense_account_id = ${r.waste} where id = ${r.paneer}`)
  await creditOf(r, b.billId, 1000, true)
  assert.deepEqual([await debit(r, r.cogs), await debit(r, r.waste)], [0, 0])
})

test('two counts at once of an item with no store row do not add up (NEW-1801)', async () => {
  const r = await ready()
  const counts: Promise<unknown>[] = []
  // Without its adjustment account a count waits, so the two post one after the other.
  const adjust = (at: string | null) => q(sql`update finance_accounts set archived_at = ${at}::timestamptz where institution_id = ${r.o.id} and code = '5420'`)
  await adjust(new Date().toISOString())
  // Holding the items table stops both counts part way, so neither has committed when the other reads.
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`lock table finance_items in access exclusive mode`)
    for (let i = 0; i < 2; i++) counts.push(api.countStock(r.o.managerA, { lines: [{ financeItemId: r.cup, qty: '10' }] }))
    await blocked(2)
  })
  await Promise.all(counts)
  await adjust(null)
  await postAll(r)
  assert.equal(await bin(r, r.cup), 10000)
})

test('a count that posts while a sale of an item with no store row commits ends at what was counted (NEW-1801)', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { allowNegativeStock: true })
  await till(r.o, r.o.cashierA, r.o.regA)
  await r.recipe('item', r.tikka, [{ financeItemId: r.cup, qty: '2' }])
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  let b: Awaited<ReturnType<typeof sellTikka>>
  try { b = await sellTikka(r, 1) } finally { __testHooks.afterInvoice = () => {} }
  await withTenant(r.o.id, async (tx) => api.postBill(tx, r.o.id, (await posting(r, 'bill')).id))
  // Without its adjustment account the count waits.
  const adjust = (at: string | null) => q(sql`update finance_accounts set archived_at = ${at}::timestamptz where institution_id = ${r.o.id} and code = '5420'`)
  await adjust(new Date().toISOString())
  await api.countStock(r.o.managerA, { lines: [{ financeItemId: r.cup, qty: '10' }] })
  await adjust(null)
  const consumption = (await posting(r, 'consumption')).id
  const count = (await posting(r, 'count')).id
  let late: Promise<unknown> | undefined
  // The sale's stock moves but is not committed while the count is posted.
  await withTenant(r.o.id, async (tx) => {
    await api.postBill(tx, r.o.id, consumption)
    late = withTenant(r.o.id, (t) => api.postBill(t, r.o.id, count))
    await blocked()
  })
  await late
  await postAll(r)
  assert.equal(await bin(r, r.cup), 10000)
})

test('a restock whose sale was cancelled afterwards is left out of the food cost report (NEW-1804)', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  const b = await sellTikka(r, 2)
  await creditOf(r, b.billId, 1000, true)
  await cancelStockEntry(r.o.admin, { stockEntryId: (await posting(r, 'consumption')).entry, reason: 'entered by mistake' })
  const report = (await api.foodCostReport(r.o.managerA, { from: await day(0), to: await day(0) })) as { total: { consumptionPaise: number; foodCostPct: number | null } }
  assert.deepEqual([report.total.consumptionPaise, report.total.foodCostPct], [0, 0])
})
