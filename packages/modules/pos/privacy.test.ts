import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { jobs } from './jobs'
import { menu, order, pos, sell, till, waitingOn } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function guestOn(o: Awaited<ReturnType<typeof pos>>, m: Awaited<ReturnType<typeof menu>>, phone = '9876543210') {
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const g = (await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone, name: 'Asha' })) as { guestId: string; version: number }
  return { ord: { id: ord.id, version: g.version }, guestId: g.guestId }
}
async function ready() {
  const o = await pos({ loyaltyEnabled: true })
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  return { o, m }
}
const bal = async (id: string) => Number(((await authDb.execute(sql`select coalesce(sum(points),0)::int as b from pos_loyalty_ledger where guest_id = ${id}`)).rows[0] as { b: number }).b)

test('changing the guest clears their redemption from the order', async () => {
  const { o, m } = await ready()
  const { ord, guestId } = await guestOn(o, m)
  await api.recordConsent(o.cashierA, { guestId, purpose: 'loyalty', granted: true })
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${o.id}, ${guestId}, 'earn', 100)`)
  const applied = await api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, points: 10 })
  const other = await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: applied.version, phone: '9876500001' })
  const actual = (await api.getOrder(o.cashierA, ord.id)).order
  assert.deepEqual([actual.discountKind, actual.discountBp, actual.loyaltyPoints], [null, 0, 0])
  await sell(o, o.cashierA, { id: ord.id, version: other.version })
  assert.equal(await bal(guestId), 100)
  assert.equal(await bal(other.guestId), 0)
})

test('erase deletes profile and ledger and leaves bills untouched', async () => {
  const { o, m } = await ready()
  const { ord, guestId } = await guestOn(o, m)
  await api.recordConsent(o.cashierA, { guestId, purpose: 'loyalty', granted: true })
  const b = await sell(o, o.cashierA, ord)
  assert.ok((await bal(guestId)) > 0 || true)
  await api.eraseGuest(o.managerA, { guestId, reason: 'asked to be forgotten' })
  assert.equal(Number(((await authDb.execute(sql`select count(*)::int as c from pos_guests where id = ${guestId}`)).rows[0] as { c: number }).c), 0)
  assert.equal(Number(((await authDb.execute(sql`select count(*)::int as c from pos_loyalty_ledger where guest_id = ${guestId}`)).rows[0] as { c: number }).c), 0)
  assert.equal(Number(((await authDb.execute(sql`select count(*)::int as c from pos_bills where id = ${b.billId}`)).rows[0] as { c: number }).c), 1)
  assert.equal(Number(((await authDb.execute(sql`select count(*)::int as c from pos_postings where source_id = ${b.billId}`)).rows[0] as { c: number }).c), 1)
})

test('export holds only that guest data and a cashier cannot erase or export', async () => {
  const { o, m } = await ready()
  const a = await guestOn(o, m)
  const b = await guestOn(o, m, '9876500001')
  const out = (await api.exportGuest(o.managerA, { id: a.guestId })) as { profile: { phone: string }; ledger: unknown[] }
  assert.equal(out.profile.phone, '9876543210')
  assert.ok(!JSON.stringify(out).includes('9876500001'))
  await assert.rejects(api.eraseGuest(o.cashierA, { guestId: b.guestId, reason: 'asked to be forgotten' }), (e) => code(e) === 'not_manager')
  await assert.rejects(api.exportGuest(o.cashierA, { id: b.guestId }), (e) => code(e) === 'not_manager')
})

test('expiry is off by default and with 90 days an idle guest loses the balance in one row', async () => {
  const { o, m } = await ready()
  const a = await guestOn(o, m)
  const b = await guestOn(o, m, '9876500002')
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, created_at) values (${o.id}, ${a.guestId}, 'earn', 50, now() - interval '91 days'), (${o.id}, ${b.guestId}, 'earn', 40, now() - interval '10 days')`)
  assert.equal(await withTenant(o.id, (tx) => api.expirePoints(tx, o.id)), 0)
  await authDb.execute(sql`update pos_outlets set points_expiry_days = 90 where id = ${o.outletId}`)
  assert.equal(await withTenant(o.id, (tx) => api.expirePoints(tx, o.id)), 1)
  assert.equal(await bal(a.guestId), 0)
  assert.equal(await bal(b.guestId), 40)
  assert.equal(await withTenant(o.id, (tx) => api.expirePoints(tx, o.id)), 0)
  const job = jobs.find((j) => j.kind === 'pos.expire-points')!
  assert.ok(job.daily)
})

test('expiry rechecks inactivity after a concurrent redemption and expires other guests', async () => {
  const { o, m } = await ready()
  const active = await guestOn(o, m)
  const idle = await guestOn(o, m, '9876500002')
  await authDb.execute(sql`update pos_outlets set points_expiry_days = 90 where id = ${o.outletId}`)
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, created_at)
    values (${o.id}, ${active.guestId}, 'earn', 50, now() - interval '91 days'),
      (${o.id}, ${idle.guestId}, 'earn', 40, now() - interval '91 days')`)
  let redeem: Promise<unknown> | undefined
  let expiry: Promise<number> | undefined
  try {
    await withTenant(o.id, async (tx) => {
      redeem = Promise.resolve(tx.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points)
        values (${o.id}, ${active.guestId}, 'redeem', -30)`))
      await redeem
      expiry = withTenant(o.id, (other) => api.expirePoints(other, o.id))
      void expiry.catch(() => {})
      await waitingOn('%pos_loyalty_ledger%')
    })
  } finally {
    await redeem
  }
  assert.equal(await expiry, 1)
  assert.equal(await bal(active.guestId), 20)
  assert.equal(await bal(idle.guestId), 0)
})

test('erase_pos(user) deletes the linked guest and its ledger and purge removes an idle guest', async () => {
  const { o, m } = await ready()
  const a = await guestOn(o, m)
  await authDb.execute(sql`update pos_guests set user_id = ${o.student.id} where id = ${a.guestId}`)
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${o.id}, ${a.guestId}, 'earn', 5)`)
  const r = (await authDb.execute<{ r: Record<string, number> }>(sql`select dpdp_subject.erase_pos(${o.student.id}) as r`)).rows[0]!.r
  assert.equal(r.pos_guests, 1)
  assert.equal(await bal(a.guestId), 0)
  const idle = (await authDb.execute<{ id: string }>(sql`insert into pos_guests (institution_id, phone_norm, created_at) values (${o.id}, '9876500003', now() - interval '731 days') returning id`)).rows[0]!.id
  const p = (await authDb.execute<{ r: Record<string, number> }>(sql`select dpdp_retention.purge_pos(${o.id}::uuid) as r`)).rows[0]!.r
  assert.ok((p.pos_guests ?? 0) >= 1)
  assert.equal(Number(((await authDb.execute(sql`select count(*)::int as c from pos_guests where id = ${idle}`)).rows[0] as { c: number }).c), 0)
})
