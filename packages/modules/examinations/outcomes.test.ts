import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import {
  courseOutcomes,
  createExam,
  deleteCourseOutcome,
  enterMarks,
  mapExam,
  offeringAttainment,
  programmeAttainment,
  publishExam,
  saveCourseOutcome,
  saveObeSettings,
  saveProgrammeOutcome,
  setCoPo,
  type Actor,
} from './api'
import { outcomePages } from './outcome-pages'
import { routes } from './routes'

/**
 * Outcome-based education (P3-02b, decisions 2176 to 2179): course and programme outcomes, their mapping, and CO and
 * PO attainment from published exam marks.
 */

const { Pool } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as {
  Pool: new (o: { connectionString?: string }) => { query(t: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
}
const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL })
const SLUG = 'obe-'
let n = 0

before(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
  await owner.end()
})

const code = (e: unknown) => (e as { code?: string }).code
interface World {
  id: string
  adm: Actor
  fac: Actor
  fac2: Actor
  hod: Actor
  students: string[]
  dept: string
  programId: string
  termId: string
  sectionId: string
  newCourse: (code: string, by?: Actor) => Promise<{ courseId: string; offeringId: string }>
}

/** A college with a programme, a term of 2026, a section of ten students, a head of department and two lecturers. */
async function world(): Promise<World> {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: `College ${tag}`, allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Admin' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Lecturer' },
      { email: `fac2@${tag}.test`, institutionId: id, role: 'faculty', name: 'Lecturer Two' },
      { email: `hod@${tag}.test`, institutionId: id, role: 'hod', name: 'Head' },
      ...Array.from({ length: 10 }, (_, k) => ({ email: `s${k}@${tag}.test`, institutionId: id, role: 'student' as const, name: `Student ${k}` })),
    ])
    .returning({ id: users.id })
  const A = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, role, institutionId: id, email: `u${k}@${tag}.test` })
  const adm = A(0, 'institution_admin')
  const dept = await academic.createDepartment(adm, { code: 'CSE', name: 'Computing' })
  await owner.query(`update academic_departments set hod_user_id = $1 where id = $2`, [people[3]!.id, dept.id])
  const prog = await academic.createProgram(adm, { departmentId: dept.id, code: 'BTECH', name: 'B.Tech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(adm, { code: 'T1', name: 'Sem 1', startsOn: '2026-07-01', endsOn: '2026-12-15' })
  const section = await academic.createSection(adm, { programId: prog.id, label: 'a', admissionYear: 2026 })
  const students = people.slice(4).map((p) => p.id)
  for (const s of students) await academic.addSectionMember(adm, { sectionId: section.id, userId: s })
  const fac = A(1, 'faculty')
  const newCourse = async (c: string, by = fac) => {
    const course = await academic.createCourse(adm, { departmentId: dept.id, code: c, title: `Course ${c}`, credits: 4 })
    const off = await academic.createOffering(adm, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: by.id })
    return { courseId: course.id, offeringId: off.id }
  }
  return { id, adm, fac, fac2: A(2, 'faculty'), hod: A(3, 'hod'), students, dept: dept.id, programId: prog.id, termId: term.id, sectionId: section.id, newCourse }
}

/** One exam on an offering, with marks for the first students (the rest get pending rows when published). */
async function exam(w: World, offeringId: string, name: string, weight: number, scores: (number | 'absent')[], by = w.fac) {
  const e = await createExam(by, { offeringId, name, kind: 'quiz', maxMarks: 100, weightPercent: weight })
  return { id: e.id, scores, by }
}
async function enter(w: World, ex: { id: string; scores: (number | 'absent')[]; by: Actor }) {
  await enterMarks(ex.by, {
    examId: ex.id,
    marks: ex.scores.map((s, k) => (s === 'absent' ? { studentId: w.students[k]!, absent: true } : { studentId: w.students[k]!, obtained: s })),
  })
}

test("another institution's course is 404 in saveCourseOutcome", async () => {
  const a = await world()
  const b = await world()
  const { courseId } = await b.newCourse('X3')
  await assert.rejects(saveCourseOutcome(a.adm, { courseId, code: 'CO1', statement: 'Explain the basics' }), (e) => code(e) === 'not_found')
  await assert.rejects(saveProgrammeOutcome(a.adm, { programId: b.programId, code: 'PO1', statement: 'Engineering knowledge' }), (e) => code(e) === 'not_found')
})

// --- attainment ------------------------------------------------------------------

