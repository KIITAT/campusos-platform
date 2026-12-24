import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer } from '@campusos/module-finance/api'
import { statementSql } from './api/ledger-statement'
import { awardScholarship, chargeStudent, createFeeItem, createScholarship, grantWaiver, issueInvoices, recordPayment, refundPayment, studentLedger, type Actor } from './api'
import { pages } from './pages'

// Loaded as a record so that, before the functions exist, the tests fail on
// their assertions rather than the whole file failing to load.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (await import('./api')) as Record<string, any>

/**
 * The student ledger's statement (KAN-22): one dated Dr/Cr row per money event
 * with a running balance, whose last balance is the outstanding figure the
 * page already shows (or the overpaid one, as Cr).
 */

let n = 0
const SLUG = 'fees-statement-'

interface Campus {
  id: string
  admin: Actor
  admin2: Actor
  clerk: Actor
  s1: string
  s2: string
  termId: string
  programId: string
}

async function campus(): Promise<Campus> {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Statement College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `adm2@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm Two' },
      { email: `clerk@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One Student' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Two Student' },
    ])
    .returning({ id: users.id })
  const actor = (k: number, email: string, role: Actor['role']): Actor => ({ id: people[k]!.id, email, role, institutionId: id })
  const admin = actor(0, `adm@${tag}.test`, 'institution_admin')
  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  const program = await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(admin, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })
  const section = await academic.createSection(admin, { programId: program.id, label: 'a', admissionYear: 2026 })
  for (const p of [people[3]!, people[4]!]) {
    await academic.addSectionMember(admin, { sectionId: section.id, userId: p.id })
    await academic.declareProgram(admin, { studentId: p.id, programId: program.id, declaredOn: '2025-07-01' })
  }
  await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
  return {
    id,
    admin,
    admin2: actor(1, `adm2@${tag}.test`, 'institution_admin'),
    clerk: actor(2, `clerk@${tag}.test`, 'accounts_staff'),
    s1: people[3]!.id,
    s2: people[4]!.id,
    termId: term.id,
    programId: program.id,
  }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const charge = (c: Campus, label: string, amount: string) =>
  createFeeItem(c.admin, { programId: c.programId, termId: c.termId, label, amount })
const pay = (c: Campus, amount: string, method = 'cash') =>
  recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount, method, allowAdvance: true })
const statement = (c: Campus, who = c.s1) => api.feeLedgerStatement(c.admin, who, c.termId)

/** Move a payment's date as the owner, past the amend guard (a recorded payment is only amended by an audited change). */
const redate = (id: string, at: string) =>
  authDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(sql`update fee_payments set received_at = ${at}::timestamptz where id = ${id}`)
  })

test('the pure builder sorts by day, charges before payments, and runs the balance', () => {
  const ev = (day: string, rank: number, id: string, net: number) => ({ day, at: `${day}T10:00:00Z`, rank, id, particulars: id, net })
  const out = api.statementOf([
    ev('2026-02-03', 2, 'p2', -3000),
    ev('2026-02-03', 0, 'c2', 4000),
    ev('2026-02-01', 2, 'p1', -1000),
    ev('2026-02-01', 0, 'c1', 10000),
  ])
  assert.deepEqual(out.rows.map((r: { particulars: string }) => r.particulars), ['c1', 'p1', 'c2', 'p2'])
  assert.deepEqual(out.rows.map((r: { balancePaise: number }) => r.balancePaise), [10000, 9000, 13000, 10000])
  assert.deepEqual(out.rows.map((r: { drPaise: number | null }) => r.drPaise), [10000, null, 4000, null])
  assert.deepEqual(out.rows.map((r: { crPaise: number | null }) => r.crPaise), [null, 1000, null, 3000])
  assert.equal(out.closingPaise, 10000)
  assert.equal(out.footer.drPaise, 14000)
  assert.equal(out.footer.crPaise, 4000)
  assert.match(out.rows[0].balance, /Dr$/)
})

test('an empty ledger has no rows and no footer', async () => {
  const c = await campus()
  const s = await statement(c, c.s2)
  assert.deepEqual(s.rows, [])
  assert.equal(s.footer, null)
  assert.equal(s.closingPaise, 0)
  assert.equal(s.reconciled, true)
})

