import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { armDesk, entry, ready, release, upload } from './offline-support.test'
import { till } from './test-support.test'

// The server side of a restore: what a till printed before it must still get in (P2-24b b1, second review).

const is = (want: string) => (e: unknown) => (e as { code?: string }).code === want
const q = async <T = Record<string, unknown>>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]
const stored = async (registerId: string) => (await q<{ seq: number }>(sql`select seq from pos_bills where register_id = ${registerId} and series_scope like 'E%' order by seq`)).map((r) => Number(r.seq))
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

/**
 * A restored server has lost the leases of two PCs that took turns on register A: the second PC printed 6 to 9, the
 * first 10 to 12. Returns the first PC's new lease (released) and the second's.
 */
async function twoPcs() {
  const w = await ready()
  w.d.seq = 10
  const later = span(10, 12).map(() => entry(w.d, [{ itemId: w.m.tea }]))
  await release(w.d, 12)
  for (const b of later) await upload(w.d, [b])
  const second = await armDesk(w.o, w.o.cashierA, w.o.regA)
  second.seq = 6
  const early = span(6, 9).map(() => entry(second, [{ itemId: w.m.tea }]))
  return { ...w, second, early }
}

test('a second PC is released with a number below the counter, and its bills get into numbers another release set aside (NEW-2711)', async () => {
  const { o, second, early } = await twoPcs()
  await assert.rejects(upload(second, [early[0]!]), is('offline_out_of_order'))
  await release(second, 9)
  for (const b of early) assert.deepEqual((await upload(second, [b])).accepted[0]!.flags, ['late'])
  assert.deepEqual(await stored(o.regA), [...span(6, 9), ...span(10, 12)])
  assert.equal((await armDesk(o, o.cashierA, o.regA)).seq, 1013)
})

test('two released leases that bring the same number at once: the loser is told bad_state (NEW-2711)', async () => {
  const { o, second, early, d } = await twoPcs()
  await release(second, 9)
  d.seq = 6
  const other = entry(d, [{ itemId: (await q<{ id: string }>(sql`select id from pos_menu_items where institution_id = ${o.id} limit 1`))[0]!.id }])
  // Hold the token counter both uploads need after they have found the number free.
  let go = () => {}
  const held = new Promise<void>((resolve) => { go = resolve })
  let locked = () => {}
  const isLocked = new Promise<void>((resolve) => { locked = resolve })
  const holder = withTenant(o.id, async (tx) => {
    await tx.execute(sql`select 1 from pos_series_counters where series = 'token' for update`)
    locked()
    await held
  })
  await isLocked
  const both = Promise.allSettled([upload(second, [early[0]!]), upload(d, [other])])
  await new Promise((resolve) => setTimeout(resolve, 1000))
  go()
  await holder
  const got = await both
  assert.equal(got.filter((r) => r.status === 'fulfilled').length, 1)
  const lost = got.find((r) => r.status === 'rejected') as PromiseRejectedResult
  assert.equal((lost.reason as { code?: string }).code, 'bad_state')
})

test('a number given too low can be raised on the same released lease while no later lease exists (NEW-2714)', async () => {
  const { o, m, d } = await ready()
  d.seq = 2101
  const bills = span(2101, 2104).map(() => entry(d, [{ itemId: m.tea }]))
  await release(d, 210)
  await assert.rejects(upload(d, [bills[0]!]), is('lease_closed'))
  await release(d, 2104)
  for (const b of bills) await upload(d, [b])
  assert.deepEqual(await stored(o.regA), span(2101, 2104))
  // A number that the counter has passed changes nothing, so it is refused as before.
  await assert.rejects(release(d, 2104), is('lease_closed'))
  await armDesk(o, o.cashierA, o.regA)
  await assert.rejects(release(d, 9000), is('lease_closed'))
})

test('another cashier may ask again about a bill the server holds, but not add one (NEW-2710)', async () => {
  const { o, m, d } = await ready()
  const e = entry(d, [{ itemId: m.tea }])
  await upload(d, [e])
  assert.equal((await upload(d, [e], o.cashierB)).accepted[0]!.replayed, true)
  await assert.rejects(upload(d, [entry(d, [{ itemId: m.tea }])], o.cashierB), is('forbidden'))
})

test('more than 500 past the counter needs the tick box for a restored server (NEW-2713)', async () => {
  const { o, d } = await ready()
  const give = (lastPrintedSeq: number, restored?: boolean | string) => api.releaseOffline(o.managerA, { leaseId: d.leaseId, lastPrintedSeq, restored, reason: 'the till computer was stolen' })
  await assert.rejects(give(501), is('restored_tick'))
  await assert.rejects(give(501, ''), is('restored_tick'))
  await assert.rejects(give(10001, true), is('bad_state'))
  await give(501, 'on')
  assert.equal((await till(o, o.cashierB, o.regB)).id.length, 36)
})