test('CO attainment matches a hand-worked example', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('H1')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  // Two exams, weights 40 and 60. Students 0 to 6 score 80 and 80 (80%); 7 scores 50 and 50; 8 scores 100 and 10 (46%); 9 is absent in both.
  const e1 = await exam(w, offeringId, 'Mid', 40, [80, 80, 80, 80, 80, 80, 80, 50, 100, 'absent'])
  const e2 = await exam(w, offeringId, 'End', 60, [80, 80, 80, 80, 80, 80, 80, 50, 10, 'absent'])
  for (const e of [e1, e2]) await mapExam(w.adm, { examId: e.id, coIds: [co.id] })
  for (const e of [e1, e2]) {
    await enter(w, e)
    await publishExam(w.fac, { examId: e.id })
  }
  const r = await offeringAttainment(w.adm, offeringId)
  const row = r.outcomes.find((o) => o.code === 'CO1')!
  assert.equal(row.students, 10)
  assert.equal(row.attained, 7)
  assert.equal(row.sharePercent, 70)
  assert.equal(row.level, 3)
})

test('an unpublished exam does not count', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('H2')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const a = await exam(w, offeringId, 'A', 50, Array(10).fill(100))
  const b = await exam(w, offeringId, 'B', 50, Array(10).fill(0))
  for (const e of [a, b]) await mapExam(w.adm, { examId: e.id, coIds: [co.id] })
  await enter(w, a)
  await publishExam(w.fac, { examId: a.id })
  const row = (await offeringAttainment(w.adm, offeringId)).outcomes[0]!
  assert.equal(row.attained, 10)
  assert.equal(row.level, 3)
})

test('a revised mark blocks attainment', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('H3')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const a = await exam(w, offeringId, 'A', 100, Array(10).fill(90))
  await mapExam(w.adm, { examId: a.id, coIds: [co.id] })
  await enter(w, a)
  await publishExam(w.fac, { examId: a.id })
  await owner.query(`update exam_marks set needs_recompute = true where exam_id = $1 and student_id = $2`, [a.id, w.students[0]])
  await assert.rejects(offeringAttainment(w.adm, offeringId), (e) => code(e) === 'marks_recompute_required')
})

test('PO attainment is the strength-weighted mean', async () => {
  const w = await world()
  const c1 = await w.newCourse('P1')
  const c2 = await w.newCourse('P2')
  const co1 = await saveCourseOutcome(w.adm, { courseId: c1.courseId, code: 'CO1', statement: 'Explain the basics' })
  const co2 = await saveCourseOutcome(w.adm, { courseId: c2.courseId, code: 'CO1', statement: 'Apply the basics' })
  const po = await saveProgrammeOutcome(w.adm, { programId: w.programId, code: 'PO1', statement: 'Engineering knowledge' })
  await setCoPo(w.adm, { coId: co1.id, poId: po.id, strength: 3 })
  await setCoPo(w.adm, { coId: co2.id, poId: po.id, strength: 1 })
  // Course 1: all ten reach the target (level 3). Course 2: five of ten (50%, level 1).
  const e1 = await exam(w, c1.offeringId, 'E', 100, Array(10).fill(90))
  const e2 = await exam(w, c2.offeringId, 'E', 100, [90, 90, 90, 90, 90, 10, 10, 10, 10, 10])
  await mapExam(w.adm, { examId: e1.id, coIds: [co1.id] })
  await mapExam(w.adm, { examId: e2.id, coIds: [co2.id] })
  for (const e of [e1, e2]) {
    await enter(w, e)
    await publishExam(w.fac, { examId: e.id })
  }
  const r = await programmeAttainment(w.adm, { programId: w.programId, academicYear: 2026 })
  assert.equal(r.outcomes.find((o) => o.code === 'PO1')!.value, 2.5)
  const none = await programmeAttainment(w.adm, { programId: w.programId, academicYear: 2025 })
  assert.equal(none.outcomes.find((o) => o.code === 'PO1')!.value, null)
})

// --- mapping rules -----------------------------------------------------------------

test('mapping a published exam is refused', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('M1')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const a = await exam(w, offeringId, 'A', 100, Array(10).fill(70))
  await mapExam(w.adm, { examId: a.id, coIds: [co.id] })
  await enter(w, a)
  await publishExam(w.fac, { examId: a.id })
  await assert.rejects(mapExam(w.adm, { examId: a.id, coIds: [] }), (e) => code(e) === 'obe_mapping_frozen')
  // A CO mapped to a published exam cannot be deleted either.
  await assert.rejects(deleteCourseOutcome(w.adm, { id: co.id }), (e) => code(e) === 'obe_mapping_frozen')
})

