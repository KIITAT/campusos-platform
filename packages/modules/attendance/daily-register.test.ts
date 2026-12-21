import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { foldLines } from '@campusos/module-framework'
import * as academic from '@campusos/module-academic/api'
import { attendanceSummary, dailySheet, markDay, markDaySchema, setAttendanceRules, type Actor } from './api'
import { pages } from './pages'

/**
 * The editable daily register (KAN-22): four states a student can be in for the
 * day -- present, absent, late, on leave -- from a fixed grid, with the same
 * stale-tab guard as the marks grid. `present` stays written, so every reader
 * that only knows present or absent keeps working.
 */

const SLUG = 'att-register'
let inst = ''
const ids = { ct: '', other: '', adm: '', s1: '', s2: '', s3: '', s4: '', section: '' }
const A = (id: string, role: Actor['role']): Actor => ({ id, role, institutionId: inst }) as Actor
const ct = () => A(ids.ct, 'faculty')
const admin = () => A(ids.adm, 'institution_admin')
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)
const code = (e: unknown) => (e as { code: string }).code
const status = (e: unknown) => (e as { status: number }).status

const stored = async () =>
  Object.fromEntries(
    (
      (await withTenant(inst, (tx) =>
        tx.execute(sql`select student_id, present, status from attendance_daily_marks where section_id = ${ids.section} and on_date = ${today()}::date`),
      )).rows as { student_id: string; present: boolean; status: string | null }[]
    ).map((r) => [r.student_id, [r.present, r.status]]),
  )

before(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Register School', allowedEmailDomains: [`${SLUG}.test`] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `ct@${SLUG}.test`, institutionId: inst, role: 'faculty', name: 'Class Teacher' },
      { email: `other@${SLUG}.test`, institutionId: inst, role: 'faculty', name: 'Other' },
      { email: `adm@${SLUG}.test`, institutionId: inst, role: 'institution_admin', name: 'Office' },
      { email: `s1@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Asha' },
      { email: `s2@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Bilal' },
      { email: `s3@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Chitra' },
      { email: `s4@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Dev' },
    ])
    .returning({ id: users.id })
  ;[ids.ct, ids.other, ids.adm, ids.s1, ids.s2, ids.s3, ids.s4] = people.map((p) => p.id) as [string, string, string, string, string, string, string]
  const setup = admin()
  const dept = await academic.createDepartment(setup, { code: 'sch', name: 'School' })
  const prog = await academic.createProgram(setup, { departmentId: dept.id, code: 'class-7', name: 'Class 7', level: 'school', durationTerms: 2 })
  const term = await academic.createTerm(setup, { code: '2026-t1', name: '2026-27 term 1', startsOn: '2026-04-01', endsOn: '2027-03-31' })
  await academic.setCurrentTerm(setup, { termId: term.id })
  const section = await academic.createSection(setup, { programId: prog.id, label: 'A', admissionYear: 2026 })
  ids.section = section.id
  await academic.setClassTeacher(setup, { sectionId: section.id, email: `ct@${SLUG}.test` })
  for (const s of [ids.s1, ids.s2, ids.s3, ids.s4]) await academic.addSectionMember(setup, { sectionId: section.id, userId: s })
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`delete from attendance_daily_marks`)
    await tx.execute(sql`delete from notifications`)
  })
  await setAttendanceRules(admin(), { minimumPercent: 75, excusedCounts: true, timeZone: 'Asia/Kolkata' })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const day = () => ({ sectionId: ids.section, onDate: today() })
const grid = (rows: [string, string, string?][]) => ({ ...day(), marks: rows.map(([studentId, status, wasStatus]) => ({ studentId, status, ...(wasStatus === undefined ? {} : { wasStatus }) })) })
/** What the browser posts, folded as the host does. */
const posted = (rows: [string, string, string][]) =>
  foldLines({ ...day(), ...Object.fromEntries(rows.flatMap(([id, s, w], i) => [[`marks.${i}.studentId`, id], [`marks.${i}.status`, s], [`marks.${i}.wasStatus`, w || 'none']])) })

// --- the schema ----------------------------------------------------------------------

test('the old shape still parses to the same thing, and the new shape adds marks', () => {
  const old = markDaySchema.parse({ ...day(), absent: ids.s2 })
  assert.deepEqual(old.absent, [ids.s2])
  assert.equal(old.marks, undefined)
  assert.deepEqual(markDaySchema.parse(day()).absent, [])
  const next = markDaySchema.parse(grid([[ids.s1, 'late', '']]))
  assert.deepEqual(next.marks, [{ studentId: ids.s1, status: 'late', wasStatus: '' }])
})

