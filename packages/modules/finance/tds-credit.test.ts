import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as patched from './api'
import { tdsSections } from './schema'

/**
 * Which advance's tax a bill has used, in books made by v0.16.0, by this code, and by both (NEW-2775, 2798, 2799).
 *
 * v0.16.0 credited advances by the institution's own year, this code by the tax year from 1 April. Here v0.16.0 is
 * played by `oldBill` and `oldCancel`, which write what it wrote; with FIN_V0160 set to the path of the `api/index.ts`
 * of a v0.16.0 checkout, the random books are made by that code itself.
 */

type Api = Pick<
  typeof patched,
  'accountFor' | 'amendInvoice' | 'cancelInvoice' | 'cancelPayment' | 'createParty' | 'makeReturn' | 'recordChallan' | 'saveInvoice' | 'savePayment' | 'submitInvoice' | 'submitPayment'
>
const { accountFor, createParty, loadIndiaPreset, updateSettings } = patched
const v0160: Api | null = process.env.FIN_V0160 ? ((await import(process.env.FIN_V0160)) as Api) : null

const SLUG = 'fin-tdscredit-'
let n = 0

after(async () => {
  if (process.env.TDS_MODEL_KEEP) return // the whole database goes
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** Books whose year starts in `month`, with a section of 10% over a yearly 50,000. */
async function books(month: number) {
  const tag = `${SLUG}${process.pid}-${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Credit College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const person = async (name: string): Promise<patched.Actor> => {
    const [u] = await authDb.insert(users).values({ email: `${name}@${tag}.test`, institutionId: id, role: 'institution_admin', name }).returning({ id: users.id })
    return { id: u!.id, email: `${name}@${tag}.test`, role: 'institution_admin', institutionId: id }
  }
  const [maker, checker] = [await person('maker'), await person('checker')]
  await loadIndiaPreset(maker)
  await updateSettings(maker, { fiscalYearStartMonth: month, roundInvoices: false, tan: 'BLRA12345B' })
  const [prof] = await withTenant(id, (tx) => tx.select().from(tdsSections).where(eq(tdsSections.code, 'PROF')))
  const bank = await withTenant(id, (tx) => accountFor(tx, id, 'bank'))
  const b = { id, month, maker, checker, bank, section: prof!.id, payee: '' }
  return { ...b, payee: await newPayee(b) }
}
type Books = Awaited<ReturnType<typeof books>>
const newPayee = async (b: { maker: patched.Actor; section: string }): Promise<string> =>
  (await createParty(b.maker, { code: `C${++n}`, name: `Consultant ${n}`, isSupplier: true, stateCode: '29', pan: 'ABCDE1234F', tdsSectionId: b.section })).id

const rupees = (paise: number) => (paise / 100).toFixed(2)
const figures = async (id: string) =>
  (await authDb.execute<{ tds: number; adv: number }>(sql`select tds_paise::int as tds, tds_advance_paise::int as adv from finance_invoices where id = ${id}`)).rows[0]!

/** An advance with `tds` deducted. */
async function advance(b: Books, postingDate: string, tds = 300_000, api: Api = patched) {
  const { id } = (await api.savePayment(b.maker, { kind: 'pay', partyId: b.payee, postingDate, accountId: b.bank, amount: rupees(tds * 9), tds: rupees(tds), tdsSectionId: b.section })) as { id: string }
  await api.submitPayment(b.checker, { paymentId: id })
  return id
}
async function bill(b: Books, postingDate: string, net = 6_000_000, api: Api = patched) {
  const { id } = (await api.saveInvoice(b.maker, { kind: 'purchase', partyId: b.payee, postingDate, billNo: `B-${++n}`, lines: [{ description: 'Advice', qty: '2', rate: rupees(net / 2) }] })) as { id: string }
  await api.submitInvoice(b.checker, { invoiceId: id })
  return { id, ...(await figures(id)) }
}
const cancel = (b: Books, paymentId: string, api: Api = patched) => api.cancelPayment(b.maker, { paymentId, reason: 'entered twice' })

const year = (startMonth: number, day: string) => {
  const [y, m] = day.split('-').map(Number) as [number, number]
  return m >= startMonth ? y : y - 1
}

/** Past the guard on submitted documents: only to write what another version wrote. */
const force = (statement: ReturnType<typeof sql>) =>
  authDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(statement)
  })
/** A bill with the two figures v0.16.0 gave it. */
async function oldBill(b: Books, postingDate: string, tds: number, adv: number, net = 6_000_000) {
  const { id } = await bill(b, postingDate, net)
  await force(sql`update finance_invoices set tds_paise = ${tds}, tds_advance_paise = ${adv} where id = ${id}`)
  return id
}
const oldCancel = (paymentId: string) =>
  force(sql`update finance_payments set docstatus = 'cancelled', cancelled_at = clock_timestamp(), cancel_reason = 'entered twice' where id = ${paymentId}`)

// --- the cases by hand ------------------------------------------------------------

for (const month of [1, 7, 10]) {
  test(`start month ${month}: credit a v0.16.0 bill took over 1 April does not use up an advance of its own tax year (NEW-2799)`, async () => {
    const b = await books(month)
    await advance(b, '2026-03-10')
    await oldBill(b, '2026-05-10', 300_000, 300_000)
    await advance(b, '2026-06-10')
    const { tds, adv } = await bill(b, '2026-07-10')
    assert.deepEqual({ tds, adv }, { tds: 300_000, adv: 300_000 })
    assert.equal((await bill(b, '2026-03-20')).adv, 0, 'the advance of March stays used')
  })
}

test('an unused advance can be cancelled although a bill of its own year used another tax year’s (NEW-2798)', async () => {
  const b = await books(7)
  const used = await advance(b, '2026-05-10')
  assert.equal((await bill(b, '2026-08-10')).adv, 300_000)
  const unused = await advance(b, '2027-05-10')
  await cancel(b, unused)
  await assert.rejects(cancel(b, used), /taken credit/)
})

test('a used advance is not cancelled because another tax year has one to spare', async () => {
  const b = await books(1)
  const march = await advance(b, '2026-03-10')
  const june = await advance(b, '2026-06-10')
  assert.equal((await bill(b, '2026-07-10')).adv, 300_000)
  await assert.rejects(cancel(b, june), /taken credit/)
  await cancel(b, march)
})

test('a bill whose advance was cancelled has the next one of its tax year, not one of the year before', async () => {
  const b = await books(1)
  await advance(b, '2026-03-10')
  const first = await advance(b, '2026-05-10')
  assert.equal((await bill(b, '2026-06-10')).adv, 300_000)
  await advance(b, '2026-07-10')
  await cancel(b, first)
  assert.equal((await bill(b, '2026-08-10')).adv, 0)
  assert.equal((await bill(b, '2026-03-20')).adv, 300_000)
})

test('a later v0.16.0 bill shows which advance an earlier one had used', async () => {
  const b = await books(1)
  await advance(b, '2025-11-10')
  const may = await advance(b, '2026-05-10')
  await oldBill(b, '2026-02-10', 300_000, 300_000) // had May's: November is another year of the institution
  await oldBill(b, '2025-12-10', 300_000, 300_000) // had November's
  assert.equal((await bill(b, '2026-06-10')).adv, 0)
  await assert.rejects(cancel(b, may), /taken credit/)
})

test('the earlier bill makes way, so an advance entered since is free for its own tax year (rule 7)', async () => {
  const b = await books(1)
  await advance(b, '2025-11-10')
  await advance(b, '2026-05-10')
  await oldBill(b, '2026-02-10', 300_000, 300_000)
  await oldBill(b, '2025-12-10', 300_000, 300_000)
  await advance(b, '2026-03-10')
  assert.equal((await bill(b, '2026-06-10')).adv, 0)
  assert.equal((await bill(b, '2026-03-20')).adv, 300_000)
})

test('a used advance can be cancelled when its tax year has another, also across the own new year (rule 8)', async () => {
  const b = await books(1)
  const june = await advance(b, '2026-06-10')
  assert.equal((await bill(b, '2026-07-10')).adv, 300_000)
  const february = await advance(b, '2027-02-10')
  await cancel(b, june)
  await assert.rejects(cancel(b, february), /taken credit/)
  assert.equal((await bill(b, '2026-08-10')).adv, 0)
})

test('a cancel by v0.16.0 moved the credit to the other tax year of the same own year', async () => {
  const b = await books(1)
  const march = await advance(b, '2026-03-10')
  const may = await advance(b, '2026-05-10')
  await oldBill(b, '2026-06-10', 300_000, 300_000)
  await oldCancel(may)
  assert.equal((await bill(b, '2026-03-20')).adv, 0)
  await assert.rejects(cancel(b, march), /taken credit/)
})

test('credit v0.16.0 gave a second time is set against the next advance', async () => {
  const b = await books(1)
  await advance(b, '2027-01-10')
  assert.equal((await bill(b, '2026-06-10')).adv, 300_000)
  await oldBill(b, '2027-05-10', 300_000, 300_000) // v0.16.0 again: it does not see the bill of June
  await advance(b, '2027-06-10')
  assert.equal((await bill(b, '2027-07-10')).adv, 0)
  await advance(b, '2027-08-10')
  assert.equal((await bill(b, '2027-09-10')).adv, 300_000)
})

test('credit given a second time holds back a new advance of the neighbouring tax year until its own has one', async () => {
  const b = await books(1)
  await advance(b, '2027-01-10')
  assert.equal((await bill(b, '2026-06-10')).adv, 300_000)
  await oldBill(b, '2027-05-10', 300_000, 300_000) // v0.16.0 again: it does not see the bill of June
  await advance(b, '2026-12-10')
  assert.equal((await bill(b, '2026-12-20')).adv, 0)
  await advance(b, '2027-06-10')
  assert.equal((await bill(b, '2026-12-21')).adv, 300_000)
  assert.equal((await bill(b, '2027-07-10')).adv, 0)
})

test('credit taken under a fiscal year that has since been corrected is not given again', async () => {
  const b = await books(1)
  await advance(b, '2026-08-10')
  await oldBill(b, '2027-05-10', 300_000, 300_000) // one year from July to June when the bill was made
  assert.equal((await bill(b, '2026-09-10')).adv, 0)
})

/** The institution's fiscal years as a repair leaves them: the old rows gone, one from `month` on for each of `from`. */
async function setYears(b: Pick<Books, 'id'>, month: number, from: number[]) {
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`delete from finance_fiscal_years where institution_id = ${b.id}`)
    for (const y of from) {
      const start = `${y}-${String(month).padStart(2, '0')}-01`
      await tx.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on)
        values (${b.id}, ${month === 1 ? `${y}` : `${y}-${(y + 1) % 100}`}, ${start}::date, (${start}::date + interval '1 year' - interval '1 day')::date)`)
    }
  })
}

