import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { parseCsvRecords } from '@campusos/module-framework'
import * as ac from '@campusos/module-academic/api'
import * as reg from './api'
import * as fmt from './api/nad-format'
import * as imp from './imports'

/**
 * NAD marksheets (with ABC credits) and certificates, built from the records, with O, M and C per record
 * (P3-01d, decisions 2165 to 2173, 2193, 2194).
 */

const { Pool } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as {
  Pool: new (o: { connectionString?: string }) => { query(t: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
}
const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL })
const SLUG = 'reg-nad-'
let n = 0
before(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
  await owner.end()
})

const errorCode = (e: unknown) => (e as { code?: string }).code
const asAc = (a: reg.Actor) => a as ac.Actor
const CRLF = '\r\n'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

/** The rows of a built file, keyed by header; the header itself is `head`. */
function parse(bytes: Uint8Array) {
  const text = Buffer.from(bytes).toString('utf8')
  const recs = parseCsvRecords(text)
  const head = recs[0]!.cells
  const rows = recs.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r.cells[i] ?? ''])) as Record<string, string>)
  return { head, rows, text }
}

interface World {
  id: string
  tag: string
  admin: reg.Actor
  faculty: reg.Actor
  programId: string
  deptId: string
  courseA: string
  courseB: string
  t1: { id: string; code: string }
  t2: { id: string; code: string }
  students: { id: string; name: string; roll: string; reg: string }[]
}

interface Opts {
  students?: number
  t1?: [string, string]
  t2?: [string, string]
  declaredOn?: string
}

/** A college with two terms, two courses and `students` students, each with a roll and registration number and a date of birth. */
async function world(o: Opts = {}): Promise<World> {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const count = o.students ?? 3
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Test University Name', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Registrar' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Lecturer' },
    ])
    .returning({ id: users.id })
  const admin = { id: people[0]!.id, role: 'institution_admin', institutionId: id } as reg.Actor
  const faculty = { id: people[1]!.id, role: 'faculty', institutionId: id } as reg.Actor
  const students: World['students'] = []
  for (let from = 0; from < count; from += 500) {
    const chunk = Array.from({ length: Math.min(500, count - from) }, (_, k) => {
      const m = from + k + 1
      return { email: `st${m}@${tag}.test`, institutionId: id, role: 'student' as const, name: `Student ${String(m).padStart(4, '0')}` }
    })
    const made = await authDb.insert(users).values(chunk).returning({ id: users.id, name: users.name })
    made.forEach((u, k) => students.push({ id: u.id, name: u.name!, roll: `R${String(from + k + 1).padStart(4, '0')}`, reg: `REG/${String(from + k + 1).padStart(4, '0')}` }))
  }
  const dept = await ac.createDepartment(asAc(admin), { code: 'CSE', name: 'Computing' })
  const prog = await ac.createProgram(asAc(admin), { departmentId: dept.id, code: 'BSC', name: 'B.Sc Computing', level: 'undergraduate', durationTerms: 6 })
  const t1 = await ac.createTerm(asAc(admin), { code: 'T1', name: 'Semester 1', startsOn: o.t1?.[0] ?? '2025-07-01', endsOn: o.t1?.[1] ?? '2025-12-15' })
  const t2 = await ac.createTerm(asAc(admin), { code: 'T2', name: 'Semester 2', startsOn: o.t2?.[0] ?? '2026-01-05', endsOn: o.t2?.[1] ?? '2026-05-30' })
  const cA = await ac.createCourse(asAc(admin), { departmentId: dept.id, code: 'CS101', title: 'Algorithms', credits: 4 })
  const cB = await ac.createCourse(asAc(admin), { departmentId: dept.id, code: 'CS102', title: 'Databases', credits: 3 })
  // Roll and registration numbers, birth dates, declarations and one pass in each course, set as the owner in single statements.
  await owner.query(
    `insert into academic_student_profiles (student_id, institution_id, roll_no, registration_no)
     select u.id, u.institution_id, 'R' || lpad(substr(u.email, 3, position('@' in u.email) - 3), 4, '0'), 'REG/' || lpad(substr(u.email, 3, position('@' in u.email) - 3), 4, '0')
       from users u where u.institution_id = $1 and u.role = 'student'`,
    [id],
  )
  await owner.query(`update users set date_of_birth = date '2004-03-15' where institution_id = $1 and role = 'student'`, [id])
  await owner.query(
    `insert into academic_student_programs (institution_id, student_id, program_id, declared_on)
     select $1, u.id, $2, $3::date from users u where u.institution_id = $1 and u.role = 'student'`,
    [id, prog.id, o.declaredOn ?? '2025-06-15'],
  )
  for (const [term, courses] of [[t1.id, [cA.id, cB.id]], [t2.id, [cA.id]]] as const) {
    for (const c of courses) {
      await owner.query(
        `insert into academic_course_completions (institution_id, student_id, course_id, term_id, credits, grade_points, grade_label, passed, source)
         select $1, u.id, $2, $3, co.credits, 8.00, 'A', true, 'internal' from users u join academic_courses co on co.id = $2 where u.institution_id = $1 and u.role = 'student'`,
        [id, c, term],
      )
    }
  }
  await reg.saveSettings(admin, { nadOrgCode: 'ORG1', orgName: 'Test University', stateCode: 'OD' })
  return { id, tag, admin, faculty, programId: prog.id, deptId: dept.id, courseA: cA.id, courseB: cB.id, t1: { id: t1.id, code: 'T1' }, t2: { id: t2.id, code: 'T2' }, students }
}