test('a charge, then a part payment: the last balance is the outstanding figure, as Dr', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  const p = await pay(c, '20000')
  await redate(p.id, new Date(Date.now() + 86_400_000).toISOString())

  const s = await statement(c)
  assert.equal(s.rows.length, 2)
  assert.equal(s.rows[0].drPaise, 4_500_000)
  assert.equal(s.rows[0].crPaise, null)
  assert.equal(s.rows[1].crPaise, 2_000_000)
  assert.match(s.rows[1].particulars, new RegExp(p.receiptNo))
  assert.deepEqual(s.rows.map((r: { balancePaise: number }) => r.balancePaise), [4_500_000, 2_500_000])
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(s.closingPaise, l.outstandingPaise)
  assert.equal(s.closingPaise, 2_500_000)
  assert.equal(s.reconciled, true)
  assert.match(s.rows[1].balance, /Dr$/)
  assert.equal(s.footer.drPaise, 4_500_000)
  assert.equal(s.footer.crPaise, 2_000_000)
  assert.match(s.footer.balance, /Dr$/)
})

test('a payment on the day of the charge still comes after it', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await pay(c, '1000')
  const s = await statement(c)
  assert.equal(s.rows[0].drPaise, 4_500_000)
  assert.equal(s.rows[1].crPaise, 100_000)
})

test('an overpaid student closes as Cr, equal to the overpaid figure', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await pay(c, '50000')
  const s = await statement(c)
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.overpaidPaise, 500_000)
  assert.equal(s.closingPaise, -l.overpaidPaise)
  assert.match(s.rows.at(-1).balance, /Cr$/)
  assert.match(s.footer.balance, /Cr$/)
})

test('a voided payment is left out, as the books leave it out', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  const p = await pay(c, '45000')
  await api.voidPayment(c.admin, { paymentId: p.id, reason: 'entered against the wrong student' })
  const s = await statement(c)
  assert.equal(s.rows.length, 1)
  assert.equal(s.closingPaise, 4_500_000)
  assert.equal(s.closingPaise, (await studentLedger(c.admin, c.s1, c.termId)).outstandingPaise)
})

test('a waiver is a credit and the balance still equals what is owed', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '5000', reason: 'merit concession' })
  await pay(c, '10000')
  const s = await statement(c)
  assert.ok(s.rows.some((r: { particulars: string; crPaise: number | null }) => /Waiver/.test(r.particulars) && r.crPaise === 500_000))
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(s.closingPaise, l.outstandingPaise)
  assert.equal(s.closingPaise, 3_000_000)
  assert.equal(s.reconciled, true)
})

test('a waiver waiting for approval is no row and no credit; once approved it is one row', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await withTenant(c.id, (tx) =>
    wf.setRule(tx, c.id, c.admin, { docType: 'fee_waiver', minAmountPaise: 0, steps: [{ kind: 'role', approver: 'institution_admin', slaHours: null, escalateToRole: null }] }),
  )
  const input = { studentId: c.s1, feeItemId: item.id, amount: '5000', reason: 'merit concession' }
  const asked = (await grantWaiver(c.admin, input)) as { requested?: true; requestId: string }
  assert.equal(asked.requested, true)
  const pending = await statement(c)
  assert.deepEqual(pending.rows.map((r: { particulars: string }) => r.particulars), ['Fees charged'])
  assert.equal(pending.closingPaise, 4_500_000)
  assert.equal(pending.reconciled, true)
  await withTenant(c.id, (tx) => wf.decide(tx, c.id, c.admin2, { requestId: asked.requestId, decision: 'approved' }))
  await grantWaiver(c.admin, input)
  const done = await statement(c)
  assert.deepEqual(done.rows.map((r: { crPaise: number | null }) => r.crPaise), [null, 500_000])
  assert.equal(done.closingPaise, 4_000_000)
  assert.equal(done.reconciled, true)
})

test('a scholarship and a charge credit note are credits, and the books are still reproduced', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  const rule = await createScholarship(c.admin, { code: 'MERIT', name: 'Merit', kind: 'merit', basis: 'fixed', amountPaise: '1000' })
  await awardScholarship(c.admin, { scholarshipId: rule.id, studentId: c.s1, termId: c.termId })
  const ch = await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Hostel, Sem 1', amount: '2000' })
  await issueInvoices(c.admin, { termId: c.termId })
  await api.issueChargeCredit({ ...c.admin, idempotencyKey: 'stmt-credit-0001' }, { chargeId: ch.id, amount: '400', reason: 'unused days, left early' })
  const s = await statement(c)
  const names = s.rows.map((r: { particulars: string }) => r.particulars)
  assert.ok(names.includes('Scholarship'))
  assert.ok(names.some((x: string) => x.startsWith('Credit note: Hostel')))
  assert.equal(s.footer.drPaise, 4_700_000)
  assert.equal(s.footer.crPaise, 100_000 + 40_000)
  assert.equal(s.closingPaise, (await studentLedger(c.admin, c.s1, c.termId)).balancePaise)
  assert.equal(s.reconciled, true)
})

