import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { entry, ready as offlineDesk, release, upload } from './offline-support.test'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
const q = <T,>(id: string, query: ReturnType<typeof sql>) => withTenant(id, async (tx) => (await tx.execute(query)).rows as T[])

/** Register A: tea (10500) and two teas (21000, one credited in full: 10500). Register B: a large burger (18900). */
async function day() {
  const o = await pos({ loyaltyEnabled: true })
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  await till(o, o.cashierB, o.regB)
  const first = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }]))
  await sell(o, o.cashierB, await order(o, o.cashierB, [{ itemId: m.burger, variantId: m.large }]))
  const [line] = await q<{ id: string }>(o.id, sql`select id from pos_bill_lines where bill_id = ${first.billId}`)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const r = (await api.requestApproval(o.cashierA, { kind: 'credit', targetId: first.billId, reason: 'cold tea', lines })) as { approvalId: string }
  await api.decideApproval(o.managerA, { approvalId: r.approvalId, decision: 'approve' })
  await api.createCredit(o.cashierA, { billId: first.billId, lines, reason: 'cold tea returned', approvalId: r.approvalId, refundMethod: 'cash', restock: false })
  const d = (await q<{ d: string }>(o.id, sql`select business_date::text as d from pos_bills limit 1`))[0]!.d
  return { o, m, d }
}

test('sales report equals hand-computed values and sales net of credits equals bills minus credits', async () => {
  const { o, d } = await day()
  const rows = (await api.salesReport(o.managerA, { from: d, to: d })) as { register: string; bills: number; netPaise: number; taxPaise: number; totalPaise: number; creditPaise: number; netOfCreditsPaise: number }[]
  const a = rows.find((r) => r.register === 'R1')!
  const b = rows.find((r) => r.register === 'R2')!
  assert.deepEqual([a.bills, a.netPaise, a.taxPaise, a.totalPaise, a.creditPaise, a.netOfCreditsPaise], [2, 30000, 1500, 31500, 10500, 21000])
  assert.deepEqual([b.bills, b.netPaise, b.taxPaise, b.totalPaise, b.creditPaise], [1, 18000, 900, 18900, 0])
  const only = (await api.salesReport(o.managerA, { from: d, to: d, registerId: o.regA })) as unknown[]
  assert.equal(only.length, 1)
  const roll = (await api.rollup(o.managerA, { date: d })) as unknown as { outlet: { totalPaise: number } }
  assert.equal(rows.reduce((n, r) => n + r.netOfCreditsPaise, 0), roll.outlet.totalPaise)
})

test('item report shows net quantity after a credit', async () => {
  const { o, d } = await day()
  const r = (await api.itemsReport(o.managerA, { from: d, to: d })) as { name: string; qtyMilli: number; netPaise: number }[]
  assert.deepEqual(r.find((x) => x.name === 'Tea'), { name: 'Tea', qtyMilli: 2000, netPaise: 20000 })
  assert.deepEqual(r.find((x) => x.name === 'Burger Large'), { name: 'Burger Large', qtyMilli: 1000, netPaise: 18000 })
})

test('tax report nets the credit per component', async () => {
  const { o, d } = await day()
  const r = (await api.taxReport(o.managerA, { from: d, to: d })) as { component: string; rateBp: number; taxablePaise: number; taxPaise: number }[]
  assert.equal(r.length, 2)
  for (const x of r) assert.deepEqual([x.rateBp, x.taxablePaise, x.taxPaise], [250, 38000, 950])
})

test('tender report and the other reports load', async () => {
  const { o, d } = await day()
  const t = (await api.tendersReport(o.managerA, { from: d, to: d })) as unknown as { methods: { method: string; amountPaise: number }[] }
  assert.equal(t.methods.filter((m) => m.method === 'cash').reduce((n, m) => n + m.amountPaise, 0), 50400)
  assert.ok(await api.discountsReport(o.managerA, { from: d, to: d }))
  assert.equal(((await api.pendingPostingReport(o.managerA)) as unknown[]).length, 0)
})