/** The student agreed to APAAR, has an ID on file and an Aadhaar name. */
async function consented(w: World, s: World['students'][number], apaar: string) {
  await ac.recordStudentConsent(asAc(w.admin), { studentId: s.id, purpose: 'apaar', decision: 'given', note: 'form 12 on file' })
  await ac.setStudentProfile(asAc(w.admin), { studentId: s.id, apaarId: apaar })
  await reg.saveStudentFacts(w.admin, { studentId: s.id, gender: 'F', nameAsAadhaar: `${s.name} Kumari` })
}

const build = (w: World, over: Record<string, unknown> = {}) => reg.buildBatch(w.admin, { kind: 'marksheet', termId: w.t1.id, trial: false, ...over })
const fileOf = async (w: World, id: string) => parse((await reg.batchFile(w.admin, id)).bytes)
/** The office's closing of an uploaded batch, without a status file: uploaded to closed. */
const closeRaw = (w: World, id: string) => withTenant(w.id, (tx) => tx.execute(sql`update regulator_nad_batches set status = 'closed', closed_at = now() where id = ${id}`))

// --- the headers ---------------------------------------------------------------

test('the NAD headers keep the official order', () => {
  const official = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8').replace(/\r?\n$/, '').split(',')
  const inOrder = (wanted: readonly string[], hay: string[]) => {
    let at = 0
    const missing: string[] = []
    for (const w of wanted) {
      const j = hay.indexOf(w, at)
      if (j < 0) missing.push(w)
      else at = j + 1
    }
    return missing
  }
  const sheet = official('nad-marksheet-v7.2.header.csv')
  assert.deepEqual(inOrder(fmt.MARKSHEET_HEADERS_FIXED, sheet), [])
  assert.deepEqual(inOrder(fmt.MARKSHEET_SUBJECT_FIELDS.map((s) => `SUB1${s}`), sheet), [])
  // The only columns the sample lacks are the guideline's mandatory subject columns, listed explicitly.
  assert.deepEqual(
    fmt.MARKSHEET_SUBJECT_GUIDELINE_ONLY.map((s) => `SUB1${s}`).filter((c) => sheet.includes(c)),
    [],
  )
  assert.deepEqual([...fmt.MARKSHEET_SUBJECT_GUIDELINE_ONLY], ['_GRADE_LETTER', '_GRADE_SH', '_CREDIT_MAX', '_CREDIT_EARNED', '_CREDIT_POINTS_MAX'])
  assert.deepEqual(inOrder(fmt.CERTIFICATE_HEADERS, official('nad-certificate-v3.1.header.csv')), [])
  assert.equal(fmt.ddmmyyyy('2026-03-05'), '05/03/2026')
  assert.equal(fmt.roman(4), 'IV')
  assert.equal(fmt.roman(9), 'IX')
  assert.equal(fmt.roman(14), 'XIV')
  assert.equal(fmt.MONTHS[0], 'January')
})

// --- marksheets ----------------------------------------------------------------

test('a marksheet row carries ABC credits only with consent', async () => {
  const w = await world()
  await consented(w, w.students[0]!, '111122223333')
  const b = await build(w)
  assert.equal(b.rowCount, 3)
  const { rows } = await fileOf(w, b.id)
  const byRoll = Object.fromEntries(rows.map((r) => [r.RROLL, r]))
  assert.equal(byRoll[w.students[0]!.roll]!.ABC_ACCOUNT_ID, '111122223333')
  assert.equal(byRoll[w.students[1]!.roll]!.ABC_ACCOUNT_ID, '')
  assert.equal(byRoll[w.students[0]!.roll]!.MRKS_REC_STATUS, 'O')
  assert.equal(byRoll[w.students[0]!.roll]!.AADHAAR_NAME, 'Student 0001 Kumari')
})

test('the marksheet file matches the golden file', async () => {
  const w = await world()
  const b = await build(w)
  const { bytes } = await reg.batchFile(w.admin, b.id)
  // The generated file holds no ids: the names, numbers and dates above fix every byte.
  // WRITE_GOLDEN=1 rewrites the golden file; review the diff before committing it.
  if (process.env.WRITE_GOLDEN) writeFileSync(new URL('./fixtures/nad-marksheet.golden.csv', import.meta.url), bytes)
  const golden = readFileSync(new URL('./fixtures/nad-marksheet.golden.csv', import.meta.url))
  assert.equal(Buffer.from(bytes).toString('utf8'), golden.toString('utf8'))
  assert.ok(Buffer.from(bytes).toString('utf8').includes(CRLF))
})

