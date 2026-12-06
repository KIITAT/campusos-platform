import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer } from '@campusos/module-finance/api'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import { createFeeItem, grantWaiver, issueInvoices, recordPayment, refundPayment, voidPayment, type Actor } from './api'
import { plugin } from './plugin'

/** The fees chart datasets (P2-27 b1.04): posted totals and live-receipt flow, from the same arithmetic as the books. */

const SLUG = 'fees-chart-'
let n = 0

async function campus(code = 'T1', startsOn = '2026-01-05', endsOn = '2026-05-30') {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Chart College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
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
  const term = await academic.createTerm(admin, { code, name: 'Sem 1', startsOn, endsOn })
  const section = await academic.createSection(admin, { programId: program.id, label: 'a', admissionYear: 2026 })
  await academic.addSectionMember(admin, { sectionId: section.id, userId: people[3]!.id })
  await academic.declareProgram(admin, { studentId: people[3]!.id, programId: program.id, declaredOn: '2025-07-01' })
  await setSingleOfficer(admin as never, { enabled: true, reason: 'test fixture: one officer' })
  return { id, admin, clerk: actor(1, 'accounts_staff', 'clerk'), faculty: actor(2, 'faculty', 'fac'), studentId: people[3]!.id, termId: term.id, programId: program.id }
}
after(async () => { await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`)) })

type C = Awaited<ReturnType<typeof campus>>
const load = (dataset: string, actor: Actor, code = 'T1') =>
  plugin.chartLoaders![dataset]!.load(actor as never, { termCode: code }, new Date('2026-11-30T05:00:00Z'))

/** 20,000 invoiced, 1,000 waived, 12,000 live, 9,000 voided, 2,000 refunded. */
async function scenario(c: C) {
  const item = await createFeeItem(c.admin, { programId: c.programId, termId: c.termId, label: 'Tuition', amount: '20000' })
  await grantWaiver(c.admin, { studentId: c.studentId, feeItemId: item.id, amount: '1000', reason: 'merit scholarship' })
  await issueInvoices(c.admin, { termId: c.termId })
  const wrong = await recordPayment(c.clerk, { studentId: c.studentId, termId: c.termId, amount: '9000', method: 'cash' })
  await voidPayment(c.admin, { paymentId: wrong.id, reason: 'entered against the wrong student' })
  const live = await recordPayment(c.clerk, { studentId: c.studentId, termId: c.termId, amount: '12000', method: 'upi' })
  await refundPayment(c.admin, { paymentId: live.id, amount: '2000', reason: 'paid twice by the family' })
}

test('the datasets register from a verified manifest', () => {
  const ds = registerChartDatasets(plugin, structuredClone(plugin.manifest))
  assert.deepEqual(ds.map((d) => d.id), ['fees:posted-fees', 'fees:receipt-flow', 'fees:collection-target'])
  assert.ok(ds.every((d) => d.shareable && d.scope === 'institution' && d.required.includes('termCode')))
})

test('posted totals count only what the books hold: voids are out, refunds are linked', async () => {
  const c = await campus()
  await scenario(c)
  const r = await load('fees:posted-fees', c.clerk)
  assert.equal(r.complete, true)
  // billed = invoiced - waived - credited; collected = paid; net = paid - refunded; balance = billed - paid + refunded.
  assert.deepEqual(r.rows, [['T1', 1_900_000, 1_200_000, 200_000, 1_000_000, 900_000]])
})

test('receipt flow shows live receipts split into retained and refunded, omitting zero edges', async () => {
  const c = await campus()
  await scenario(c)
  assert.deepEqual((await load('fees:receipt-flow', c.clerk)).rows, [['Live receipts', 'Retained', 1_000_000], ['Live receipts', 'Refunded', 200_000]])
  const quiet = await campus()
  assert.deepEqual((await load('fees:receipt-flow', quiet.clerk)).rows, [])
  assert.deepEqual((await load('fees:posted-fees', quiet.clerk)).rows, [['T1', 0, 0, 0, 0, 0]])
})

test('another tenant, an unknown or over-long term and a faculty reader get nothing', async () => {
  const a = await campus()
  await scenario(a)
  const b = await campus()
  assert.deepEqual((await load('fees:posted-fees', b.clerk)).rows, [['T1', 0, 0, 0, 0, 0]])
  await assert.rejects(load('fees:posted-fees', a.clerk, 'nope'), /unavailable/)
  await assert.rejects(load('fees:posted-fees', a.faculty), /not permitted/)
  const long = await campus('T2', '2024-01-01', '2026-12-31')
  await assert.rejects(load('fees:posted-fees', long.clerk, 'T2'), /unavailable/)
  await assert.rejects(plugin.chartLoaders!['fees:posted-fees']!.load(a.clerk as never, {}, new Date()), /term/)
})

test('collection target clamps progress to the bounded pair and keeps the real net beside it', async () => {
  const c = await campus()
  assert.deepEqual((await load('fees:collection-target', c.clerk)).rows, [], 'zero billed is empty, not 0 of 0')
  await scenario(c)
  // billed 19,000, net 10,000: progress is the net, bounded by the target.
  assert.deepEqual((await load('fees:collection-target', c.clerk)).rows, [['T1', 1_000_000, 1_900_000, 1_000_000]])
  const over = await campus()
  const item = await createFeeItem(over.admin, { programId: over.programId, termId: over.termId, label: 'Tuition', amount: '1000' })
  await issueInvoices(over.admin, { termId: over.termId })
  await recordPayment(over.clerk, { studentId: over.studentId, termId: over.termId, amount: '1500', method: 'upi', allowAdvance: true } as never)
  void item
  const [row] = (await load('fees:collection-target', over.clerk)).rows
  assert.deepEqual(row, ['T1', 100_000, 100_000, 150_000], 'overpayment caps progress and preserves the actual')
  const ds = plugin.manifest.chartDatasets!.find((d) => d.id === 'fees:collection-target')!
  assert.deepEqual(ds.pairs, [['collectedTowardTarget', 'billedTarget']])
})
