import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { plugin } from './plugin'

/** The examinations chart dataset (P2-27 b1.10): scheduled exams per IST day and kind, no marks. */

const SLUG = 'exam-chart'
let inst = ''
const ids = { adm: '', fac: '', offering: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, role, institutionId: inst })
const load = (actor: Actor, from: string, to: string) =>
  plugin.chartLoaders!['examinations:schedule']!.load(actor as never, { dateRange: { from, to } }, new Date('2026-11-30T05:00:00Z'))
const exam = (name: string, kind: string, at: string | null) =>
  authDb.execute(sql`insert into exams (institution_id, offering_id, name, kind, max_marks, weight_percent, scheduled_at)
    values (${inst}::uuid, ${ids.offering}::uuid, ${name}, ${kind}::exam_kind, 50, 10, ${at}::timestamptz)`)

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Chart Exams', allowedEmailDomains: ['examc.test'] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb.insert(users).values([
    { email: 'adm@examc.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'fac@examc.test', institutionId: inst, role: 'faculty', name: 'Fac' },
  ]).returning({ id: users.id })
  ;[ids.adm, ids.fac] = people.map((p) => p.id) as [string, string]
  const setup = A(ids.adm, 'institution_admin')
  const dept = await academic.createDepartment(setup, { code: 'cse', name: 'CSE' })
  const prog = await academic.createProgram(setup, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const course = await academic.createCourse(setup, { departmentId: dept.id, code: 'cs301', title: 'OS', credits: 4 })
  const term = await academic.createTerm(setup, { code: 't1', name: 'T1', startsOn: '2026-07-01', endsOn: '2026-12-31' })
  const section = await academic.createSection(setup, { programId: prog.id, label: 'a', admissionYear: 2026 })
  ids.offering = (await academic.createOffering(setup, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: ids.fac })).id
  await exam('Quiz one', 'quiz', '2026-11-30T05:00:00Z') // today
  await exam('Quiz two', 'quiz', '2026-11-30T18:29:59Z') // last second of today IST
  await exam('Final', 'final', '2026-11-30T18:30:00Z') // 1 Dec IST
  await exam('Midterm', 'midterm', '2026-12-29T05:00:00Z') // day 30
  await exam('Later', 'practical', '2026-12-30T05:00:00Z') // day 31, outside
  await exam('Unscheduled', 'quiz', null)
})
after(async () => { await authDb.delete(institutions).where(eq(institutions.slug, SLUG)) })

test('the dataset is administrator-only, shareable, and registers from a verified manifest', () => {
  const d = registerChartDatasets(plugin, structuredClone(plugin.manifest)).find((x) => x.id === 'examinations:schedule')!
  assert.deepEqual([d.scope, d.shareable, d.rowCap, d.roles.length], ['institution', true, 366, 2])
})

test('exams are grouped by IST day and kind; unscheduled and out-of-range exams are not counted', async () => {
  const rows = (await load(A(ids.adm, 'institution_admin'), '2026-11-30', '2026-12-29')).rows
  assert.deepEqual(rows, [['2026-11-30', 'quiz', 2], ['2026-12-01', 'final', 1], ['2026-12-29', 'midterm', 1]])
})

test('faculty, a missing range and an oversize range are refused', async () => {
  await assert.rejects(load(A(ids.fac, 'faculty'), '2026-11-30', '2026-12-29'), /not permitted/)
  await assert.rejects(plugin.chartLoaders!['examinations:schedule']!.load(A(ids.adm, 'institution_admin') as never, {}, new Date()), /date range/)
  await assert.rejects(load(A(ids.adm, 'institution_admin'), '2025-01-01', '2026-12-31'), /too many days/)
})