test('a marksheet row has the programme, session, term and grade columns the guideline asks for', async () => {
  const w = await world()
  const b = await build(w)
  const { head, rows } = await fileOf(w, b.id)
  assert.deepEqual(head.slice(0, fmt.MARKSHEET_HEADERS_FIXED.length), [...fmt.MARKSHEET_HEADERS_FIXED])
  const r = rows[0]!
  assert.equal(r.ORG_CODE, 'ORG1')
  assert.equal(r.ORG_NAME, 'Test University')
  assert.equal(r.ACADEMIC_COURSE_ID, 'BSC')
  assert.equal(r.COURSE_NAME, 'B.Sc Computing')
  assert.equal(r.STREAM, 'Computing')
  assert.equal(r.ADMISSION_YEAR, '2025')
  assert.equal(r.SESSION, '2025-26')
  assert.equal(r.GENDER, 'X')
  assert.equal(r.DOB, '15/03/2004')
  assert.equal(r.RESULT, 'PASS')
  assert.equal(r.YEAR, '2025')
  assert.equal(r.MONTH, 'December')
  assert.equal(r.SEM, 'I')
  assert.equal(r.TERM_TYPE, 'Semester')
  assert.equal(r.TOT_CREDIT, '7')
  assert.equal(r.TOT_CREDIT_POINTS, '56.00')
  assert.equal(r.SGPA, '8.00')
  assert.equal(r.CGPA, '8.00')
  assert.equal(r.CGPA_SCALE, '10')
  assert.equal(r.SUB1NM, 'Algorithms')
  assert.equal(r.SUB1, 'CS101')
  assert.equal(r.SUB1_STATUS, 'PASS')
  assert.equal(r.SUB1_GRADE_POINTS, '8.00')
  assert.equal(r.SUB1_CREDIT, '4')
  assert.equal(r.SUB1_CREDIT_POINTS, '32.00')
  assert.equal(r.SUB1_CREDIT_MAX, '4')
  assert.equal(r.SUB1_CREDIT_POINTS_MAX, '40.00')
  assert.equal(r.SUB2NM, 'Databases')
  assert.equal(r.SUB2_CREDIT_POINTS, '24.00')
  assert.equal(head.length, fmt.MARKSHEET_HEADERS_FIXED.length + 2 * (fmt.MARKSHEET_SUBJECT_FIELDS.length + fmt.MARKSHEET_SUBJECT_GUIDELINE_ONLY.length))
  // The second term has one course for each student, so its file has one subject block.
  await reg.discardBatch(w.admin, { batchId: b.id })
  const second = await build(w, { termId: w.t2.id })
  const two = await fileOf(w, second.id)
  assert.equal(two.head.length, fmt.MARKSHEET_HEADERS_FIXED.length + fmt.MARKSHEET_SUBJECT_FIELDS.length + fmt.MARKSHEET_SUBJECT_GUIDELINE_ONLY.length)
  assert.equal(two.rows[0]!.SEM, 'II')
})

test('a pass/fail course blocks only a student with an ABC ID', async () => {
  const w = await world()
  const [withId, plain, noName] = w.students as [World['students'][number], World['students'][number], World['students'][number]]
  await consented(w, withId, '111122223333')
  await ac.recordStudentConsent(asAc(w.admin), { studentId: noName.id, purpose: 'apaar', decision: 'given', note: 'form 12 on file' })
  await ac.setStudentProfile(asAc(w.admin), { studentId: noName.id, apaarId: '444455556666' })
  // An ungraded course for the student with an ID and for the one without.
  // A completed course is changed only through an audited correction; the test seeds an ungraded one with the guard off.
  await owner.query('begin')
  await owner.query('set local session_replication_role = replica')
  await owner.query(`update academic_course_completions set grade_points = null, grade_label = null where student_id = any($1) and course_id = $2 and term_id = $3`, [[withId.id, plain.id], w.courseB, w.t1.id])
  await owner.query('commit')
  const b = await build(w)
  const blocked = await reg.batchBlocked(w.admin, b.id)
  const reasons = Object.fromEntries(blocked.map((x) => [x.studentId, x.reason]))
  assert.equal(reasons[withId.id], 'grade_points_missing')
  assert.equal(reasons[noName.id], 'aadhaar_name_missing')
  assert.equal(reasons[plain.id], undefined, 'no ABC ID goes with this row, so the ungraded course does not block it')
  const { rows } = await fileOf(w, b.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.RROLL, plain.roll)
  assert.equal(rows[0]!.SUB2_GRADE_POINTS, '')
  assert.equal(rows[0]!.SUB2_CREDIT_POINTS, '')
})

test('a student missing a number or a date is blocked, first failure wins, and is not in the file', async () => {
  const w = await world({ students: 6 })
  const [noReg, noRoll, neither, noDob, noProgramme, fine] = w.students as [World['students'][number], World['students'][number], World['students'][number], World['students'][number], World['students'][number], World['students'][number]]
  await owner.query(`update academic_student_profiles set registration_no = null where student_id = $1`, [noReg.id])
  await owner.query(`update academic_student_profiles set roll_no = null where student_id = $1`, [noRoll.id])
  await owner.query(`update academic_student_profiles set roll_no = null, registration_no = null where student_id = $1`, [neither.id])
  await owner.query(`update users set date_of_birth = null where id = $1`, [noDob.id])
  await owner.query(`delete from academic_student_programs where student_id = $1`, [noProgramme.id])
  const b = await build(w)
  const reasons = Object.fromEntries((await reg.batchBlocked(w.admin, b.id)).map((x) => [x.studentId, x.reason]))
  assert.equal(reasons[noProgramme.id], 'programme_missing')
  assert.equal(reasons[noReg.id], 'registration_no_missing')
  assert.equal(reasons[noRoll.id], 'roll_no_missing')
  assert.equal(reasons[neither.id], 'registration_no_missing', 'registration number is checked before roll number')
  assert.equal(reasons[noDob.id], 'date_of_birth_missing')
  assert.equal(reasons[fine.id], undefined)
  assert.equal((await fileOf(w, b.id)).rows.length, 1)
})