test('a refund is a debit', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  const p = await pay(c, '50000')
  await refundPayment({ ...c.admin2, idempotencyKey: 'stmt-refund-0001' }, { paymentId: p.id, amount: '5000', reason: 'overpaid in error' })
  const s = await statement(c)
  const refund = s.rows.at(-1)
  assert.equal(refund.drPaise, 500_000)
  assert.equal(s.closingPaise, 0)
  assert.equal(s.closingPaise, (await studentLedger(c.admin, c.s1, c.termId)).balancePaise)
})

test('charges not yet invoiced are not rows, so the books figure is still reproduced', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  const s = await statement(c)
  assert.deepEqual(s.rows, [])
  assert.equal(s.reconciled, true)
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).notYetInvoicedPaise, 4_500_000)
})

test('the page carries the statement above the charges, in the fixed money columns', async () => {
  const page = pages.find((p) => p.path === '/student')!
  const sections = page.sections!({
    statement: [],
    statementFooter: null,
    invoiced: true,
  } as never)
  const tables = sections.filter((s) => s.kind === 'table') as { title?: string; columns: { key: string; kind?: string }[]; footer?: string; fixedOrder?: boolean }[]
  assert.equal(tables[0]!.title, 'Statement')
  assert.equal(tables[0]!.fixedOrder, true)
  assert.equal(tables[0]!.footer, 'statementFooter')
  assert.deepEqual(tables[0]!.columns.map((c) => c.key), ['date', 'particulars', 'drPaise', 'crPaise', 'balance'])
  assert.equal(tables[0]!.columns[2]!.kind, 'money')
  assert.equal(tables[1]!.title, 'Charges')
})

/** Date an invoice's issues, and optionally a waiver's creation, as the owner (the amend guards forbid it otherwise). */
const dated = (c: Campus, issues: string[], waiverAt?: string) =>
  authDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(sql`update fee_invoices set versions_issued_at = ${sql.raw(`ARRAY[${issues.map((d) => `'${d}'::timestamptz`).join(',')}]`)}, issued_at = ${issues[0]}::timestamptz where student_id = ${c.s1}`)
    if (waiverAt) await tx.execute(sql`update fee_waivers set created_at = ${waiverAt}::timestamptz where student_id = ${c.s1}`)
  })

test('a supplementary issue is its own debit on its own day, not folded into the first one', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  const p = await pay(c, '45000')
  await redate(p.id, '2026-01-20T06:30:00Z')
  await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Lab fee', amount: '2000' })
  await issueInvoices(c.admin, { termId: c.termId })
  await dated(c, ['2026-01-10T06:30:00Z', '2026-04-15T06:30:00Z'])

  const s = await statement(c)
  assert.deepEqual(s.rows.map((r: { date: string }) => r.date), ['2026-01-10', '2026-01-20', '2026-04-15'])
  assert.deepEqual(s.rows.map((r: { balancePaise: number }) => r.balancePaise), [4_500_000, 0, 200_000])
  assert.equal(s.rows[2].drPaise, 200_000)
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(s.closingPaise, l.outstandingPaise)
  assert.equal(s.reconciled, true)
})

test('a waiver granted before the invoice is dated at the invoice, after the charge', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '5000', reason: 'merit concession' })
  await issueInvoices(c.admin, { termId: c.termId })
  await dated(c, ['2026-01-10T06:30:00Z'], '2026-01-02T06:30:00Z')

  const s = await statement(c)
  assert.deepEqual(s.rows.map((r: { date: string }) => r.date), ['2026-01-10', '2026-01-10'])
  assert.match(s.rows[0].particulars, /Fees charged/)
  assert.match(s.rows[1].particulars, /Waiver/)
  assert.deepEqual(s.rows.map((r: { balancePaise: number }) => r.balancePaise), [4_500_000, 4_000_000])
  assert.equal(s.reconciled, true)
})

