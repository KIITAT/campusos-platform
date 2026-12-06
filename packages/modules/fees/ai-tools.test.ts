import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { authorizeRoute } from '@campusos/module-framework'
import { registerAiTools } from '@campusos/module-framework/ai-tools'
import { createFeeItem, createScholarship, listFeeItems, listRefundRules, listScholarships, setRefundRules, type Actor } from './api'
import { aiTools, projectors } from './ai-tools'
import { plugin } from './plugin'

/** The fee assistant tools (P2-25a1, pair 7): schedule, scholarship rules and refund brackets, as published fields only. */

let n = 0
const SLUG = 'fees-ai-'

async function campus(amount: string, variant = false) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'AI College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  for (const moduleId of ['finance']) {
    await authDb.insert(institutionModules).values({ institutionId: id, moduleId, enabled: true })
  }
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `acc@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
      { email: `stu@${tag}.test`, institutionId: id, role: 'student', name: 'Stu Dent' },
    ])
    .returning({ id: users.id })
  const a = (k: number, role: Actor['role'], m: string): Actor => ({ id: people[k]!.id, email: `${m}@${tag}.test`, role, institutionId: id })
  const admin = a(0, 'institution_admin', 'adm')
  const ac = { id: admin.id, role: admin.role, institutionId: id }
  const dept = await academic.createDepartment(ac, { code: 'CSE', name: 'Computing' })
  const program = await academic.createProgram(ac, { departmentId: dept.id, code: 'BTCS', name: 'B.Tech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(ac, { code: 'AUT26', name: 'Autumn', startsOn: '2026-08-01', endsOn: '2026-12-01' })
  await createFeeItem(admin, { programId: program.id, termId: term.id, label: 'Tuition', amount: amount, dueOn: '2026-08-14' })
  await createFeeItem(admin, { programId: program.id, termId: term.id, label: 'Library', amount: '2500' })
  if (variant) await createFeeItem(admin, { programId: program.id, termId: term.id, label: 'Tuition', amount: '55000', admissionYear: 2025, category: 'ews' })
  await createScholarship(admin, { code: 'MERIT50', name: 'Merit fifty', kind: 'merit', basis: 'proportional', percentBps: 5000, minCredits: 0, minCgpa: 8.5 })
  await createScholarship(admin, { code: 'NEED15', name: 'Need fixed', kind: 'need', basis: 'fixed', amountPaise: '1000', minCredits: 9 })
  await setRefundRules(admin, { termId: term.id, brackets: [{ throughOn: '2026-08-31', refundBps: 10000 }, { throughOn: '2026-09-30', refundBps: 5000 }] })
  return { id, admin, staff: a(1, 'accounts_staff', 'acc'), student: a(2, 'student', 'stu'), termId: term.id }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const tool = (id: string) => aiTools.find((t) => t.id === id)!
const project = (id: string, raw: unknown, args: Record<string, string | number> = {}) => projectors[id]!(raw, args)
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/

test('the descriptors validate and register from a verified manifest', () => {
  assert.deepEqual(aiTools.map((t) => t.id), ['fees_items', 'fees_scholarship', 'fees_refund'])
  assert.deepEqual(registerAiTools(plugin, structuredClone(plugin.manifest)).map((t) => t.id), aiTools.map((t) => t.id))
  assert.deepEqual(tool('fees_refund').paths, ['/refund-rules', '/items'])
  assert.ok(tool('fees_scholarship').roles.every((r) => r === 'institution_admin' || r === 'super_admin'))
})

test('fees_items lists the schedule with its admission year and category, per tenant', async () => {
  const [one, two] = [await campus('60000'), await campus('70000')]
  const a = project('fees_items', await listFeeItems(one.staff), { termCode: 'AUT26' })
  const b = project('fees_items', await listFeeItems(two.staff), { termCode: 'aut26 ', label: 'tuition' })
  assert.deepEqual(a.rows, [
    ['AUT26', 'BTCS', 'Library', 250_000, null, null, null],
    ['AUT26', 'BTCS', 'Tuition', 6_000_000, '2026-08-14', null, null],
  ])
  assert.deepEqual(b.rows, [['AUT26', 'BTCS', 'Tuition', 7_000_000, '2026-08-14', null, null]])
  assert.equal(a.complete, true)
  assert.equal(a.total, 2)
  assert.doesNotMatch(JSON.stringify([a, b]), UUID)
  assert.deepEqual(project('fees_items', await listFeeItems(one.staff), { termCode: 'OTHER' }).rows, [])
})

test('R7: a schedule with admission-year or category variants cannot be summed unless the variant is named', async () => {
  const c = await campus('60000', true)
  const raw = await listFeeItems(c.staff)
  const all = project('fees_items', raw, { termCode: 'AUT26', label: 'Tuition' })
  assert.equal(all.rows.length, 2)
  assert.equal(all.complete, false)
  const named = project('fees_items', raw, { termCode: 'AUT26', label: 'Tuition', admissionYear: 2025, category: 'ews' })
  assert.deepEqual(named.rows, [['AUT26', 'BTCS', 'Tuition', 5_500_000, null, '2025', 'ews']])
  assert.equal(named.complete, true)
  // Without the variant line a plain schedule stays complete.
  const plain = project('fees_items', await listFeeItems((await campus('60000')).staff), { termCode: 'AUT26' })
  assert.equal(plain.complete, true)
})

test('fees_scholarship publishes the rule only, as a percent, with no award or person', async () => {
  const c = await campus('60000')
  const out = project('fees_scholarship', await listScholarships(c.admin), {})
  assert.deepEqual(out.rows, [['MERIT50', 'proportional', 50, 0, '8.5'], ['NEED15', 'fixed', null, 9, null]])
  assert.deepEqual(project('fees_scholarship', await listScholarships(c.admin), { code: 'merit50' }).rows, [out.rows[0]])
  assert.doesNotMatch(JSON.stringify(out), /Merit fifty|amountPaise|1000|isActive/)
})

test('fees_refund reads the brackets of the one term the code names', async () => {
  const [one, two] = [await campus('60000'), await campus('70000')]
  const items = await listFeeItems(one.staff)
  const ids = [...new Set(items.filter((i) => i.termCode === 'AUT26').map((i) => i.termId))]
  assert.equal(ids.length, 1)
  const out = project('fees_refund', await listRefundRules(one.admin, ids[0]!), { termCode: 'AUT26' })
  assert.deepEqual(out.rows, [['2026-08-31', 100], ['2026-09-30', 50]])
  // Another tenant's term id reads nothing.
  assert.deepEqual(project('fees_refund', await listRefundRules(two.admin, ids[0]!), { termCode: 'AUT26' }).rows, [])
})

test('roles outside the declared set are refused on every source', async () => {
  const c = await campus('60000')
  for (const t of aiTools) {
    for (const path of t.paths) {
      const route = plugin.routes.find((r) => r.method === 'GET' && r.path === path)!
      assert.equal(authorizeRoute(plugin.manifest, route, 'student'), 'deny')
      assert.equal(authorizeRoute(plugin.manifest, route, 'faculty'), 'deny')
      for (const r of t.roles) assert.equal(authorizeRoute(plugin.manifest, route, r), 'allow')
    }
  }
  await assert.rejects(() => listScholarships(c.staff))
  await assert.rejects(() => listFeeItems(c.student))
})

test('NEW-410: a named year or category still pays the general lines, with the most specific line per label', async () => {
  const c = await campus('60000', true) // Tuition 60000 and Library 2500 general, Tuition 55000 (2025, ews)
  await createFeeItem(c.admin, { programId: (await listFeeItems(c.staff))[0]!.programId, termId: c.termId, label: 'Exam', amount: '4000' })
  const raw = await listFeeItems(c.staff)
  const sum = (r: { rows: unknown[][] }) => r.rows.reduce((s, x) => s + (x[3] as number), 0)
  const byYear = project('fees_items', raw, { termCode: 'AUT26', admissionYear: 2025, category: 'ews' })
  assert.equal(byYear.complete, true)
  assert.equal(sum(byYear), 6_150_000)
  assert.deepEqual(byYear.rows.map((r) => r[2]).sort(), ['Exam', 'Library', 'Tuition'])
})

test('NEW-410: year alone resolves when no category line competes, and category alone likewise', async () => {
  const c = await campus('60000')
  const programId = (await listFeeItems(c.staff))[0]!.programId
  await createFeeItem(c.admin, { programId, termId: c.termId, label: 'Exam', amount: '4000' })
  await createFeeItem(c.admin, { programId, termId: c.termId, label: 'Tuition', amount: '55000', admissionYear: 2025 })
  const sum = (r: { rows: unknown[][] }) => r.rows.reduce((s, x) => s + (x[3] as number), 0)
  const byYear = project('fees_items', await listFeeItems(c.staff), { termCode: 'AUT26', admissionYear: 2025 })
  assert.equal(byYear.complete, true)
  assert.equal(sum(byYear), 6_150_000)
  const d = await campus('60000')
  const pid = (await listFeeItems(d.staff))[0]!.programId
  await createFeeItem(d.admin, { programId: pid, termId: d.termId, label: 'Exam', amount: '4000' })
  await createFeeItem(d.admin, { programId: pid, termId: d.termId, label: 'Tuition', amount: '55000', category: 'ews' })
  const byCat = project('fees_items', await listFeeItems(d.staff), { termCode: 'AUT26', category: 'EWS' })
  assert.equal(byCat.complete, true)
  assert.equal(sum(byCat), 6_150_000)
})

test('NEW-410: a variant on the dimension the question did not name leaves the answer incomplete', async () => {
  const c = await campus('60000', true) // the only variant has a year and a category
  const out = project('fees_items', await listFeeItems(c.staff), { termCode: 'AUT26', admissionYear: 2025 })
  assert.equal(out.complete, false)
  assert.equal(out.total, undefined)
})

test('NEW-419: labels that differ only in case are different charges, as in the ledger', async () => {
  const c = await campus('60000') // Tuition 60000 general, Library 2500
  const programId = (await listFeeItems(c.staff))[0]!.programId
  await createFeeItem(c.admin, { programId, termId: c.termId, label: 'tuition', amount: '55000', admissionYear: 2025 })
  const out = project('fees_items', await listFeeItems(c.staff), { termCode: 'AUT26', admissionYear: 2025, category: 'general' })
  assert.deepEqual(out.rows.map((r) => r[2]).sort(), ['Library', 'Tuition', 'tuition'])
  assert.equal(out.rows.reduce((s, x) => s + (x[3] as number), 0), 6_000_000 + 250_000 + 5_500_000)
})