test('a student with a revised mark is blocked, not sent', async () => {
  const w = await world()
  await reviseMark(w, w.students[0]!.id, w.t1.id)
  const b = await build(w)
  const reasons = (await reg.batchBlocked(w.admin, b.id)).map((x) => [x.studentId, x.reason])
  assert.deepEqual(reasons, [[w.students[0]!.id, 'marks_recompute_required']])
  assert.equal((await fileOf(w, b.id)).rows.length, 2)
})

test("a revised mark in another term does not block this term's row", async () => {
  const w = await world()
  await reviseMark(w, w.students[0]!.id, w.t2.id)
  const b = await build(w)
  assert.deepEqual(await reg.batchBlocked(w.admin, b.id), [])
  assert.equal((await fileOf(w, b.id)).rows.length, 3)
})

/** A revised mark awaiting re-finalisation in a term: seeded as the owner with checks off (the examinations rows are not the point). */
async function reviseMark(w: World, studentId: string, termId: string) {
  await owner.query('begin')
  try {
    await owner.query('set local session_replication_role = replica')
    const offering = randomUUID()
    const exam = randomUUID()
    await owner.query(`insert into academic_offerings (id, institution_id, term_id, course_id, section_id) values ($1, $2, $3, $4, $5)`, [offering, w.id, termId, w.courseA, randomUUID()])
    await owner.query(`insert into exams (id, institution_id, offering_id, name, kind, max_marks, weight_percent) values ($1, $2, $3, 'Mid', 'midterm', 100, 40)`, [exam, w.id, offering])
    await owner.query(`insert into exam_marks (institution_id, exam_id, student_id, obtained, needs_recompute) values ($1, $2, $3, 50, true)`, [w.id, exam, studentId])
    await owner.query('commit')
  } catch (e) {
    await owner.query('rollback')
    throw e
  }
}

// --- exits and re-entry --------------------------------------------------------

test('after an exit the marksheet before it is under the parent, the one after is blocked, and after re-entry SEM continues', async () => {
  const w = await world({ t1: [day(-400), day(-300)], t2: [day(-290), day(-200)], declaredOn: day(-450) })
  const diploma = await ac.createProgram(asAc(w.admin), { departmentId: w.deptId, code: 'DIP', name: 'Diploma in Computing', level: 'diploma', durationTerms: 2 })
  await ac.setProgramExit(asAc(w.admin), { programId: diploma.id, exitOfProgramId: w.programId, exitAfterTerms: 2 })
  const cur = await ac.createCurriculum(asAc(w.admin), { programId: diploma.id, catalogYear: 2025, totalCredits: 7 })
  await ac.createRequirement(asAc(w.admin), { curriculumId: cur.id, code: 'CORE', title: 'Core', kind: 'core', minCredits: 7, courseIds: [w.courseA, w.courseB] })
  const student = w.students[0]!
  const [decl] = (await withTenant(w.id, (tx) => tx.execute(sql`select id from academic_student_programs where student_id = ${student.id}`))).rows as { id: string }[]
  const out = await ac.exitWithAward(asAc(w.admin), { studentProgramId: decl!.id, exitProgramId: diploma.id, endedOn: day(-100), reason: 'leaves with the diploma' })
  assert.equal(out.exit.status, 'completed')
  const t3 = await ac.createTerm(asAc(w.admin), { code: 'T3', name: 'Semester 3', startsOn: day(-30), endsOn: day(120) })
  await ac.recordCompletion(asAc(w.admin), { studentId: student.id, courseId: w.courseA, termId: t3.id, gradePoints: '7.00', gradeLabel: 'B', passed: true })
  // Before the exit the parent programme read the term.
  const first = await build(w, { termId: w.t2.id })
  const row = (await fileOf(w, first.id)).rows.find((r) => r.RROLL === student.roll)!
  assert.equal(row.ACADEMIC_COURSE_ID, 'BSC')
  assert.equal(row.SEM, 'II')
  await reg.discardBatch(w.admin, { batchId: first.id })
  // The term after it has no live declaration: blocked, never sent under the parent.
  const second = await build(w, { termId: t3.id })
  assert.deepEqual((await reg.batchBlocked(w.admin, second.id)).map((x) => x.reason), ['programme_missing'])
  await reg.discardBatch(w.admin, { batchId: second.id })
  // Re-entry: the parent declared again, and the semester count carries on.
  await ac.reenterProgramme(asAc(w.admin), { exitStudentProgramId: out.exit.id, reason: 'returns to finish the degree' })
  const third = await build(w, { termId: t3.id })
  const again = (await fileOf(w, third.id)).rows.find((r) => r.RROLL === student.roll)!
  assert.equal(again.ACADEMIC_COURSE_ID, 'BSC')
  assert.equal(again.SEM, 'III')
})

// --- consent, rules, lifecycle ---------------------------------------------------

