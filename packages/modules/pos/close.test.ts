import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready() {
  const o = await pos()
  const m = await menu(o)
  const sA = await till(o, o.cashierA, o.regA, 100000)
  const sB = await till(o, o.cashierB, o.regB, 50000)
  return { o, m, sA, sB }
}
const q = <T,>(id: string, query: ReturnType<typeof sql>) => withTenant(id, async (tx) => (await tx.execute(query)).rows as T[])

test('blind count then variance, and zero variance closes by the counter', async () => {
  const { o, m, sA } = await ready()
  await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const c = (await api.countSession(o.cashierA, { sessionId: sA.id, countedCashPaise: 110500 })) as { expectedCashPaise: number; variancePaise: number }
  assert.equal(c.expectedCashPaise, 110500)
  assert.equal(c.variancePaise, 0)
  const r = (await api.closeSession(o.cashierA, { sessionId: sA.id })) as { variancePaise: number }
  assert.equal(r.variancePaise, 0)
})

test('a variance needs a different manager', async () => {
  const { o, sB } = await ready()
  const c = (await api.countSession(o.cashierB, { sessionId: sB.id, countedCashPaise: 49000 })) as { variancePaise: number }
  assert.equal(c.variancePaise, -1000)
  await assert.rejects(api.closeSession(o.cashierB, { sessionId: sB.id, varianceReason: 'short by a coin tray' }), (e) => code(e) === 'not_manager')
  await assert.rejects(api.closeSession(o.managerA, { sessionId: sB.id, varianceReason: 'Card 5500/0000/0000/0004 on slip' }),
    (e) => code(e) === 'reference_looks_like_card')
  await api.closeSession(o.managerA, { sessionId: sB.id, varianceReason: 'short by a coin tray' })
  assert.equal((await q<{ s: string }>(o.id, sql`select status as s from pos_sessions where id = ${sB.id}`))[0]!.s, 'closed')
  await assert.rejects(authDb.execute(sql`update pos_sessions set variance_approved_by = counted_by where id = ${sB.id}`), (e) => /check/i.test(String((e as { cause?: { message?: string } }).cause?.message)))
})

test('the counting manager cannot close their own variance', async () => {
  const { o, sA } = await ready()
  await authDb.execute(sql`update pos_sessions set opened_by = ${o.managerA.id} where id = ${sA.id}`).catch(() => undefined)
  const c = (await api.countSession(o.managerA, { sessionId: sA.id, countedCashPaise: 1 })) as { variancePaise: number }
  assert.ok(c.variancePaise !== 0)
  await assert.rejects(api.closeSession(o.managerA, { sessionId: sA.id, varianceReason: 'recount tomorrow' }), (e) => code(e) === 'variance_needs_other')
})

test('closing before counting is refused and counting by another cashier is refused', async () => {
  const { o, sA } = await ready()
  await assert.rejects(api.closeSession(o.cashierA, { sessionId: sA.id }), (e) => code(e) === 'count_first')
  await assert.rejects(api.countSession(o.cashierB, { sessionId: sA.id, countedCashPaise: 100000 }), (e) => code(e) === 'forbidden')
})

test('a pending checkout blocks counting', async () => {
  const { o, m, sA } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await api.beginCheckout(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })
  await assert.rejects(api.countSession(o.cashierA, { sessionId: sA.id, countedCashPaise: 100000 }), (e) => code(e) === 'checkout_pending')
})

test('an older pending checkout appears as payment unknown at its register and in the order list', async () => {
  const { o, m, sA, sB } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const checkout = await api.beginCheckout(o.cashierA, { orderId: ord.id, expectedVersion: ord.version }) as { checkoutId: string }
  const summary = (sessionId: string): Promise<Record<string, unknown>> => api.sessionSummary(o.managerA, { sessionId })
  assert.equal((await summary(sA.id)).paymentUnknown, 0)
  await authDb.execute(sql`update pos_checkouts set created_at = now() - interval '16 minutes' where id = ${checkout.checkoutId}`)
  assert.equal((await summary(sA.id)).paymentUnknown, 1)
  assert.equal((await summary(sB.id)).paymentUnknown, 0)
  const orders = await api.listOrders(o.cashierA, { status: 'paying' })
  assert.equal(orders.find((row) => row.id === ord.id)?.paymentUnknown, true)
})

test('warnings list an unposted bill, an unmatched UPI tender and an open order', async () => {
  const { o, m, sA } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UTR-7777' }])
  await authDb.execute(sql`update pos_postings set status = 'pending', posted_at = null where id = ${b.postingId}`)
  await order(o, o.cashierA, [{ itemId: m.tea }])
  const c = (await api.countSession(o.cashierA, { sessionId: sA.id, countedCashPaise: 100000 })) as { warnings: Record<string, number> }
  assert.equal(c.warnings.unpostedBills, 1)
  assert.equal(c.warnings.unmatchedDigitalTenders, 1)
  assert.equal(c.warnings.openOrders, 1)
})