test('a waiver revised after invoicing is one row for what rode in the invoice and one per revision', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '5000', reason: 'merit concession' })
  await issueInvoices(c.admin, { termId: c.termId })
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '8000', reason: 'raised after review' })
  const s = await statement(c)
  const credits = s.rows.filter((r: { particulars: string }) => /Waiver/.test(r.particulars)).map((r: { crPaise: number }) => r.crPaise)
  assert.deepEqual(credits, [500_000, 300_000])
  assert.equal(s.closingPaise, 3_700_000)
  assert.equal(s.reconciled, true)
})

test('the page and its statement are read in one pass, so the closing balance is the page figure', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await pay(c, '20000')
  const both = await api.studentLedgerWithStatement(c.admin, c.s1, c.termId)
  assert.equal(both.statement.closingPaise, both.ledger.balancePaise)
  const page = pages.find((p) => p.path === '/student')!
  const data = (await page.load!(c.admin as never, new Request(`https://x/?studentId=${c.s1}&termId=${c.termId}`))) as Record<string, number & { balancePaise: number }>
  assert.equal(data.statementFooter!.balancePaise, data.outstanding! - data.overpaid!)
  assert.equal(data.statementFooter!.balancePaise, 2_500_000)
})

test('the Statement shows up to 500 rows, and says so rather than footing a cut list', () => {
  const page = pages.find((p) => p.path === '/student')!
  const table = (d: object) => page.sections!({ statement: [], statementFooter: null, invoiced: true, ...d } as never)
  assert.equal((table({}).find((s) => s.kind === 'table') as { pageSize?: number }).pageSize, 500)
  const cut = table({ statementCut: 612 }).find((s) => s.kind === 'note' && /500/.test(s.text)) as { text: string } | undefined
  assert.match(cut!.text, /612/)
})

const waiverOf = async (c: Campus) =>
  (await authDb.execute<{ id: string }>(sql`select id from fee_waivers where student_id = ${c.s1}`)).rows[0]!.id

test('a void takes the earlier waiver revisions with it, before and after the term is issued again (NEW-1883)', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '3000', reason: 'merit concession' })
  await api.voidInvoice(c.admin, { studentId: c.s1, termId: c.termId, reason: 'issued against the wrong term' })
  const voided = await statement(c)
  assert.deepEqual(voided.rows, [])
  assert.equal(voided.reconciled, true)

  await issueInvoices(c.admin, { termId: c.termId })
  const again = await statement(c)
  assert.deepEqual(again.rows.map((r: { drPaise: number | null }) => r.drPaise), [4_500_000, null])
  assert.deepEqual(again.rows.map((r: { crPaise: number | null }) => r.crPaise), [null, 300_000])
  assert.equal(again.reconciled, true)
})

/**
 * NEW-2145: a void is dated 12:00 UTC of the institution's day and a waiver posting carries the clock's time, so
 * the two must not be compared. The process clock is set to each instant of one day in India (the database keeps
 * its own, which gives the true order of the two entries).
 */
for (const [name, utc, dayBefore] of [
  ['midnight in India', '18:30:00', true],
  ['18:31 UTC', '18:31:00', true],
  ['12:00 UTC', '12:00:00', false],
  ['18:29 UTC', '18:29:00', false],
] as const) {
  test(`a void takes back the waivers raised before it and none raised after it, at ${name} (NEW-2145)`, async (t) => {
    const c = await campus()
    const item = await charge(c, 'Tuition', '45000')
    const [{ day }] = (await authDb.execute<{ day: string }>(sql`select (now() at time zone 'Asia/Kolkata')::date::text as day`)).rows as [{ day: string }]
    const at = new Date(`${day}T${utc}Z`).getTime() - (dayBefore ? 86_400_000 : 0)
    t.mock.timers.enable({ apis: ['Date'], now: at })
    const waive = (amount: string) => grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount, reason: 'merit concession' })
    const money = async () => {
      const s = await statement(c)
      assert.equal(s.reconciled, true)
      // Sorted: the order of two rows of one day is by times from the two clocks here.
      return s.rows.map((r: { drPaise: number | null; crPaise: number | null }) => r.drPaise ?? -r.crPaise!).sort((a: number, b: number) => a - b)
    }

    await issueInvoices(c.admin, { termId: c.termId })
    t.mock.timers.tick(1000)
    await waive('3000')
    await api.voidInvoice(c.admin, { studentId: c.s1, termId: c.termId, reason: 'issued against the wrong term' })
    assert.deepEqual(await money(), [])

    t.mock.timers.tick(1000)
    await issueInvoices(c.admin, { termId: c.termId })
    t.mock.timers.tick(1000)
    await waive('8000')
    assert.deepEqual(await money(), [-500_000, -300_000, 4_500_000])
  })
}

