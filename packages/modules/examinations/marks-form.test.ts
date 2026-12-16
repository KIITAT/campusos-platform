import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { foldLines } from '@campusos/module-framework'
import * as academic from '@campusos/module-academic/api'
import { createExam, enterMarks, publishExam, sheet, type Actor } from './api'
import { enterMarksSchema, markEntrySchema } from './api/schemas'
import { examMarks, exams } from './schema'
import { pages } from './pages'

// The marks entry grid (KAN-22): the schema reads what a browser posts, and the
// sheet page offers the grid only while the marks can still be entered.

const SLUG = 'marks-form-test'
let inst: string
const ids = { offering: '', other: '', s1: '', s2: '', fac: '', fac2: '', adm: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${role}@mf.test`, role, institutionId: inst })
const fac = () => A(ids.fac, 'faculty')

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Marks Form College', allowedEmailDomains: ['mf.test'] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'f@mf.test', institutionId: inst, role: 'faculty', name: 'Fac' },
      { email: 'f2@mf.test', institutionId: inst, role: 'faculty', name: 'Fac Two' },
      { email: 'adm@mf.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 's1@mf.test', institutionId: inst, role: 'student', name: 'One Student' },
      { email: 's2@mf.test', institutionId: inst, role: 'student', name: 'Two Student' },
    ])
    .returning({ id: users.id })
  ;[ids.fac, ids.fac2, ids.adm, ids.s1, ids.s2] = people.map((p) => p.id) as [string, string, string, string, string]
  const st = A(ids.adm, 'institution_admin')
  const dept = await academic.createDepartment(st, { code: 'cse', name: 'CSE' })
  const prog = await academic.createProgram(st, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const course = await academic.createCourse(st, { departmentId: dept.id, code: 'cs301', title: 'Operating Systems', credits: 4 })
  const term = await academic.createTerm(st, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })
  const section = await academic.createSection(st, { programId: prog.id, label: 'a', admissionYear: 2026 })
  await academic.addSectionMember(st, { sectionId: section.id, userId: ids.s1 })
  await academic.addSectionMember(st, { sectionId: section.id, userId: ids.s2 })
  ids.offering = (await academic.createOffering(st, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: ids.fac })).id
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    await tx.execute(sql`delete from notifications`)
    await tx.delete(exams)
  })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const mkExam = () => createExam(fac(), { offeringId: ids.offering, name: 'Midterm', kind: 'midterm', maxMarks: 50, weightPercent: 40 })

// --- the schema, at the trust boundary ----------------------------------------

test('a blank score is no mark, not a zero', () => {
  assert.equal(markEntrySchema.parse({ studentId: 's', obtained: '' }).obtained, null)
  assert.equal(markEntrySchema.parse({ studentId: 's', obtained: '0' }).obtained, 0)
  assert.equal(markEntrySchema.parse({ studentId: 's' }).obtained, undefined)
  assert.equal(markEntrySchema.parse({ studentId: 's', obtained: null }).obtained, null)
})

test('an unticked checkbox posts "false" and means not absent', () => {
  assert.equal(markEntrySchema.parse({ studentId: 's', absent: 'false' }).absent, false)
  assert.equal(markEntrySchema.parse({ studentId: 's', absent: 'true' }).absent, true)
  assert.equal(markEntrySchema.parse({ studentId: 's', absent: false }).absent, false)
  assert.equal(markEntrySchema.parse({ studentId: 's' }).absent, false)
  assert.equal(markEntrySchema.parse({ studentId: 's', absent: true }).absent, true)
})

test('an absent student with a score is still refused', () => {
  assert.throws(() => markEntrySchema.parse({ studentId: 's', obtained: '5', absent: 'true' }))
})

// --- the round trip: a posted grid, folded, parsed, saved ------------------------

test('a posted grid is saved: blank is null, unticked is present, ticked is absent', async () => {
  const e = await mkExam()
  const body = foldLines({
    examId: e.id,
    'marks.0.studentId': ids.s1,
    'marks.0.obtained': '',
    'marks.0.absent': 'false',
    'marks.1.studentId': ids.s2,
    'marks.1.obtained': '',
    'marks.1.absent': 'true',
  })
  assert.equal(enterMarksSchema.parse(body).marks.length, 2)
  await enterMarks(fac(), body)
  const rows = await withTenant(inst, (tx) => tx.select().from(examMarks).where(eq(examMarks.examId, e.id)))
  const of = (id: string) => rows.find((r) => r.studentId === id)!
  assert.equal(of(ids.s1).obtained, null, 'a blank cell records no zero')
  assert.equal(of(ids.s1).absent, false)
  assert.equal(of(ids.s2).absent, true)
  const filled = foldLines({ examId: e.id, 'marks.0.studentId': ids.s1, 'marks.0.obtained': '0', 'marks.0.absent': 'false' })
  await enterMarks(fac(), filled)
  const [again] = await withTenant(inst, (tx) => tx.select().from(examMarks).where(sql`${examMarks.examId} = ${e.id} and ${examMarks.studentId} = ${ids.s1}`))
  assert.equal(Number(again!.obtained), 0, 'a typed zero is kept')
})

// --- the page ---------------------------------------------------------------------

const page = pages.find((p) => p.path === '/')!
const sectionsFor = async (actor: Actor, examId: string) => {
  const data = (await page.load(actor as never, new Request(`http://x/m/examinations?offeringId=${ids.offering}&examId=${examId}`))) as Record<string, unknown>
  return { data, sections: page.sections(data) as { kind: string; path?: string; roles?: string[]; fields?: Record<string, unknown>[] }[] }
}
const entryForm = (s: { kind: string; path?: string }[]) => s.find((x) => x.kind === 'form' && x.path === '/marks')