test("a lecturer maps only their own offering's exams", async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('M2')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const a = await exam(w, offeringId, 'A', 100, [])
  await assert.rejects(mapExam(w.fac2, { examId: a.id, coIds: [co.id] }), (e) => code(e) === 'not_your_offering' || code(e) === 'forbidden')
  await mapExam(w.fac, { examId: a.id, coIds: [co.id] })
  await mapExam(w.hod, { examId: a.id, coIds: [co.id] })
  assert.equal((await courseOutcomes(w.adm, courseId)).outcomes[0]!.exams.length, 1)
})

test('only an administrator or the head of department edits outcomes', async () => {
  const w = await world()
  const { courseId } = await w.newCourse('M3')
  await assert.rejects(saveCourseOutcome(w.fac, { courseId, code: 'CO1', statement: 'Explain the basics' }), (e) => code(e) === 'forbidden')
  await saveCourseOutcome(w.hod, { courseId, code: 'CO1', statement: 'Explain the basics' })
})

test('a CO of another course cannot be mapped to this exam', async () => {
  const w = await world()
  const c1 = await w.newCourse('M4')
  const c2 = await w.newCourse('M5')
  const foreign = await saveCourseOutcome(w.adm, { courseId: c2.courseId, code: 'CO1', statement: 'Apply the basics' })
  const a = await exam(w, c1.offeringId, 'A', 100, [])
  await assert.rejects(mapExam(w.adm, { examId: a.id, coIds: [foreign.id] }), (e) => code(e) === 'invalid')
})

// --- concurrency ---------------------------------------------------------------------

