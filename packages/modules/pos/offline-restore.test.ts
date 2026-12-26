import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { pages } from './pages'
import { armDesk, entry, ready, release, upload, type Desk } from './offline-support.test'
import { order, sell, till, waitingOn, type Actor, type Pos } from './test-support.test'

// The server side of a restore: what a till printed before it must still get in (P2-24b b1, second review).

/** A full credit note through a second person's approval. */
async function credit(o: Pos, billId: string) {
  const bill = (await api.getBill(o.cashierA, billId)) as unknown as { lines: { id: string; qtyMilli: number }[] }
  const lines = bill.lines.map((l) => ({ billLineId: l.id, qtyMilli: l.qtyMilli }))
  const a = (await api.requestApproval(o.cashierA, { kind: 'credit', targetId: billId, reason: 'guest complaint', lines })) as { approvalId: string }
  await api.decideApproval(o.managerA, { approvalId: a.approvalId, decision: 'approve' })
  return (await api.createCredit(o.cashierA, { billId, lines, reason: 'guest complaint about the dish', approvalId: a.approvalId, refundMethod: 'cash', restock: false })) as { number: string }
}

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
  const { o, m, second, early, d } = await twoPcs()
  await release(second, 9)
  d.seq = 6
  const other = entry(d, [{ itemId: m.tea }])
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
  await assert.rejects(upload(d, [entry(d, [{ itemId: m.tea }])], o.cashierB), is('bill_not_held'))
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

type Range = { from: number; to: number; what: string; date: string | null; person: string | null; reason: string | null }
type Series = { series: string; scope: string; last: number; gaps: number[]; lost: number[]; ranges: Range[] }
const series = async (o: Pos, name: string, emergency: boolean) =>
  ((await api.seriesReport(o.admin, { registerId: o.regA })) as Series[]).find((r) => r.series === name && r.scope.startsWith('E') === emergency)!
const today = async () => (await q<{ d: string }>(sql`select (now() at time zone 'Asia/Kolkata')::date::text as d`))[0]!.d

test('the series report lists set-aside numbers as ranges with date, person and reason (NEW-2715)', async () => {
  const { o, m, d } = await ready()
  await upload(d, [entry(d, [{ itemId: m.tea }])])
  await release(d, 3)
  d.seq = 3
  await upload(d, [entry(d, [{ itemId: m.tea }])])
  const why = { what: 'set aside for offline billing', date: await today(), person: 'ManagerA', reason: 'the till computer was stolen' }
  assert.deepEqual((await series(o, 'bill', true)).ranges, [{ from: 2, to: 2, ...why }, { from: 4, to: 503, ...why }])
  const page = pages.find((p) => p.path === '/reports')!
  const data = (await page.load(o.admin, { url: new URL('http://x/reports'), params: {} } as never)) as { seriesRanges: Record<string, unknown>[] }
  assert.deepEqual(data.seriesRanges[0], { outlet: 'Test Cafe', register: 'R1', series: 'bill', scope: d.pack.seriesScope, from: 2, to: 2, ...why })
  assert.ok(page.sections(data as never).some((s) => (s as { rows?: string }).rows === 'seriesRanges' || (s as { key?: string }).key === 'seriesRanges'))
})

const move = (o: Pos, over: Record<string, unknown>, who: Actor = o.admin) =>
  api.moveSeries(who, { registerId: o.regA, series: 'bill', lastPrintedSeq: 40, reason: 'the server was restored', ...over })

test('an administrator moves an online series forward after a restore, never back (NEW-2185)', async () => {
  const { o, m, d } = await ready()
  const year = d.pack.fyShort
  const sold = async () => sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  assert.match((await sold()).number, /-000001$/)
  await assert.rejects(move(o, { year }, o.managerA), is('forbidden'))
  await move(o, { year })
  assert.match((await sold()).number, /-000041$/)
  for (const lastPrintedSeq of [41, 7, 10_042]) await assert.rejects(move(o, { year, lastPrintedSeq }), is('series_move'))
  // The offline series and a year nothing was billed in are not moved.
  await assert.rejects(move(o, { year: d.pack.seriesScope }))
  await assert.rejects(move(o, { year: '9899' }), is('series_move'))
  const bills = await series(o, 'bill', false)
  assert.deepEqual([bills.last, bills.gaps], [41, []])
  assert.deepEqual(bills.ranges, [{ from: 2, to: 40, what: 'moved forward after a restore', date: await today(), person: 'Admin', reason: 'the server was restored' }])
  const audit = (await q<{ detail: unknown }>(sql`select detail from audit_log where institution_id = ${o.id} and action = 'pos.series_moved'`))[0]!
  assert.deepEqual(audit.detail, { series: 'bill', year, from: 2, to: 40 })
})

test('a credit note series moves too, also where the restore lost its counter (NEW-2185)', async () => {
  const { o, m, d } = await ready()
  await move(o, { series: 'credit', year: d.pack.fyShort, lastPrintedSeq: 5 })
  const [a] = (await upload(d, [entry(d, [{ itemId: m.tea }])])).accepted
  assert.equal((await credit(o, a!.id)).number, `PSAC-${d.pack.fyShort}-000006`)
  assert.deepEqual((await series(o, 'credit', false)).ranges.map((r) => [r.from, r.to]), [[1, 5]])
})