test('a second build is refused while a batch is open, and a trial never blocks a real one', async () => {
  const w = await world()
  const trial = await build(w, { trial: true })
  assert.match(trial.fileName, /^TRIAL-/)
  const real = await build(w)
  await assert.rejects(() => build(w), (e: unknown) => errorCode(e) === 'nad_batch_open' && (e as { status?: number }).status === 409)
  await assert.rejects(() => reg.markUploaded(w.admin, { batchId: trial.id }), (e: unknown) => errorCode(e) === 'nad_batch_state')
  await reg.discardBatch(w.admin, { batchId: trial.id })
  await reg.markUploaded(w.admin, { batchId: real.id })
  // Uploaded is still open.
  await assert.rejects(() => build(w), (e: unknown) => errorCode(e) === 'nad_batch_open')
  assert.equal((await reg.listBatches(w.admin)).length, 2)
})

test('a discarded batch changes no record state', async () => {
  const w = await world()
  const b = await build(w)
  await reg.discardBatch(w.admin, { batchId: b.id })
  assert.equal((await withTenant(w.id, (tx) => tx.execute(sql`select 1 from regulator_nad_records`))).rows.length, 0)
  const again = await build(w)
  assert.equal(again.rowCount, 3, 'a discarded batch leaves everything to send')
  await reg.markUploaded(w.admin, { batchId: again.id })
  const recs = await withTenant(w.id, (tx) => tx.execute(sql`select status, last_op from regulator_nad_records`))
  assert.equal(recs.rows.length, 3)
  assert.ok(recs.rows.every((r) => (r as { status: string; last_op: string }).status === 'sent' && (r as { last_op: string }).last_op === 'O'))
})

test('a re-built batch after upload sends only changed records as M', async () => {
  const w = await world()
  const first = await build(w)
  await reg.markUploaded(w.admin, { batchId: first.id })
  await closeRaw(w, first.id)
  const same = await build(w)
  assert.equal(same.rowCount, 0, 'nothing changed, so nothing is sent again')
  await reg.discardBatch(w.admin, { batchId: same.id })
  const [one] = (await ac.listCompletions(asAc(w.admin), { studentId: w.students[1]!.id })).filter((c) => c.courseId === w.courseA && c.termId === w.t1.id)
  await ac.correctCompletion(asAc(w.admin), { completionId: one!.id, gradePoints: '9.00', gradeLabel: 'A+', reason: 'a re-evaluated paper' })
  const second = await build(w)
  const { rows } = await fileOf(w, second.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.RROLL, w.students[1]!.roll)
  assert.equal(rows[0]!.MRKS_REC_STATUS, 'M')
})

test('two builds at once make one batch', async () => {
  const w = await world()
  const key = `regulator.nad:${w.id}:marksheet`
  let both: Promise<PromiseSettledResult<unknown>[]> | undefined
  await withTenant(w.id, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
    both = Promise.allSettled([build(w), build(w)])
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const r = await authDb.execute(sql`select count(*)::int n from pg_locks where locktype = 'advisory' and not granted`)
      if (Number((r.rows[0] as { n: number }).n) >= 2) break
      await new Promise((res) => setTimeout(res, 50))
    }
  })
  const results = await both!
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.equal(results.filter((x) => x.status === 'rejected' && errorCode(x.reason) === 'nad_batch_open').length, 1)
})

test('faculty cannot build a batch, and a marksheet needs a term and the NAD code', async () => {
  const w = await world()
  await assert.rejects(() => reg.buildBatch(w.faculty, { kind: 'marksheet', termId: w.t1.id, trial: false }), (e: unknown) => errorCode(e) === 'forbidden')
  await assert.rejects(() => reg.buildBatch(w.admin, { kind: 'marksheet', trial: false }), (e: unknown) => errorCode(e) === 'invalid' || (e as { name?: string }).name === 'ZodError')
  await owner.query(`update regulator_settings set nad_org_code = null where institution_id = $1`, [w.id])
  await assert.rejects(() => build(w), (e: unknown) => errorCode(e) === 'regulator_settings_missing')
})

test('a 2,000-student batch builds in under 30 seconds', async () => {
  const w = await world({ students: 2000 })
  const started = Date.now()
  const b = await build(w)
  const took = Date.now() - started
  assert.equal(b.rowCount, 2000)
  assert.ok(took < 30_000, `took ${took} ms`)
})

// --- certificates --------------------------------------------------------------

async function certificate(w: World, student: World['students'][number], serial: string, over: { programCode?: string; level?: string } = {}) {
  const id = randomUUID()
  await owner.query('begin')
  try {
    await owner.query('set local session_replication_role = replica')
    await owner.query(
      `insert into ceremony_certificates (id, institution_id, candidate_id, ceremony_id, student_id, serial, verification_code, student_name, program_code, program_name, cgpa, credits_earned, conferred_on, audit, docstatus, submitted_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'B.Sc Computing', 8.25, 160, '2026-03-05', '{}'::jsonb, 'submitted', now())`,
      [id, w.id, randomUUID(), randomUUID(), student.id, serial, `code-${serial}-${randomUUID()}`, student.name, over.programCode ?? 'BSC'],
    )
    await owner.query('commit')
  } catch (e) {
    await owner.query('rollback')
    throw e
  }
  return id
}
const cancelCertificate = (id: string) => owner.query(`update ceremony_certificates set docstatus = 'cancelled', cancelled_at = now(), cancel_reason = 'name corrected' where id = $1`, [id])

