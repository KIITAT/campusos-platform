import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, inArray, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import * as academic from '@campusos/module-academic/api'
import { trialBalance } from '@campusos/module-finance/api'
import { cancelStudentCharge, chargeStudent, createFeeItem, grantWaiver, issueInvoices, listStudentCharges, studentLedger, type Actor } from './api'

/**
 * Waivers and the cancelling of a manual charge can need an approval (P2-01,
 * decisions 546 and 547). Opt-in: with no rule, nothing changes.
 */

const SLUG = 'fees-approvals'
let inst = ''
const ids = { adm: '', adm2: '', clerk: '', s: [] as string[] }
const item = { bt: '' }
let termId = ''

const actor = (id: string): Actor => ({ id, role: 'institution_admin', institutionId: inst, email: null })
const adm = () => actor(ids.adm)
const clerk = (): Actor => ({ ...actor(ids.clerk), role: 'accounts_staff' })

before(async () => {
  await authDb.delete(institutions).where(inArray(institutions.slug, [SLUG]))
  const [row] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Approvals College', allowedEmailDomains: ['feeapprovals.test'] }).returning({ id: institutions.id })
  inst = row!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@feeapprovals.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'adm2@feeapprovals.test', institutionId: inst, role: 'institution_admin', name: 'Adm Two' },
      { email: 'clerk@feeapprovals.test', institutionId: inst, role: 'accounts_staff', name: 'Clerk' },
      ...[1, 2, 3, 4].map((i) => ({ email: `s${i}@feeapprovals.test`, institutionId: inst, role: 'student' as const, name: `Student ${i}` })),
    ])
    .returning({ id: users.id })
  ids.adm = people[0]!.id
  ids.adm2 = people[1]!.id
  ids.clerk = people[2]!.id
  ids.s = people.slice(3).map((p) => p.id)
  const dept = await academic.createDepartment(adm(), { code: 'gen', name: 'General' })
  const bt = await academic.createProgram(adm(), { departmentId: dept.id, code: 'BT', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  termId = (await academic.createTerm(adm(), { code: 'AUT26', name: 'Autumn', startsOn: '2026-07-01', endsOn: '2026-12-01' })).id
  const section = await academic.createSection(adm(), { programId: bt.id, label: 'a', admissionYear: 2025 })
  for (const s of ids.s) {
    await academic.addSectionMember(adm(), { sectionId: section.id, userId: s })
    await academic.declareProgram(adm(), { studentId: s, programId: bt.id, declaredOn: '2025-07-01' })
  }
  item.bt = (await createFeeItem(adm(), { programId: bt.id, termId, label: 'Tuition', amount: '45000' })).id
  await issueInvoices(adm(), { termId })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const rule = (docType: string, minAmountPaise: number) =>
  withTenant(inst, (tx) => wf.setRule(tx, inst, adm(), { docType, minAmountPaise, steps: [{ kind: 'role', approver: 'institution_admin', slaHours: null, escalateToRole: null }] }))
const approve = (requestId: string) => withTenant(inst, (tx) => wf.decide(tx, inst, actor(ids.adm2), { requestId, decision: 'approved' }))
const waiverRows = (student: string) => authDb.execute<{ id: string }>(sql`select id::text as id from fee_waivers where institution_id = ${inst} and student_id = ${student}`)
const waiverEntries = async () =>
  (await authDb.execute<{ id: string; debit: string; credit: string }>(sql`
    select e.id::text as id, coalesce(sum(l.debit_paise), 0)::text as debit, coalesce(sum(l.credit_paise), 0)::text as credit
      from finance_journal_entries e left join finance_journal_lines l on l.entry_id = e.id
     where e.institution_id = ${inst} and e.source_module = 'fees' and e.source_ref like 'waiver:%' group by e.id`)).rows

test('without a rule a waiver applies at once, as before', async () => {
  const w = await grantWaiver(adm(), { studentId: ids.s[0]!, feeItemId: item.bt, amount: '5000', reason: 'merit concession' })
  assert.ok((w as { id: string }).id)
  assert.equal((await waiverRows(ids.s[0]!)).rows.length, 1)
  assert.equal((await studentLedger(adm(), ids.s[0]!, termId)).waivedPaise, 500_000)
})

test('with a rule a waiver waits for approval, then applies once', async () => {
  await rule('fee_waiver', 100_000)
  const input = { studentId: ids.s[1]!, feeItemId: item.bt, amount: '5000', reason: 'hardship concession' }
  const before = (await waiverEntries()).length
  const asked = (await grantWaiver(adm(), input)) as { requested?: boolean; requestId?: string; notice?: string }
  assert.equal(asked.requested, true)
  assert.equal(asked.notice, 'Waiver requested. It needs approval before it applies.')
  assert.ok(!('id' in asked), 'a pending request must not return a waiver id')
  assert.equal((await waiverRows(ids.s[1]!)).rows.length, 0)
  await approve(asked.requestId!)
  const done = (await grantWaiver(adm(), input)) as { id?: string; requested?: boolean }
  assert.ok(done.id && !done.requested)
  const waiverAudit = await authDb.execute<{ request_id: string }>(sql`
    select detail ->> 'requestId' as request_id from audit_log
     where institution_id = ${inst} and action = 'fee.waiver_granted' and entity_id = ${done.id}`)
  assert.deepEqual(waiverAudit.rows.map((r) => r.request_id), [asked.requestId])
  assert.equal((await waiverRows(ids.s[1]!)).rows.length, 1)
  const entries = await waiverEntries()
  assert.equal(entries.length - before, 1)
  for (const e of entries) assert.equal(e.debit, e.credit)
  const ledgers = await Promise.all(ids.s.map((id) => studentLedger(adm(), id, termId)))
  const receivable = (await trialBalance(adm())).rows.find((r) => r.code === '1100')
  assert.equal(receivable?.balancePaise, ledgers.reduce((sum, ledger) => sum + ledger.outstandingPaise, 0))
  // The approval is spent: the same input asks again.
  const again = (await grantWaiver(adm(), input)) as { requested?: boolean }
  assert.equal(again.requested, true)
})

test('a small waiver below the threshold applies at once', async () => {
  const w = await grantWaiver(adm(), { studentId: ids.s[2]!, feeItemId: item.bt, amount: '500', reason: 'small concession' })
  assert.ok((w as { id?: string }).id)
  assert.equal((await waiverRows(ids.s[2]!)).rows.length, 1)
})

test('charge cancellation waits when a rule says so', async () => {
  const ch = await chargeStudent(adm(), { studentId: ids.s[3]!, termId, label: 'Duplicate ID card', amount: '300' })
  await rule('fee_charge_cancel', 0)
  const input = { chargeId: ch.id, reason: 'the card was found' }
  const asked = (await cancelStudentCharge(clerk(), input)) as { requested?: boolean; requestId?: string; notice?: string }
  assert.equal(asked.requested, true)
  assert.equal(asked.notice, 'Cancellation requested. It needs approval before it applies.')
  assert.equal((await listStudentCharges(clerk(), termId)).rows.find((c) => c.id === ch.id)?.state, 'pending')
  await approve(asked.requestId!)
  await cancelStudentCharge(clerk(), input)
  assert.equal((await listStudentCharges(clerk(), termId)).rows.find((c) => c.id === ch.id)?.state, 'cancelled')
  const cancellationAudit = await authDb.execute<{ request_id: string }>(sql`
    select detail ->> 'requestId' as request_id from audit_log
     where institution_id = ${inst} and action = 'cancel' and entity_id = ${ch.id}`)
  assert.deepEqual(cancellationAudit.rows.map((r) => r.request_id), [asked.requestId])
})