test('the sheet offers a marks grid, one fixed row per student, while the exam is open', async () => {
  const e = await mkExam()
  const { data, sections } = await sectionsFor(fac(), e.id)
  const form = entryForm(sections) as unknown as { roles?: string[]; fields: Record<string, unknown>[] }
  assert.ok(form, 'the grid is offered')
  assert.equal((form as unknown as { placement?: string }).placement, 'inline', 'drawn on the page, not behind a button')
  assert.deepEqual([...form.roles!].sort(), ['faculty', 'hod', 'institution_admin', 'super_admin'])
  assert.deepEqual(form.fields.find((f) => f.name === 'examId'), { name: 'examId', kind: 'hidden', label: '', value: e.id })
  const grid = form.fields.find((f) => f.name === 'marks') as { kind: string; fixed: boolean; value: string; columns: { name: string; kind?: string }[] }
  assert.equal(grid.kind, 'lines')
  assert.equal(grid.fixed, true)
  assert.deepEqual(grid.columns.map((c) => c.name), ['studentId', 'studentName', 'obtained', 'absent'])
  assert.equal(grid.columns[0]!.kind, 'hidden')
  const rows = data[grid.value] as Record<string, string>[]
  assert.deepEqual(rows.map((r) => r.studentName).sort(), ['One Student', 'Two Student'])
  assert.ok(rows.every((r) => r.studentId))
})

test('the read-only marks table shows the student names', async () => {
  const e = await mkExam()
  const { data } = await sectionsFor(fac(), e.id)
  assert.deepEqual((data.entries as { studentName: string }[]).map((r) => r.studentName).sort(), ['One Student', 'Two Student'])
})

test('no grid once the results are published', async () => {
  const e = await mkExam()
  await enterMarks(fac(), { examId: e.id, marks: [{ studentId: ids.s1, obtained: 10 }] })
  await publishExam(fac(), { examId: e.id })
  assert.equal(entryForm((await sectionsFor(fac(), e.id)).sections), undefined)
})

test('no grid without an exam chosen, and none for a lecturer who does not own the offering', async () => {
  const e = await mkExam()
  assert.equal(entryForm((await sectionsFor(fac(), '')).sections), undefined)
  await assert.rejects(() => sheet(A(ids.fac2, 'faculty'), e.id), (err: unknown) => (err as { code: string }).code === 'not_your_offering')
  await assert.rejects(() => sectionsFor(A(ids.fac2, 'faculty'), e.id))
})
