import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer, trialBalance, type Actor as Books } from '@campusos/module-finance/api'
import { chargeStudent, issueInvoices, receivableReport, recordPayment, studentLedger, type Actor } from './api'

// Loaded as a record so that, before the functions exist, the tests fail on
// their assertions rather than the whole file failing to load.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (await import('./api')) as Record<string, any>

/**
 * Repairing a legacy free-hand reversed receipt (NEW-92, P1-03f): two administrators, the proved reversal, no new journal.
 */

let n = 0
const SLUG = 'fees-receiptrepair-'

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
    .values({ slug: tag, name: 'Repair College', allowedEmailDomains: [`${tag}.test`] })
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

async function invoiced(c: Campus) {
  await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Hostel, Sem 1', amount: '100' })
  await issueInvoices(c.admin, { termId: c.termId })
}

/** A receipt recorded by the clerk, then reversed free-hand in finance by admin two, as before P1-03b. */
async function legacyReversed(c: Campus) {
  const p = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '100', method: 'cash' })
  await withTenant(c.id, async (tx) => {
    const { reverseWithin } = await import('@campusos/module-finance/api')
    const { audit } = await import('@campusos/db')
    const [e] = (await tx.execute(sql`select id from finance_journal_entries where source_ref = ${'payment:' + p.id}`)).rows as { id: string }[]
    await reverseWithin(tx, c.id, c.admin2.id, e!.id, 'free hand', '2026-03-01')
    await audit(tx, {
      institutionId: c.id,
      actorId: c.admin2.id,
      actorEmail: c.admin2.email ?? null,
      moduleId: 'finance',
      action: 'journal.reverse',
      entity: 'finance_journal_entries',
      entityId: e!.id,
      reason: 'free hand',
    })
  })
  return p
}

test('the receipt repair workflow exists', () => {
  assert.equal(typeof api.requestReceiptRepair, 'function', 'requestReceiptRepair is missing')
})

test('an ordinary void of a free-hand reversed receipt is refused; a two-admin repair voids it with no new journal (NEW-92)', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  await assert.rejects(() => api.voidPayment(c.admin, { paymentId: p.id, reason: 'entered against the wrong student' }), code('already_reversed'))
  const journal = async () =>
    Number((await withTenant(c.id, async (tx) => (await tx.execute(sql`select count(*)::int as n from finance_journal_entries`)).rows[0] as { n: number })).n)
  const entries = await journal()

  assert.equal(typeof api.requestReceiptRepair, 'function', 'requestReceiptRepair is missing')
  const req = await api.requestReceiptRepair(keyed(c.admin, 'repair-req-0001'), { paymentId: p.id, reason: 'reversed free-hand before the void existed' })
  const done = await api.decideReceiptRepair(keyed(c.admin2, 'repair-dec-0001'), { repairId: req.id, decision: 'applied', reason: 'checked the journal and the audit trail' })
  assert.equal(done.decision, 'applied')

  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.outstandingPaise, 10_000)
  assert.equal((l.payments[0] as { status?: string }).status, 'voided')
  assert.equal(await journal(), entries, 'no journal entry was added')
  assert.equal(await balance(c, RECEIVABLE), 10_000)
  await reconciled(c)
})

/** The database's own message, which drizzle keeps on the cause. */
const cause = (re: RegExp) => (e: unknown) => re.test(String((e as { cause?: { message?: string } }).cause?.message))

const sqlRows = (c: Campus, q: ReturnType<typeof sql>) => withTenant(c.id, async (tx) => (await tx.execute(q)).rows as Record<string, unknown>[])

test('the repair table needs a proved reversal, two different people and a final decision (fees 0014)', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  const [rev] = await sqlRows(c, sql`select r.id from finance_journal_entries r join finance_journal_entries o on o.id = r.reversal_of where o.source_ref = ${'payment:' + p.id}`)
  const reversalId = String(rev!.id)
  // A reversal that is not this payment's is refused.
  const [other] = await sqlRows(c, sql`select id from finance_journal_entries where reversal_of is null and source_ref <> ${'payment:' + p.id} limit 1`)
  await assert.rejects(() =>
    sqlRows(c, sql`insert into fee_receipt_repairs (institution_id, payment_id, reversal_id, requested_by, request_reason)
        values (${c.id}::uuid, ${p.id}::uuid, ${String(other!.id)}::uuid, ${c.admin.id}, 'not its reversal')`),
  )
  const [row] = await sqlRows(c, sql`insert into fee_receipt_repairs (institution_id, payment_id, reversal_id, requested_by, request_reason)
        values (${c.id}::uuid, ${p.id}::uuid, ${reversalId}::uuid, ${c.admin.id}, 'reversed free-hand') returning id`)
  const id = String(row!.id)
  // Self-decision is refused by the table; a second open request for the payment is too.
  await assert.rejects(() => sqlRows(c, sql`update fee_receipt_repairs set decision = 'applied', decided_by = ${c.admin.id}, decided_at = now(), decision_reason = 'myself' || 'ok' where id = ${id}::uuid`))
  await assert.rejects(() =>
    sqlRows(c, sql`insert into fee_receipt_repairs (institution_id, payment_id, reversal_id, requested_by, request_reason)
        values (${c.id}::uuid, ${p.id}::uuid, ${reversalId}::uuid, ${c.admin2.id}, 'again please')`),
  )
  await sqlRows(c, sql`update fee_receipt_repairs set decision = 'rejected', decided_by = ${c.admin2.id}, decided_at = now(), decision_reason = 'not convinced' where id = ${id}::uuid`)
  // Final, and retained.
  await assert.rejects(() => sqlRows(c, sql`update fee_receipt_repairs set decision = 'applied', decision_reason = 'changed my mind' where id = ${id}::uuid`), cause(/final/))
  await assert.rejects(() => sqlRows(c, sql`delete from fee_receipt_repairs where id = ${id}::uuid`), cause(/retained/))
  // Another tenant sees none.
  const o = await campus(false)
  assert.equal((await sqlRows(o, sql`select 1 from fee_receipt_repairs`)).length, 0)
})