test('a release given again and an arm on a new session at once never share a number (NEW-2780)', async () => {
  const { o, m, d, session } = await ready()
  await release(d, 3)
  // The old session is closed and another is open, so the release and the arm lock different sessions.
  await api.countSession(o.cashierA, { sessionId: session, countedCashPaise: 0 })
  await api.closeSession(o.cashierA, { sessionId: session })
  await till(o, o.cashierA, o.regA)
  let go = () => {}
  const held = new Promise<void>((resolve) => { go = resolve })
  let locked = () => {}
  const isLocked = new Promise<void>((resolve) => { locked = resolve })
  // Stop the release at its first number, so that the arm runs while the release has not committed.
  const holder = withTenant(o.id, async (tx) => {
    await tx.execute(sql`select 1 from pos_series_counters where series = 'bill' and counter_key = ${o.regA} and scope = ${d.pack.seriesScope} for update`)
    locked()
    await held
  })
  await isLocked
  const made: [Promise<unknown>?, Promise<Desk>?] = []
  try {
    made[0] = release(d, 600)
    await waitingOn('%pos_series_counters%', 1)
    made[1] = armDesk(o, o.cashierA, o.regA)
    // Repaired, the arm waits for the release; before the repair it finished here with a number already set aside.
    await Promise.race([made[1], new Promise((resolve) => setTimeout(resolve, 3000))])
  } finally {
    go()
    await holder
  }
  await made[0]
  const next = await made[1]!
  const [aside] = await q<{ top: number }>(sql`select max(seq)::int as top from pos_offline_lost where register_id = ${o.regA}`)
  assert.equal(next.seq, aside!.top + 1)
  assert.equal((await upload(next, [entry(next, [{ itemId: m.tea }])])).accepted.length, 1)
})

test('a move names the outlet and the register and says what it skips (NEW-2784)', async () => {
  const { o, d } = await ready()
  const year = d.pack.fyShort
  assert.equal((await move(o, { year }) as { notice: string }).notice,
    `Test Cafe, register R1 Till 1, online bills of ${year}: from 1 to 40, 40 numbers skipped. The next number is 41.`)
  assert.equal((await series(o, 'bill', false) as Series & { outlet: string }).outlet, 'Test Cafe')
  const page = pages.find((p) => p.path === '/reports')!
  const data = (await page.load(o.admin, { url: new URL('http://x/reports'), params: {} } as never)) as { registerOptions: { value: string; label: string }[]; series: { outlet: string }[]; seriesRanges: { outlet: string }[] }
  assert.equal(data.registerOptions.find((r) => r.value === o.regA)!.label, 'Test Cafe · R1 Till 1')
  assert.equal(data.seriesRanges[0]!.outlet, 'Test Cafe')
  for (const rows of ['series', 'seriesRanges']) {
    const table = page.sections(data as never).find((s) => (s as { rows?: string }).rows === rows) as { columns: { key: string }[] }
    assert.equal(table.columns[0]!.key, 'outlet')
  }
})

test('with all outlets chosen the move form lists the registers of every outlet (NEW-2784)', async () => {
  const { o } = await ready()
  await api.saveOutlet(o.admin, { name: 'Second Cafe', code: 'CAF2', seriesPrefix: 'SB', taxTemplateId: o.templateId, fsaiNo: '12345678901234', address: '2 Test Road' })
  const page = pages.find((p) => p.path === '/reports')!
  const data = (await page.load(o.admin, { url: new URL('http://x/reports?outletId=all'), params: {} } as never)) as { registerOptions: { label: string }[] }
  const labels = data.registerOptions.map((r) => r.label)
  assert.ok(labels.includes('Test Cafe · R1 Till 1'), labels.join())
  assert.ok(labels.includes('Second Cafe · R1 Till 1'), labels.join())
})

test('a move that skips more than 500 numbers needs its tick box (NEW-2784)', async () => {
  const { o, d } = await ready()
  const year = d.pack.fyShort
  const give = (lastPrintedSeq: number, manyNumbers?: string) => move(o, { year, lastPrintedSeq, manyNumbers })
  await assert.rejects(give(501), is('move_tick'))
  await assert.rejects(give(501, ''), is('move_tick'))
  await assert.rejects(give(501, 'false'), is('move_tick'))
  await give(500)
  await give(1001, 'on')
  assert.deepEqual((await series(o, 'bill', false)).ranges.map((r) => [r.from, r.to]), [[1, 500], [501, 1001]])
  // The box does not raise the furthest one move reaches.
  await assert.rejects(give(11_002, 'on'), is('series_move'))
})

test('a late bill needs a set-aside number of its own register', async () => {
  const { o, m, d } = await ready()
  await till(o, o.cashierB, o.regB)
  const other = await armDesk(o, o.cashierB, o.regB)
  await release(d, 3)
  await release(other, 500)
  // 600 is set aside on register B only.
  d.seq = 600
  await assert.rejects(upload(d, [entry(d, [{ itemId: m.tea }])]), is('lease_closed'))
})

test('an arm names the register and its outlet, for the till to show beside its alert (NEW-2781)', async () => {
  const { o, d } = await ready()
  const a = (await api.armOffline(o.cashierA, { registerId: o.regA, installId: d.installId, leaseId: d.leaseId, lastSeq: 0 })) as { registerName?: string }
  assert.equal(a.registerName, 'Test Cafe · R1 Till 1')
})
