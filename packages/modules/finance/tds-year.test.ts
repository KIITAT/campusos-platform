import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  accountFor,
  cancelPayment,
  createParty,
  loadIndiaPreset,
  saveInvoice,
  savePayment,
  submitInvoice,
  submitPayment,
  updateSettings,
  type Actor,
} from './api'
import { tdsSections } from './schema'

/**
 * NEW-2735: the yearly limit for tax deducted at source belongs to the tax year, which starts on 1 April whatever
 * month the institution's own year starts in.
 */

let n = 0
const SLUG = 'fin-tdsyear-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** Books whose year starts in `month`, with a consultant under PROF (10%, yearly limit 50,000). */
async function books(month: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Tax College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const person = async (name: string): Promise<Actor> => {
    const [u] = await authDb.insert(users).values({ email: `${name}@${tag}.test`, institutionId: id, role: 'institution_admin', name }).returning({ id: users.id })
    return { id: u!.id, email: `${name}@${tag}.test`, role: 'institution_admin', institutionId: id }
  }
  const [maker, checker] = [await person('maker'), await person('checker')]
  await loadIndiaPreset(maker)
  await updateSettings(maker, { fiscalYearStartMonth: month })
  const [prof] = await withTenant(id, (tx) => tx.select().from(tdsSections).where(eq(tdsSections.code, 'PROF')))
  const payee = (await createParty(maker, { code: 'CONS', name: 'Consultant', isSupplier: true, stateCode: '29', pan: 'ABCDE1234F', tdsSectionId: prof!.id })).id
  const bank = await withTenant(id, (tx) => accountFor(tx, id, 'bank'))
  return { id, maker, checker, payee, bank, section: prof!.id }
}
type Books = Awaited<ReturnType<typeof books>>

const draft = async (b: Books, postingDate: string, rate: string) =>
  ((await saveInvoice(b.maker, { kind: 'purchase', partyId: b.payee, postingDate, billNo: `B-${postingDate}`, lines: [{ description: 'Advice', qty: '1', rate }] })) as { id: string }).id

/** A submitted bill: what was deducted on it, and how much of that an advance had already paid, in paise. */
async function bill(b: Books, postingDate: string, rate = '30000') {
  const invoiceId = await draft(b, postingDate, rate)
  await submitInvoice(b.checker, { invoiceId })
  const r = await authDb.execute<{ tds: number; adv: number }>(sql`select tds_paise::int as tds, tds_advance_paise::int as adv from finance_invoices where id = ${invoiceId}`)
  return r.rows[0]!
}

test('July start: May and August are one tax year (NEW-2735)', async () => {
  const b = await books(7)
  assert.equal((await bill(b, '2026-05-10')).tds, 0)
  assert.equal((await bill(b, '2026-08-10')).tds, 600_000)
})

test('January start: November and February are one tax year (NEW-2735)', async () => {
  const b = await books(1)
  assert.equal((await bill(b, '2026-11-10')).tds, 0)
  assert.equal((await bill(b, '2027-02-10')).tds, 600_000)
})

test('January start: February and May are two tax years (NEW-2735)', async () => {
  const b = await books(1)
  assert.equal((await bill(b, '2026-02-10')).tds, 0)
  assert.equal((await bill(b, '2026-05-10')).tds, 0)
})

test('tax on an advance is credited to a bill in the same tax year, and the advance is then kept (NEW-2735)', async () => {
  const b = await books(7)
  const advance = (await savePayment(b.maker, { kind: 'pay', partyId: b.payee, postingDate: '2026-05-10', accountId: b.bank, amount: '27000', tds: '3000', tdsSectionId: b.section })) as { id: string }
  await submitPayment(b.checker, { paymentId: advance.id })
  assert.deepEqual(await bill(b, '2026-08-10', '60000'), { tds: 300_000, adv: 300_000 })
  await assert.rejects(cancelPayment(b.maker, { paymentId: advance.id, reason: 'entered twice' }), /taken credit/)
})

