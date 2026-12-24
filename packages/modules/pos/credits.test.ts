import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { createItem, createStockEntry, createWarehouse, outstandingOf, stockBalance, trialBalance } from '@campusos/module-finance/api'
import * as api from './api'
import { menu, order, pos, sell, till, waitingOn } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready(over: Record<string, unknown> = {}) {
  const o = await pos(over)
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  return { o, m }
}
const q = <T,>(id: string, query: ReturnType<typeof sql>) => withTenant(id, async (tx) => (await tx.execute(query)).rows as T[])
type Lines = { id: string; qtyMilli: number }[]
const billLines = async (o: { id: string }, billId: string) => q<{ id: string; qtyMilli: number }>(o.id, sql`select id, qty_milli as "qtyMilli" from pos_bill_lines where bill_id = ${billId} order by seq`)
const approved = async (o: Awaited<ReturnType<typeof pos>>, billId: string, lines: { billLineId: string; qtyMilli: number }[], requester = o.cashierA, decider = o.managerA) => {
  const r = (await api.requestApproval(requester, { kind: 'credit', targetId: billId, reason: 'guest complaint', lines })) as { approvalId: string }
  await api.decideApproval(decider, { approvalId: r.approvalId, decision: 'approve' })
  return r.approvalId
}
const credit = (o: Awaited<ReturnType<typeof pos>>, who: typeof o.cashierA, billId: string, lines: { billLineId: string; qtyMilli: number }[], approvalId: string, method: 'cash' | 'upi' | 'card' = 'cash', extra: Record<string, unknown> = {}) =>
  api.createCredit(who, { billId, lines, reason: 'guest complaint about the tea', approvalId, refundMethod: method, restock: false, ...extra }) as Promise<{ creditId: string; number: string; refundId: string; totalPaise: number }>

test('a full credit returns tax, income and the receipt and the books balance', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }]))
  const ls = (await billLines(o, b.billId)) as unknown as Lines
  const lines = ls.map((l) => ({ billLineId: l.id, qtyMilli: Number(l.qtyMilli) }))
  const cashierB = o.cashierB
  const approval = await approved(o, b.billId, lines, cashierB, o.managerA)
  const c = await credit(o, o.cashierA, b.billId, lines, approval)
  assert.match(c.number, /^PSAC-\d{4}-000001$/)
  assert.equal(c.totalPaise, b.totalPaise)
  const inv = (await q<{ id: string }>(o.id, sql`select id from finance_invoices where number = ${b.number}`))[0]!
  assert.equal((await withTenant(o.id, (tx) => outstandingOf(tx, inv.id))).paise, 0)
  const [allocation] = await q<{ invoiceId: string; amount: number }>(o.id, sql`
    select a.invoice_id as "invoiceId", a.amount_fc::int as amount from finance_payment_allocations a
    join finance_invoices i on i.id = a.invoice_id join finance_payments p on p.id = a.payment_id
    where i.number = ${c.number} and p.kind = 'pay' and p.docstatus = 'submitted'`)
  assert.ok(allocation)
  assert.equal(allocation.amount, c.totalPaise)
  assert.equal((await withTenant(o.id, (tx) => outstandingOf(tx, allocation.invoiceId))).paise, 0)
  await assert.rejects(withTenant(o.id, (tx) => tx.execute(sql`
    insert into finance_party_ledger (institution_id, party_id, side, account_id, voucher_type, voucher_id, against_id,
      posting_date, currency, amount_fc, amount_paise)
    select institution_id, party_id, side, account_id, voucher_type, voucher_id, against_id, posting_date, currency, 1, 1
    from finance_party_ledger where voucher_id = ${allocation.invoiceId} and against_id = ${allocation.invoiceId}`)),
  (e) => (e as { cause?: { constraint?: string } }).cause?.constraint === 'finance_party_ledger_oversettled')
  const tb = await trialBalance(o.admin, {})
  assert.equal(tb.debitPaise, tb.creditPaise)
  const out = (await q<{ s: number }>(o.id, sql`select coalesce(sum(l.credit_paise - l.debit_paise), 0)::int as s from finance_journal_lines l join finance_accounts a on a.id = l.account_id where a.purpose = 'gst_output'`))[0]!.s
  assert.equal(out, 0)
  const posts = await q<{ status: string }>(o.id, sql`select status from pos_postings order by created_at`)
  assert.deepEqual(posts.map((p) => p.status), ['posted', 'posted', 'posted'])
})

