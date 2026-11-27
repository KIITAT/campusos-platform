import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer, trialBalance, type Actor as Books } from '@campusos/module-finance/api'
import { chargeStudent, issueInvoices, listStudentCharges, receivableReport, recordPayment, studentLedger, type Actor } from './api'

// Loaded as a record so that, before the functions exist, the tests fail on
// their assertions rather than the whole file failing to load.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (await import('./api')) as Record<string, any>

/**
 * A credit note against one invoiced student charge (NEW-102, P1-03f): a
 * noncash correction of a billed amount, posted Dr fee income / Cr fees
 * receivable, so the student ledger and the books move together.
 */

let n = 0
const SLUG = 'fees-chargecredit-'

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

async function campus(solo = true): Promise<Campus> {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Credit College', allowedEmailDomains: [`${tag}.test`] })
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
  if (solo) await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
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

const keyed = (a: Actor, key: string): Actor => ({ ...a, idempotencyKey: key })
const books = (c: Campus): Books => c.admin as unknown as Books
const code = (want: string) => (e: unknown) => (e as { code?: string }).code === want

async function balance(c: Campus, accountCode: string): Promise<number> {
  const tb = await trialBalance(books(c))
  return tb.rows.find((r) => r.code === accountCode)?.balancePaise ?? 0
}
const RECEIVABLE = '1100'
const INCOME = '4000'

async function reconciled(c: Campus) {
  const r = await withTenant(c.id, (tx) => receivableReport(tx))
  assert.equal(r.differencePaise, 0)
  assert.equal(r.unattributedPaise, 0)
  assert.equal(r.mismatchCount, 0)
}

/** An invoiced Rs 100 personal charge on student one. */
async function invoicedCharge(c: Campus, amount = '100') {
  await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Hostel, Sem 1', amount })
  await issueInvoices(c.admin, { termId: c.termId })
  const row = (await listStudentCharges(c.admin, c.termId)).rows.find((r) => r.studentId === c.s1)
  assert.ok(row, 'the charge exists')
  assert.equal(row.state, 'invoiced')
  return row
}

test('the charge credit workflow exists', () => {
  assert.equal(typeof api.issueChargeCredit, 'function', 'issueChargeCredit is missing')
})

test('a credit note moves the ledger and the books by the same amount and moves no cash (NEW-102)', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  const before = { rec: await balance(c, RECEIVABLE), inc: await balance(c, INCOME) }
  assert.equal(typeof api.issueChargeCredit, 'function', 'issueChargeCredit is missing')
  const r = await api.issueChargeCredit(keyed(c.admin, 'credit-key-0001'), { chargeId: ch.id, amount: '40', reason: 'unused days, left early' })
  assert.equal(r.amountPaise, 4000)

  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.chargedPaise, 10_000, 'the gross billed stays')
  assert.equal(l.creditedPaise, 4000)
  assert.equal(l.balancePaise, 6000)
  assert.equal(await balance(c, RECEIVABLE), before.rec - 4000)
  assert.equal(await balance(c, INCOME), before.inc + 4000, 'income is debited, so its credit balance falls')
  await reconciled(c)
  const cash = await withTenant(c.id, async (tx) =>
    (
      await tx.execute(sql`
        select count(*)::int as n from finance_journal_lines l
          join finance_accounts a on a.id = l.account_id and a.purpose in ('cash', 'bank')
          join finance_journal_entries e on e.id = l.entry_id where e.source_ref like 'charge-credit:%'`)
    ).rows[0] as { n: number },
  )
  assert.equal(cash.n, 0)
})