test('a pending digital refund is recorded at close and does not block it', async () => {
  const { o, m, sA } = await ready()
  const bill = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UPI-REFUND' }])
  const [line] = await q<{ id: string }>(o.id, sql`select id from pos_bill_lines where bill_id = ${bill.billId}`)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const approval = await api.requestApproval(o.cashierA, { kind: 'credit', targetId: bill.billId, reason: 'guest complaint', lines }) as { approvalId: string }
  await api.decideApproval(o.managerA, { approvalId: approval.approvalId, decision: 'approve' })
  await api.createCredit(o.cashierA, { billId: bill.billId, lines, reason: 'guest returned the tea', approvalId: approval.approvalId, refundMethod: 'upi', restock: false })

  await api.countSession(o.cashierA, { sessionId: sA.id, countedCashPaise: 100000 })
  const closed = await api.closeSession(o.cashierA, { sessionId: sA.id })
  assert.equal(closed.warnings.pendingRefunds, 1)
  assert.deepEqual((await api.sessionSummary(o.managerA, { sessionId: sA.id })).session.closeWarnings, closed.warnings)
})

test('the roll-up sums two registers and says allClosed false until both are closed', async () => {
  const { o, m, sA, sB } = await ready()
  await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await sell(o, o.cashierB, await order(o, o.cashierB, [{ itemId: m.tea, qty: 2 }]))
  let r = (await api.rollup(o.managerA, {})) as unknown as { outlet: { totalPaise: number; bills: number }; allClosed: boolean }
  assert.equal(r.outlet.bills, 2)
  assert.equal(r.outlet.totalPaise, 10500 + 21000)
  assert.equal(r.allClosed, false)
  await api.countSession(o.cashierA, { sessionId: sA.id, countedCashPaise: 110500 })
  await api.closeSession(o.cashierA, { sessionId: sA.id })
  await api.countSession(o.cashierB, { sessionId: sB.id, countedCashPaise: 71000 })
  await api.closeSession(o.cashierB, { sessionId: sB.id })
  r = (await api.rollup(o.managerA, {})) as unknown as typeof r
  assert.equal(r.allClosed, true)
})

test('the day ties to the books', async () => {
  const { o, m } = await ready()
  await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await sell(o, o.cashierB, await order(o, o.cashierB, [{ itemId: m.tea, qty: 3 }]), [{ method: 'upi', reference: 'UTR-8888' }])
  await withTenant(o.id, (tx) => api.postPending(tx, o.id))
  const r = (await api.rollup(o.managerA, {})) as { date: string; outlet: { totalPaise: number } }
  const inv = (await q<{ t: number }>(o.id, sql`select coalesce(sum(case when is_return then -total_paise else total_paise end), 0)::int as t from finance_invoices where source_module = 'pos' and posting_date = ${r.date}`))[0]!.t
  assert.equal(inv, r.outlet.totalPaise)
  const cash = (await q<{ t: number }>(o.id, sql`select coalesce(sum(case when kind = 'receive' then amount_paise else -amount_paise end), 0)::int as t from finance_payments where reference like 'POS %' and mode = 'cash' and posting_date = ${r.date}`))[0]!.t
  const regCash = (r as unknown as { registers: { tenders: { method: string; amountPaise: number }[] }[] }).registers.flatMap((x) => x.tenders).filter((t) => t.method === 'cash').reduce((n, t) => n + Number(t.amountPaise), 0)
  assert.equal(cash, regCash)
})

test('a session past midnight keeps its trading day', async () => {
  const { o, m, sA } = await ready()
  const day = '2026-01-15'
  await authDb.execute(sql`update pos_sessions set business_date = ${day} where id = ${sA.id}`)
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  assert.equal((await q<{ d: string }>(o.id, sql`select business_date::text as d from pos_bills where id = ${b.billId}`))[0]!.d, day)
  const r = (await api.rollup(o.managerA, { date: day })) as { outlet: { bills: number } }
  assert.equal(r.outlet.bills, 1)
})

test('matching a cash tender is refused and a UPI tender can be matched by a manager', async () => {
  const { o, m } = await ready()
  const cash = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const upi = await sell(o, o.cashierB, await order(o, o.cashierB, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UTR-6666' }])
  const t = async (billId: string) => (await q<{ id: string }>(o.id, sql`select id from pos_tenders where bill_id = ${billId}`))[0]!.id
  await assert.rejects(api.matchTender(o.managerA, { tenderId: await t(cash.billId), state: 'matched', note: 'bank statement' }), (e) => code(e) === 'bad_state')
  await assert.rejects(api.matchTender(o.cashierA, { tenderId: await t(upi.billId), state: 'matched', note: 'bank statement' }), (e) => code(e) === 'not_manager')
  await api.matchTender(o.managerA, { tenderId: await t(upi.billId), state: 'matched', note: 'bank statement' })
  assert.equal((await q<{ s: string }>(o.id, sql`select match_state as s from pos_tenders where id = ${await t(upi.billId)}`))[0]!.s, 'matched')
})