test('a certificate file has the guideline columns, and a student without a registration number is blocked, not sent', async () => {
  const w = await world()
  await certificate(w, w.students[0]!, 'CERT-2026-0001')
  await certificate(w, w.students[1]!, 'CERT-2026-0002')
  await owner.query(`update academic_student_profiles set registration_no = null where student_id = $1`, [w.students[1]!.id])
  const b = await reg.buildBatch(w.admin, { kind: 'certificate', trial: false })
  const { head, rows } = await fileOf(w, b.id)
  assert.deepEqual(head, [...fmt.CERTIFICATE_HEADERS])
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.CERT_NO, 'CERT-2026-0001')
  assert.equal(rows[0]!.ACADEMIC_COURSE_ID, 'BSC')
  assert.equal(rows[0]!.DOI, '05/03/2026')
  assert.equal(rows[0]!.MONTH, 'March')
  assert.equal(rows[0]!.SESSION, '2025-26')
  assert.equal(rows[0]!.CGPA, '8.25')
  assert.equal(rows[0]!.GRADUATION_LEVEL, 'UG')
  assert.equal(rows[0]!.MRKS_REC_STATUS, 'O')
  assert.deepEqual((await reg.batchBlocked(w.admin, b.id)).map((x) => x.reason), ['registration_no_missing'])
})

test('a cancelled certificate is sent once as C, and one cancelled before its first upload is never sent', async () => {
  const w = await world()
  const sent = await certificate(w, w.students[0]!, 'CERT-2026-0001')
  const never = await certificate(w, w.students[1]!, 'CERT-2026-0002')
  await cancelCertificate(never)
  const first = await reg.buildBatch(w.admin, { kind: 'certificate', trial: false })
  assert.deepEqual((await fileOf(w, first.id)).rows.map((r) => r.CERT_NO), ['CERT-2026-0001'])
  await reg.markUploaded(w.admin, { batchId: first.id })
  await closeRaw(w, first.id)
  await cancelCertificate(sent)
  const second = await reg.buildBatch(w.admin, { kind: 'certificate', trial: false })
  const rows = (await fileOf(w, second.id)).rows
  assert.deepEqual(rows.map((r) => [r.CERT_NO, r.MRKS_REC_STATUS]), [['CERT-2026-0001', 'C']])
  await reg.markUploaded(w.admin, { batchId: second.id })
  await closeRaw(w, second.id)
  const third = await reg.buildBatch(w.admin, { kind: 'certificate', trial: false })
  assert.equal(third.rowCount, 0, 'a cancellation is sent once')
})

test('the ABC ID is read only through the consent-checked accessor', () => {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f)
      if (f === 'node_modules') return []
      return statSync(p).isDirectory() ? walk(p) : [p]
    })
  const hits = walk(root)
    .filter((f) => /\.(ts|sql)$/.test(f) && !/\.test\.ts$/.test(f) && !f.includes(`${join('migrations')}`))
    // The column, its field on `studentProfiles`, and a whole-row read, of the profile or of anything (V-12, V-16).
    .filter((f) => /apaar_id|apaarId\b|\b\w+\.\*|\b[Ss][Ee][Ll][Ee][Cc][Tt]\s+\*|to_jsonb\(\s*\w+\s*\)|select\(\)\s*\.from\(\s*(\w+\.)?studentProfiles\b/.test(readFileSync(f, 'utf8')))
  assert.deepEqual(hits, [])
})

// --- results, closing, audit ---------------------------------------------------------

const resultsSpec = () => imp.imports.find((s) => s.id === 'nad-results')!
const asPlugin = (a: reg.Actor) => a as never
const records = (w: World) => withTenant(w.id, async (tx) => (await tx.execute(sql`select subject_key, status, remarks, last_op from regulator_nad_records order by subject_key`)).rows as { subject_key: string; status: string; remarks: string | null; last_op: string }[])

test('a results file marks records accepted and rejected and closes the batch', async () => {
  const w = await world()
  const b = await build(w)
  await reg.markUploaded(w.admin, { batchId: b.id })
  const [s1, s2, s3] = w.students as [World['students'][number], World['students'][number], World['students'][number]]
  const memo = new Map<string, unknown>()
  const row = (rroll: string, status: string, remarks = '') =>
    resultsSpec().row(asPlugin(w.admin), { line: 2, values: { kind: 'marksheet', rroll, sem: 'I', cert_no: '', status, remarks } }, memo)
  assert.equal(await row(s1.roll, 'ACCEPTED'), 'updated')
  assert.equal(await row(s2.roll.toLowerCase(), 'rejected', 'name does not match'), 'updated')
  await resultsSpec().finish?.(asPlugin(w.admin), memo)
  assert.equal((await reg.listBatches(w.admin))[0]!.status, 'uploaded', 'one row has no answer yet')
  assert.equal(await row(s3.roll, 'accepted'), 'updated')
  await resultsSpec().finish?.(asPlugin(w.admin), memo)
  assert.equal((await reg.listBatches(w.admin))[0]!.status, 'closed')
  const by = Object.fromEntries((await records(w)).map((r) => [r.subject_key.split(':')[0], r]))
  assert.equal(by[s1.id]!.status, 'accepted')
  assert.equal(by[s2.id]!.status, 'rejected')
  assert.equal(by[s2.id]!.remarks, 'name does not match')
  // A rejected record is sent again, with its last op.
  const again = await build(w)
  const rows = (await fileOf(w, again.id)).rows
  assert.deepEqual(rows.map((r) => [r.RROLL, r.MRKS_REC_STATUS]), [[s2.roll, 'O']])
})