test('a returned cheque is left out and the fees are owed again', async () => {
  const c = await campus()
  await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  const p = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '45000', method: 'cheque', reference: '000123', drawerIfsc: 'SBIN0001234', drawerAccount: '12345678901' })
  await api.bouncePayment(c.admin, { paymentId: p.id, bouncedOn: new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), reason: 'insufficient funds' })
  const s = await statement(c)
  assert.deepEqual(s.rows.map((r: { balancePaise: number }) => r.balancePaise), [4_500_000])
  assert.equal(s.reconciled, true)
})

test('a revoked waiver leaves no row and the charge is owed in full', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '5000', reason: 'merit concession' })
  await api.revokeWaiver(c.admin, { waiverId: await waiverOf(c), reason: 'granted to the wrong pupil' })
  const s = await statement(c)
  assert.deepEqual(s.rows.map((r: { balancePaise: number }) => r.balancePaise), [4_500_000])
  assert.equal(s.reconciled, true)
})

test('a full waiver closes the statement at nothing', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '45000', reason: 'full scholarship seat' })
  const s = await statement(c)
  assert.deepEqual(s.rows.map((r: { balancePaise: number }) => r.balancePaise), [4_500_000, 0])
  assert.equal(s.reconciled, true)
})

type Plan = { 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; Plans?: Plan[] }
/** The most journal rows any one step reads, or any join throws away, over all its loops. */
const rowsRead = (p: Plan): number => {
  const journal = /^finance_(journal|lines_|entries_)/.test(p['Relation Name'] ?? p['Index Name'] ?? '')
  const scanned = journal ? p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0) : 0
  return Math.max((scanned + (p['Rows Removed by Join Filter'] ?? 0)) * p['Actual Loops'], ...(p.Plans ?? []).map(rowsRead))
}

test('the statement reads its own journal entries, not the books (NEW-1884)', async () => {
  const c = await campus()
  const item = await charge(c, 'Tuition', '45000')
  await issueInvoices(c.admin, { termId: c.termId })
  // A voided invoice first, so the lookup of the void's own entry is in the plan too.
  await api.voidInvoice(c.admin, { studentId: c.s1, termId: c.termId, reason: 'issued against the wrong term' })
  await issueInvoices(c.admin, { termId: c.termId })
  await grantWaiver(c.admin, { studentId: c.s1, feeItemId: item.id, amount: '3000', reason: 'merit concession' })
  await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Lab fee', amount: '2000' })
  await issueInvoices(c.admin, { termId: c.termId })
  const worst = async () => {
    const { rows } = await withTenant(c.id, (tx) => tx.execute(sql`explain (analyze, format json) ${statementSql('Asia/Kolkata', c.s1, c.termId)}`))
    return rowsRead((rows[0] as { 'QUERY PLAN': { Plan: Plan }[] })['QUERY PLAN'][0]!.Plan)
  }
  const tables = ['finance_journal_entries', 'finance_journal_lines']
  const each = async (what: (t: string) => string) => { for (const t of tables) await authDb.execute(sql.raw(what(t))) }
  await each((t) => `alter table ${t} set (autovacuum_enabled = false)`)
  try {
    await each((t) => `analyze ${t}`)
    // 5,000 more entries in this institution's books, first unknown to the statistics, then known.
    await authDb.execute(sql`
      with e as (
        insert into finance_journal_entries (institution_id, posting_date, memo, source_module, source_ref)
        select ${c.id}, current_date, 'Noise ' || g, 'fees', 'noise:' || g from generate_series(1, 5000) g returning id, institution_id
      )
      insert into finance_journal_lines (institution_id, entry_id, account_id, debit_paise, credit_paise)
      select e.institution_id, e.id, a.id, v.dr, v.cr
        from e
        cross join (values ('cash', 100, 0), ('fee_income', 0, 100)) v(purpose, dr, cr)
        join finance_accounts a on a.institution_id = e.institution_id and a.purpose::text = v.purpose`)
    const stale = await worst()
    await each((t) => `analyze ${t}`)
    const known = await worst()
    console.log({ stale, known })
    assert.ok(stale < 500, `statistics behind: ${stale} rows`)
    assert.ok(known < 500, `statistics current: ${known} rows`)
  } finally {
    await each((t) => `alter table ${t} reset (autovacuum_enabled)`)
  }
})