// The institution's month, the month its wrong years started in, an advance and a bill that only the wrong year holds
// together, and an advance and a bill of the bill's tax year from after the repair.
for (const [month, wrong, first, billed, second, last] of [
  [4, 1, '2026-03-10', '2026-05-10', '2026-06-10', '2026-07-10'],
  [7, 1, '2026-03-10', '2026-08-10', '2026-09-10', '2026-10-10'],
  [10, 1, '2026-03-10', '2026-11-10', '2026-12-10', '2027-01-10'],
  [1, 7, '2025-11-10', '2026-05-10', '2026-06-10', '2026-07-10'],
] as const) {
  test(`start month ${month}: after a repair of the years a new advance is not taken for the one an old bill used (NEW-2845)`, async () => {
    const b = await books(month)
    await setYears(b, wrong, [2025, 2026])
    const used = await advance(b, first)
    const old = await oldBill(b, billed, 300_000, 300_000)
    await setYears(b, month, [2025, 2026])
    await assert.rejects(cancel(b, used), /taken credit/)
    await advance(b, second)
    assert.equal((await bill(b, last)).adv, 300_000, 'the new advance is free')
    assert.equal((await bill(b, first)).adv, 0, 'the old one is not given again')
    await assert.rejects(cancel(b, used), /taken credit/)
    await patched.cancelInvoice(b.maker, { invoiceId: old, reason: 'entered wrongly' })
    assert.equal((await bill(b, first)).adv, 300_000, 'free once its bill is cancelled')
  })
}

