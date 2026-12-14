import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import { setSingleOfficer } from '@campusos/module-finance/api'
import {
  HrError,
  assignStructure,
  createStaff,
  createStructure,
  generatePayroll,
  listWithheld,
  paySalaries,
  releasePayslip,
  withholdSalary,
  type Actor,
} from './api'

/**
 * NEW-44: the administrator who ran the month cannot release a held-back
 * payslip alone (P2-01, decision 545). Another administrator approves it first.
 */

let n = 0
const SLUG = 'hr-rel-'

after(async () => {
  await authDb.delete(institutions).where(sql`${institutions.slug} like ${SLUG + '%'}`)
})

async function college() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Release College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const [u1, u2, p] = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: i!.id, role: 'institution_admin', name: 'Bursar' },
      { email: `adm2@${tag}.test`, institutionId: i!.id, role: 'institution_admin', name: 'Second Bursar' },
      { email: `fac@${tag}.test`, institutionId: i!.id, role: 'faculty', name: 'Fac' },
    ])
    .returning({ id: users.id })
  const admin: Actor = { id: u1!.id, email: null, role: 'institution_admin', institutionId: i!.id }
  const admin2: Actor = { id: u2!.id, email: null, role: 'institution_admin', institutionId: i!.id }
  await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
  const person = await createStaff(admin, {
    employeeCode: 'F-1', name: 'Dr Salaried', designation: 'Assistant Professor', department: 'Chemistry', joinedOn: '2019-06-01', userId: p!.id,
  })
  const structure = await createStructure(admin, {
    code: 'TEACH', name: 'Teaching staff',
    lines: [{ code: 'basic', label: 'Basic', kind: 'earning', calc: 'base', amountPaise: null, percentBp: null, of: null, taxable: true }],
  })
  const other = await createStaff(admin, { employeeCode: 'F-2', name: 'Dr Unaffected', designation: 'Lecturer', joinedOn: '2019-06-01' })
  for (const who of [person.id, other.id]) {
    await assignStructure(admin, { staffId: who, structureId: structure.id, base: '50000', effectiveFrom: '2026-04-01' })
  }
  await withholdSalary(admin, { staffId: person.id, fromPeriod: '2026-05', reason: 'unexplained absence under inquiry' })
  await generatePayroll(admin, { period: '2026-05' })
  await paySalaries(admin, { period: '2026-05', paidOn: '2026-06-01' })
  const [held] = await listWithheld(admin)
  // From here, an office with two administrators.
  await setSingleOfficer(admin, { enabled: false, reason: 'a second administrator has joined' })
  return { id: i!.id, admin, admin2, held: held! }
}

const input = (held: { id: string }, extra: Record<string, string> = {}) => ({
  payslipId: held.id, paidOn: '2026-06-20', paidFrom: 'bank', reason: 'inquiry closed, absence was approved leave', ...extra,
})
const entriesFor = (c: { id: string }, slipId: string) =>
  authDb.execute<{ id: string; debit: string; credit: string }>(sql`
    select e.id::text as id, coalesce(sum(l.debit_paise), 0)::text as debit, coalesce(sum(l.credit_paise), 0)::text as credit
      from finance_journal_entries e left join finance_journal_lines l on l.entry_id = e.id
     where e.institution_id = ${c.id} and e.source_ref = ${'salary-release:' + slipId} group by e.id`)
const decide = (c: { id: string }, who: Actor, requestId: string) =>
  withTenant(c.id, (tx) => wf.decide(tx, c.id, who, { requestId, decision: 'approved' }))

test('NEW-44: the administrator who ran the month cannot release alone', async () => {
  const c = await college()
  const asked = (await releasePayslip(c.admin, input(c.held))) as { requested?: boolean; requestId?: string; notice?: string }
  assert.equal(asked.requested, true)
  assert.equal(asked.notice, 'Release requested. It needs approval before it is paid.')
  assert.equal((await entriesFor(c, c.held.id)).rows.length, 0)
  await assert.rejects(decide(c, c.admin, asked.requestId!), (e) => (e as wf.WorkflowError).code === 'separation_of_duties')
  await decide(c, c.admin2, asked.requestId!)
  const released = (await releasePayslip(c.admin, input(c.held))) as { releasedAt: Date | null }
  assert.ok(released.releasedAt)
  const logged = await authDb.execute<{ request_id: string }>(sql`
    select detail ->> 'requestId' as request_id from audit_log
     where institution_id = ${c.id} and action = 'hr.payslip_released' and entity_id = ${c.held.id}`)
  assert.deepEqual(logged.rows.map((r) => r.request_id), [asked.requestId])
  const posted = (await entriesFor(c, c.held.id)).rows
  assert.equal(posted.length, 1)
  assert.equal(posted[0]!.debit, posted[0]!.credit)
  assert.notEqual(posted[0]!.debit, '0')
})

test('two releases at once pay once', async () => {
  const c = await college()
  const asked = (await releasePayslip(c.admin, input(c.held))) as { requestId: string }
  await decide(c, c.admin2, asked.requestId)
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as {
    Client: new (o: { connectionString?: string }) => { connect(): Promise<void>; query(q: string, v?: unknown[]): Promise<unknown>; end(): Promise<void> }
  }
  const owner = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await owner.connect()
  const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
  try {
    await owner.query('begin')
    await owner.query('select 1 from hr_payslips where id = $1 for update', [c.held.id])
    const one = settle(releasePayslip(c.admin, input(c.held)))
    const two = settle(releasePayslip(c.admin, input(c.held)))
    const deadline = Date.now() + 10_000
    for (;;) {
      const r = await authDb.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%hr_payslips%for update%'`)
      if (r.rows[0]!.n >= 2) break
      if (Date.now() > deadline) throw new Error('timed out waiting')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await owner.query('commit')
    const results = await Promise.all([one, two])
    assert.equal(results.filter((r) => r.ok).length, 1)
    const failed = results.find((r) => !r.ok) as { error: HrError }
    assert.equal(failed.error.code, 'already_released')
    assert.equal(failed.error.status, 409)
  } finally {
    await owner.query('rollback').catch(() => {})
    await owner.end()
  }
  assert.equal((await entriesFor(c, c.held.id)).rows.length, 1)
})

test('the change of date is a new request', async () => {
  const c = await college()
  const one = (await releasePayslip(c.admin, input(c.held))) as { requestId: string }
  const two = (await releasePayslip(c.admin, input(c.held, { paidOn: '2026-06-25' }))) as { requestId: string }
  assert.notEqual(one.requestId, two.requestId)
  const rows = await authDb.execute<{ id: string; status: string }>(sql`select id::text as id, status from workflow_requests where institution_id = ${c.id} and doc_type = 'payslip_release' order by created_at`)
  assert.deepEqual(rows.rows.map((r) => r.status), ['withdrawn', 'pending'])
})
