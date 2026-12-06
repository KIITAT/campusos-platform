import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as api from './api'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready() {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  await till(o, o.cashierB, o.regB)
  return { o, m }
}
type Sent = { kots: { id: string; kotNo: number; stationCode: string; kind: string }[]; version: number }

test('lines go to their stations in one KOT each', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }, { itemId: m.cola }, { itemId: m.tea, qty: 2 }])
  const s = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as Sent
  assert.deepEqual(s.kots.map((k) => k.stationCode).sort(), ['BAR', 'KIT'])
})

test('kot numbers are consecutive per business date and shared by both registers', async () => {
  const { o, m } = await ready()
  const nos: number[] = []
  for (const who of [o.cashierA, o.cashierB, o.cashierA]) {
    const ord = await order(o, who, [{ itemId: m.tea }])
    nos.push(((await api.sendKots(who, { orderId: ord.id, expectedVersion: ord.version })) as Sent).kots[0]!.kotNo)
  }
  assert.deepEqual(nos, [1, 2, 3])
})

test('cancelling a sent line prints an amendment with a cancel line', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const s = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as Sent
  const line = (await api.getOrder(o.cashierA, ord.id)).lines[0]!.id as string
  const r = (await api.removeLine(o.cashierA, { orderId: ord.id, expectedVersion: s.version, lineId: line })) as { version: number }
  const a = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: r.version })) as Sent
  assert.equal(a.kots[0]!.kind, 'amend')
  const kots = await api.listKots(o.cashierA)
  const amend = kots.find((k) => k.kind === 'amend')!
  assert.equal(amend.lines[0].action, 'cancel')
})

test('sending twice sends nothing new', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const s = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as Sent
  await assert.rejects(api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: s.version }), (e) => code(e) === 'empty_order')
})

test('status moves forward only', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const s = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as Sent
  const id = s.kots[0]!.id
  await api.setKotStatus(o.cashierA, { kotId: id, status: 'served' })
  await assert.rejects(api.setKotStatus(o.cashierA, { kotId: id, status: 'ready' }), (e) => code(e) === 'bad_state')
})

test('a billed order cannot send a kitchen ticket', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const bill = await sell(o, o.cashierA, ord)
  await assert.rejects(api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: bill.version }), (e) => code(e) === 'bad_state')
})
