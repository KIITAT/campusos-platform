import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import { createTaxTemplate, updateSettings } from '@campusos/module-finance/api'
import * as api from './api'
import { snapshotHash } from './api/snapshot'
import { menu, order, pos, sell, till, type Actor, type Pos } from './test-support.test'

const is = (c: string) => (e: unknown) => (e as { code?: string }).code === c

async function ready(over: Record<string, unknown> = {}) {
  const o = await pos(over)
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  return { o, m }
}
const outletInput = (o: Pos, over: Record<string, unknown>) => ({ id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, ...over })
async function lineIds(who: Actor, orderId: string) {
  const got = await api.getOrder(who, orderId)
  return { ids: got.lines.map((l) => l.id as string), version: got.version as number }
}
const v = (r: unknown) => (r as { version: number }).version
async function approve(o: Pos, orderId: string, what: { discountBp?: number; amountPaise?: number; lineId?: string }) {
  const r = (await api.requestApproval(o.cashierA, { kind: 'discount', targetId: orderId, reason: 'regular guest', ...what })) as { approvalId: string }
  await api.decideApproval(o.managerA, { approvalId: r.approvalId, decision: 'approve' })
  return r.approvalId
}

test('an inclusive outlet bills the menu price', async () => {
  const o = await pos()
  await updateSettings(o.admin, { roundInvoices: true })
  await api.saveOutlet(o.admin, outletInput(o, { pricesIncludeTax: true }))
  const item = async (code: string, pricePaise: number) => ((await api.saveItem(o.admin, { code, name: code, category: 'Mains', pricePaise, stationId: o.kit })) as { id: string }).id
  const paneer = await item('PANEER', 21000)
  const naan = await item('NAAN', 4500)
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: paneer, qty: 2 }, { itemId: naan }])
  const sold = await sell(o, o.cashierA, ord)
  assert.equal(sold.totalPaise, 46500)
  assert.equal(sold.postingState, 'posted')
  const { bill } = await api.getBill(o.managerA, sold.billId)
  assert.equal(Number(bill.netPaise) + Number(bill.taxPaise) + Number(bill.roundingPaise), 46500)
  await assert.rejects(api.saveItem(o.admin, { code: 'ODD', name: 'Odd', category: 'Mains', pricePaise: 21050, stationId: o.kit }), is('whole_rupees'))
  const next = await order(o, o.cashierA, [{ itemId: naan }])
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: next.id, expectedVersion: next.version, amountPaise: 1050 }), is('whole_rupees'))
})

test('inclusive needs invoice rounding, and the mode cannot change with an open order', async () => {
  const { o, m } = await ready()
  await updateSettings(o.admin, { roundInvoices: false })
  await assert.rejects(api.saveOutlet(o.admin, outletInput(o, { pricesIncludeTax: true })), is('inclusive_needs_rounding'))
  await updateSettings(o.admin, { roundInvoices: true })
  await order(o, o.cashierA, [{ itemId: m.tea }])
  await assert.rejects(api.saveOutlet(o.admin, outletInput(o, { pricesIncludeTax: true })), is('bad_state'))
})

test('a line discount over the threshold needs an approval bound to that line', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }, { itemId: m.cola }])
  const { ids: [a, b] } = await lineIds(o.cashierA, ord.id)
  const base = { orderId: ord.id, lineId: a!, discountBp: 1000 }
  await assert.rejects(api.discountLine(o.cashierA, { ...base, expectedVersion: ord.version }), is('approval_needed'))
  const approvalId = await approve(o, ord.id, { discountBp: 1000, lineId: a! })
  await assert.rejects(api.discountLine(o.cashierA, { ...base, lineId: b!, expectedVersion: ord.version, approvalId }), is('approval_expired'))
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 1000, approvalId }), is('approval_expired'))
  let version = v(await api.discountLine(o.cashierA, { ...base, expectedVersion: ord.version, approvalId }))
  // The approved amount no longer covers the discount once the line grows.
  version = v(await api.updateLine(o.cashierA, { orderId: ord.id, expectedVersion: version, lineId: a!, qty: 3 }))
  await assert.rejects(api.beginCheckout(o.cashierA, { orderId: ord.id, expectedVersion: version }), is('approval_needed'))
  version = v(await api.updateLine(o.cashierA, { orderId: ord.id, expectedVersion: version, lineId: a!, qty: 1 }))
  const sold = await sell(o, o.cashierA, { id: ord.id, version })
  assert.equal(sold.totalPaise, 14700)
  assert.equal(sold.postingState, 'posted')
})

test('a fixed discount is approved, applied and billed; clearing it keeps a line discount billable', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }])
  const { ids: [a] } = await lineIds(o.cashierA, ord.id)
  const first = await approve(o, ord.id, { discountBp: 1000, lineId: a! })
  let version = v(await api.discountLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, lineId: a!, discountBp: 1000, approvalId: first }))
  const second = await approve(o, ord.id, { amountPaise: 5000 })
  version = v(await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: version, amountPaise: 5000, approvalId: second }))
  const listed = (await api.listOrders(o.cashierA, {})).find((x) => x.id === ord.id)!
  assert.equal(listed.previewPaise, 13000)
  version = v(await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: version, discountBp: 0 }))
  const sold = await sell(o, o.cashierA, { id: ord.id, version })
  assert.equal(sold.totalPaise, 18900)
})

