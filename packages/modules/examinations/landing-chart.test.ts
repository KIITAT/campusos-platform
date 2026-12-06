import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { runChartBlocks } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Exams landing chart (P2-27a step 9): exams scheduled in the next 30 IST days, by kind. No marks are read. */

const SLUG = 'exam-landing'
const OTHER = 'exam-landing-o'
let inst = ''
let other = ''
const ids = { adm: '', fac: '', hod: '', oadm: '', offering: '' }
const A = (id: string, role: Actor['role'], tenant = inst): Actor => ({ id, role, institutionId: tenant })
const NOW = new Date('2026-11-30T05:00:00Z') // Monday 30 Nov, IST
const exam = (tenant: string, offering: string, name: string, kind: string, at: string | null) =>
  authDb.execute(sql`insert into exams (institution_id, offering_id, name, kind, max_marks, weight_percent, scheduled_at)
    values (${tenant}::uuid, ${offering}::uuid, ${name}, ${kind}::exam_kind, 50, 10, ${at}::timestamptz)`)

async function offeringFor(tenant: string, adm: string, fac: string, tag: string) {
  const setup = A(adm, 'institution_admin', tenant)
  const dept = await academic.createDepartment(setup, { code: `d${tag}`, name: 'CSE' })
  const prog = await academic.createProgram(setup, { departmentId: dept.id, code: `p${tag}`, name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const course = await academic.createCourse(setup, { departmentId: dept.id, code: `c${tag}`, title: 'OS', credits: 4 })
  const term = await academic.createTerm(setup, { code: `t${tag}`, name: 'T1', startsOn: '2026-07-01', endsOn: '2026-12-31' })
  const section = await academic.createSection(setup, { programId: prog.id, label: 'a', admissionYear: 2026 })
  return (await academic.createOffering(setup, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: fac })).id
}

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Landing Exams', allowedEmailDomains: ['exl.test'] },
    { slug: OTHER, name: 'Other Exams', allowedEmailDomains: ['exlo.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'adm@exl.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'fac@exl.test', institutionId: inst, role: 'faculty', name: 'Fac' },
    { email: 'hod@exl.test', institutionId: inst, role: 'hod', name: 'Hod' },
    { email: 'oadm@exlo.test', institutionId: other, role: 'institution_admin', name: 'Other adm' },
    { email: 'ofac@exlo.test', institutionId: other, role: 'faculty', name: 'Other fac' },
  ]).returning({ id: users.id })
  const [adm, fac, hod, oadm, ofac] = people.map((p) => p.id) as [string, string, string, string, string]
  Object.assign(ids, { adm, fac, hod, oadm })
  ids.offering = await offeringFor(inst, adm, fac, 'a')
  const theirs = await offeringFor(other, oadm, ofac, 'b')
  await exam(inst, ids.offering, 'Quiz one', 'quiz', '2026-11-30T05:00:00Z') // today
  await exam(inst, ids.offering, 'Last second', 'final', '2026-12-29T18:29:59Z') // 29 Dec 23:59:59 IST: day 30 of the window
  await exam(inst, ids.offering, 'Edge', 'midterm', '2026-12-29T18:30:00Z') // 30 Dec 00:00 IST: just outside
  await exam(inst, ids.offering, 'Yesterday', 'quiz', '2026-11-29T05:00:00Z') // before today
  await exam(inst, ids.offering, 'Unscheduled', 'quiz', null)
  await exam(other, theirs, 'Their quiz', 'quiz', '2026-12-01T05:00:00Z')
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

test('exams from today through the 30th day by kind; unscheduled, past, later and other-tenant exams are absent', async () => {
  assert.deepEqual(await readLandingChart(A(ids.adm, 'institution_admin'), NOW), [{ examKind: 'final', exams: 1 }, { examKind: 'quiz', exams: 1 }])
})

test('faculty and a head of department are refused the chart (they still load the page)', async () => {
  await assert.rejects(readLandingChart(A(ids.fac, 'faculty'), NOW), /not permitted/)
  await assert.rejects(readLandingChart(A(ids.hod, 'hod'), NOW), /not permitted/)
  const page = pages.find((p) => p.path === '/')!
  assert.ok(page.roles.includes('faculty') && page.roles.includes('hod'))
  assert.deepEqual(await runChartBlocks(page, A(ids.fac, 'faculty') as never, new Request('http://x/')), {})
})

test('the page loads the chart only when asked and draws it only with its key', async () => {
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(A(ids.adm, 'institution_admin') as never, req, []), {})
  assert.deepEqual(Object.keys(await page.loadChartBlocks!(A(ids.adm, 'institution_admin') as never, req, ['exams-by-kind'])), ['p227_exams_by_kind'])
  const base = { offerings: [], exams: [], entries: [], reviews: [], olderReviews: [], roomOptions: [], examOptions: [], unpublished: [], published: [] }
  const chart = (d: Record<string, unknown>) => page.sections({ ...base, ...d }).find((s) => s.kind === 'chart')
  assert.equal(chart({}), undefined)
  assert.deepEqual(chart({ p227_exams_by_kind: [] }), { kind: 'chart', id: 'exams-by-kind', title: 'Scheduled exams by kind in the next 30 days', type: 'bar', rows: 'p227_exams_by_kind',
    x: 'examKind', unit: 'number', series: [{ key: 'exams', label: 'Exams' }], empty: 'No data for these filters.' })
})