test('the schema refuses an unknown state, a duplicate student, a cleared mark and both shapes at once', () => {
  assert.throws(() => markDaySchema.parse(grid([[ids.s1, 'excused']])))
  assert.throws(() => markDaySchema.parse(grid([[ids.s1, 'late'], [ids.s1, 'absent']])))
  assert.throws(() => markDaySchema.parse(grid([[ids.s1, '', 'present']])), 'a marked student cannot be unmarked')
  assert.throws(() => markDaySchema.parse(grid([[ids.s1, '']])), 'a blank state with no loaded state is not a mark')
  assert.throws(() => markDaySchema.parse({ ...grid([[ids.s1, 'late']]), absent: [ids.s2] }))
  assert.throws(() => markDaySchema.parse({ ...day(), marks: [] }))
  assert.doesNotThrow(() => markDaySchema.parse(grid([[ids.s1, '', '']])))
})

// --- saving ----------------------------------------------------------------------------

test('the grid saves four states and keeps present consistent', async () => {
  const r = await markDay(ct(), grid([[ids.s1, 'present'], [ids.s2, 'absent'], [ids.s3, 'late'], [ids.s4, 'leave']]))
  assert.deepEqual(await stored(), {
    [ids.s1]: [true, 'present'],
    [ids.s2]: [false, 'absent'],
    [ids.s3]: [true, 'late'],
    [ids.s4]: [false, 'leave'],
  })
  assert.equal(r.absent, 1)
  assert.equal(r.late, 1)
  assert.equal(r.leave, 1)
  assert.equal(r.present, 2)
})

test('a posted browser grid is saved, and a row the host sent without its blank cell stays unmarked', async () => {
  await markDay(ct(), posted([[ids.s1, 'present', ''], [ids.s2, '', ''], [ids.s3, 'absent', ''], [ids.s4, '', '']]))
  assert.deepEqual(await stored(), { [ids.s1]: [true, 'present'], [ids.s3]: [false, 'absent'] })
  // The host drops a blank select from the row: the status is missing, the loaded state says none.
  await markDay(ct(), { ...day(), marks: [{ studentId: ids.s2, wasStatus: 'none' }, { studentId: ids.s4, status: 'late', wasStatus: 'none' }] })
  assert.deepEqual(Object.keys(await stored()).sort(), [ids.s1, ids.s3, ids.s4].sort())
})

test('the old absent list keeps working and keeps a late or leave mark that is still consistent', async () => {
  await markDay(ct(), grid([[ids.s1, 'late'], [ids.s2, 'leave']]))
  await markDay(ct(), { ...day(), absent: [ids.s2, ids.s3] })
  assert.deepEqual(await stored(), {
    [ids.s1]: [true, 'late'],
    [ids.s2]: [false, 'leave'],
    [ids.s3]: [false, 'absent'],
    [ids.s4]: [true, 'present'],
  })
})

test('only a student newly marked absent is told: not late, not on leave', async () => {
  await markDay(ct(), grid([[ids.s1, 'late'], [ids.s2, 'leave'], [ids.s3, 'absent']]))
  await markDay(ct(), grid([[ids.s3, 'absent', 'absent'], [ids.s4, 'absent', '']]))
  const told = (await withTenant(inst, (tx) => tx.execute(sql`select user_id from notifications where title like 'Absent on %' order by user_id`))).rows.map((r) => (r as { user_id: string }).user_id)
  assert.deepEqual(told, [ids.s3, ids.s4].sort())
})

test('the sheet reports each student’s state; absent stays not present', async () => {
  await markDay(ct(), grid([[ids.s1, 'present'], [ids.s2, 'absent'], [ids.s3, 'late'], [ids.s4, 'leave']]))
  const v = await dailySheet(ct(), ids.section, today())
  assert.deepEqual([...v.absent].sort(), [ids.s2, ids.s4].sort())
  assert.deepEqual(v.statuses, { [ids.s1]: 'present', [ids.s2]: 'absent', [ids.s3]: 'late', [ids.s4]: 'leave' })
})

// --- the readers ------------------------------------------------------------------------

const daily = async (id: string) => (await attendanceSummary(admin(), id)).find((l) => l.kind === 'daily')!

test('a late student counts as present in the summary', async () => {
  await markDay(ct(), grid([[ids.s3, 'late']]))
  const d = await daily(ids.s3)
  assert.deepEqual([d.held, d.present, d.excused, d.absent, d.percent], [1, 1, 0, 0, 100])
})

test('on leave is a label: it grants no excuse, only an office excuse does (KAN-22)', async () => {
  await markDay(ct(), grid([[ids.s4, 'leave'], [ids.s2, 'absent']]))
  for (const id of [ids.s4, ids.s2]) {
    const d = await daily(id)
    assert.deepEqual([d.held, d.present, d.excused, d.absent, d.percent], [1, 0, 0, 1, 0])
  }
  await withTenant(inst, (tx) =>
    tx.execute(sql`insert into attendance_excuses (institution_id, student_id, kind, from_on, to_on, reason, granted_by)
      values (${inst}, ${ids.s4}, 'medical', ${today()}::date, ${today()}::date, 'fever', ${ids.adm})`),
  )
  const d = await daily(ids.s4)
  assert.deepEqual([d.held, d.present, d.excused, d.absent, d.percent], [1, 0, 1, 0, 100])
})

