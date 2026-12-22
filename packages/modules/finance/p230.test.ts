import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import type { Role } from '@campusos/module-framework'
import {
  FinanceError,
  accountFor,
  addCurrency,
  applyAdvances,
  bankAmount,
  createAssetCategory,
  createItem,
  createParty,
  listAccounts,
  makeReturn,
  parseDecimal,
  receiptFromOrder,
  returnReceipt,
  saveInvoice,
  saveJournal,
  saveOrder,
  savePayment,
  submitOrder,
  submitReceipt,
  updateSettings,
  invoiceDetail,
  type Actor,
} from './api'
import { pages } from './pages'
import { specs } from './routes'
import { invoices, partyLedger, receipts, receiptLines, assetCategories } from './schema'
import { object, type Data } from './screens/screen-kit'

/** P2-30 cut 0: a decimal comma is refused (NEW-1569), and "today" is the institution's (NEW-1561). */

const institutionIds: string[] = []
async function books(timeZone?: string) {
  const slug = `fin-p230-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ slug, name: 'Comma College', allowedEmailDomains: [`${slug}.test`] }).returning({ id: institutions.id })
  const id = institution!.id
  institutionIds.push(id)
  const people = await authDb.insert(users).values(['institution_admin', 'accounts_staff', 'faculty'].map(role => ({ institutionId: id, email: `${role}@${slug}.test`, role: role as Role, name: role }))).returning({ id: users.id, role: users.role, email: users.email })
  const actors = people.map(person => ({ ...person, institutionId: id }) as Actor)
  await listAccounts(actors[0]!)
  if (timeZone) await updateSettings(actors[0]!, { timeZone })
  return { id, admin: actors[0]!, staff: actors[1]!, faculty: actors[2]! }
}
after(async () => { if (institutionIds.length) await authDb.delete(institutions).where(inArray(institutions.id, institutionIds)) })

const refused = (code: string) => (e: unknown) => {
  assert.ok(e instanceof FinanceError, `expected a FinanceError, got ${String(e)}`)
  assert.deepEqual([e.status, e.code], [400, code])
  return true
}

test('both finance parsers refuse a decimal comma and keep digit grouping', () => {
  for (const bad of ['12,50', '2,5', '12,34,56', '1,2345', ',500', '1,000,', '-2,5']) assert.equal(parseDecimal(bad, 4), null, bad)
  assert.equal(parseDecimal('1,234', 2), 123400)
  assert.equal(parseDecimal('1,00,000', 2), 10000000)
  assert.equal(parseDecimal('100,000.50', 2), 10000050)
  assert.equal(parseDecimal('₹ 2,500.00', 2), 250000)
  assert.equal(parseDecimal('-1,234.5', 2), -123450)
  // Bank files turn their own decimal comma into a point first.
  assert.equal(bankAmount('12,50'), 1250)
  assert.equal(bankAmount('1.234,56'), 123456)
})

test('a return line typed 2,5 is refused on an invoice and on a receipt, and nothing is saved', async () => {
  const b = await books()
  const party = await createParty(b.staff, { code: 'BOTH', name: 'Both', isCustomer: true, isSupplier: true })
  const service = await createItem(b.staff, { code: 'SERVICE', name: 'Service', nature: 'service' })
  const paper = await createItem(b.staff, { code: 'PAPER', name: 'Paper' })
  const toner = await createItem(b.staff, { code: 'TONER', name: 'Toner' })

  const bill = await saveInvoice(b.staff, { kind: 'sales', partyId: party.id, lines: [{ itemId: service.id, qty: '30', rate: '10' }, { itemId: service.id, description: 'more', qty: '30', rate: '10' }], submit: true })
  const [a, c] = (await invoiceDetail(b.admin, bill.id)).lines
  const credits = () => withTenant(b.id, (tx) => tx.select().from(invoices).where(eq(invoices.returnAgainst, bill.id)))
  await assert.rejects(makeReturn(b.staff, { invoiceId: bill.id, lines: [{ lineId: a!.id, qty: '1' }, { lineId: c!.id, qty: '2,5' }] }), refused('bad_qty'))
  await assert.rejects(makeReturn(b.staff, { invoiceId: bill.id, lines: [{ lineId: a!.id, qty: '2,5' }] }), refused('bad_qty'))
  assert.equal((await credits()).length, 0)

  const order = (await saveOrder(b.staff, { kind: 'purchase_order', partyId: party.id, lines: [{ itemId: paper.id, qty: '30', rate: '10' }, { itemId: toner.id, qty: '30', rate: '10' }] })) as { id: string }
  await submitOrder(b.staff, { orderId: order.id })
  const grn = (await receiptFromOrder(b.staff, { orderId: order.id })) as { id: string }
  await submitReceipt(b.staff, { receiptId: grn.id })
  const [x, y] = await withTenant(b.id, (tx) => tx.select().from(receiptLines).where(eq(receiptLines.receiptId, grn.id)))
  await assert.rejects(returnReceipt(b.staff, { receiptId: grn.id, lines: [{ lineId: x!.id, qty: '1' }, { lineId: y!.id, qty: '2,5' }] }), refused('bad_qty'))
  assert.equal((await withTenant(b.id, (tx) => tx.select().from(receipts).where(eq(receipts.returnAgainst, grn.id)))).length, 0)
})

test('2,5 in any field of an asset category is refused and nothing is saved', async () => {
  const b = await books()
  for (const fields of [
    { method: 'wdv', ratePercent: '10', lifeYears: '2,5' },
    { method: 'slm', lifeYears: '5', ratePercent: '2,5' },
    { method: 'slm', lifeYears: '5', residualPercent: '2,5' },
  ]) {
    await assert.rejects(createAssetCategory(b.admin, { name: 'Furniture', ...fields }), refused('bad_number'), JSON.stringify(fields))
  }
  assert.equal((await withTenant(b.id, (tx) => tx.select().from(assetCategories))).length, 0)
})

test('a journal exchange rate typed 83,25 is a 400', async () => {
  const b = await books()
  await addCurrency(b.admin, { code: 'USD', name: 'US dollar', minorUnits: 2 })
  const [bank, cash] = await withTenant(b.id, async (tx) => [await accountFor(tx, b.id, 'bank'), await accountFor(tx, b.id, 'cash')])
  await assert.rejects(
    saveJournal(b.staff, { memo: 'Dollars in', lines: [{ accountId: bank, debit: '8325', currency: 'USD', amountFc: '100', exchangeRate: '83,25' }, { accountId: cash, credit: '8325' }] }),
    refused('bad_rate'),
  )
})

const dayIn = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

// The two zones are 25 hours apart, so their dates always differ: a UTC "today" is wrong for one of them.
for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
  test(`screens, report ranges and advances use the day in ${zone}`, async () => {
    const b = await books(zone)
    const day = dayIn(zone)
    const load = (path: string, actor: Actor) => pages.find(page => page.path === path)!.load(actor, new Request(`https://college.test/m/finance${path}`)) as Promise<Data>
    const month = `${day.slice(0, 8)}01`

    for (const [path, actor] of [['/invoice/new', b.staff], ['/material-request/new', b.faculty]] as const) {
      const data = await load(path, actor)
      assert.deepEqual([data.from, data.to, data.on], [month, day, day], `${path} ${actor.role}`)
    }
    const invoiceForm = pages.find(page => page.path === '/invoice/new')!.sections(await load('/invoice/new', b.staff)).find(section => section.kind === 'form')!
    assert.equal(invoiceForm.kind === 'form' && invoiceForm.fields.find(field => field.name === 'postingDate')?.value, day)

    const route = specs.find(spec => spec.method === 'GET' && spec.path === '/reports/tds')!
    const report = object(await route.handler(b.staff, new Request('https://finance.internal/reports/tds')))
    assert.deepEqual([report.from, report.to], [month, day])

    const party = await createParty(b.staff, { code: 'BUYER', name: 'Buyer', isCustomer: true })
    const bank = await withTenant(b.id, (tx) => accountFor(tx, b.id, 'bank'))
    await savePayment(b.staff, { kind: 'receive', partyId: party.id, accountId: bank, amount: '500', submit: true })
    await saveInvoice(b.staff, { kind: 'sales', partyId: party.id, lines: [{ description: 'Hall hire', rate: '300' }], submit: true })
    await applyAdvances(b.staff, { partyId: party.id, side: 'receivable' })
    const applied = await withTenant(b.id, (tx) => tx.select().from(partyLedger).where(and(eq(partyLedger.partyId, party.id), eq(partyLedger.voucherType, 'advance_applied'))))
    assert.ok(applied.length > 0)
    assert.deepEqual([...new Set(applied.map(row => row.postingDate))], [day])
  })
}
