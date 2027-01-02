import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer } from '@campusos/module-finance/api'
import { checkReceivable, createFeeItem, issueInvoices, receivableReport, type Actor } from './api'
import { pages } from './pages'

const SLUG = 'fees-opposite-'
let n = 0
after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })

/** Two invoiced students; each student ledger is then moved by the given amount, the books stay. */
async function campus(one: number, two: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Opposite', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const p = await authDb.insert(users).values((['institution_admin', 'accounts_staff', 'student', 'student'] as const).map((role, k) => ({ email: `u${k}@${tag}.test`, institutionId: id, role, name: `U${k}` }))).returning({ id: users.id })
  const admin: Actor = { id: p[0]!.id, email: `u0@${tag}.test`, role: 'institution_admin', institutionId: id }
  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  const program = await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(admin, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })
  for (const s of [p[2]!, p[3]!]) await academic.declareProgram(admin, { studentId: s.id, programId: program.id, declaredOn: '2025-07-01' })
  await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
  await createFeeItem(admin, { programId: program.id, termId: term.id, label: 'Tuition', amount: '45000' })
  await issueInvoices(admin, { termId: term.id })
  for (const [s, by] of [[p[2]!.id, one], [p[3]!.id, two]] as const) await authDb.execute(sql`update fee_invoices set charged_paise = charged_paise + ${by} where student_id = ${s}`)
  const out = await withTenant(id, (tx) => checkReceivable(admin, tx))
  const report = await withTenant(id, (tx) => receivableReport(tx))
  const count = async (q: ReturnType<typeof sql>) => ((await authDb.execute(q)).rows[0] as { n: number }).n
  return {
    out, report, admin,
    bodies: (await authDb.execute(sql`select body from notifications where institution_id = ${id}::uuid and title = 'Fee ledger and books disagree'`)).rows.map((r) => String((r as { body: string }).body)),
    reasons: (await authDb.execute(sql`select reason from audit_log where institution_id = ${id}::uuid and action = 'fee.receivable_mismatch'`)).rows.map((r) => String((r as { reason: string }).reason)),
    told: await count(sql`select count(*)::int as n from notifications where institution_id = ${id}::uuid and title = 'Fee ledger and books disagree'`),
    logged: await count(sql`select count(*)::int as n from audit_log where institution_id = ${id}::uuid and action = 'fee.receivable_mismatch'`),
  }
}

test('control: no error, silent', async () => {
  const r = await campus(0, 0)
  assert.deepEqual([r.out.differencePaise, r.out.mismatchCount, r.told, r.logged], [0, 0, 0, 0])
})
test('control: one student 500 too high is reported', async () => {
  const r = await campus(50_000, 0)
  assert.deepEqual([r.out.differencePaise, r.out.mismatchCount, r.told, r.logged], [-50_000, 1, 2, 1])
})
test('the state: opposite errors on two students give a difference of 0 and a count of 2', async () => {
  const r = await campus(50_000, -50_000)
  assert.deepEqual([r.out.differencePaise, r.out.mismatchCount, r.report.students.length], [0, 2, 2])
})
test('RED (NEW-2877): opposite errors on two students are reported', async () => {
  const r = await campus(50_000, -50_000)
  assert.deepEqual([r.told, r.logged], [2, 1])
  // Where the totals agree there is no amount to name: the number of students is named instead.
  for (const text of [...r.bodies, ...r.reasons]) {
    assert.match(text, /\b2 students\b/)
    assert.doesNotMatch(text, /₹|differ by/)
  }
})
test('the page behind the message does not show all clear while students differ (NEW-2910)', async () => {
  const page = pages.find((p) => p.path === '/reconciliation')!
  const shown = async (by: number) => {
    const { admin } = await campus(by, -by)
    const data = (await page.load(admin as unknown as Parameters<typeof page.load>[0], new Request('https://x/m/fees/reconciliation'))) as Record<string, unknown>
    const [figures, note] = page.sections!(data) as unknown as [{ figures: { label: string; value: string; tone?: string }[] }, { text: string }]
    assert.match(note.text, /opposite amounts/)
    return figures.figures.find((f) => f.label === 'Students who differ')
  }
  assert.deepEqual(await shown(50_000), { label: 'Students who differ', value: '2', tone: 'due' })
  assert.deepEqual(await shown(0), { label: 'Students who differ', value: '0', tone: 'clear' })
})
