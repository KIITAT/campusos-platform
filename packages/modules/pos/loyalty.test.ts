import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import * as api from './api'
import { menu, order, pos, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready(over: Record<string, unknown> = {}) {
  const o = await pos({ loyaltyEnabled: true, ...over })
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  return { o, m }
}
const attach = async (o: Awaited<ReturnType<typeof pos>>, ord: { id: string; version: number }, phone = '9876543210') =>
  (await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone })) as { guestId: string; version: number }
const give = (o: { id: string }, guestId: string, points: number) => authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${o.id}, ${guestId}, 'earn', ${points})`)

test('phone numbers normalise and dedupe', async () => {
  const { o, m } = await ready()
  const ids = new Set<string>()
  for (const p of ['+91 98765 43210', '098765-43210', '9876543210']) {
    const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
    ids.add((await attach(o, ord, p)).guestId)
  }
  assert.equal(ids.size, 1)
  assert.equal(api.normalizePhone('12345'), null)
})

test('a number that is not a mobile is refused', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await assert.rejects(api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone: '5876543210' }), (e) => code(e) === 'bad_phone')
})

test('lookup shows the balance from the ledger', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const a = await attach(o, ord)
  await give(o, a.guestId, 42)
  const g = (await api.lookupGuest(o.cashierA, { phone: '9876543210' })).guest!
  assert.equal(g.balancePoints, 42)
  assert.equal(g.phoneLast4, '3210')
})

test('consents are separate', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const a = await attach(o, ord)
  await api.recordConsent(o.cashierA, { guestId: a.guestId, purpose: 'marketing', granted: true })
  let g = (await api.lookupGuest(o.cashierA, { phone: '9876543210' })).guest!
  assert.equal(g.marketingConsent, true)
  assert.equal(g.loyaltyConsent, false)
  await api.recordConsent(o.cashierA, { guestId: a.guestId, purpose: 'loyalty', granted: true })
  await api.recordConsent(o.cashierA, { guestId: a.guestId, purpose: 'marketing', granted: false })
  g = (await api.lookupGuest(o.cashierA, { phone: '9876543210' })).guest!
  assert.equal(g.loyaltyConsent, true)
  assert.equal(g.marketingConsent, false)
})

test('redemption needs loyalty consent, the balance and the cap, and replaces a manual discount', async () => {
  const { o, m } = await ready({ approvalThresholdPaise: 5000 })
  const ord = await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }]) // gross 20000
  const manual = await api.applyDiscount(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, discountBp: 1000 }) as { version: number }
  assert.equal((await api.getOrder(o.cashierA, ord.id)).order.discountKind, 'manual')
  const a = await attach(o, { id: ord.id, version: manual.version })
  await give(o, a.guestId, 200)
  await assert.rejects(api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: a.version, points: 10 }), (e) => code(e) === 'bad_state')
  await api.recordConsent(o.cashierA, { guestId: a.guestId, purpose: 'loyalty', granted: true })
  await assert.rejects(api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: a.version, points: 250 }), (e) => code(e) === 'insufficient_points')
  await assert.rejects(api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: a.version, points: 150 }), (e) => code(e) === 'bad_state') // 15000 of 20000 is above 50 percent
  const r = (await api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: a.version, points: 50 })) as { discountBp: number }
  assert.equal(r.discountBp, 2500)
  assert.equal((await api.getOrder(o.cashierA, ord.id)).order.discountKind, 'loyalty')
})

test('adding a line after a redemption keeps the discount at the points value', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }]) // gross 10000
  const a = await attach(o, ord)
  await give(o, a.guestId, 100)
  await api.recordConsent(o.cashierA, { guestId: a.guestId, purpose: 'loyalty', granted: true })
  const r = (await api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: a.version, points: 10 })) as { version: number; discountBp: number }
  assert.equal(r.discountBp, 1000)
  const add = (await api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: r.version, itemId: m.tea, qty: 1 })) as { version: number }
  assert.equal((await api.getOrder(o.cashierA, ord.id)).order.discountBp, 500)
  const lines = (await api.getOrder(o.cashierA, ord.id)).lines
  let v = add.version
  for (const l of lines) v = ((await api.removeLine(o.cashierA, { orderId: ord.id, expectedVersion: v, lineId: l.id })) as { version: number }).version
  const got = await api.getOrder(o.cashierA, ord.id)
  assert.equal(got.order.discountBp, 0)
  assert.equal(got.order.discountKind, null)
})
