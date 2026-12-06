import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer } from '@campusos/module-finance/api'
import { createFeeItem, grantWaiver, issueInvoices, recordPayment, refundPayment, voidPayment, type Actor } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Charges landing chart (P2-27a step 3): posted fees for the current term, with the books' own arithmetic. */

const SLUG = 'fees-landing-'
let n = 0
async function campus() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Landing College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb.insert(users).values([
    { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
    { email: `clerk@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
    { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Fac' },
    { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One Student' },
  ]).returning({ id: users.id })
  const actor = (k: number, role: Actor['role'], e: string): Actor => ({ id: people[k]!.id, email: `${e}@${tag}.test`, role, institutionId: id })
  const admin = actor(0, 'institution_admin', 'adm')
  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  const program = await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(admin, { code: 'T1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })
  const old = await academic.createTerm(admin, { code: 'T0', name: 'Sem 0', startsOn: '2025-01-05', endsOn: '2025-05-30' })
  await academic.setCurrentTerm(admin, { termId: term.id })
  const section = await academic.createSection(admin, { programId: program.id, label: 'a', admissionYear: 2026 })
  await academic.addSectionMember(admin, { sectionId: section.id, userId: people[3]!.id })
  await academic.declareProgram(admin, { studentId: people[3]!.id, programId: program.id, declaredOn: '2025-07-01' })
  await setSingleOfficer(admin as never, { enabled: true, reason: 'test fixture: one officer' })
  return { id, admin, clerk: actor(1, 'accounts_staff', 'clerk'), faculty: actor(2, 'faculty', 'fac'), studentId: people[3]!.id, termId: term.id, oldId: old.id, programId: program.id }
}
after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })
type C = Awaited<ReturnType<typeof campus>>

/** 20,000 invoiced, 1,000 waived, 500 credit, 12,000 live receipt, 9,000 voided and 9,000 bounced-style void, 2,000 refunded. */
async function scenario(c: C, termId = c.termId) {
  const item = await createFeeItem(c.admin, { programId: c.programId, termId, label: 'Tuition', amount: '20000' })
  await grantWaiver(c.admin, { studentId: c.studentId, feeItemId: item.id, amount: '1000', reason: 'merit scholarship' })
  await issueInvoices(c.admin, { termId })
  await withTenant(c.id, (tx) => tx.execute(sql`insert into fee_drop_credits (institution_id, student_id, term_id, offering_id, credits_dropped, effective_on, refund_bps, amount_paise)
    values (${c.id}::uuid, ${c.studentId}, ${termId}::uuid, gen_random_uuid(), 1, '2026-02-01', 10000, 50000)`))
  const wrong = await recordPayment(c.clerk, { studentId: c.studentId, termId, amount: '9000', method: 'cash' })
  await voidPayment(c.admin, { paymentId: wrong.id, reason: 'entered against the wrong student' })
  const live = await recordPayment(c.clerk, { studentId: c.studentId, termId, amount: '12000', method: 'upi' })
  await refundPayment(c.admin, { paymentId: live.id, amount: '2000', reason: 'paid twice by the family' })
}

test('posted fees for the current term: billed net of waivers and credits, collected, refunded', async () => {
  const c = await campus()
  await scenario(c)
  assert.deepEqual(await readLandingChart(c.clerk), [{ term: 'T1', billedPaise: 1_850_000, collectedPaise: 1_200_000, refundedPaise: 200_000 }])
  assert.deepEqual(await readLandingChart(c.admin), await readLandingChart(c.clerk))
})

test('a non-current term, another tenant and a faculty reader contribute nothing', async () => {
  const c = await campus()
  const other = await campus()
  await scenario(other)
  await withTenant(c.id, (tx) => tx.execute(sql`insert into fee_drop_credits (institution_id, student_id, term_id, offering_id, credits_dropped, effective_on, refund_bps, amount_paise)
    values (${c.id}::uuid, ${c.studentId}, ${c.oldId}::uuid, gen_random_uuid(), 1, '2025-02-01', 10000, 50000)`))
  assert.deepEqual(await readLandingChart(c.clerk), [{ term: 'T1', billedPaise: 0, collectedPaise: 0, refundedPaise: 0 }], 'the old term is not current and the other tenant is invisible')
  await assert.rejects(readLandingChart(other.faculty), /not permitted/)
  await assert.rejects(readLandingChart({ ...other.clerk, institutionId: null } as never), /./)
})

test('the page asks for the chart only when wanted and draws it only with its key', async () => {
  const c = await campus()
  await scenario(c)
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(c.clerk as never, req, []), {})
  assert.deepEqual(await page.loadChartBlocks!(c.clerk as never, req, ['other']), {})
  const got = await page.loadChartBlocks!(c.clerk as never, req, ['posted-by-term'])
  assert.deepEqual(Object.keys(got), ['p227_posted_by_term'])
  const find = (d: Record<string, unknown>) => page.sections(d).find((s) => s.kind === 'chart')
  assert.equal(find({}), undefined)
  assert.deepEqual(find(got), { kind: 'chart', id: 'posted-by-term', title: 'Posted fees by term', type: 'bar', rows: 'p227_posted_by_term', x: 'term', unit: 'money',
    series: [{ key: 'billedPaise', label: 'Billed' }, { key: 'collectedPaise', label: 'Collected' }, { key: 'refundedPaise', label: 'Refunded' }], empty: 'No data for these filters.' })
})