test('a draft bill with tax is saved on a date that no fiscal year can cover (NEW-2735)', async () => {
  const b = await books(4)
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${b.id}, 'first', '2025-04-01', '2026-06-30')`)
  await draft(b, '2026-08-15', '60000')
})

/** An advance of 30,000 to the consultant with 3,000 deducted. */
async function advance(b: Books, postingDate: string) {
  const { id } = (await savePayment(b.maker, { kind: 'pay', partyId: b.payee, postingDate, accountId: b.bank, amount: '27000', tds: '3000', tdsSectionId: b.section })) as { id: string }
  await submitPayment(b.checker, { paymentId: id })
  return id
}
const cancel = (b: Books, paymentId: string) => cancelPayment(b.maker, { paymentId, reason: 'entered twice' })

/**
 * A bill as v0.16.0 left it: an advance of the same institution year was credited to it, whatever the tax year. The
 * patched code cannot make one, so the two figures are written past the submitted-document guard.
 */
async function oldBill(b: Books, postingDate: string) {
  await bill(b, postingDate, '60000')
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(sql`update finance_invoices set tds_paise = 300000, tds_advance_paise = 300000 where institution_id = ${b.id} and posting_date = ${postingDate}`)
  })
}

for (const month of [1, 7, 10]) {
  test(`start month ${month}: an advance a v0.16.0 bill took credit for is kept, and the credit is not given twice (NEW-2775)`, async () => {
    const b = await books(month)
    const paid = await advance(b, '2026-03-10')
    await oldBill(b, '2026-05-10') // the same institution year, the next tax year
    await assert.rejects(cancel(b, paid), /taken credit/)
  })

  test(`start month ${month}: a bill dated back into the old tax year does not get that credit a second time (NEW-2775)`, async () => {
    const b = await books(month)
    await advance(b, '2026-03-10')
    await oldBill(b, '2026-05-10')
    assert.deepEqual(await bill(b, '2026-03-20', '60000'), { tds: 600_000, adv: 0 })
  })
}

test('a later advance that is still unused does not let the old credit be given again (NEW-2775)', async () => {
  const b = await books(1)
  await advance(b, '2026-03-10')
  await oldBill(b, '2026-05-10')
  await advance(b, '2026-06-10')
  assert.deepEqual(await bill(b, '2026-03-20', '60000'), { tds: 600_000, adv: 0 })
})

test('a v0.16.0 bill from before the tax year of its advance has used that credit (NEW-2775)', async () => {
  const b = await books(1)
  await advance(b, '2026-05-10')
  await oldBill(b, '2026-02-10')
  assert.equal((await bill(b, '2026-06-10', '60000')).adv, 0)
})

test('April start: an advance of March and a bill of May are separate, as before (NEW-2775)', async () => {
  const b = await books(4)
  const paid = await advance(b, '2026-03-10')
  assert.equal((await bill(b, '2026-05-10', '60000')).adv, 0)
  assert.equal((await bill(b, '2026-03-20', '60000')).adv, 300_000)
  await assert.rejects(cancel(b, paid), /taken credit/)
})

test('July start: each tax year keeps the credit of its own advance (NEW-2775)', async () => {
  const b = await books(7)
  await advance(b, '2026-05-10')
  assert.equal((await bill(b, '2026-08-10', '60000')).adv, 300_000)
  await advance(b, '2027-05-10')
  assert.equal((await bill(b, '2027-08-10', '60000')).adv, 300_000)
})

test('January start: credit taken inside one tax year does not use up the next one’s (NEW-2775)', async () => {
  const b = await books(1)
  await advance(b, '2025-12-10')
  assert.equal((await bill(b, '2026-01-10', '60000')).adv, 300_000)
  await advance(b, '2026-05-10')
  assert.equal((await bill(b, '2026-06-10', '60000')).adv, 300_000)
})
