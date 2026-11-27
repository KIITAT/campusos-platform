import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import * as api from './api'
import { menu, order, pos, till, waitingOn } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code

async function ready() {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  await till(o, o.cashierB, o.regB)
  return { o, m }
}

test('a dine-in order needs a free table', async () => {
  const { o } = await ready()
  await assert.rejects(api.openOrder(o.cashierA, { channel: 'dine_in' }), (e) => code(e) === 'bad_state')
  await api.openOrder(o.cashierA, { channel: 'dine_in', tableId: o.tables.T1 })
  await assert.rejects(api.openOrder(o.cashierB, { channel: 'dine_in', tableId: o.tables.T1 }), (e) => code(e) === 'table_busy')
})

test('lines freeze price and name when added', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await api.saveItem(o.admin, { id: m.tea, code: 'TEA', name: 'Tea Deluxe', category: 'Drinks', pricePaise: 20000, stationId: o.kit })
  const got = await api.getOrder(o.cashierA, ord.id)
  assert.equal(got.lines[0]!.unitRatePaise, 10000)
  assert.equal(got.lines[0]!.name, 'Tea')
  assert.equal(got.lines[0]!.itemRev, 1)
})

test('a sent line cannot be edited and removing a sent line voids it', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const line = (await api.getOrder(o.cashierA, ord.id)).lines[0]!.id as string
  await withTenant(o.id, (tx) => tx.execute(sql`update pos_order_lines set kot_sent = true where id = ${line}`))
  await assert.rejects(api.updateLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, lineId: line, qty: 2 }), (e) => code(e) === 'kot_sent')
  await api.removeLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, lineId: line })
  const got = await api.getOrder(o.cashierA, ord.id)
  assert.equal(got.lines[0]!.status, 'void')
})

test('hold keeps the table; reopen restores', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }], 'dine_in', o.tables.T1)
  const h = (await api.holdOrder(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as { version: number }
  await assert.rejects(api.openOrder(o.cashierB, { channel: 'dine_in', tableId: o.tables.T1 }), (e) => code(e) === 'table_busy')
  await api.reopenOrder(o.cashierA, { orderId: ord.id, expectedVersion: h.version })
  assert.equal((await api.getOrder(o.cashierA, ord.id)).order.status, 'open')
})

test('transfer moves to a free table and refuses a busy one', async () => {
  const { o, m } = await ready()
  const a = await order(o, o.cashierA, [{ itemId: m.tea }], 'dine_in', o.tables.T1)
  await order(o, o.cashierA, [{ itemId: m.tea }], 'dine_in', o.tables.T2)
  await assert.rejects(api.transferOrder(o.cashierA, { orderId: a.id, expectedVersion: a.version, tableId: o.tables.T2 }), (e) => code(e) === 'table_busy')
  await api.transferOrder(o.cashierA, { orderId: a.id, expectedVersion: a.version, tableId: o.tables.T3 })
  assert.equal((await api.getOrder(o.cashierA, a.id)).order.tableCode, 'T3')
})

test('delivery needs name, phone, address and a future promised time', async () => {
  const { o } = await ready()
  const soon = new Date(Date.now() + 3_600_000).toISOString()
  await assert.rejects(api.openOrder(o.cashierA, { channel: 'delivery', guestName: 'Asha', guestPhone: '12', guestAddress: '1 Lane', promisedAt: soon }), (e) => code(e) === 'bad_state')
  await assert.rejects(api.openOrder(o.cashierA, { channel: 'delivery', guestName: 'Asha', guestPhone: '9876543210', guestAddress: '1 Lane', promisedAt: new Date(Date.now() - 1000).toISOString() }), (e) => code(e) === 'bad_state')
  const d = (await api.openOrder(o.cashierA, { channel: 'delivery', guestName: 'Asha', guestPhone: '9876543210', guestAddress: '1 Lane', promisedAt: soon })) as { id: string; version: number }
  await assert.rejects(api.setDelivery(o.cashierA, { orderId: d.id, expectedVersion: d.version, state: 'handed_off' }), (e) => code(e) === 'bad_state')
})

test('two tills cannot edit one check', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [])
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const a = withTenant(o.id, async (tx) => {
    await tx.execute(sql`select 1 from pos_orders where id = ${ord.id} for update`)
    await gate
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const b = api.addLine(o.cashierB, { orderId: ord.id, expectedVersion: ord.version, itemId: m.tea, qty: 1 })
  await waitingOn('%pos_orders%for update%')
  // Till A does its own write first, through the API, once the lock is free.
  release()
  await a
  await b
  // The race above is won by B (A held the lock only); now A's stale view loses.
  await assert.rejects(api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, itemId: m.cola, qty: 1 }), (e) => code(e) === 'stale_order')
  assert.equal((await api.getOrder(o.cashierA, ord.id)).lines.length, 1)
})

test('an order opened on register A can be edited by B with the current version', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const r = (await api.addLine(o.cashierB, { orderId: ord.id, expectedVersion: ord.version, itemId: m.cola, qty: 2 })) as { version: number }
  assert.equal(r.version, ord.version + 1)
})

test('the combo adds one line per component with one combo_group', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ comboId: m.combo }])
  const got = await api.getOrder(o.cashierA, ord.id)
  assert.equal(got.lines.length, 2)
  assert.equal(new Set(got.lines.map((l) => l.comboGroup as string)).size, 1)
  assert.equal(got.lines.reduce((n, l) => n + Number(l.qty) * Number(l.unitRatePaise), 0), 20000)
})

test('an order needs an open register', async () => {
  const o = await pos()
  await assert.rejects(api.openOrder(o.cashierA, { channel: 'takeaway' }), (e) => code(e) === 'no_session')
})