test('crediting a stock-linked line keeps the bill SAC on the posted return', async () => {
  const { o } = await ready()
  const { id: warehouseId } = await createWarehouse(o.admin, { code: 'POS', name: 'Cafe stock' })
  const { id: financeItemId } = await createItem(o.accounts, { code: 'TEA', name: 'Tea', uom: 'Nos', hsnSac: '0902' })
  await createStockEntry(o.accounts, { kind: 'receipt', lines: [{ itemId: financeItemId, toWarehouseId: warehouseId, qty: '10', rate: '15' }], submit: true })
  await api.saveOutlet(o.admin, { id: o.outletId, code: 'CAFE', name: 'Test Cafe', fsaiNo: '12345678901234', taxTemplateId: o.templateId, warehouseId })
  const { id: itemId } = await api.saveItem(o.admin, { code: 'PKT', name: 'Tea packet', category: 'Drinks', pricePaise: 10000, stationId: o.kit, financeItemId, hsnSac: '996331' }) as { id: string }

  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId, qty: 2 }]))
  assert.equal(b.postingState, 'posted')
  const stock = async () => (await stockBalance(o.admin, { itemId: financeItemId, warehouseId }))[0]?.qtyMilli
  assert.equal(await stock(), 8000)
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const c = await credit(o, o.cashierA, b.billId, lines, await approved(o, b.billId, lines), 'cash', { restock: true })
  assert.equal(c.totalPaise, 10500)
  const returns = await q(o.id, sql`select l.hsn_sac as sac, l.warehouse_id as warehouse
    from finance_invoice_lines l join finance_invoices i on i.id = l.invoice_id
    where i.source_module = 'pos' and i.source_ref = ${'credit:' + c.creditId} and i.is_return and i.docstatus = 'submitted'`)
  assert.deepEqual(returns, [{ sac: '996331', warehouse: warehouseId }])
  assert.equal(await stock(), 9000)
  const tb = await trialBalance(o.admin, {})
  assert.equal(tb.debitPaise, tb.creditPaise)
})

test('a credit reason containing a card number is refused before audit', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const approvalId = await approved(o, b.billId, lines)
  await assert.rejects(credit(o, o.cashierA, b.billId, lines, approvalId, 'cash', { reason: 'Refund card 5500 0000 0000 0004' }),
    (e) => code(e) === 'reference_looks_like_card')
  assert.deepEqual(await q(o.id, sql`select id from pos_credit_notes where bill_id = ${b.billId}`), [])
  assert.deepEqual((await authDb.execute(sql`select id from audit_log where institution_id = ${o.id} and action = 'pos.credit_issued'`)).rows, [])
  await credit(o, o.cashierA, b.billId, lines, approvalId)
})

test('a partial credit leaves the rest and a credit above the billed quantity is refused', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }]))
  const [line] = await billLines(o, b.billId)
  const l1 = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const c1 = await credit(o, o.cashierA, b.billId, l1, await approved(o, b.billId, l1))
  assert.equal(c1.totalPaise, 10500)
  const l2 = [{ billLineId: line!.id, qtyMilli: 1500 }]
  await assert.rejects(credit(o, o.cashierA, b.billId, l2, await approved(o, b.billId, l2)), (e) => code(e) === 'credit_exceeds')
  const l3 = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const c3 = await credit(o, o.cashierA, b.billId, l3, await approved(o, b.billId, l3))
  assert.match(c3.number, /000002$/)
})

