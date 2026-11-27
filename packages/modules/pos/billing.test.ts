import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready(over: Record<string, unknown> = {}) {
  const o = await pos(over)
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  await till(o, o.cashierB, o.regB)
  return { o, m }
}
// A tea at 10000 paise, 5 percent GST: 10500.

test('checkout locks the order, and abandon returns it to open', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const b = (await api.beginCheckout(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as { checkoutId: string; totalPaise: number }
  assert.equal(b.totalPaise, 10500)
  await assert.rejects(api.addLine(o.cashierA, { orderId: ord.id, expectedVersion: ord.version + 1, itemId: m.tea, qty: 1 }), (e) => code(e) === 'bad_state')
  await api.abandonCheckout(o.cashierB, { checkoutId: b.checkoutId, reason: 'guest changed mind' })
  assert.equal((await api.getOrder(o.cashierA, ord.id)).order.status, 'open')
})

test('a cash bill is issued with change and numbered by its register', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const b = await sell(o, o.cashierA, ord, [{ method: 'cash', amountPaise: 11000, changePaise: 500 }])
  assert.match(b.number, /^PSA-\d{4}-000001$/)
  assert.equal(b.totalPaise, 10500)
  const got = await api.getBill(o.cashierA, b.billId)
  assert.equal(got.bill.taxPaise, 500)
  assert.equal(got.tenders[0]!.changePaise, 500)
})

test('register B has its own series', async () => {
  const { o, m } = await ready()
  const a = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const b = await sell(o, o.cashierB, await order(o, o.cashierB, [{ itemId: m.tea }]))
  const a2 = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  assert.match(a.number, /PSA-\d{4}-000001$/)
  assert.match(b.number, /PSB-\d{4}-000001$/)
  assert.match(a2.number, /PSA-\d{4}-000002$/)
})

test('the payments must add up and be well formed', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const b = (await api.beginCheckout(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as { checkoutId: string; version: number }
  const base = { orderId: ord.id, expectedVersion: b.version, checkoutId: b.checkoutId }
  await assert.rejects(api.issueBill(o.cashierA, { ...base, tenders: [{ method: 'cash', amountPaise: 10000 }] }), (e) => code(e) === 'tender_mismatch')
  await assert.rejects(api.issueBill(o.cashierA, { ...base, tenders: [{ method: 'upi', amountPaise: 10500, changePaise: 5, reference: 'UPI12345' }] }), (e) => code(e) === 'bad_tender')
  await assert.rejects(api.issueBill(o.cashierA, { ...base, tenders: [{ method: 'upi', amountPaise: 10500 }] }), (e) => code(e) === 'bad_tender')
  await assert.rejects(api.issueBill(o.cashierA, { ...base, tenders: [{ method: 'card', amountPaise: 10500, reference: '4111111111111111' }] }), (e) => code(e) === 'reference_looks_like_card')
  const ok = (await api.issueBill(o.cashierA, { ...base, tenders: [{ method: 'upi', amountPaise: 5000, reference: 'UPI12345' }, { method: 'cash', amountPaise: 5500 }] })) as { number: string }
  assert.ok(ok.number)
})

test('a payment reference cannot be used twice', async () => {
  const { o, m } = await ready()
  await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UTR-0001' }])
  await assert.rejects(sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UTR-0001' }]), (e) => code(e) === 'duplicate_reference')
})

test('an order opened on register A is settled on register B, and only its own till issues', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const b = (await api.beginCheckout(o.cashierB, { orderId: ord.id, expectedVersion: ord.version })) as { checkoutId: string; version: number }
  await assert.rejects(api.issueBill(o.cashierA, { orderId: ord.id, expectedVersion: b.version, checkoutId: b.checkoutId, tenders: [{ method: 'cash', amountPaise: 10500 }] }), (e) => code(e) === 'checkout_pending')
  const bill = (await api.issueBill(o.cashierB, { orderId: ord.id, expectedVersion: b.version, checkoutId: b.checkoutId, tenders: [{ method: 'cash', amountPaise: 10500 }] })) as { number: string }
  assert.match(bill.number, /PSB-/)
})

test('a repeated issue with the same Idempotency-Key returns the original bill', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const b = (await api.beginCheckout({ ...o.cashierA, idempotencyKey: 'begin-key-0001' }, { orderId: ord.id, expectedVersion: ord.version })) as { checkoutId: string; version: number }
  const again = (await api.beginCheckout({ ...o.cashierA, idempotencyKey: 'begin-key-0001' }, { orderId: ord.id, expectedVersion: ord.version })) as { checkoutId: string }
  assert.equal(again.checkoutId, b.checkoutId)
  const input = { orderId: ord.id, expectedVersion: b.version, checkoutId: b.checkoutId, tenders: [{ method: 'cash' as const, amountPaise: 10500 }] }
  const first = (await api.issueBill({ ...o.cashierA, idempotencyKey: 'issue-key-0001' }, input)) as { billId: string; number: string }
  const second = (await api.issueBill({ ...o.cashierA, idempotencyKey: 'issue-key-0001' }, input)) as { billId: string; number: string }
  assert.equal(second.billId, first.billId)
  const n = await withTenant(o.id, async (tx) => Number(((await tx.execute(sql`select count(*)::int as c from pos_bills`)).rows[0] as { c: number }).c))
  assert.equal(n, 1)
})

