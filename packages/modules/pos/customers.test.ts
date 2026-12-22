import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import { createParty } from '@campusos/module-finance/api'
import * as api from './api'
import { menu, order, pos, sell, till } from './test-support.test'

const is = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const GSTIN = '27AAPFU0939F1ZV'
async function ready() {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  return { o, m }
}
const q = async <T>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]

test('a B2B buyer from another state is charged CGST and SGST, and a credit with refund posts', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await assert.rejects(api.setCustomer(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, gstin: '27AAPFU0939F1ZA', name: 'Acme', address: 'Pune' }), is('bad_gstin'))
  const set = (await api.setCustomer(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, gstin: GSTIN, name: 'Acme', address: 'Pune' })) as { version: number }
  const sold = await sell(o, o.cashierA, { id: ord.id, version: set.version })
  assert.equal(sold.postingState, 'posted')
  const [bill] = await q<Record<string, string>>(sql`select buyer_gstin, buyer_state_code, place_of_supply, buyer_party_id, hash_version from pos_bills where id = ${sold.billId}`)
  assert.deepEqual([bill!.buyer_gstin, bill!.buyer_state_code, bill!.place_of_supply, bill!.hash_version], [GSTIN, '27', '29', 2])
  const [party] = await q<{ id: string; code: string }>(sql`select p.id, p.code from finance_invoices i join finance_parties p on p.id = i.party_id join pos_postings x on x.finance_invoice_id = i.id where x.source_id = ${sold.billId}`)
  assert.equal(party!.code, `POSB-${GSTIN}`)
  const got = await api.getBill(o.managerA, sold.billId)
  assert.deepEqual(got.taxes.map((t) => t.component), ['cgst', 'sgst'])
  const lines = got.lines.map((l) => ({ billLineId: l.id as string, qtyMilli: Number(l.qtyMilli) }))
  const asked = (await api.requestApproval(o.cashierA, { kind: 'credit', targetId: sold.billId, reason: 'wrong order served', lines })) as { approvalId: string }
  await api.decideApproval(o.managerA, { approvalId: asked.approvalId, decision: 'approve' })
  const credit = (await api.createCredit(o.cashierA, { billId: sold.billId, lines, reason: 'wrong order served', approvalId: asked.approvalId, refundMethod: 'cash', restock: false })) as { creditId: string; refundId: string }
  const states = await q<{ status: string }>(sql`select status from pos_postings where source_id in (${credit.creditId}, ${credit.refundId}) order by source_kind`)
  assert.deepEqual(states.map((s) => s.status), ['posted', 'posted'])
  const [owed] = await q<{ n: number }>(sql`select coalesce(sum(amount_paise), 0)::int as n from finance_party_ledger where party_id = ${party!.id}`)
  assert.equal(owed!.n, 0)

  // The same GSTIN is the same party.
  const next = await order(o, o.cashierA, [{ itemId: m.tea }])
  await api.setCustomer(o.cashierA, { orderId: next.id, expectedVersion: next.version, gstin: GSTIN, name: 'Acme again', address: 'Pune' })
  assert.equal((await q(sql`select 1 from finance_parties where institution_id = ${o.id} and gstin = ${GSTIN}`)).length, 1)
})

test('a named guest prints and is not stored on the bill', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  const set = (await api.attachGuest(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, phone: '9876543210', name: 'Asha' })) as { guestId: string; version: number }
  const sold = await sell(o, o.cashierA, { id: ord.id, version: set.version })
  const [bill] = await q<{ buyer_name: string | null }>(sql`select buyer_name from pos_bills where id = ${sold.billId}`)
  assert.equal(bill!.buyer_name, null)
  const printed = (await api.printReceipt(o.cashierA, { billId: sold.billId })) as { buyer: unknown }
  assert.deepEqual(printed.buyer, { name: 'Asha' })
  await api.eraseGuest(o.admin, { guestId: set.guestId, reason: 'guest asked for erasure' })
  assert.equal(((await api.printReceipt(o.cashierA, { billId: sold.billId })) as { buyer: unknown }).buyer, null)
})

test('a SEZ GSTIN is refused, and a B2B receipt names the buyer', async () => {
  const { o, m } = await ready()
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await createParty(o.admin, { code: 'SEZ', name: 'Zone Ltd', isCustomer: true, gstin: GSTIN, gstCategory: 'sez', stateCode: '27' })
  await assert.rejects(api.setCustomer(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, gstin: GSTIN, name: 'Acme', address: 'Pune' }), is('bad_gstin'))
  const set = (await api.setCustomer(o.cashierA, { orderId: ord.id, expectedVersion: ord.version, gstin: '29AAGCB7383J1Z4', name: 'Buyer Ltd', address: 'Bengaluru' })) as { version: number }
  const sold = await sell(o, o.cashierA, { id: ord.id, version: set.version })
  const printed = (await api.printReceipt(o.cashierA, { billId: sold.billId })) as { buyer: unknown }
  assert.deepEqual(printed.buyer, { name: 'Buyer Ltd', gstin: '29AAGCB7383J1Z4', address: 'Bengaluru' })
})