test('a mark that predates the status column still reads by its present flag', async () => {
  await withTenant(inst, (tx) =>
    tx.execute(sql`insert into attendance_daily_marks (institution_id, section_id, on_date, student_id, present) values (${inst}, ${ids.section}, ${today()}::date, ${ids.s1}, false)`),
  )
  assert.deepEqual((await dailySheet(ct(), ids.section, today())).absent, [ids.s1])
  assert.equal((await daily(ids.s1)).absent, 1)
})

// --- two tabs -----------------------------------------------------------------------------

test('two tabs: an untouched row keeps what the other tab saved, a changed one answers 409', async () => {
  // Both tabs load the blank register.
  await markDay(ct(), grid([[ids.s1, 'present', ''], [ids.s2, 'absent', '']])) // tab B saves
  // Tab A, stale, left s1 as loaded (blank) and marked s3.
  await markDay(ct(), grid([[ids.s1, '', ''], [ids.s3, 'late', '']]))
  assert.deepEqual(await stored(), { [ids.s1]: [true, 'present'], [ids.s2]: [false, 'absent'], [ids.s3]: [true, 'late'] })
  // Tab A, stale, changes s2, which tab B marked.
  await assert.rejects(markDay(ct(), grid([[ids.s2, 'leave', '']])), (e) => status(e) === 409 && code(e) === 'stale_register')
  assert.deepEqual((await stored())[ids.s2], [false, 'absent'])
  // Reloaded, the change goes through.
  await markDay(ct(), grid([[ids.s2, 'leave', 'absent']]))
  assert.deepEqual((await stored())[ids.s2], [false, 'leave'])
})

test('a stale change leaves the whole save undone', async () => {
  await markDay(ct(), grid([[ids.s2, 'absent']]))
  await assert.rejects(markDay(ct(), grid([[ids.s1, 'late', ''], [ids.s2, 'leave', '']])), (e) => code(e) === 'stale_register')
  assert.deepEqual(Object.keys(await stored()), [ids.s2])
})

// --- who may ------------------------------------------------------------------------------

test('only the class teacher or the office saves the grid', async () => {
  const input = grid([[ids.s1, 'late']])
  await assert.rejects(markDay(A(ids.other, 'faculty'), input), (e) => status(e) === 403 && code(e) === 'not_class_teacher')
  await assert.rejects(markDay(A(ids.s1, 'student'), input), (e) => status(e) === 403 && code(e) === 'forbidden')
  await markDay(admin(), input)
  assert.deepEqual(await stored(), { [ids.s1]: [true, 'late'] })
})

test('a student outside the section cannot be marked from the grid either', async () => {
  const [o] = await authDb.insert(users).values({ email: `out@${SLUG}.test`, institutionId: inst, role: 'student', name: 'Out' }).returning({ id: users.id })
  await assert.rejects(markDay(ct(), grid([[o!.id, 'late']])), (e) => status(e) === 400 && code(e) === 'not_in_section')
})

// --- the page -----------------------------------------------------------------------------

test('the page is a fixed grid of one row per student with a select and the loaded state', async () => {
  await markDay(ct(), grid([[ids.s3, 'late']]))
  const page = pages.find((p) => p.path === '/daily')!
  const data = (await page.load(ct() as never, new Request(`http://x/m/attendance/daily?sectionId=${ids.section}&onDate=${today()}`))) as Record<string, unknown>
  const form = (page.sections(data) as unknown as { kind: string; path?: string; method?: string; fields: Record<string, unknown>[] }[]).find((s) => s.kind === 'form' && s.path === '/daily' && s.method !== 'GET')!
  assert.equal(form.fields.some((f) => f.name === 'absent'), false)
  const g = form.fields.find((f) => f.name === 'marks') as { kind: string; fixed: boolean; value: string; columns: { name: string; kind?: string; readonly?: boolean; options?: { value: string; label: string }[] }[] }
  assert.equal(g.kind, 'lines')
  assert.equal(g.fixed, true)
  assert.deepEqual(g.columns.map((c) => [c.name, c.kind ?? 'text']), [['studentId', 'hidden'], ['wasStatus', 'hidden'], ['studentName', 'text'], ['status', 'select']])
  assert.equal(g.columns.find((c) => c.name === 'studentName')!.readonly, true)
  assert.deepEqual(g.columns.find((c) => c.name === 'status')!.options!.map((o) => o.value), ['present', 'absent', 'late', 'leave'])
  const rows = data[g.value] as Record<string, string>[]
  assert.equal(rows.length, 4)
  const row = (id: string) => rows.find((r) => r.studentId === id)!
  assert.deepEqual([row(ids.s3).status, row(ids.s3).wasStatus, row(ids.s1).status, row(ids.s1).wasStatus], ['late', 'late', '', 'none'])
})
