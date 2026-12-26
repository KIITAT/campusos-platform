import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  accountFor,
  addCurrency,
  createItem,
  createParty,
  listFiscalYears,
  loadIndiaPreset,
  localToday,
  fiscalBounds,
  saveInvoice,
  saveOrder,
  savePayment,
  saveReceipt,
  submitInvoice,
  submitOrder,
  submitReceipt,
  updateSettings,
  type Actor,
} from './api'

/**
 * NEW-2737, NEW-2738: while nothing is posted, whatever numbers a document or turns it into the base currency waits
 * for a save of the settings under way. Each test holds such a save and reads what the document came to.
 */

let n = 0
const SLUG = 'fin-locks-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** Books in rupees with nothing posted, which can also keep dollars (two places) and Kuwaiti dinars (three). */
async function books() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Lock College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const [u] = await authDb.insert(users).values({ email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' }).returning({ id: users.id })
  const admin: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  await loadIndiaPreset(admin)
  await addCurrency(admin, { code: 'USD', name: 'US dollar', minorUnits: 2 })
  await addCurrency(admin, { code: 'KWD', name: 'Kuwaiti dinar', minorUnits: 3 })
  await addCurrency(admin, { code: 'INR', name: 'Indian rupee', minorUnits: 2 })
  const party = (await createParty(admin, { code: 'BOTH', name: 'Buyer and seller', isCustomer: true, isSupplier: true })).id
  const item = (await createItem(admin, { code: 'CHAIR', name: 'Chair' })).id
  const [bank, today] = await withTenant(id, async (tx) => [await accountFor(tx, id, 'bank'), await localToday(tx, id)])
  return { id, admin, party, item, bank, today }
}

const pause = () => new Promise((r) => setTimeout(r, 750))

/** Holds a save of the settings just before it commits, and gives back the way to let it go. */
async function heldSave(admin: Actor, change: object) {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let taken!: () => void
  const locked = new Promise<void>((r) => (taken = r))
  // The save writes the audit log after everything else.
  const blocker = authDb.transaction(async (tx) => {
    await tx.execute(sql`lock table audit_log in exclusive mode`)
    taken()
    await held
  })
  await locked
  const saver = updateSettings(admin, change)
  await pause()
  return async () => {
    release()
    await Promise.all([blocker, saver])
  }
}

/** Runs `act` beside a held save, and gives back what it came to once the save is through. */
async function beside<T>(admin: Actor, change: object, act: () => Promise<T>): Promise<T> {
  const finish = await heldSave(admin, change)
  const doing = act()
  doing.catch(() => {})
  try {
    await pause()
  } finally {
    await finish()
  }
  return doing
}

const one = async <T>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows[0] as T
// Ten dollars at 80 to the dinar is 800 dinars: 800,000 fils. Read as rupees it would be 80,000.
const FILS = 800_000
const dollars = { currency: 'USD', exchangeRate: '80' }

test('a goods receipt submitted beside a save of the base currency is valued in the new one (NEW-2737)', async () => {
  const c = await books()
  const receipt = (await saveReceipt(c.admin, { kind: 'purchase_receipt', partyId: c.party, postingDate: c.today, ...dollars, lines: [{ itemId: c.item, qty: '1', rate: '10' }] })) as { id: string }
  await beside(c.admin, { baseCurrency: 'KWD' }, () => submitReceipt(c.admin, { receiptId: receipt.id }))
  const moved = await one<{ v: number }>(sql`select sum(value_change_paise)::int as v from finance_stock_ledger where institution_id = ${c.id}`)
  assert.equal(moved.v, FILS)
})

test('an order saved beside a save of the base currency is totalled in the new one (NEW-2737)', async () => {
  const c = await books()
  const { id } = (await beside(c.admin, { baseCurrency: 'KWD' }, () =>
    saveOrder(c.admin, { kind: 'purchase_order', partyId: c.party, postingDate: c.today, ...dollars, lines: [{ itemId: c.item, qty: '1', rate: '10' }] }))) as { id: string }
  assert.equal((await one<{ v: number }>(sql`select total_paise::int as v from finance_orders where id = ${id}`)).v, FILS)
})

const sale = (c: Awaited<ReturnType<typeof books>>) =>
  ({ kind: 'sales' as const, partyId: c.party, postingDate: c.today, ...dollars, lines: [{ description: 'Fee', qty: '1', rate: '10' }] })
const totalOf = async (id: string) => (await one<{ v: number }>(sql`select total_paise::int as v from finance_invoices where id = ${id}`)).v

test('an invoice submitted beside a save of the base currency is posted in the new one (NEW-2738)', async () => {
  const c = await books()
  const { id } = (await saveInvoice(c.admin, sale(c))) as { id: string }
  await beside(c.admin, { baseCurrency: 'KWD' }, () => submitInvoice(c.admin, { invoiceId: id }))
  assert.equal(await totalOf(id), FILS)
})

test('an invoice drafted beside a save of the base currency is totalled in the new one (NEW-2738)', async () => {
  const c = await books()
  const { id } = (await beside(c.admin, { baseCurrency: 'KWD' }, () => saveInvoice(c.admin, sale(c)))) as { id: string }
  assert.equal(await totalOf(id), FILS)
})

test('a payment entered beside a save of the base currency is posted in the new one (NEW-2738)', async () => {
  const c = await books()
  const { id } = (await beside(c.admin, { baseCurrency: 'KWD' }, () =>
    savePayment(c.admin, { kind: 'receive', partyId: c.party, postingDate: c.today, accountId: c.bank, amount: '10', ...dollars, submit: true }))) as { id: string }
  assert.equal((await one<{ v: number }>(sql`select amount_paise::int as v from finance_payments where id = ${id}`)).v, FILS)
})

test('an order numbered beside a save of the start month takes the year of the new one (NEW-2738)', async () => {
  const c = await books()
  const { id } = (await saveOrder(c.admin, { kind: 'purchase_order', partyId: c.party, postingDate: c.today, lines: [{ itemId: c.item, qty: '1', rate: '10' }] })) as { id: string }
  // The April year is there already, so that nothing but the numbering has a reason to wait.
  await listFiscalYears(c.admin)
  const out = (await beside(c.admin, { fiscalYearStartMonth: 1 }, () => submitOrder(c.admin, { orderId: id }))) as { number: string }
  assert.ok(out.number.startsWith(`PO/${fiscalBounds(1, c.today).short}/`), out.number)
})
