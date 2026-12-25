import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { addCurrency, setRate } from '@campusos/module-finance/api'
import * as api from './api'
import { receiptMailer } from './api/receipt-email'
import { entry, ready as offlineDesk, upload } from './offline-support.test'
import { menu, order, pos, sell, since, actions, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready() {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  await till(o, o.cashierB, o.regB)
  return { o, m }
}
type Receipt = { copyNo: number; duplicate: boolean; number: string; tenders: { referenceLast4: string | null }[]; totalPaise: number; lines: unknown[] }

test('the first receipt print is the original and the second is DUPLICATE', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const one = (await api.printReceipt(o.cashierA, { billId: b.billId })) as Receipt
  const two = (await api.printReceipt(o.cashierA, { billId: b.billId })) as Receipt
  assert.deepEqual([one.copyNo, one.duplicate, two.copyNo, two.duplicate], [1, false, 2, true])
  assert.equal(one.number, b.number)
})

test('a cashier cannot print another session bill but a manager can', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await assert.rejects(api.printReceipt(o.cashierB, { billId: b.billId }), (e) => code(e) === 'forbidden')
  await api.printReceipt(o.managerA, { billId: b.billId })
})

test('the estimate never carries a number and says it is not a tax invoice', async () => {
  const { o, m } = await ready()
  const businessDate = '2026-01-31'
  await authDb.execute(sql`update pos_sessions set business_date = ${businessDate} where institution_id = ${o.id}`)
  await addCurrency(o.admin, { code: 'USD', name: 'US dollar' })
  await setRate(o.admin, { currency: 'USD', on: businessDate, rate: '2' })
  await setRate(o.admin, { currency: 'USD', on: '2026-02-01', rate: '3' })
  await authDb.execute(sql`update finance_parties set currency = 'USD' where id = (select walkin_party_id from pos_outlets where id = ${o.outletId})`)
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const e = (await api.printEstimate(o.cashierA, { orderId: ord.id })) as unknown as Record<string, unknown>
  assert.equal(e.notATaxInvoice, true)
  assert.ok(!('number' in e))
  assert.match(String(e.label), /NOT A TAX INVOICE/)
  assert.equal(e.previewTotalPaise, 21000)
})

test('a UPI reference prints as its last four characters', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UTR-ABCD1234' }])
  const r = (await api.printReceipt(o.cashierA, { billId: b.billId })) as Receipt
  assert.equal(r.tenders[0]!.referenceLast4, '1234')
  assert.ok(!JSON.stringify(r).includes('UTR-ABCD'))
})

test('a KOT reprint is DUPLICATE', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const s = (await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })) as { kots: { id: string }[] }
  assert.equal(((await api.printKot(o.cashierA, { kotId: s.kots[0]!.id })) as { duplicate: boolean }).duplicate, false)
  assert.equal(((await api.printKot(o.cashierA, { kotId: s.kots[0]!.id })) as { duplicate: boolean }).duplicate, true)
})

test('the e-mail request stores the address once per bill and the body has the total and number', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const from = await since()
  const r1 = (await api.queueReceiptEmail(o.cashierA, { billId: b.billId, address: 'Guest@Example.com' })) as { requestId: string }
  await assert.rejects(api.queueReceiptEmail(o.cashierA, { billId: b.billId, address: 'another@example.com' }), (e) => code(e) === 'receipt_email_already_requested')
  await withTenant(o.id, (tx) => receiptMailer.mark(tx, o.id, r1.requestId, false))
  const r2 = (await api.queueReceiptEmail(o.cashierA, { billId: b.billId, address: 'other@example.com' })) as { requestId: string }
  assert.equal(r1.requestId, r2.requestId)
  const body = await withTenant(o.id, (tx) => receiptMailer.body(tx, o.id, r1.requestId))
  assert.equal(body.to, 'other@example.com')
  assert.equal(body.subject, `Receipt ${b.number}`)
  assert.match(body.text, /Rs 105\.00/)
  assert.ok(body.text.includes(b.number))
  await withTenant(o.id, (tx) => receiptMailer.mark(tx, o.id, r1.requestId, true))
  await assert.rejects(api.queueReceiptEmail(o.cashierA, { billId: b.billId, address: 'another@example.com' }), (e) => code(e) === 'receipt_email_already_requested')
  assert.equal(Number(((await authDb.execute(sql`select count(*)::int as c from pos_receipt_emails where bill_id = ${b.billId} and status = 'sent'`)).rows[0] as { c: number }).c), 1)
  const trail = await authDb.execute<{ detail: unknown; reason: string }>(sql`select detail, reason from audit_log where institution_id = ${o.id} and module_id = 'pos' and action = 'pos.receipt_emailed'`)
  assert.ok(!JSON.stringify(trail.rows).includes('example.com'))
  assert.deepEqual(await actions(o, from), ['pos.receipt_emailed', 'pos.receipt_emailed'])
})

test('a bad address is refused', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await assert.rejects(api.queueReceiptEmail(o.cashierA, { billId: b.billId, address: 'not an address' }))
})

test('an offline bill prints its check code and net, and says duplicate at once (P2-24b)', async () => {
  const { o, m, d } = await offlineDesk()
  const e = entry(d, [{ itemId: m.tea }])
  await upload(d, [e])
  type Offline = Receipt & { offline: { checkCode: string } | null; netPaise: number }
  const printed = (await api.printReceipt(o.cashierA, { billId: e.id })) as Offline
  assert.deepEqual([printed.duplicate, printed.offline, printed.netPaise], [true, { checkCode: e.hash.slice(0, 8) }, e.totals.netPaise])
  const online = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const plain = (await api.printReceipt(o.cashierA, { billId: online.billId })) as Offline
  assert.deepEqual([plain.offline, plain.netPaise], [null, 10000])
})
