import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  accountFor,
  addCurrency,
  createItem,
  createParty,
  loadIndiaPreset,
  localToday,
  receiptFromOrder,
  saveInvoice,
  saveOrder,
  savePayment,
  saveReceipt,
  setRate,
  submitInvoice,
  submitOrder,
  submitPayment,
  submitReceipt,
  updateSettings,
  type Actor,
} from './api'

/**
 * NEW-2740: a draft made before the base currency was changed keeps its old currency at a rate of 1. Submitting it
 * would post one of the old currency as one of the new.
 */

let n = 0
const SLUG = 'fin-rate1-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function books() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Rate College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const [u] = await authDb.insert(users).values({ email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' }).returning({ id: users.id })
  const admin: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  await loadIndiaPreset(admin)
  await addCurrency(admin, { code: 'USD', name: 'US dollar', minorUnits: 2 })
  await addCurrency(admin, { code: 'INR', name: 'Indian rupee', minorUnits: 2 })
  const party = (await createParty(admin, { code: 'BOTH', name: 'Buyer and seller', isCustomer: true, isSupplier: true })).id
  const item = (await createItem(admin, { code: 'CHAIR', name: 'Chair' })).id
  const [bank, today] = await withTenant(id, async (tx) => [await accountFor(tx, id, 'bank'), await localToday(tx, id)])
  return { id, admin, party, item, bank, today }
}

const refused = /open the draft and set the rate/
const stock = (c: Awaited<ReturnType<typeof books>>) => [{ itemId: c.item, qty: '1', rate: '100' }]

/** One draft of each kind, all in rupees, made while rupees are the base currency. */
async function drafts(c: Awaited<ReturnType<typeof books>>) {
  const invoice = (await saveInvoice(c.admin, { kind: 'sales', partyId: c.party, postingDate: c.today, currency: 'INR', lines: [{ description: 'Fee', qty: '1', rate: '8300' }] })) as { id: string }
  const order = (await saveOrder(c.admin, { kind: 'purchase_order', partyId: c.party, postingDate: c.today, currency: 'INR', lines: stock(c) })) as { id: string }
  const receipt = (await saveReceipt(c.admin, { kind: 'purchase_receipt', partyId: c.party, postingDate: c.today, currency: 'INR', lines: stock(c) })) as { id: string }
  const payment = (await savePayment(c.admin, { kind: 'receive', partyId: c.party, postingDate: c.today, accountId: c.bank, currency: 'INR', amount: '8300' })) as { id: string }
  return { invoice: invoice.id, order: order.id, receipt: receipt.id, payment: payment.id }
}

const posted = async (id: string) =>
  Number((await authDb.execute<{ n: number }>(sql`select count(*)::int as n from finance_journal_entries where institution_id = ${id}`)).rows[0]!.n)

test('a draft in what is now a foreign currency is not submitted at a rate of 1 (NEW-2740)', async () => {
  const c = await books()
  const d = await drafts(c)
  await updateSettings(c.admin, { baseCurrency: 'USD' })
  await assert.rejects(submitInvoice(c.admin, { invoiceId: d.invoice }), refused)
  await assert.rejects(submitOrder(c.admin, { orderId: d.order }), refused)
  await assert.rejects(submitReceipt(c.admin, { receiptId: d.receipt }), refused)
  await assert.rejects(submitPayment(c.admin, { paymentId: d.payment }), refused)
  assert.equal(await posted(c.id), 0)
  // With the rate set on the draft it goes through.
  await saveInvoice(c.admin, { invoiceId: d.invoice, kind: 'sales', partyId: c.party, postingDate: c.today, currency: 'INR', exchangeRate: '0.012', lines: [{ description: 'Fee', qty: '1', rate: '8300' }], submit: true })
  assert.equal(await posted(c.id), 1)
})

test('a payment submitted beside a save of the base currency is refused at a rate of 1 (NEW-2738, NEW-2740)', async () => {
  const c = await books()
  const { payment } = await drafts(c)
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let taken!: () => void
  const locked = new Promise<void>((r) => (taken = r))
  const blocker = authDb.transaction(async (tx) => {
    await tx.execute(sql`lock table audit_log in exclusive mode`)
    taken()
    await held
  })
  await locked
  const saver = updateSettings(c.admin, { baseCurrency: 'USD' })
  await new Promise((r) => setTimeout(r, 750))
  const submit = assert.rejects(submitPayment(c.admin, { paymentId: payment }), refused)
  await new Promise((r) => setTimeout(r, 750))
  release()
  await Promise.all([blocker, saver])
  await submit
})

test('goods against an order that carries a rate of 1 take the rate of their own day (NEW-2740)', async () => {
  const c = await books()
  const { order } = await drafts(c)
  // Submitting an order posts nothing, so the base currency can still change after it.
  await submitOrder(c.admin, { orderId: order })
  await updateSettings(c.admin, { baseCurrency: 'USD' })
  await setRate(c.admin, { currency: 'INR', on: c.today, rate: '0.012' })
  const grn = (await receiptFromOrder(c.admin, { orderId: order, postingDate: c.today })) as { id: string }
  await submitReceipt(c.admin, { receiptId: grn.id })
  const [row] = (await authDb.execute<{ v: number }>(sql`select sum(value_change_paise)::int as v from finance_stock_ledger where institution_id = ${c.id}`)).rows
  assert.equal(Number(row!.v), 120)
})