test('a results row for another batch is refused by line', async () => {
  const w = await world()
  const memo = new Map<string, unknown>()
  const spec = resultsSpec()
  // Nothing is uploaded yet.
  await assert.rejects(() => spec.row(asPlugin(w.admin), { line: 2, values: { kind: 'marksheet', rroll: w.students[0]!.roll, sem: 'I', cert_no: '', status: 'accepted', remarks: '' } }, memo), /not in the uploaded batch/)
  const b = await build(w)
  await reg.markUploaded(w.admin, { batchId: b.id })
  await assert.rejects(() => spec.row(asPlugin(w.admin), { line: 3, values: { kind: 'marksheet', rroll: 'NOBODY', sem: 'I', cert_no: '', status: 'accepted', remarks: '' } }, memo), /not in the uploaded batch/)
  await assert.rejects(() => spec.row(asPlugin(w.admin), { line: 4, values: { kind: 'marksheet', rroll: w.students[0]!.roll, sem: 'I', cert_no: '', status: 'maybe', remarks: '' } }, memo), /accepted or rejected/)
  await assert.rejects(() => spec.row(asPlugin(w.admin), { line: 5, values: { kind: 'certificate', rroll: '', sem: '', cert_no: 'X-1', status: 'accepted', remarks: '' } }, memo), /not in the uploaded batch/)
})

test('closing an uploaded batch without a status file frees the next build', async () => {
  const w = await world()
  const b = await build(w)
  await assert.rejects(() => reg.closeBatch(w.admin, { batchId: b.id, reason: 'twelve chars' }), (e: unknown) => errorCode(e) === 'nad_batch_state', 'a built batch is not closed, it is uploaded or discarded')
  await reg.markUploaded(w.admin, { batchId: b.id })
  await assert.rejects(() => reg.closeBatch(w.admin, { batchId: b.id, reason: 'too short' }), (e: unknown) => (e as { name?: string }).name === 'ZodError' || errorCode(e) === 'invalid')
  await assert.rejects(() => reg.closeBatch(w.faculty, { batchId: b.id, reason: 'twelve chars' }), (e: unknown) => errorCode(e) === 'forbidden')
  await reg.closeBatch(w.admin, { batchId: b.id, reason: 'NAD sent no report' })
  assert.deepEqual([...new Set((await records(w)).map((r) => r.status))], ['sent'])
  const next = await build(w)
  assert.equal(next.rowCount, 0, 'nothing changed since the upload')
  const trail = await withTenant(w.id, async (tx) => (await tx.execute(sql`select action, reason from audit_log where action = 'nad.batch_closed'`)).rows as { reason: string }[])
  assert.equal(trail.length, 1)
  assert.match(trail[0]!.reason, /NAD sent no report/)
})

test('downloading a NAD file is audited', async () => {
  const w = await world()
  const b = await build(w)
  const file = await reg.batchFile(w.admin, b.id)
  assert.equal(file.fileName, b.fileName)
  assert.equal(createHash('sha256').update(file.bytes).digest('hex'), b.fileSha256)
  const n = await withTenant(w.id, async (tx) => Number(((await tx.execute(sql`select count(*)::int as n from audit_log where action = 'nad.batch_downloaded'`)).rows[0] as { n: number }).n))
  assert.equal(n, 1)
  await assert.rejects(() => reg.batchFile(w.faculty, b.id), (e: unknown) => errorCode(e) === 'forbidden')
})

test('a discard and an upload of the same batch at once: one wins, the other answers 409 nad_batch_state', async () => {
  const w = await world()
  const b = await build(w)
  const key = `regulator.nad:${w.id}:marksheet`
  let both: Promise<PromiseSettledResult<unknown>[]> | undefined
  await withTenant(w.id, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
    both = Promise.allSettled([reg.discardBatch(w.admin, { batchId: b.id }), reg.markUploaded(w.admin, { batchId: b.id })])
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const r = await authDb.execute(sql`select count(*)::int n from pg_locks where locktype = 'advisory' and not granted`)
      if (Number((r.rows[0] as { n: number }).n) >= 2) break
      await new Promise((res) => setTimeout(res, 50))
    }
  })
  const results = await both!
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.equal(results.filter((x) => x.status === 'rejected' && errorCode(x.reason) === 'nad_batch_state').length, 1)
})

// --- review of cuts a to d (NEW-1240 to 1246, 1252, 1255) ----------------------------