test('the tender report includes a closed register variance', async () => {
  const o = await pos()
  const session = await till(o, o.cashierA, o.regA, 10000)
  await api.countSession(o.cashierA, { sessionId: session.id, countedCashPaise: 9500 })
  await api.closeSession(o.managerA, { sessionId: session.id, varianceReason: 'Counted fifty rupees short' })
  const [trading] = await q<{ date: string }>(o.id, sql`select business_date::text as date from pos_sessions where id = ${session.id}`)
  const report = await api.tendersReport(o.managerA, { from: trading!.date, to: trading!.date })
  assert.deepEqual(report.sessions, [{ sessionId: session.id, register: 'R1', date: trading!.date, status: 'closed', expected: 10000, counted: 9500, variance: -500 }])
})

test('a 400-day range is refused and a cashier cannot read reports', async () => {
  const { o } = await day()
  await assert.rejects(api.salesReport(o.managerA, { from: '2025-01-01', to: '2026-02-05' }), (e) => code(e) === 'bad_state')
  await assert.rejects(api.salesReport(o.cashierA, { from: '2026-01-01', to: '2026-01-02' }), (e) => code(e) === 'forbidden')
  await api.salesReport(o.accounts, { from: '2026-01-01', to: '2026-01-02' })
})

test('the series report is empty of gaps and flags a gap', async () => {
  const { o } = await day()
  const clean = (await api.seriesReport(o.managerA, {})) as { gaps: number[] }[]
  assert.ok(clean.length >= 3)
  assert.ok(clean.every((c) => c.gaps.length === 0))
  await authDb.execute(sql`update pos_series_counters set last_value = last_value + 1 where institution_id = ${o.id} and series = 'bill' and counter_key = ${o.regA}`)
  const flagged = (await api.seriesReport(o.managerA, { registerId: o.regA })) as { series: string; gaps: number[] }[]
  assert.deepEqual(flagged.find((c) => c.series === 'bill')!.gaps, [3])
})

test('the loyalty report outstanding equals the sum of ledger rows', async () => {
  const { o, d } = await day()
  const g = (await authDb.execute<{ id: string }>(sql`insert into pos_guests (institution_id, phone_norm) values (${o.id}, '9876500000') returning id`)).rows[0]!.id
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${o.id}, ${g}, 'earn', 30), (${o.id}, ${g}, 'redeem', -10)`)
  const r = (await api.loyaltyReport(o.managerA, { from: new Date(Date.parse(d) - 5 * 86_400_000).toISOString().slice(0, 10), to: new Date(Date.parse(d) + 5 * 86_400_000).toISOString().slice(0, 10) })) as { outstandingPoints: number; earned: number; redeemed: number; guestsWithBalance: number }
  assert.equal(r.outstandingPoints, 20)
  assert.equal(r.earned, 30)
  assert.equal(r.redeemed, 10)
  assert.equal(r.guestsWithBalance, 1)
})

test('loyalty movements are reported on the institution local date', async () => {
  const o = await pos({ loyaltyEnabled: true })
  const guest = (await authDb.execute<{ id: string }>(sql`insert into pos_guests (institution_id, phone_norm)
    values (${o.id}, '9876500001') returning id`)).rows[0]!.id
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, created_at)
    values (${o.id}, ${guest}, 'earn', 30, '2026-08-01 19:00:00+00')`)
  const previous = await api.loyaltyReport(o.managerA, { from: '2026-08-01', to: '2026-08-01' })
  const local = await api.loyaltyReport(o.managerA, { from: '2026-08-02', to: '2026-08-02' })
  assert.equal(previous.earned, 0)
  assert.equal(local.earned, 30)
})

test('numbers set aside by a release are lost until a late bill fills them, never gaps (P2-24b)', async () => {
  const { o, m, d } = await offlineDesk()
  await release(d, 0)
  await upload(d, [entry(d, [{ itemId: m.tea }]), entry(d, [{ itemId: m.tea }])])
  type Series = { registerId: string; series: string; scope: string; gaps: number[]; lost: number[] }
  const mine = ((await api.seriesReport(o.managerA, {})) as Series[]).find((s) => s.scope === d.pack.seriesScope)!
  assert.deepEqual(mine.gaps, [])
  assert.deepEqual(mine.lost, Array.from({ length: 498 }, (_, i) => i + 3))
  const other = (await api.saveOutlet(o.admin, { name: 'Other', code: 'OTHR', seriesPrefix: 'QQ', fsaiNo: '12345678901234', taxTemplateId: o.templateId })) as { id: string }
  assert.deepEqual(await api.seriesReport(o.admin, { outletId: other.id }), [])
})