test('a fixed or line discount over the outlet limit is refused', async () => {
  const { o, m } = await ready({ maxDiscountBp: 5000, approvalThresholdPaise: 100000 })
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const { ids: [a] } = await lineIds(o.cashierA, ord.id)
  await assert.rejects(api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, amountPaise: 6000 }), is('discount_too_large'))
  await assert.rejects(api.discountLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, lineId: a!, discountBp: 6000 }), is('discount_too_large'))
})

test('version 1 snapshot hashes are unchanged', () => {
  const line = (seq: number, name: string, qtyMilli: number, ratePaise: number, taxablePaise: number) =>
    ({ seq, name, detail: null, hsnSac: '9963', qtyMilli, ratePaise, discountBp: 0, taxTemplateId: 't5', financeItemId: null, taxablePaise, orderLineId: 'o' + seq, menuAmountPaise: taxablePaise, discountPaise: 0 })
  const draft = {
    lines: [line(1, 'Tea', 2000, 10000, 20000), line(2, 'Cola', 1000, 5000, 5000)],
    taxes: ['CGST', 'SGST'].map((component) => ({ templateId: 't5', component, rateBp: 250, taxablePaise: 25000, taxPaise: 625 })),
    netPaise: 25000, taxPaise: 1250, roundingPaise: 50, totalPaise: 26300, discountPaise: 0, manualDiscountPaise: 0, pricesIncludeTax: false, buyer: null,
    issuer: { name: 'Test Cafe', gstin: '29AABCU9603R1ZM', address: null, stateCode: '29', fssai: '12345678901234' },
  }
  assert.equal(snapshotHash({ number: 'PSA-2627-000001', businessDate: '2026-12-22', draft }, 1), 'acaba0ee9fa6c03f7313a761671ef48738f1b6d87b3174f4483be607aa384c16')
})

test('an inclusive order with a fixed discount previews and estimates what the bill charges', async () => {
  const o = await pos({ approvalThresholdPaise: 100000 })
  await updateSettings(o.admin, { roundInvoices: true })
  await api.saveOutlet(o.admin, outletInput(o, { pricesIncludeTax: true, approvalThresholdPaise: 100000 }))
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }])
  const version = v(await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, amountPaise: 5000 }))
  assert.equal((await api.listOrders(o.cashierA, {})).find((x) => x.id === ord.id)!.previewPaise, 15000)
  const estimate = (await api.printEstimate(o.cashierA, { orderId: ord.id })) as { previewTotalPaise: number; discountPaise: number; pricesIncludeTax: boolean }
  assert.deepEqual([estimate.previewTotalPaise, estimate.discountPaise, estimate.pricesIncludeTax], [15000, 5000, true])
  assert.equal((await sell(o, o.cashierA, { id: ord.id, version })).totalPaise, 15000)
})

test('points that replace a fixed discount are spent on the order discount only', async () => {
  const o = await pos({ loyaltyEnabled: true, approvalThresholdPaise: 100000, minRedeemPoints: 1 })
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const first = await order(o, o.cashierA, [{ itemId: m.tea, qty: 20 }])
  const guest = (await api.attachGuest(o.cashierA, { orderId: first.id, expectedVersion: first.version, phone: '9876543210' })) as { guestId: string; version: number }
  await api.recordConsent(o.cashierA, { guestId: guest.guestId, purpose: 'loyalty', granted: true })
  await sell(o, o.cashierA, { id: first.id, version: guest.version })
  const ord = await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }])
  let version = v(await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone: '9876543210' }))
  const { ids: [a] } = await lineIds(o.cashierA, ord.id)
  version = v(await api.discountLine(o.cashierA, { orderId: ord.id, expectedVersion: version, lineId: a!, discountBp: 1000 }))
  version = v(await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: version, amountPaise: 500 }))
  version = v(await api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: version, points: 2 }))
  const sold = await sell(o, o.cashierA, { id: ord.id, version })
  const [bill] = (await authDb.execute<{ points: number; discount: number }>(sql`select loyalty_points_redeemed as points, discount_paise::int as discount from pos_bills where id = ${sold.billId}`)).rows
  assert.deepEqual([bill!.points, bill!.discount], [2, 2199])
})

test('an exempt template that carries components charges the menu price on an inclusive outlet (NEW-2094)', async () => {
  const o = await pos()
  await updateSettings(o.admin, { roundInvoices: true })
  await api.saveOutlet(o.admin, outletInput(o, { pricesIncludeTax: true }))
  const exempt = (await createTaxTemplate(o.admin, { name: 'Exempt with parts', treatment: 'exempt', components: [
    { component: 'cgst', applies: 'intra', ratePercent: '2.5' }, { component: 'sgst', applies: 'intra', ratePercent: '2.5' }] })) as { id: string }
  const item = (await api.saveItem(o.admin, { code: 'BOOK', name: 'Recipe book', category: 'Shop', pricePaise: 21000, stationId: o.kit, taxTemplateId: exempt.id })) as { id: string }
  await till(o, o.cashierA, o.regA)
  const sold = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: item.id }]))
  assert.equal(sold.totalPaise, 21000)
  assert.equal(sold.postingState, 'posted')
  const { bill, taxes } = await api.getBill(o.managerA, sold.billId)
  assert.deepEqual([bill.netPaise, bill.taxPaise, taxes.length], [21000, 0, 0])
})