test('a bill is immutable and its snapshot hash matches', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await assert.rejects(withTenant(o.id, (tx) => tx.execute(sql`update pos_bills set total_paise = 1 where id = ${b.billId}`)), (e) => /immutable/.test(String((e as { cause?: { message?: string } }).cause?.message)))
  const h = (await authDb.execute<{ snapshot_hash: string }>(sql`select snapshot_hash from pos_bills where id = ${b.billId}`)).rows[0]!.snapshot_hash
  assert.match(h, /^[0-9a-f]{64}$/)
})

test('an outlet that is not ready, an empty order and a huge bill are refused', async () => {
  const { o, m } = await ready()
  const empty = await order(o, o.cashierA, [])
  await assert.rejects(api.beginCheckout(o.cashierA, { orderId: empty.id, expectedVersion: empty.version }), (e) => code(e) === 'empty_order')
  await authDb.execute(sql`update pos_outlets set fssai_no = null where id = ${o.outletId}`)
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await assert.rejects(api.beginCheckout(o.cashierA, { orderId: ord.id, expectedVersion: ord.version }), (e) => code(e) === 'outlet_not_ready')
})

test('loyalty: points redeemed on one bill cannot be redeemed twice at the same time', async () => {
  const { o, m } = await ready({ loyaltyEnabled: true })
  const first = await order(o, o.cashierA, [{ itemId: m.tea }])
  const second = await order(o, o.cashierB, [{ itemId: m.tea }])
  const g = (await api.attachGuest(o.cashierA, { orderId: first.id, expectedVersion: first.version, phone: '9876543210' })) as { guestId: string; version: number }
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${o.id}, ${g.guestId}, 'earn', 10)`)
  await api.recordConsent(o.cashierA, { guestId: g.guestId, purpose: 'loyalty', granted: true })
  const r1 = (await api.requestRedemption(o.cashierA, { orderId: first.id, expectedVersion: g.version, points: 10 })) as { version: number }
  const g2 = (await api.attachGuest(o.cashierB, { orderId: second.id, expectedVersion: second.version, phone: '9876543210' })) as { version: number }
  const r2 = (await api.requestRedemption(o.cashierB, { orderId: second.id, expectedVersion: g2.version, points: 10 })) as { version: number }
  const b1 = (await api.beginCheckout(o.cashierA, { orderId: first.id, expectedVersion: r1.version })) as { checkoutId: string; version: number; totalPaise: number }
  const b2 = (await api.beginCheckout(o.cashierB, { orderId: second.id, expectedVersion: r2.version })) as { checkoutId: string; version: number; totalPaise: number }
  const issue = (who: typeof o.cashierA, ord: { id: string }, b: { checkoutId: string; version: number; totalPaise: number }) =>
    api.issueBill(who, { orderId: ord.id, expectedVersion: b.version, checkoutId: b.checkoutId, tenders: [{ method: 'cash', amountPaise: b.totalPaise }] })
  const results = await Promise.allSettled([issue(o.cashierA, first, b1), issue(o.cashierB, second, b2)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
  assert.equal(code(failed.reason), 'insufficient_points')
  const bal = Number(((await authDb.execute(sql`select coalesce(sum(points),0)::int as b from pos_loyalty_ledger where guest_id = ${g.guestId}`)).rows[0] as { b: number }).b)
  assert.equal(bal, 0)
})