test('mapping waits behind publishing the same exam', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('C1')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const a = await exam(w, offeringId, 'A', 100, Array(10).fill(70))
  await enter(w, a)
  const waiting = async () => Number((await owner.query(`select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`)).rows[0]!.c)
  const until = async (want: number) => {
    for (let t = 0; t < 100; t++) {
      if ((await waiting()) >= want) return
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.fail(`never reached ${want} waiting`)
  }
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const barrier = withTenant(w.id, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('examinations:marks:' || ${w.id}::text || ':' || ${offeringId}::text, 0))`)
    await held
  })
  await new Promise((r) => setTimeout(r, 300))
  const publish = publishExam(w.fac, { examId: a.id })
  await until(1)
  const map = mapExam(w.adm, { examId: a.id, coIds: [co.id] }).then(() => 'ok', (e) => code(e))
  await until(2)
  release()
  await barrier
  await publish
  assert.equal(await map, 'obe_mapping_frozen')
})

test('thresholds belong to the administrator and must rise', async () => {
  const w = await world()
  await assert.rejects(saveObeSettings(w.fac, { targetPercent: 60, level1: 50, level2: 60, level3: 70 }), (e) => code(e) === 'forbidden')
  await assert.rejects(saveObeSettings(w.adm, { targetPercent: 60, level1: 60, level2: 50, level3: 70 }))
  const { courseId, offeringId } = await w.newCourse('S1')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const a = await exam(w, offeringId, 'A', 100, [95, 95, 95, 95, 95, 95, 95, 40, 40, 40])
  await mapExam(w.adm, { examId: a.id, coIds: [co.id] })
  await enter(w, a)
  await publishExam(w.fac, { examId: a.id })
  assert.equal((await offeringAttainment(w.adm, offeringId)).outcomes[0]!.level, 3)
  await saveObeSettings(w.adm, { targetPercent: 96, level1: 50, level2: 60, level3: 70 })
  assert.equal((await offeringAttainment(w.adm, offeringId)).outcomes[0]!.level, 0)
})

test('a mapping is invisible to another institution', async () => {
  const a = await world()
  const b = await world()
  const { courseId, offeringId } = await a.newCourse('I1')
  const co = await saveCourseOutcome(a.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const ex = await exam(a, offeringId, 'A', 100, [])
  await mapExam(a.adm, { examId: ex.id, coIds: [co.id] })
  assert.equal((await withTenant(a.id, (tx) => tx.execute(sql`select 1 from exam_co_exams`))).rows.length, 1)
  assert.equal((await withTenant(b.id, (tx) => tx.execute(sql`select 1 from exam_co_exams`))).rows.length, 0)
})

// --- the portal's own forms (P3-01 review) -------------------------------------------

type Field = { name: string; value?: string; options?: { value: string }[] | string }
type Form = { kind: 'form'; path: string; fields: Field[] }
const outcomesPage = outcomePages.find((p) => p.path === '/outcomes')!
const open = async (actor: Actor, qs: string) => {
  const data = await outcomesPage.load(actor as never, new Request(`http://x/?${qs}`))
  const forms = outcomesPage.sections(data).filter((s) => s.kind === 'form') as unknown as Form[]
  const options = (path: string, name: string) => {
    const o = forms.find((f) => f.path === path)!.fields.find((f) => f.name === name)!.options!
    return (typeof o === 'string' ? (data[o] as { value: string }[]) : o).map((x) => x.value)
  }
  return { data, forms, options }
}
/** What the host sends for a form: every value as text, a ticked list as a list, an empty field left out. */
const submit = (actor: Actor, path: string, body: Record<string, unknown>) =>
  routes.find((r) => r.method === 'POST' && r.path === path)!.handler(actor as never, new Request('http://x/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))

test('outcomes can be set up from the page alone: link, map an exam, change, unlink, delete, thresholds (NEW-1603)', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('UI1')
  const ex = await exam(w, offeringId, 'Mid', 40, [])
  const qs = `courseId=${courseId}&programId=${w.programId}&offeringId=${offeringId}`
  await submit(w.adm, '/outcomes/course-outcomes', { courseId, code: 'CO1', statement: 'Explain the basics' })
  await submit(w.adm, '/outcomes/programme-outcomes', { programId: w.programId, code: 'PO1', statement: 'Engineering knowledge' })
  let page = await open(w.adm, qs)
  const [coId] = page.options('/outcomes/co-po', 'coId')
  const [poId] = page.options('/outcomes/co-po', 'poId')
  assert.ok(page.options('/outcomes/co-po', 'strength').includes('none'))
  const view = async () => (await courseOutcomes(w.adm, courseId)).outcomes[0]!
  await submit(w.adm, '/outcomes/co-po', { coId, poId, strength: '2' })
  assert.equal((await view()).pos[0]!.strength, 2)
  await submit(w.adm, '/outcomes/co-po', { coId, poId, strength: 'none' })
  assert.deepEqual((await view()).pos, [])

  assert.deepEqual(page.options('/outcomes/exam-map', 'examId'), [ex.id])
  await submit(w.fac, '/outcomes/exam-map', { examId: ex.id, coIds: [coId] })
  assert.equal((await view()).exams.length, 1)
  // Saving the form untouched posts its ticks, which keeps the mapping (V-3).
  const ticked = async () => (await open(w.fac, qs)).forms.find((f) => f.path === '/outcomes/exam-map')!.fields.find((f) => f.name === 'coIds')!.value
  assert.equal(await ticked(), coId)
  // A missing or misspelt list is refused; only an explicit empty choice clears.
  await assert.rejects(async () => submit(w.fac, '/outcomes/exam-map', { examId: ex.id }))
  await assert.rejects(async () => submit(w.fac, '/outcomes/exam-map', { examId: ex.id, coIDs: [coId] }))
  assert.equal((await view()).exams.length, 1)
  assert.ok(page.options('/outcomes/exam-map', 'coIds').includes('none'))
  await assert.rejects(async () => submit(w.fac, '/outcomes/exam-map', { examId: ex.id, coIds: [coId, 'none'] }), /Tick either outcomes or None of them/)
  await submit(w.fac, '/outcomes/exam-map', { examId: ex.id, coIds: ['none'] })
  assert.equal((await view()).exams.length, 0)
  await submit(w.fac, '/outcomes/exam-map', { examId: ex.id, coIds: [coId] })
  await submit(w.fac, '/outcomes/exam-map', { examId: ex.id, coIds: [] })
  assert.equal((await view()).exams.length, 0)

  assert.deepEqual(page.options('/outcomes/course-outcomes', 'id'), [coId])
  await submit(w.adm, '/outcomes/course-outcomes', { id: coId, courseId, code: 'CO1', statement: 'Explain the advanced parts' })
  assert.equal((await view()).statement, 'Explain the advanced parts')
  await submit(w.adm, '/outcomes/programme-outcomes', { id: poId, programId: w.programId, code: 'PO1', statement: 'Problem analysis' })
  await submit(w.adm, '/outcomes/settings', { targetPercent: '55', level1: '40', level2: '50', level3: '80' })
  assert.equal((await open(w.adm, qs)).forms.find((f) => f.path === '/outcomes/settings')!.fields.find((f) => f.name === 'targetPercent')!.value, '55')

  await submit(w.adm, '/outcomes/course-outcomes/delete', { id: page.options('/outcomes/course-outcomes/delete', 'id')[0] })
  await submit(w.adm, '/outcomes/programme-outcomes/delete', { id: page.options('/outcomes/programme-outcomes/delete', 'id')[0] })
  page = await open(w.adm, qs)
  assert.deepEqual([page.options('/outcomes/co-po', 'coId'), page.options('/outcomes/co-po', 'poId')], [[], []])
})

test('a lecturer’s page opens on a colleague’s offering, has no thresholds form, and offers the year', async () => {
  const w = await world()
  const theirs = await w.newCourse('UI2', w.fac2)
  const page = await open(w.fac, `courseId=${theirs.courseId}&offeringId=${theirs.offeringId}`)
  assert.ok(!page.forms.some((f) => f.path === '/outcomes/settings'))
  assert.deepEqual(page.options('/outcomes/exam-map', 'examId'), [])
  const links = outcomesPage.sections(page.data).flatMap((s) => (s.kind === 'links' ? (s.links as { href: string }[]) : []))
  assert.ok(links.some((l) => /[?&]year=\d{4}/.test(l.href)), 'a link to choose the academic year')
})

test('deleting a CO does not take a mapping published while it waited (NEW-1608)', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('D1')
  const course2 = await academic.createSection(w.adm, { programId: w.programId, label: 'b', admissionYear: 2026 })
  await academic.addSectionMember(w.adm, { sectionId: course2.id, userId: w.students[0]! })
  const second = await academic.createOffering(w.adm, { termId: w.termId, courseId, sectionId: course2.id, facultyUserId: w.fac.id })
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  const e1 = await exam(w, offeringId, 'A', 100, [])
  const e2 = await exam(w, second.id, 'B', 100, [70])
  await mapExam(w.adm, { examId: e1.id, coIds: [co.id] })
  await enter(w, e2)
  const waiting = async () => Number((await owner.query(`select count(*)::int as c from pg_locks where locktype = 'advisory' and not granted`)).rows[0]!.c)
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  const barrier = withTenant(w.id, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('examinations:marks:' || ${w.id}::text || ':' || ${offeringId}::text, 0))`)
    await held
  })
  await new Promise((r) => setTimeout(r, 300))
  const removal = deleteCourseOutcome(w.adm, { id: co.id }).then(() => 'deleted', (e) => code(e))
  for (let t = 0; t < 100 && (await waiting()) < 1; t++) await new Promise((r) => setTimeout(r, 100))
  await mapExam(w.adm, { examId: e2.id, coIds: [co.id] })
  await publishExam(w.fac, { examId: e2.id })
  release()
  await barrier
  assert.equal(await removal, 'obe_mapping_changed')
  assert.equal((await owner.query(`select 1 from exam_co_exams where exam_id = $1`, [e2.id])).rows.length, 1, 'the published mapping stays')
})

test('a score exactly on the target is attained (NEW-1609)', async () => {
  const w = await world()
  const { courseId, offeringId } = await w.newCourse('R1')
  const co = await saveCourseOutcome(w.adm, { courseId, code: 'CO1', statement: 'Explain the basics' })
  // 16, 19 and 19 out of 30 are 54 of 90: exactly 60 per cent.
  for (const [name, mark] of [['A', 16], ['B', 19], ['C', 19]] as const) {
    const e = await createExam(w.fac, { offeringId, name, kind: 'quiz', maxMarks: 30, weightPercent: 10 })
    await mapExam(w.adm, { examId: e.id, coIds: [co.id] })
    await enterMarks(w.fac, { examId: e.id, marks: [{ studentId: w.students[0]!, obtained: mark }] })
    await publishExam(w.fac, { examId: e.id })
  }
  assert.equal((await offeringAttainment(w.adm, offeringId)).outcomes[0]!.attained, 1)
})

test('an id or year that is not one is refused as input (NEW-1612)', async () => {
  const w = await world()
  const bad = (e: unknown) => (e as { name?: string }).name === 'ZodError'
  await assert.rejects(offeringAttainment(w.adm, 'abc'), bad)
  await assert.rejects(programmeAttainment(w.adm, { programId: w.programId, academicYear: Number('abc') }), bad)
})
