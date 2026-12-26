import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { createParty, fiscalBounds, loadIndiaPreset, localToday, makeReturn, saveInvoice, setSeries, updateSettings, type Actor } from './api'
import { withTenant } from '@campusos/db'
import { pages } from './pages'

/**
 * NEW-2700, NEW-2739: numbers restart every fiscal year, so a prefix without the year gives the same number again
 * next year, and two kinds of document sharing a prefix give it twice in one.
 */

let n = 0
const SLUG = 'fin-prefix-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function books() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Prefix College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const [u] = await authDb.insert(users).values({ email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' }).returning({ id: users.id })
  const admin: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  await loadIndiaPreset(admin)
  const buyer = (await createParty(admin, { code: 'BUYER', name: 'Buyer', isCustomer: true })).id
  const sell = (postingDate: string) =>
    saveInvoice(admin, { kind: 'sales', partyId: buyer, postingDate, lines: [{ description: 'Fee', qty: '1', rate: '100' }], submit: true }) as Promise<{ id: string }>
  return { id, admin, sell }
}

/** The clear refusal of a number that is taken: a 409 that says what to change. */
const taken = (e: { status?: number; message: string }) => e.status === 409 && /\{FYS\}/.test(e.message) && /prefix/i.test(e.message)

test('a prefix that names no year is refused, and the refusal says what to type (NEW-2700)', async () => {
  const c = await books()
  for (const prefix of ['INV/', 'INV/26-27/']) {
    await assert.rejects(setSeries(c.admin, { docType: 'sales_invoice', prefix }), (e: { status?: number; message: string }) => e.status === 400 && /\{FYS\}/.test(e.message) && /\{FY\}/.test(e.message))
  }
  await assert.rejects(setSeries(c.admin, { docType: 'journal', prefix: 'JV/' }), /\{FYS\}/)
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'INV/{FY}/' })
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'INV/{FYS}/' })
})

test('a prefix already saved without a year is refused clearly on the first number of the next year (NEW-2700)', async () => {
  const c = await books()
  await authDb.execute(sql`insert into finance_series (institution_id, doc_type, prefix, padding) values (${c.id}, 'sales_invoice', 'INV/', 4)`)
  await c.sell('2026-05-10')
  await assert.rejects(c.sell('2027-05-10'), taken)
})

test('two kinds of document with one prefix are refused clearly, not with a database error (NEW-2739)', async () => {
  const c = await books()
  // Saved by v0.16.0, which took it: a save refuses it now (NEW-2778).
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'SI/{FYS}/' })
  await authDb.execute(sql`insert into finance_series (institution_id, doc_type, prefix, padding) values (${c.id}, 'sales_return', 'SI/{FYS}/', 4)`)
  const invoice = await c.sell('2026-05-10')
  await assert.rejects(makeReturn(c.admin, { invoiceId: invoice.id, postingDate: '2026-05-11', submit: true }), taken)
})

test('the numbering page says beside the box what the prefix must hold (NEW-2700)', async () => {
  const c = await books()
  const page = pages.find((p) => p.path === '/series')!
  const data = await page.load(c.admin, new Request('https://college.test/m/finance/series'))
  const fields = page.sections(data).flatMap((s) => (s.kind === 'form' ? (s.fields as { name?: string; hint?: string }[]) : []))
  assert.match(fields.find((f) => f.name === 'prefix')?.hint ?? '', /\{FYS\}.*\{FY\}|\{FY\}.*\{FYS\}/)
})

for (const month of [1, 4, 7, 10]) {
  test(`start month ${month}: a change refused because numbers are out names the day it will be taken (NEW-2778)`, async () => {
    const c = await books()
    await updateSettings(c.admin, { fiscalYearStartMonth: month })
    const today = await withTenant(c.id, (tx) => localToday(tx, c.id))
    await c.sell(today)
    const next = new Date(`${fiscalBounds(month, today).endsOn}T00:00:00Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    const day = next.toISOString().slice(0, 10)
    await assert.rejects(setSeries(c.admin, { docType: 'sales_invoice', prefix: 'INV/{FYS}/' }), (e: { status?: number; message: string }) => e.status === 409 && e.message.includes(`from ${day}, the first day of the new fiscal year`))
  })
}

test('a prefix another kind of document has is refused on save (NEW-2778)', async () => {
  const c = await books()
  const shared = (e: { status?: number; message: string }) => e.status === 409 && /already the prefix/.test(e.message)
  // Another kind's default, and another kind's own prefix.
  await assert.rejects(setSeries(c.admin, { docType: 'sales_invoice', prefix: 'SCN/{FYS}/' }), shared)
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'INV/{FYS}/' })
  await assert.rejects(setSeries(c.admin, { docType: 'sales_return', prefix: 'INV/{FYS}/' }), shared)
  // A kind may be saved again with its own prefix, and take one that another kind has left.
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'INV/{FYS}/', padding: 5 })
  await setSeries(c.admin, { docType: 'sales_return', prefix: 'SI/{FYS}/' })
})

test('two saves at one moment do not give two kinds of document one prefix (NEW-2800)', async () => {
  const c = await books()
  for (const round of ['A', 'B', 'C', 'D', 'E']) {
    const saves = await Promise.allSettled(['sales_invoice', 'sales_return', 'purchase_invoice'].map((docType) => setSeries(c.admin, { docType, prefix: `${round}/{FYS}/` })))
    assert.equal(saves.filter((s) => s.status === 'fulfilled').length, 1, `round ${round}`)
    for (const s of saves) if (s.status === 'rejected') assert.match(String(s.reason.message), /already the prefix/)
  }
})