test('a credit needs an approval from another person and the approver cannot record it', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  await assert.rejects(credit(o, o.cashierA, b.billId, lines, '00000000-0000-4000-8000-000000000000'), (e) => code(e) === 'approval_expired')
  const approval = await approved(o, b.billId, lines)
  // managerA approved; managerA recording the credit is refused.
  await till(o, o.managerA, o.regB)
  await assert.rejects(credit(o, o.managerA, b.billId, lines, approval), (e) => code(e) === 'same_person')
})

test('two concurrent credits cannot exceed a line', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const a1 = await approved(o, b.billId, lines)
  const a2 = await approved(o, b.billId, lines)
  const results = await Promise.allSettled([credit(o, o.cashierA, b.billId, lines, a1), credit(o, o.cashierA, b.billId, lines, a2)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  void waitingOn
})

test('refund must use a tender method of the bill', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  await assert.rejects(credit(o, o.cashierA, b.billId, lines, await approved(o, b.billId, lines), 'upi', { reference: 'RFND-1234' }), (e) => code(e) === 'refund_method')
})

test('a digital refund is pending until settled and then posts', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'UTR-9001' }])
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const c = await credit(o, o.cashierA, b.billId, lines, await approved(o, b.billId, lines), 'upi')
  assert.equal((await q<{ status: string }>(o.id, sql`select status from pos_refunds where id = ${c.refundId}`))[0]!.status, 'pending_external')
  await assert.rejects(api.settleRefund(o.cashierA, { refundId: c.refundId, reference: 'RFND-1234' }), (e) => code(e) === 'not_manager')
  await api.settleRefund(o.managerB, { refundId: c.refundId, reference: 'RFND-1234' })
  const p = await q<{ status: string }>(o.id, sql`select status from pos_postings where source_kind = 'refund'`)
  assert.deepEqual(p.map((x) => x.status), ['posted'])
})

test('digital refund references reject card-like values on issue and settlement', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'upi', reference: 'SALE-1234' }])
  const lines = (await billLines(o, b.billId)).map((l) => ({ billLineId: l.id, qtyMilli: Number(l.qtyMilli) }))
  const approvalId = await approved(o, b.billId, lines)
  await assert.rejects(credit(o, o.cashierA, b.billId, lines, approvalId, 'upi', { reference: '4111111111111111' }),
    (e) => code(e) === 'reference_looks_like_card')
  const separated = ['-', '/', '_', ' '].map((separator) => ['5500', '0000', '0000', '0004'].join(separator))
  for (const reference of separated) {
    await assert.rejects(credit(o, o.cashierA, b.billId, lines, approvalId, 'upi', { reference }),
      (e) => code(e) === 'reference_looks_like_card')
  }
  const c = await credit(o, o.cashierA, b.billId, lines, approvalId, 'upi')
  await assert.rejects(api.settleRefund(o.managerB, { refundId: c.refundId, reference: '5500000000000004' }),
    (e) => code(e) === 'reference_looks_like_card')
  for (const reference of separated) {
    await assert.rejects(api.settleRefund(o.managerB, { refundId: c.refundId, reference }),
      (e) => code(e) === 'reference_looks_like_card')
  }
  await assert.rejects(api.settleRefund(o.managerA, { refundId: c.refundId, reference: 'RFND-1234' }),
    (e) => code(e) === 'same_person')
  await api.settleRefund(o.managerB, { refundId: c.refundId, reference: 'RFND-1234' })
})

test('a credit issued at another till stays in the bill register series', async () => {
  const { o, m } = await ready()
  await till(o, o.cashierB, o.regB)
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const lines = (await billLines(o, b.billId)).map((l) => ({ billLineId: l.id, qtyMilli: Number(l.qtyMilli) }))
  const c = await credit(o, o.cashierB, b.billId, lines, await approved(o, b.billId, lines))
  assert.match(c.number, /^PSAC-\d{4}-000001$/)
  const [row] = await q(o.id, sql`select c.register_id as "seriesRegister", s.register_id as "issuingRegister"
    from pos_credit_notes c join pos_sessions s on s.id = c.session_id where c.id = ${c.creditId}`)
  assert.deepEqual(row, { seriesRegister: o.regA, issuingRegister: o.regB })
})

