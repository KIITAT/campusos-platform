import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { and, eq, like, sql } from 'drizzle-orm'
import { auditLog, authDb, institutions, users, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import type { Role } from '@campusos/module-framework'
import {
  accountFor,
  closeFiscalYear,
  listFiscalYears,
  loadIndiaPreset,
  reopenFiscalYear,
  saveJournal,
  setSingleOfficer,
  type Actor,
} from './api'

/**
 * Reopening a closed fiscal year needs another person's approval (P2-01,
 * decision 544; P1-04 D8 left it to the workflow engine).
 */

let n = 0
const SLUG = 'fin-yr-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function closedYear() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Year College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `adm2@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm Two' },
      { email: `acc@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Acc' },
      { email: `hod@${tag}.test`, institutionId: id, role: 'hod', name: 'Hod' },
    ])
    .returning({ id: users.id })
  const who = (at: number, role: Role): Actor => ({ id: people[at]!.id, email: `${at}@${tag}.test`, role, institutionId: id })
  const b = { id, admin: who(0, 'institution_admin'), admin2: who(1, 'institution_admin'), clerk: who(2, 'accounts_staff'), hod: who(3, 'hod') }
  await loadIndiaPreset(b.admin)
  await setSingleOfficer(b.admin, { enabled: true, reason: 'test fixture: one officer here' })
  const [bank, charges] = await withTenant(id, async (tx) => [await accountFor(tx, id, 'bank'), await accountFor(tx, id, 'bank_charges')])
  await saveJournal(b.admin, {
    memo: 'Bank charges', postingDate: '2024-06-15', submit: true,
    lines: [{ accountId: charges, debit: '100' }, { accountId: bank, credit: '100' }],
  })
  const label = (await listFiscalYears(b.admin)).find((y) => y.startsOn <= '2024-06-15' && y.endsOn >= '2024-06-15')!.label
  await closeFiscalYear(b.admin, { label })
  return { ...b, label }
}

const statusOf = async (b: { id: string; label: string }) =>
  (await authDb.execute<{ status: string }>(sql`select status from finance_fiscal_years where institution_id = ${b.id} and label = ${b.label}`)).rows[0]!.status
const requests = (b: { id: string }) =>
  authDb.execute<{ id: string; status: string }>(sql`select id::text as id, status from workflow_requests where institution_id = ${b.id} and doc_type = 'fiscal_year_reopen' order by created_at`)
const engine = (b: { id: string }, who: Actor, requestId: string, decision: 'approved' | 'rejected' = 'approved', note?: string) =>
  withTenant(b.id, (tx) => wf.decide(tx, b.id, who, { requestId, decision, note }))

test('reopening a year needs a second administrator', async () => {
  const b = await closedYear()
  await setSingleOfficer(b.admin, { enabled: false, reason: 'a second administrator has joined' })
  const first = (await reopenFiscalYear(b.admin, { label: b.label, reason: 'an audit adjustment is needed' })) as { requested?: boolean; requestId?: string; notice: string }
  assert.equal(first.requested, true)
  assert.equal(first.notice, 'Reopening requested. It needs approval before the year opens again.')
  assert.equal(await statusOf(b), 'closed')
  await assert.rejects(engine(b, b.admin, first.requestId!), (e) => (e as wf.WorkflowError).code === 'separation_of_duties')
  await engine(b, b.admin2, first.requestId!)
  const done = (await reopenFiscalYear(b.admin, { label: b.label, reason: 'an audit adjustment is needed' })) as { requested?: boolean }
  assert.equal(done.requested, undefined)
  assert.equal(await statusOf(b), 'open')
  const logged = await withTenant(b.id, (tx) => tx.select().from(auditLog).where(and(eq(auditLog.institutionId, b.id), eq(auditLog.action, 'year.reopened'))))
  assert.equal(logged.length, 1)
  assert.deepEqual(logged[0]!.detail, { requestId: first.requestId })
  assert.deepEqual((await requests(b)).rows.map((r) => r.status), ['done'])
})

test('a different reason is a different request', async () => {
  const b = await closedYear()
  await setSingleOfficer(b.admin, { enabled: false, reason: 'a second administrator has joined' })
  const one = (await reopenFiscalYear(b.admin, { label: b.label, reason: 'an audit adjustment is needed' })) as { requestId: string }
  const two = (await reopenFiscalYear(b.admin, { label: b.label, reason: 'the auditor asked for a correction' })) as { requestId: string }
  assert.notEqual(one.requestId, two.requestId)
  assert.deepEqual((await requests(b)).rows.map((r) => r.status), ['withdrawn', 'pending'])
})

test('single-officer mode reopens at once, on the trail', async () => {
  const b = await closedYear()
  const out = (await reopenFiscalYear(b.admin, { label: b.label, reason: 'an audit adjustment is needed' })) as { requested?: boolean }
  assert.equal(out.requested, undefined)
  assert.equal(await statusOf(b), 'open')
  const used = await withTenant(b.id, (tx) => tx.select().from(auditLog).where(and(eq(auditLog.institutionId, b.id), eq(auditLog.action, 'sod.single_officer_used'), eq(auditLog.entity, 'fiscal_year_reopen'))))
  assert.equal(used.length, 1)
})

test('a configured rule wins over the default', async () => {
  const b = await closedYear()
  await setSingleOfficer(b.admin, { enabled: false, reason: 'a second administrator has joined' })
  await withTenant(b.id, (tx) =>
    wf.setRule(tx, b.id, b.admin, { docType: 'fiscal_year_reopen', minAmountPaise: 0, steps: [{ kind: 'role', approver: 'accounts_staff', slaHours: null, escalateToRole: null }] }),
  )
  const asked = (await reopenFiscalYear(b.admin, { label: b.label, reason: 'an audit adjustment is needed' })) as { requestId: string }
  await assert.rejects(engine(b, b.hod, asked.requestId), (e) => (e as wf.WorkflowError).code === 'forbidden')
  await engine(b, b.admin2, asked.requestId)
  await reopenFiscalYear(b.admin, { label: b.label, reason: 'an audit adjustment is needed' })
  assert.equal(await statusOf(b), 'open')
})