test('set-based reads take more ids than a statement has parameters (NEW-1240)', async () => {
  const w = await world()
  const ids = Array.from({ length: 70_000 }, () => randomUUID())
  ids.push(w.students[0]!.id as (typeof ids)[number])
  await withTenant(w.id, async (tx) => {
    assert.equal((await ac.apaarIdsWithin(tx, ids)).size, 0)
    assert.equal((await reg.cohortYearsOf(tx, ids)).size, 1)
  })
  const root = fileURLToPath(new URL('.', import.meta.url))
  for (const f of readdirSync(join(root, 'api'))) assert.doesNotMatch(readFileSync(join(root, 'api', f), 'utf8'), /sql\.join\(\w*[iI]ds|in \(\$\{list\(/, f)
})

test('the facts list carries no sensitive field, and the hub counts past 200 (NEW-1241, 1252)', async () => {
  const w = await world({ students: 205 })
  await reg.saveStudentFacts(w.admin, { studentId: w.students[0]!.id, gender: 'F', religion: 'sikh' })
  const list = await reg.listStudentFacts(w.admin)
  for (const k of ['gender', 'religion', 'pwbd', 'nationality']) assert.ok(!(k in list[0]!), k)
  assert.deepEqual(await reg.countStudentFacts(w.admin), { students: 205, recorded: 1 })
})

test('a rejected cancellation is sent again as C, backed off, and the administrators are told after the third (NEW-1242)', async () => {
  const w = await world()
  const cert = await certificate(w, w.students[0]!, 'CERT-2026-0009')
  const send = async () => {
    const b = await reg.buildBatch(w.admin, { kind: 'certificate', trial: false })
    const ops = (await fileOf(w, b.id)).rows.map((r) => r.MRKS_REC_STATUS)
    if (ops.length) await reg.markUploaded(w.admin, { batchId: b.id })
    else await reg.discardBatch(w.admin, { batchId: b.id })
    return { ...b, ops }
  }
  const answer = async (status: string) => {
    const memo = new Map<string, unknown>()
    await resultsSpec().row(asPlugin(w.admin), { line: 2, values: { kind: 'certificate', rroll: '', sem: '', cert_no: 'CERT-2026-0009', status, remarks: '' } }, memo)
    await resultsSpec().finish?.(asPlugin(w.admin), memo)
  }
  const age = (days: number) => owner.query(`update regulator_nad_records set updated_at = now() - make_interval(days => $2) where institution_id = $1`, [w.id, days])
  const alerts = async () => (await owner.query(`select 1 from notifications where institution_id = $1 and module_id = 'regulator'`, [w.id])).rows.length

  assert.deepEqual((await send()).ops, ['O'])
  await answer('accepted')
  await cancelCertificate(cert)
  assert.deepEqual((await send()).ops, ['C'])
  await answer('rejected')
  const early = await send()
  assert.deepEqual(early.ops, [])
  assert.deepEqual(early.blocked.map((b) => b.reason), ['cancellation_retry_later'])
  await age(2)
  assert.deepEqual((await send()).ops, ['C'])
  await answer('rejected')
  assert.equal(await alerts(), 0)
  await age(3)
  assert.deepEqual((await send()).ops, ['C'])
  await answer('rejected')
  assert.equal(await alerts(), 1)
  await age(5)
  assert.deepEqual((await send()).ops, ['C'], 'it stays queued')
})

test('a certificate batch takes no term, and a certificate whose programme code is gone is blocked (NEW-1245, 1246)', async () => {
  const w = await world()
  await certificate(w, w.students[0]!, 'CERT-2026-0001', { programCode: 'OLDCODE' })
  await assert.rejects(reg.buildBatch(w.admin, { kind: 'certificate', termId: w.t1.id, trial: false }), (e) => errorCode(e) === 'invalid')
  const b = await reg.buildBatch(w.admin, { kind: 'certificate', trial: false })
  assert.equal(b.rowCount, 0)
  assert.deepEqual(b.blocked.map((x) => x.reason), ['programme_missing'])
})

test('roll numbers that differ only by case are blocked, not a server error (NEW-1244)', async () => {
  const w = await world()
  await owner.query(`update academic_student_profiles set roll_no = case student_id when $1 then 'ab1' else 'AB1' end where student_id in ($1, $2)`, [w.students[0]!.id, w.students[1]!.id])
  const b = await build(w)
  assert.equal(b.rowCount, 1)
  assert.deepEqual(b.blocked.map((x) => x.reason), ['duplicate_roll_no', 'duplicate_roll_no'])
})

test('a results file is audited with its counts (NEW-1255)', async () => {
  const w = await world()
  const b = await build(w)
  await reg.markUploaded(w.admin, { batchId: b.id })
  const memo = new Map<string, unknown>()
  await resultsSpec().row(asPlugin(w.admin), { line: 2, values: { kind: 'marksheet', rroll: w.students[0]!.roll, sem: 'I', cert_no: '', status: 'accepted', remarks: '' } }, memo)
  await resultsSpec().finish?.(asPlugin(w.admin), memo)
  const r = await owner.query(`select detail from audit_log where institution_id = $1 and action = 'nad.result_imported'`, [w.id])
  assert.deepEqual(r.rows.map((x) => x.detail), [{ accepted: 1, rejected: 0 }])
})

// NEW-2071: the queries of one transaction are sent one after the other on its connection.
type PgClient = { _activeQuery?: unknown; _queryQueue: unknown[]; query: (...args: unknown[]) => unknown }
async function sentWhileBusy(work: () => Promise<unknown>): Promise<number> {
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Client: { prototype: PgClient } }
  const real = Client.prototype.query
  let count = 0
  Client.prototype.query = function (this: PgClient, ...args: unknown[]) {
    if (this._activeQuery || this._queryQueue.length) count++
    return real.apply(this, args)
  }
  try {
    await work()
  } finally {
    Client.prototype.query = real
  }
  return count
}

test('a batch is built one query after the other', async () => {
  const w = await world()
  await certificate(w, w.students[0]!, 'CERT-2026-0009')
  assert.equal(await sentWhileBusy(() => build(w)), 0)
  assert.equal(await sentWhileBusy(() => reg.buildBatch(w.admin, { kind: 'certificate', trial: false })), 0)
})