test('a cash refund lowers expected cash', async () => {
  const { o, m } = await ready()
  const s = (await api.getSession(o.cashierA)).session as { id: string }
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const before = await withTenant(o.id, (tx) => api.expectedCash(tx, s.id))
  await credit(o, o.cashierA, b.billId, lines, await approved(o, b.billId, lines))
  assert.equal(before - (await withTenant(o.id, (tx) => api.expectedCash(tx, s.id))), 10500)
})

test('a credit on an unposted bill is refused', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await authDb.execute(sql`update pos_postings set status = 'pending', posted_at = null where id = ${b.postingId}`)
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  await assert.rejects(credit(o, o.cashierA, b.billId, lines, await approved(o, b.billId, lines)), (e) => code(e) === 'bill_not_posted')
})

test('loyalty: a full credit reverses earned points; two partial credits reverse the same total, never more', async () => {
  const { o, m } = await ready({ loyaltyEnabled: true, earnPointsPer100Rupees: 10 })
  const ord = await order(o, o.cashierA, [{ itemId: m.tea, qty: 2 }])
  const g = (await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone: '9876543210' })) as { guestId: string; version: number }
  await api.recordConsent(o.cashierA, { guestId: g.guestId, purpose: 'loyalty', granted: true })
  const b = await sell(o, o.cashierA, { id: ord.id, version: g.version })
  const bal = async () => Number((await q<{ b: number }>(o.id, sql`select coalesce(sum(points),0)::int as b from pos_loyalty_ledger where guest_id = ${g.guestId}`))[0]!.b)
  assert.equal(await bal(), 20) // net 20000 paise is 200 rupees, 10 points per 100 rupees
  const [line] = await billLines(o, b.billId)
  const half = [{ billLineId: line!.id, qtyMilli: 1000 }]
  await credit(o, o.cashierA, b.billId, half, await approved(o, b.billId, half))
  assert.equal(await bal(), 10)
  await credit(o, o.cashierA, b.billId, half, await approved(o, b.billId, half))
  assert.equal(await bal(), 0)
})

test('the credit series check shows no gaps', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const [line] = await billLines(o, b.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  await credit(o, o.cashierA, b.billId, lines, await approved(o, b.billId, lines))
  const g = await q<{ g: number }>(o.id, sql`select pos_series_gaps as g from pos_series_gaps(${o.outletId}::uuid, 'credit', (select scope from pos_series_counters where series = 'credit' limit 1), ${o.regA}::uuid)`)
  assert.equal(g.length, 0)
})

test('a full credit restores redeemed points and a redemption sale earns none', async () => {
  const { o, m } = await ready({ loyaltyEnabled: true })
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const guest = await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone: '9876543210' }) as { guestId: string; version: number }
  await api.recordConsent(o.cashierA, { guestId: guest.guestId, purpose: 'loyalty', granted: true })
  await authDb.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points) values (${o.id}, ${guest.guestId}, 'earn', 10)`)
  const redemption = await api.requestRedemption(o.cashierA, { orderId: ord.id, expectedVersion: guest.version, points: 10 }) as { version: number }
  const bill = await sell(o, o.cashierA, { id: ord.id, version: redemption.version })
  const [line] = await billLines(o, bill.billId)
  const lines = [{ billLineId: line!.id, qtyMilli: 1000 }]
  const note = await credit(o, o.cashierA, bill.billId, lines, await approved(o, bill.billId, lines))

  const ledger = await q(o.id, sql`select kind, points, credit_id from pos_loyalty_ledger where bill_id = ${bill.billId} order by kind`)
  assert.deepEqual(ledger, [{ kind: 'redeem', points: -10, credit_id: null }, { kind: 'restore_redeem', points: 10, credit_id: note.creditId }])
})