test('April start: after a repair of the years an old bill makes way to the tax year next to its own, so no used advance looks free (NEW-2845)', async () => {
  const b = await books(4)
  await setYears(b, 1, [2026, 2027])
  const march = await advance(b, '2026-03-10')
  const february = await advance(b, '2027-02-10')
  await oldBill(b, '2026-06-10', 300_000, 300_000) // entered late: had March's
  await oldBill(b, '2027-05-10', 300_000, 300_000) // had February's
  await setYears(b, 4, [2025, 2026, 2027])
  await assert.rejects(cancel(b, march), /taken credit/)
  await assert.rejects(cancel(b, february), /taken credit/)
  assert.equal((await bill(b, '2026-03-20')).adv, 0)
  assert.equal((await bill(b, '2027-02-20')).adv, 0)
  await advance(b, '2027-06-10')
  assert.equal((await bill(b, '2027-07-10')).adv, 300_000)
})

test('April start: credit that a cancel by v0.16.0 moved to the other tax year stays there after a repair of the years (NEW-2845)', async () => {
  const b = await books(4)
  await setYears(b, 1, [2026])
  await advance(b, '2026-03-10')
  const may = await advance(b, '2026-05-10')
  await oldBill(b, '2026-06-10', 300_000, 300_000)
  await oldCancel(may) // v0.16.0 allowed it: March's covers the year
  await setYears(b, 4, [2025, 2026])
  await advance(b, '2026-07-10')
  assert.equal((await bill(b, '2026-08-10')).adv, 300_000)
  assert.equal((await bill(b, '2026-03-20')).adv, 0)
})

test('April start: after a repair of the years, a bill that lost its advance to a cancel still holds the one it then used (NEW-2944)', async () => {
  const b = await books(4)
  await setYears(b, 1, [2026, 2027])
  const march = await advance(b, '2026-03-10', 600_000)
  const may = await advance(b, '2026-05-10', 600_000)
  const february = await advance(b, '2027-02-10', 600_000)
  await oldBill(b, '2026-06-10', 600_000, 600_000)
  await oldBill(b, '2027-05-10', 600_000, 600_000)
  await oldCancel(may) // v0.16.0 allowed it: March's covers its year
  await setYears(b, 4, [2025, 2026, 2027])
  await assert.rejects(cancel(b, march), /taken credit/)
  await assert.rejects(cancel(b, february), /taken credit/)
})

test('credit nothing explains is not set against an advance two tax years away (NEW-2848)', async () => {
  const b = await books(1)
  await advance(b, '2025-06-10')
  await oldBill(b, '2027-06-10', 300_000, 300_000)
  assert.equal((await bill(b, '2025-07-10')).adv, 300_000)
})

/** Waits until something in this database waits for a lock. */
async function blocked() {
  for (let k = 0; k < 200; k++) {
    const { rows } = await authDb.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)
    if (rows[0]!.n > 0) return
    await new Promise((done) => setTimeout(done, 25))
  }
  assert.fail('nothing waited')
}

test('an advance is not cancelled while a bill that uses it is being submitted (NEW-2848)', async () => {
  const b = await books(4)
  const paid = await advance(b, '2026-05-10')
  const { id } = (await patched.saveInvoice(b.maker, { kind: 'purchase', partyId: b.payee, postingDate: '2026-06-10', billNo: 'B-1', lines: [{ description: 'Advice', qty: '1', rate: '60000' }] })) as { id: string }
  let cancelling: Promise<unknown> | undefined
  await withTenant(b.id, async (tx) => {
    await patched.submitWithin(tx, b.checker, id)
    cancelling = cancel(b, paid).then(() => 'cancelled', (e: { code?: string }) => e.code)
    await blocked()
  })
  assert.equal(await cancelling, 'tds_absorbed')
  assert.equal((await figures(id)).adv, 300_000)
})

for (const month of [1, 7, 10]) {
  for (const meanwhile of ['another advance is submitted', 'an earlier bill is cancelled']) {
    test(`start month ${month}: a bill that waits while ${meanwhile} counts as after it (NEW-2822)`, async () => {
      const b = await books(month)
      await advance(b, '2026-03-10')
      const early = meanwhile.startsWith('an earlier') ? (await advance(b, '2026-05-10'), await bill(b, '2026-05-20')) : null
      if (early) assert.equal(early.adv, 300_000)
      const { id } = (await patched.saveInvoice(b.maker, { kind: 'purchase', partyId: b.payee, postingDate: '2026-06-10', billNo: 'B-1', lines: [{ description: 'Advice', qty: '1', rate: '60000' }] })) as { id: string }
      let submitting: Promise<unknown> | undefined
      await authDb.transaction(async (tx) => {
        await tx.execute(sql`select id from finance_invoices where id = ${id} for update`)
        submitting = patched.submitInvoice(b.checker, { invoiceId: id })
        await blocked()
        if (early) await patched.cancelInvoice(b.maker, { invoiceId: early.id, reason: 'entered wrongly' })
        else await advance(b, '2026-05-10')
      })
      await submitting
      assert.equal((await figures(id)).adv, 300_000)
      assert.equal((await bill(b, '2026-06-20')).adv, 0, 'the advance of May is used')
      assert.equal((await bill(b, '2026-03-20')).adv, 300_000, 'the advance of March is free')
    })
  }
}

