import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import * as api from './api'
import { menu, order, pos, sell, till, type Actor } from './test-support.test'

const is = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const q = async <T>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]

async function ready() {
  const o = await pos()
  const m = await menu(o)
  const k: Actor = o.outsider
  await api.appointStaff(o.admin, { userId: k.id, capability: 'kitchen' })
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const sent = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as { version: number; kots: { id: string }[] }
  return { o, m, k, ord: { id: ord.id, version: sent.version }, kotId: sent.kots[0]!.id }
}
const ids = async (k: Actor, stationId?: string) => (await api.getKds(k, { stationId })).kots.map((t) => t.id)

test('a kitchen user sees the KDS and bumps a ticket', async () => {
  const { o, k, kotId } = await ready()
  const feed = await api.getKds(k, { stationId: o.kit })
  assert.deepEqual([feed.kots.length, feed.kots[0]!.id, feed.kots[0]!.source], [1, kotId, 'till'])
  assert.ok(Number(feed.kots[0]!.ageSeconds) >= 0)
  assert.equal(feed.stations.length, 2)
  assert.equal((await api.getKds(k, { stationId: o.bar })).kots.length, 0)
  assert.equal((await api.listOutlets(k)).length, 1)
  await api.setKotStatus(k, { kotId, status: 'ready' })
  await assert.rejects(api.setKotStatus(k, { kotId, status: 'served' }), is('forbidden'))
  await api.setKotStatus(o.cashierA, { kotId, status: 'served' })
})

test('a kitchen user cannot sell or see the till', async () => {
  const { o, m, k, ord } = await ready()
  const sold = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const calls = [
    () => api.openOrder(k, { channel: 'takeaway' }),
    () => api.addLine(k, { orderId: ord.id, expectedVersion: ord.version, itemId: m.tea, qty: 1 }),
    () => api.beginCheckout(k, { orderId: ord.id, expectedVersion: ord.version }),
    () => api.getMenu(k),
    () => api.issueBill(k, { orderId: ord.id, expectedVersion: ord.version, checkoutId: ord.id, tenders: [{ method: 'cash', amountPaise: 1 }] }),
    () => api.createCredit(k, { billId: sold.billId, lines: [{ billLineId: ord.id, qtyMilli: 1000 }], reason: 'wrong order served', approvalId: ord.id, refundMethod: 'cash', restock: false }),
    () => api.getOutlet(k),
    () => api.getLayout(k),
    () => api.listOrders(k),
    () => api.saveFloor(k, { name: 'x' }),
    () => api.listApprovals(k),
  ]
  for (const [i, call] of calls.entries()) await assert.rejects(call(), is('forbidden'), `call ${i}`)
  await assert.rejects(api.listOrders(o.cashierA, { outletId: o.regA }), is('no_such_record'))
})

test('a ready ticket can be recalled for ten minutes and then leaves the screen', async () => {
  const { k, kotId } = await ready()
  await assert.rejects(api.recallKot(k, { kotId }), is('bad_state'))
  await api.setKotStatus(k, { kotId, status: 'ready' })
  await api.recallKot(k, { kotId })
  assert.equal((await api.getKds(k)).kots[0]!.status, 'sent')
  await api.setKotStatus(k, { kotId, status: 'ready' })
  await q(sql`update pos_kots set status_at = now() - interval '601 seconds' where id = ${kotId}`)
  await assert.rejects(api.recallKot(k, { kotId }), is('recall_window'))
  await q(sql`update pos_kots set status_at = now() - interval '11 minutes' where id = ${kotId}`)
  assert.deepEqual(await ids(k), [])
})

test('an unavailable item is refused without a new revision', async () => {
  const { o, m, k, ord } = await ready()
  const before = await q(sql`select rev, (select count(*) from pos_menu_history where institution_id = ${o.id}) as n from pos_menu_items where id = ${m.tea}`)
  await api.setAvailability(k, { itemId: m.tea, available: false })
  await assert.rejects(api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, itemId: m.tea, qty: 1 }), is('item_unavailable'))
  await assert.rejects(api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, comboId: m.combo, qty: 1 }).then(() => api.setAvailability(k, { itemId: m.cola, available: false }))
    .then(() => api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version + 1, comboId: m.combo, qty: 1 })), is('item_unavailable'))
  assert.deepEqual(await q(sql`select rev, (select count(*) from pos_menu_history where institution_id = ${o.id}) as n from pos_menu_items where id = ${m.tea}`), before)
  assert.equal((await api.getMenu(o.cashierA)).items.find((i) => i.id === m.tea)!.available, false)
})

test('late must be after warn', async () => {
  const o = await pos()
  await assert.rejects(api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', taxTemplateId: o.templateId, kdsWarnMinutes: 20, kdsLateMinutes: 10 }), (e) => (e as Error).name === 'ZodError')
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', taxTemplateId: o.templateId, kdsWarnMinutes: 5, kdsLateMinutes: 9 })
  assert.equal((await api.getKds(o.admin)).kdsLateMinutes, 9)
})