test('April start with a long first year by hand: the credit v0.16.0 took over 1 April is kept once', async () => {
  const b = await books(4)
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${b.id}, 'first', '2026-01-01', '2027-03-31')`)
  const paid = await advance(b, '2026-02-10')
  await oldBill(b, '2026-05-10', 300_000, 300_000)
  await assert.rejects(cancel(b, paid), /taken credit/)
  assert.equal((await bill(b, '2026-03-20')).adv, 0)
  await advance(b, '2026-06-10')
  assert.equal((await bill(b, '2026-07-10')).adv, 300_000)
})

test('a cancel stamped before its document, by a server clock set back, still counts as after it', async () => {
  const b = await books(1)
  const gone = await advance(b, '2026-05-10')
  await cancel(b, gone)
  await advance(b, '2026-05-11')
  const { id } = await bill(b, '2026-06-10')
  await patched.cancelInvoice(b.maker, { invoiceId: id, reason: 'entered wrongly' })
  await force(sql`update finance_payments set cancelled_at = submitted_at - interval '1 hour' where id = ${gone}`)
  await force(sql`update finance_invoices set cancelled_at = submitted_at - interval '1 hour' where id = ${id}`)
  assert.equal((await bill(b, '2026-06-10')).adv, 300_000)
})

test('a bill for a supplier with 5,000 credited bills and as many advances is saved within two seconds', async () => {
  const b = await books(1)
  await force(sql`insert into finance_invoices (institution_id, kind, party_id, posting_date, currency, net_fc, total_fc, total_paise, tds_section_id, tds_advance_paise, number, docstatus, submitted_at)
    select ${b.id}, 'purchase', ${b.payee}, date '2025-01-01' + (g % 900), 'INR', 100000, 100000, 100000, ${b.section}, 10000, 'OLD-' || g, 'submitted', now() - interval '1 day' + g * interval '1 second' from generate_series(1, 5000) g`)
  await force(sql`insert into finance_payments (institution_id, kind, side, party_id, posting_date, account_id, currency, amount_fc, amount_paise, tds_paise, tds_section_id, number, docstatus, submitted_at)
    select ${b.id}, 'pay', 'payable', ${b.payee}, date '2025-01-01' + (g % 900), ${b.bank}, 'INR', 90000, 90000, 10000, ${b.section}, 'ADV-' || g, 'submitted', now() - interval '2 days' + g * interval '1 second' from generate_series(1, 5000) g`)
  const started = performance.now()
  await patched.saveInvoice(b.maker, { kind: 'purchase', partyId: b.payee, postingDate: '2026-06-10', billNo: 'LAST', lines: [{ description: 'Advice', qty: '1', rate: '60000' }] })
  const took = performance.now() - started
  if (process.env.TDS_MODEL_REPORT) console.log(`bill after 5,000: ${Math.round(took)} ms`)
  assert.ok(took < 2_000, `took ${Math.round(took)} ms`)
})

// --- random books against a model -----------------------------------------------------

/**
 * The rule worked out in another way: the tax of every advance is cut into equal coins, each coin knows which bill
 * holds it, and the book is followed forward as it happens. (The product reads the documents back and moves sums.)
 */
interface Doc { id: string; day: string; gone: boolean }
interface Advance extends Doc { coins: { of: Advance; by: Bill | null }[]; deposited: boolean }
interface Bill extends Doc { seq: number; net: number; tds: number; adv: number; short: number; noted: number; old: boolean; deposited: boolean; month: number }
type Coin = Advance['coins'][number]

class Model {
  advances: Advance[] = []
  bills: Bill[] = []
  notes: { day: string; net: number; tds: number; deposited: boolean }[] = []
  acts: (() => void)[] = []
  constructor(public month: number, readonly coin: number) {}
  /** The years now start in another month: the documents are read again under them. */
  repair(month: number) {
    this.month = month
    this.advances = []
    this.bills = []
    for (const act of this.acts) act()
  }
  private did(act: () => void) {
    this.acts.push(act)
    act()
  }
  tax = (day: string) => year(4, day)
  own = (day: string) => year(this.month, day)
  same = (a: string, b: string) => this.tax(a) === this.tax(b) && this.own(a) === this.own(b)
  coins = () => this.advances.filter((a) => !a.gone).flatMap((a) => a.coins)

  /** 0 same tax and own year, 1 same tax year, 2 same own year; otherwise the bill could not have used it. */
  rank(day: string, coin: Coin) {
    if (this.same(day, coin.of.day)) return 0
    if (this.tax(day) === this.tax(coin.of.day)) return 1
    return this.own(day) === this.own(coin.of.day) ? 2 : 9
  }

  /** The tax on a new bill before any credit, by the year that `span` gives a day. */
  due(day: string, net: number, span: (d: string) => number) {
    const bills = this.bills.filter((x) => !x.gone && span(x.day) === span(day))
    const notes = this.notes.filter((x) => span(x.day) === span(day))
    const total = net + bills.reduce((s, x) => s + x.net, 0) - notes.reduce((s, x) => s + x.net, 0)
    const had = bills.reduce((s, x) => s + x.tds + x.adv, 0) - notes.reduce((s, x) => s + x.tds, 0)
    return total > 5_000_000 ? Math.max(Math.round(total / 10) - had, 0) : 0
  }

  /** What v0.16.0 credits: the year's advances less the year's credits, by the institution's year. */
  oldSpare(day: string) {
    const paid = this.coins().filter((c) => this.own(c.of.day) === this.own(day)).length * this.coin
    return Math.max(paid - this.bills.filter((x) => !x.gone && this.own(x.day) === this.own(day)).reduce((s, x) => s + x.adv, 0), 0)
  }
  spare(day: string) {
    const last = this.unexplained()
    return (this.coins().filter((c) => !c.by && this.tax(c.of.day) === this.tax(day)).length - last.filter((c) => this.tax(c.of.day) === this.tax(day)).length) * this.coin
  }
  /**
   * The least and the most that can be left for a new bill of this day, for one who knows which version made each bill
   * (nothing stored tells). Null when even that explains no credit: v0.16.0 had credited an advance twice.
   */
  range(day: string): [number, number] | null {
    const coins = this.coins()
    const mine = (c: Coin) => this.tax(c.of.day) === this.tax(day)
    const wants = this.bills.filter((x) => !x.gone).flatMap((x) => Array.from({ length: x.adv / this.coin }, () => (c: Coin) => (x.old ? year(x.month, x.day) === year(x.month, c.of.day) : this.tax(x.day) === this.tax(c.of.day))))
    const most = (asks: ((c: Coin) => boolean)[]) => {
      const by = new Map<Coin, number>()
      const place = (k: number, seen: Set<Coin>): boolean => coins.some((c) => {
        if (seen.has(c) || !asks[k]!(c)) return false
        seen.add(c)
        if (by.has(c) && !place(by.get(c)!, seen)) return false
        by.set(c, k)
        return true
      })
      return asks.filter((_, k) => place(k, new Set())).length
    }
    if (most(wants) < wants.length) return null
    const pool = coins.filter(mine).length
    const least = pool - most(wants.map((w) => (c: Coin) => mine(c) && w(c)))
    return [least * this.coin, (most([...wants, ...Array.from({ length: pool }, () => mine)]) - wants.length) * this.coin]
  }
  next = (day: string, c: Coin) => Math.abs(this.tax(c.of.day) - this.tax(day)) === 1
  /** The first unused coin of a neighbouring tax year. */
  near(day: string, but: Coin[] = []) {
    const found = this.coins().filter((c) => !c.by && !but.includes(c) && this.next(day, c))
    return found.sort((p, q) => p.of.day.localeCompare(q.of.day))[0]
  }
  /**
   * A coin for credit that the years as they are now do not explain: they have been corrected since (NEW-2845). An unused
   * one of a neighbouring tax year, or any this bill could have, once the bills in the way have moved, to such a year too.
   */
  distant(day: string) {
    let c = this.near(day)
    for (const worst of [0, 1, 2, 9]) {
      const like = this.coins().filter((o) => this.rank(day, o) === worst && (worst < 9 || this.next(day, o))).sort((p, q) => p.of.day.localeCompare(q.of.day))
      for (const o of like) if (!c && this.makeWay(o, false, [], true)) c = this.free(day, 2) ?? this.near(day)
    }
    return c
  }
  /** Coins of a neighbouring tax year that stand for credit nothing explains. */
  unexplained() {
    const out: Coin[] = []
    for (const x of this.bills) {
      for (let k = 0; k < x.short; k++) {
        const c = this.near(x.day, out)
        if (c) out.push(c)
      }
    }
    return out
  }

  free(day: string, worst: number) {
    const found = this.coins().filter((c) => !c.by && this.rank(day, c) <= worst)
    return found.sort((p, q) => this.rank(day, p) - this.rank(day, q) || p.of.day.localeCompare(q.of.day))[0]
  }

  /** Free a coin like `coin` by letting its holder, and the holder of what that one takes, move on; the shortest way. */
  makeWay(coin: Coin, strict: boolean, reserved: Coin[] = [], nearby = false): boolean {
    const seen = new Set<string>([`${this.tax(coin.of.day)}/${this.own(coin.of.day)}`])
    const queue: { at: Coin; path: Coin[] }[] = [{ at: coin, path: [] }]
    while (queue.length) {
      const { at, path } = queue.shift()!
      // Coins of one tax and own year are the same to everyone: any of their holders may go, the last first.
      const held = this.coins().filter((c) => c.by && this.same(c.of.day, at.of.day)).sort((p, q) => q.by!.seq - p.by!.seq)
      for (const mine of held) {
        const holder = mine.by!
        const crossed = this.tax(holder.day) !== this.tax(mine.of.day)
        const next = this.coins()
          .filter((c) => { const r = this.rank(holder.day, c); return r <= 1 || (r === 2 && (!strict || crossed)) || (r === 9 && nearby && this.next(holder.day, c)) })
          .sort((p, q) => this.rank(holder.day, p) - this.rank(holder.day, q) || p.of.day.localeCompare(q.of.day))
        for (const c of next) {
          const key = `${this.tax(c.of.day)}/${this.own(c.of.day)}`
          if (seen.has(key)) continue
          seen.add(key)
          const open = this.coins().find((d) => !d.by && !reserved.includes(d) && this.same(d.of.day, c.of.day))
          if (open) {
            // Move from the far end back.
            let to = open
            for (const from of [...path, mine].reverse()) { to.by = from.by; from.by = null; to = from }
            if (to !== coin && coin.by) { to.by = coin.by; coin.by = null }
            return true
          }
          queue.push({ at: c, path: [...path, mine] })
        }
      }
    }
    return false
  }

  settle() {
    for (const x of this.bills) while (x.short > 0) {
      const c = this.free(x.day, 2)
      if (!c) break
      c.by = x
      x.short--
    }
  }
  pay(id: string, day: string, tds: number) {
    const a: Advance = { id, day, gone: false, deposited: false, coins: [] }
    this.did(() => {
      a.gone = false
      a.coins = Array.from({ length: tds / this.coin }, () => ({ of: a, by: null }))
      this.advances.push(a)
      this.settle()
    })
  }
  bill(id: string, day: string, net: number, tds: number, adv: number, old: boolean) {
    const x: Bill = { id, day, net, tds, adv, old, gone: false, seq: this.bills.length, short: 0, noted: 0, deposited: false, month: this.month }
    this.did(() => this.enter(x))
  }
  private enter(x: Bill) {
    const { day, adv } = x
    x.gone = false
    x.short = 0
    this.bills.push(x)
    for (let k = 0; k < adv / this.coin; k++) {
      let c = this.free(day, 2)
      for (const strict of [true, false]) {
        for (const worst of [0, 1, 2]) {
          if (c) break
          const like = this.coins().filter((o) => this.rank(day, o) === worst).sort((p, q) => p.of.day.localeCompare(q.of.day))
          for (const o of like) if (!c && this.makeWay(o, strict)) c = this.free(day, 2)
        }
      }
      c ??= this.distant(day)
      if (c) c.by = x
      else x.short++
    }
  }
  /** Take an advance away; the new code asks first whether that is allowed (`strict`). */
  unpay(a: Advance, how: 'ask' | 'old') {
    if (how === 'ask' && !this.mayUnpay(a)) return false
    this.did(() => {
      const losers = this.release(a, []).sort((p, q) => q.seq - p.seq)
      a.gone = true
      for (const x of losers) x.short++
      this.settle()
      for (const x of losers) {
        const c = x.short ? this.distant(x.day) : undefined
        if (!c) continue
        c.by = x
        x.short--
      }
    })
    return true
  }
  /** Whether every bill that holds a coin of this advance has another to go to. Nothing is moved. */
  private mayUnpay(a: Advance) {
    const before = this.coins().map((c) => [c, c.by] as const)
    const kept = !this.release(a, this.unexplained(), true).length
    for (const [c, by] of before) c.by = by
    return kept
  }
  /** Take the coins of an advance from their bills. Returns the bills left without, one entry for each coin. */
  private release(a: Advance, reserved: Coin[], asking = false) {
    const holders: Bill[] = []
    for (const c of a.coins) {
      const spare = () => this.coins().find((d) => !d.by && d.of !== a && !reserved.includes(d) && this.same(d.of.day, a.day))
      if (!c.by) {
        // Set aside for credit nothing explains: another of the same years does as well.
        if (!reserved.includes(c)) continue
        const twin = spare()
        if (twin) reserved[reserved.indexOf(c)] = twin
        else return this.bills
        continue
      }
      const go = (strict: boolean) => {
        const twin = spare()
        if (twin) { twin.by = c.by; c.by = null; return true }
        return this.makeWay(c, strict, reserved)
      }
      if (go(true)) continue
      if (asking) return this.bills
      if (go(false)) continue
      // Coins of the same years are alike: the last bill among their holders loses its own.
      const last = this.coins().filter((d) => d.by && this.same(d.of.day, a.day)).sort((p, q) => q.by!.seq - p.by!.seq)[0]!
      holders.push(last.by!)
      last.by = c.by
      c.by = null
    }
    return holders
  }
  oldMayUnpay(a: Advance) {
    const left = this.coins().filter((c) => c.of !== a && this.own(c.of.day) === this.own(a.day)).length * this.coin
    return this.bills.filter((x) => !x.gone && this.own(x.day) === this.own(a.day)).reduce((s, x) => s + x.adv, 0) <= left
  }
  unbill(x: Bill) {
    this.did(() => {
      x.gone = true
      x.short = 0
      for (const c of this.coins()) if (c.by === x) c.by = null
      this.settle()
    })
  }
  /** No coin counts twice: every credit is held by a coin or known to be unexplained. */
  check() {
    for (const x of this.bills.filter((y) => !y.gone)) {
      const held = this.coins().filter((c) => c.by === x)
      assert.equal(held.length + x.short, x.adv / this.coin, 'the model keeps its own books')
      assert.ok(held.every((c) => this.rank(x.day, c) < 9 || this.next(x.day, c)), 'a coin out of reach')
    }
  }
}

/** A repeatable stream of numbers from 0 to 1 (mulberry32). */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const tally = { bills: 0, credited: 0, oldBills: 0, crossed: 0, cancels: 0, refused: 0, notes: 0, corrected: 0, deposits: 0, unexplained: 0, certain: 0, choice: 0, less: 0, more: 0, doubled: 0, postings: 0 }
let serial = 0

const outcome = async (doing: Promise<unknown>) => {
  try { await doing; return 'done' } catch (e) { return String((e as { code?: string }).code ?? e) }
}

/** Everything the books hold for a supplier, without numbers and names: the journal, reversals included, and the ledger. */
const postings = async (payee: string) =>
  (await authDb.execute(sql`with docs as (
      select entry_id from finance_invoices where party_id = ${payee} union all select entry_id from finance_payments where party_id = ${payee})
    select 'journal' as book, e.posting_date::text as day, l.account_id::text as account, l.debit_paise - l.credit_paise as paise, (e.reversal_of is not null)::text as what
      from finance_journal_entries e join finance_journal_lines l on l.entry_id = e.id
     where e.id in (select entry_id from docs) or e.reversal_of in (select entry_id from docs)
    union all select 'ledger', posting_date::text, account_id::text, amount_paise, voucher_type from finance_party_ledger where party_id = ${payee}
    order by 1, 2, 3, 4, 5`)).rows

/**
 * One supplier's book, 6 to 14 acts, some by v0.16.0. After each act the figures are those of the model. With `wrong`,
 * the institution's years start in that month at first: v0.16.0 works under them, then this code, then they are repaired.
 */
async function sequence(b: Books, seed: number, wrong?: number) {
  const r = random(seed * 16 + b.month)
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
  const m = new Model(wrong ?? b.month, pick([25_000, 25_010, 18_351]))
  const unit = m.coin * 4 // half a bill's tax, and half of that, are still whole coins
  const payee = { ...b, payee: await newPayee(b) }
  // For an April start v0.16.0 does everything a second time, for another supplier.
  const twin = b.month === 4 && v0160 && !wrong ? { ...b, payee: await newPayee(b) } : null
  const twins = new Map<string, string>()
  const acts = 6 + Math.floor(r() * 9)
  const mode = pick(['new', 'old then new', 'old then new', 'old then new', 'mixed'] as const)
  const turn = Math.floor(acts * (0.3 + 0.5 * r()))
  const repairAt = wrong ? turn + Math.floor(r() * (acts - turn)) : -1
  const log: string[] = wrong ? [`the years start in month ${wrong}`] : []
  const y = pick([2025, 2026, 2027])
  const day = () => {
    // On either side of a 1 April or of the institution's own new year: by a day or two, or by up to ten weeks.
    const reach = r() < 0.3 ? 2 : 70
    const d = new Date(Date.UTC(y + pick([0, 0, 0, 1]), pick(wrong ? [4, b.month, wrong] : [4, b.month]) - 1, 1 + Math.floor(r() * 2 * reach) - reach))
    return d.toISOString().slice(0, 10)
  }
  const fail = (what: string) => `seed ${seed}, start ${b.month}${wrong ? ` repaired from ${wrong}` : ''}, coin ${m.coin}: ${what}\n${log.join('\n')}`

  const enter = async (on: string, net: number, old: boolean, amends?: Bill) => {
    const span = old ? m.own : m.tax
    const due = m.due(on, net, span)
    const adv = Math.min(due, old ? m.oldSpare(on) : m.spare(on))
    if (!old && process.env.TDS_MODEL_REPORT) {
      const range = m.range(on)
      const left = m.spare(on)
      const kind = !range ? 'doubled' : left < range[0] ? 'less' : left > range[1] ? 'more' : range[0] === range[1] ? 'certain' : 'choice'
      tally[kind]++
      if (kind === 'less' || kind === 'more') console.log(`${kind}: ${fail(`bill ${on}, unused ${left}, by who made what ${range}`)}`)
    }
    const run = async (who: Books, api: Api, from?: string) => {
      if (!from) return bill(who, on, net, api)
      const { id } = (await api.amendInvoice(who.maker, { invoiceId: from })) as { id: string }
      await api.saveInvoice(who.maker, { invoiceId: id, kind: 'purchase', partyId: who.payee, postingDate: on, billNo: `B-${++n}`, lines: [{ description: 'Advice', qty: '2', rate: rupees(net / 2) }] })
      await api.submitInvoice(who.checker, { invoiceId: id })
      return { id, ...(await figures(id)) }
    }
    const real = old && v0160 ? v0160 : patched
    const got = await run(payee, real, amends?.id)
    if (old && !v0160) {
      await force(sql`update finance_invoices set tds_paise = ${due - adv}, tds_advance_paise = ${adv} where id = ${got.id}`)
      Object.assign(got, { tds: due - adv, adv })
    }
    log.push(`${old ? 'v0.16.0' : 'new'} bill ${on} net ${net}: tds ${got.tds} credit ${got.adv}`)
    assert.deepEqual({ tds: got.tds, adv: got.adv }, { tds: due - adv, adv }, fail('the bill'))
    if (twin) {
      const other = await run(twin, v0160!, amends && twins.get(amends.id))
      twins.set(got.id, other.id)
      assert.deepEqual({ tds: got.tds, adv: got.adv }, { tds: other.tds, adv: other.adv }, fail('not what v0.16.0 gives'))
    }
    m.bill(got.id, on, net, got.tds, got.adv, old)
    tally.bills++
    if (got.adv) tally.credited++
    if (old) tally.oldBills++
  }

  for (let act = 0; act < acts; act++) {
    if (act === repairAt) {
      await setYears(b, b.month, [2024, 2025, 2026, 2027, 2028])
      await authDb.execute(sql`update finance_settings set fiscal_year_start_month = ${b.month} where institution_id = ${b.id}`)
      m.repair(b.month)
      log.push('the years are repaired')
    }
    const old = wrong ? act < turn : b.month !== 4 && (mode === 'old then new' ? act < turn : mode === 'mixed' && r() < 0.5)
    const what = r()
    const api = old && v0160 ? v0160 : patched
    if (what < 0.32 || act === 0) {
      const [on, tds] = [day(), unit * (1 + Math.floor(r() * 4))]
      const id = await advance(payee, on, tds, api)
      if (twin) twins.set(id, await advance(twin, on, tds, v0160!))
      m.pay(id, on, tds)
      log.push(`advance ${on} tax ${tds}`)
    } else if (what < 0.7) {
      await enter(day(), unit * 10 * (3 + Math.floor(r() * 7)), old)
    } else if (what < 0.84) {
      const a = pick(m.advances.filter((x) => !x.gone).concat(m.advances.slice(0, 1)))
      if (a.gone) continue
      const want = a.deposited ? 'tds_deposited' : (old ? m.oldMayUnpay(a) && m.unpay(a, 'old') : m.unpay(a, 'ask')) ? 'done' : 'tds_absorbed'
      let got = want
      if (old && !v0160) { if (want === 'done') await oldCancel(a.id) } else got = await outcome(cancel(payee, a.id, api))
      log.push(`${old ? 'v0.16.0' : 'new'} cancel of advance ${a.day}: ${got}`)
      assert.equal(got, want, fail('the cancel'))
      if (twin) assert.equal(got, await outcome(cancel(twin, twins.get(a.id)!, v0160!)), fail('not what v0.16.0 does'))
      tally.cancels++
      if (got !== 'done') tally.refused++
    } else if (what < 0.93) {
      const live = m.bills.filter((x) => !x.gone && !x.noted && !x.deposited)
      if (!live.length) continue
      const x = pick(live)
      const reason = 'entered wrongly'
      await api.cancelInvoice(payee.maker, { invoiceId: x.id, reason })
      if (twin) await v0160!.cancelInvoice(twin.maker, { invoiceId: twins.get(x.id)!, reason })
      m.unbill(x)
      log.push(`cancel of bill ${x.day}`)
      if (r() < 0.6) { await enter(r() < 0.5 ? x.day : day(), x.net, old, x); tally.corrected++ }
    } else if (what < 0.97) {
      const live = m.bills.filter((x) => !x.gone && x.noted < 2 && x.tds % (2 * m.coin) === 0)
      if (!live.length) continue
      const x = pick(live)
      const on = r() < 0.5 ? x.day : day()
      const note = async (who: Books, invoiceId: string, with_: Api) => {
        const line = (await authDb.execute<{ id: string }>(sql`select id from finance_invoice_lines where invoice_id = ${invoiceId}`)).rows[0]!.id
        const { id } = (await with_.makeReturn(who.maker, { invoiceId, postingDate: on, lines: [{ lineId: line, qty: '1' }] })) as { id: string }
        await with_.submitInvoice(who.checker, { invoiceId: id })
        return (await figures(id)).tds
      }
      const tds = await note(payee, x.id, api)
      assert.equal(tds, x.tds / 2, fail('the debit note'))
      if (twin) assert.equal(tds, await note(twin, twins.get(x.id)!, v0160!), fail('the note is not what v0.16.0 gives'))
      x.noted++
      m.notes.push({ day: on, net: x.net / 2, tds, deposited: false })
      log.push(`debit note ${on} for half of bill ${x.day}: tax ${tds}`)
      tally.notes++
    } else {
      const month = pick([...m.advances, ...m.bills]).day.slice(0, 7)
      const waiting = [...m.advances.filter((x) => !x.gone), ...m.bills.filter((x) => !x.gone && x.tds > 0)].filter((x) => !x.deposited && x.day.startsWith(month))
      const s = String(++serial + 10_000)
      const got = await outcome(patched.recordChallan(b.checker, { form: '26Q', month, depositedOn: '2026-12-01', bsrCode: '0510001', challanSerial: s, accountId: b.bank }))
      if (got === 'nothing_due') continue
      assert.equal(got, 'done', fail('the deposit'))
      for (const x of waiting) x.deposited = true
      log.push(`tax of ${month} deposited`)
      tally.deposits++
    }
    m.check()
    // Unless v0.16.0 worked after this code: in all, never more credit than tax paid on advances.
    if (mode !== 'mixed' || wrong) {
      const [given, paid] = [m.bills.filter((x) => !x.gone).reduce((s, x) => s + x.adv, 0), m.coins().length * m.coin]
      assert.ok(given <= paid, fail(`${given} credited of ${paid}`))
    }
  }
  if (twin) {
    const [ours, theirs] = [await postings(payee.payee), await postings(twin.payee)]
    assert.ok(ours.length > 0)
    assert.deepEqual(ours, theirs, fail('the postings are not those of v0.16.0'))
    tally.postings += ours.length
  }
  if (m.bills.some((x) => x.short)) tally.unexplained++
  if (m.coins().some((c) => c.by && m.tax(c.by.day) !== m.tax(c.of.day))) tally.crossed++
}

// TDS_MODEL_BOOKS: how many random books for each start month; TDS_MODEL_FROM: the first seed; TDS_MODEL_MONTHS: which;
// TDS_MODEL_REPORT: print what they held; TDS_MODEL_KEEP: leave them in a database that is thrown away.
const COUNT = Number(process.env.TDS_MODEL_BOOKS ?? 40)
const FROM = Number(process.env.TDS_MODEL_FROM ?? 1)
for (const month of (process.env.TDS_MODEL_MONTHS ?? '1,4,7,10').split(',').map(Number)) {
  test(`start month ${month}: ${COUNT} random books agree with the model (NEW-2775, NEW-2798, NEW-2799)`, async () => {
    let next = FROM
    const errors: Error[] = []
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        const b = await books(month)
        while (next < FROM + COUNT) await sequence(b, next++).catch((e) => errors.push(e as Error))
      }),
    )
    if (process.env.TDS_MODEL_REPORT) console.log(`start ${month}, books ${COUNT} from ${FROM}: ${errors.length} wrong, ${JSON.stringify(tally)}`)
    for (const k of Object.keys(tally) as (keyof typeof tally)[]) tally[k] = 0
    if (errors[0]) { errors[0].message = `${errors.length} of ${COUNT} books differ. ${errors[0].message}`; throw errors[0] }
  })

  test(`start month ${month}: ${COUNT} random books whose years are repaired agree with the model (NEW-2845)`, async () => {
    let next = FROM
    const errors: Error[] = []
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (next < FROM + COUNT) {
          const seed = next++
          const wrong = [1, 4, 7, 10].filter((x) => x !== month)[seed % 3]!
          await sequence({ ...(await books(wrong)), month }, seed, wrong).catch((e) => errors.push(e as Error))
        }
      }),
    )
    if (process.env.TDS_MODEL_REPORT) console.log(`start ${month} repaired, books ${COUNT} from ${FROM}: ${errors.length} wrong, ${JSON.stringify(tally)}`)
    for (const k of Object.keys(tally) as (keyof typeof tally)[]) tally[k] = 0
    if (errors[0]) { errors[0].message = `${errors.length} of ${COUNT} books differ. ${errors[0].message}`; throw errors[0] }
  })
}
