import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as ac from './api'
import type { Actor } from './api'

/** Exit awards and re-entry (P3-01b, decisions 2155 to 2158, 2165). */

let n = 0
const SLUG = 'acad-exit-'
const errorCode = (e: unknown) => (e as { code?: string }).code
const chain = (e: unknown) => {
  let t = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) t += x.message + '\n'
  return t
}

interface Campus {
  id: string
  admin: Actor
  faculty: Actor
  student: Actor
  other: Actor
  deptId: string
  programId: string
}

async function campus(): Promise<Campus> {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Exit College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Lecturer' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One Student' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Two Student' },
    ])
    .returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, role: 'institution_admin', institutionId: id }
  const dept = await ac.createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const program = await ac.createProgram(admin, {
    departmentId: dept.id,
    code: 'BSC',
    name: 'B.Sc (Honours)',
    level: 'undergraduate',
    durationTerms: 8,
  })
  return {
    id,
    admin,
    faculty: { id: people[1]!.id, role: 'faculty', institutionId: id },
    student: { id: people[2]!.id, role: 'student', institutionId: id },
    other: { id: people[3]!.id, role: 'student', institutionId: id },
    deptId: dept.id,
    programId: program.id,
  }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

// --- b.1 the columns ---------------------------------------------------------

test('an exit programme names a parent in the same institution', async () => {
  const a = await campus()
  const b = await campus()
  const exit = await ac.createProgram(a.admin, { departmentId: a.deptId, code: 'CERT', name: 'Certificate', level: 'certificate', durationTerms: 2 })
  // Same institution: fine.
  await withTenant(a.id, (tx) =>
    tx.execute(sql`update academic_programs set exit_of_program_id = ${a.programId}, exit_after_terms = 2 where id = ${exit.id}`),
  )
  // Another institution's programme as the parent: the composite foreign key refuses it.
  await assert.rejects(
    withTenant(a.id, (tx) =>
      tx.execute(sql`update academic_programs set exit_of_program_id = ${b.programId}, exit_after_terms = 2 where id = ${exit.id}`),
    ),
    (e: unknown) => /academic_programs_exit_fk/.test(chain(e)),
  )
})

test('exit columns are both set or both null', async () => {
  const a = await campus()
  const exit = await ac.createProgram(a.admin, { departmentId: a.deptId, code: 'CERT', name: 'Certificate', level: 'certificate', durationTerms: 2 })
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`update academic_programs set exit_of_program_id = ${a.programId} where id = ${exit.id}`)),
    (e: unknown) => /academic_programs_exit_shape/.test(chain(e)),
  )
  await assert.rejects(
    withTenant(a.id, (tx) => tx.execute(sql`update academic_programs set exit_after_terms = 2 where id = ${exit.id}`)),
    (e: unknown) => /academic_programs_exit_shape/.test(chain(e)),
  )
})

// --- b.2 programme writes ----------------------------------------------------

const prog = (c: Campus, code: string, level: 'certificate' | 'diploma' | 'undergraduate' | 'postgraduate' = 'certificate', terms = 2) =>
  ac.createProgram(c.admin, { departmentId: c.deptId, code, name: `Programme ${code}`, level, durationTerms: terms })

test('only an administrator sets an exit', async () => {
  const c = await campus()
  const cert = await prog(c, 'CERT')
  await assert.rejects(
    () => ac.setProgramExit(c.faculty, { programId: cert.id, exitOfProgramId: c.programId, exitAfterTerms: 2 }),
    (e: unknown) => errorCode(e) === 'forbidden',
  )
  const row = await ac.setProgramExit(c.admin, { programId: cert.id, exitOfProgramId: c.programId, exitAfterTerms: 2 })
  assert.equal(row.exitOfProgramId, c.programId)
  const cleared = await ac.setProgramExit(c.admin, { programId: cert.id, exitOfProgramId: null, exitAfterTerms: null })
  assert.equal(cleared.exitOfProgramId, null)
})

test('exactly one of the two exit values is refused', async () => {
  const c = await campus()
  const cert = await prog(c, 'CERT')
  await assert.rejects(
    () => ac.setProgramExit(c.admin, { programId: cert.id, exitOfProgramId: c.programId, exitAfterTerms: null }),
    (e: unknown) => errorCode(e) === 'invalid',
  )
})

test('a school class or a doctorate cannot be an exit award', async () => {
  const c = await campus()
  const school = await ac.createProgram(c.admin, { departmentId: c.deptId, code: 'S1', name: 'Class 1', level: 'school', durationTerms: 2 })
  await assert.rejects(
    () => ac.setProgramExit(c.admin, { programId: school.id, exitOfProgramId: c.programId, exitAfterTerms: 2 }),
    (e: unknown) => errorCode(e) === 'invalid',
  )
})

test('an exit of an exit is refused', async () => {
  const c = await campus()
  const diploma = await prog(c, 'DIP', 'diploma', 4)
  const cert = await prog(c, 'CERT')
  await ac.setProgramExit(c.admin, { programId: diploma.id, exitOfProgramId: c.programId, exitAfterTerms: 4 })
  await assert.rejects(
    () => ac.setProgramExit(c.admin, { programId: cert.id, exitOfProgramId: diploma.id, exitAfterTerms: 2 }),
    (e: unknown) => errorCode(e) === 'exit_chain' && (e as { status?: number }).status === 409,
  )
  // And a programme that already has exits of its own cannot become one.
  const cert2 = await prog(c, 'CERT2')
  await ac.setProgramExit(c.admin, { programId: cert2.id, exitOfProgramId: c.programId, exitAfterTerms: 2 })
  const other = await prog(c, 'TOP', 'undergraduate', 6)
  await assert.rejects(
    () => ac.setProgramExit(c.admin, { programId: c.programId, exitOfProgramId: other.id, exitAfterTerms: 6 }),
    (e: unknown) => errorCode(e) === 'exit_chain',
  )
})

test("another institution's programme is 404 as a parent", async () => {
  const a = await campus()
  const b = await campus()
  const cert = await prog(a, 'CERT')
  await assert.rejects(
    () => ac.setProgramExit(a.admin, { programId: cert.id, exitOfProgramId: b.programId, exitAfterTerms: 2 }),
    (e: unknown) => errorCode(e) === 'not_found',
  )
})

test('two transactions cannot build an exit chain', async () => {
  const c = await campus()
  const q = await prog(c, 'QQ', 'diploma', 4)
  const r = await prog(c, 'RR')
  let both: Promise<PromiseSettledResult<unknown>[]> | undefined
  // The test holds the middle programme's row; both writes queue behind it, then race for it in turn.
  await withTenant(c.id, async (tx) => {
    await tx.execute(sql`select id from academic_programs where id = ${q.id} for update`)
    both = Promise.allSettled([
      ac.setProgramExit(c.admin, { programId: q.id, exitOfProgramId: c.programId, exitAfterTerms: 4 }),
      ac.setProgramExit(c.admin, { programId: r.id, exitOfProgramId: q.id, exitAfterTerms: 2 }),
    ])
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const w = await authDb.execute(sql`select count(*)::int n from pg_locks where locktype in ('transactionid', 'tuple') and not granted`)
      if (Number((w.rows[0] as { n: number }).n) >= 2) break
      await new Promise((res) => setTimeout(res, 50))
    }
  })
  const results = await both!
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.equal(results.filter((x) => x.status === 'rejected' && errorCode(x.reason) === 'exit_chain').length, 1)
})

// --- b.4 exit options and exit -------------------------------------------------

const { Pool } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as {
  Pool: new (o: { connectionString?: string }) => { query(t: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
}
const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL })
after(async () => {
  await owner.end()
})


/** A student half way through a degree whose first two years are also a diploma. */
async function scenario(c: Campus, earned = true) {
  const parentCur = await ac.createCurriculum(c.admin, { programId: c.programId, catalogYear: 2025, totalCredits: 160 })
  const diploma = await ac.createProgram(c.admin, { departmentId: c.deptId, code: 'DIP', name: 'Diploma', level: 'diploma', durationTerms: 4 })
  await ac.setProgramExit(c.admin, { programId: diploma.id, exitOfProgramId: c.programId, exitAfterTerms: 4 })
  const exitCur = await ac.createCurriculum(c.admin, { programId: diploma.id, catalogYear: 2025, totalCredits: 8 })
  const x = await ac.createCourse(c.admin, { departmentId: c.deptId, code: 'X1', title: 'Course X', credits: 4 })
  const y = await ac.createCourse(c.admin, { departmentId: c.deptId, code: 'Y1', title: 'Course Y', credits: 4 })
  await ac.createRequirement(c.admin, { curriculumId: exitCur.id, code: 'CORE', title: 'Core', kind: 'core', minCredits: 8, courseIds: [x.id, y.id] })
  const decl = await ac.declareProgram(c.admin, { studentId: c.student.id, programId: c.programId, curriculumId: parentCur.id, declaredOn: '2025-07-01' })
  if (earned) {
    for (const course of [x, y]) {
      await ac.recordCompletion(c.admin, { studentId: c.student.id, courseId: course.id, gradePoints: '8.00', gradeLabel: 'A', passed: true })
    }
  }
  return { decl, diploma, exitCur, x, y, parentCur }
}

const declarations = (c: Campus) =>
  withTenant(c.id, (tx) =>
    tx.execute(sql`select id, program_id, status, is_primary, declared_on::text as declared_on, ended_on::text as ended_on, curriculum_id from academic_student_programs where student_id = ${c.student.id} order by created_at`),
  ).then((r) => r.rows as { id: string; program_id: string; status: string; is_primary: boolean; declared_on: string; ended_on: string | null; curriculum_id: string | null }[])

test('exit is refused until the exit curriculum is met', async () => {
  const c = await campus()
  const s = await scenario(c, false)
  await assert.rejects(
    () => ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' }),
    (e: unknown) => errorCode(e) === 'exit_not_earned' && (e as { status?: number }).status === 409 && JSON.stringify((e as { detail?: unknown }).detail).includes('CORE'),
  )
  assert.equal((await declarations(c)).length, 1)
})

test('exit withdraws the parent and records the exit award as completed', async () => {
  const c = await campus()
  const s = await scenario(c)
  const r = await ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' })
  assert.ok(r)
  const rows = await declarations(c)
  assert.equal(rows.length, 2)
  const parent = rows.find((x) => x.program_id === c.programId)!
  const exit = rows.find((x) => x.program_id === s.diploma.id)!
  assert.equal(parent.status, 'withdrawn')
  assert.ok(parent.ended_on)
  assert.equal(exit.status, 'completed')
  assert.equal(exit.is_primary, false)
  assert.equal(exit.declared_on, exit.ended_on)
  assert.equal(exit.curriculum_id, s.exitCur.id)
})

test('two exits of one declaration at once: one succeeds, the other is 404 not_active', async () => {
  const c = await campus()
  const s = await scenario(c)
  let both: Promise<PromiseSettledResult<unknown>[]> | undefined
  await withTenant(c.id, async (tx) => {
    await tx.execute(sql`select id from academic_student_programs where id = ${s.decl.id} for update`)
    const go = () => ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' })
    both = Promise.allSettled([go(), go()])
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const w = await authDb.execute(sql`select count(*)::int n from pg_locks where locktype in ('transactionid', 'tuple') and not granted`)
      if (Number((w.rows[0] as { n: number }).n) >= 2) break
      await new Promise((res) => setTimeout(res, 50))
    }
  })
  const results = await both!
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.equal(results.filter((x) => x.status === 'rejected' && errorCode(x.reason) === 'not_active').length, 1)
  assert.equal((await declarations(c)).filter((x) => x.program_id === s.diploma.id).length, 1)
})

test('exit refuses a programme that is not an exit of the declaration', async () => {
  const c = await campus()
  const s = await scenario(c)
  const stray = await ac.createProgram(c.admin, { departmentId: c.deptId, code: 'STRAY', name: 'Stray', level: 'certificate', durationTerms: 2 })
  await assert.rejects(
    () => ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: stray.id, reason: 'leaves after two years' }),
    (e: unknown) => errorCode(e) === 'not_an_exit_of_programme',
  )
})

test('exit waits for a revised mark', async () => {
  const c = await campus()
  const s = await scenario(c)
  await owner.query('begin')
  try {
    await owner.query(`set local session_replication_role = replica`)
    await owner.query(
      `insert into exam_marks (institution_id, exam_id, student_id, needs_recompute) values ($1, gen_random_uuid(), $2, true)`,
      [c.id, c.student.id],
    )
    await owner.query('commit')
  } catch (e) {
    await owner.query('rollback')
    throw e
  }
  await assert.rejects(
    () => ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' }),
    (e: unknown) => errorCode(e) === 'marks_recompute_required',
  )
})

test('faculty cannot exit a student', async () => {
  const c = await campus()
  const s = await scenario(c)
  await assert.rejects(
    () => ac.exitWithAward(c.faculty, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' }),
    (e: unknown) => errorCode(e) === 'forbidden',
  )
})

test('a student sees their own exit options and not another student\'s', async () => {
  const c = await campus()
  const s = await scenario(c)
  const own = await ac.exitOptions(c.student, { studentProgramId: s.decl.id })
  assert.equal(own.length, 1)
  assert.equal(own[0]!.programId, s.diploma.id)
  assert.equal(own[0]!.complete, true)
  assert.equal(own[0]!.exitAfterTerms, 4)
  await assert.rejects(() => ac.exitOptions(c.other, { studentProgramId: s.decl.id }), /may not see this student/)
  const short = await campus()
  const t = await scenario(short, false)
  const opts = await ac.exitOptions(short.admin, { studentProgramId: t.decl.id })
  assert.equal(opts[0]!.complete, false)
  assert.deepEqual(opts[0]!.shortOf, ['CORE'])
})

// --- b.5 re-entry -----------------------------------------------------------------

const backdate = (id: string, days: number) =>
  owner.query(`update academic_student_programs set declared_on = (current_date - $2::int) where id = $1`, [id, days])

test('re-entry restores the parent programme and every earned credit counts', async () => {
  const c = await campus()
  const s = await scenario(c)
  const out = await ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' })
  const back = await ac.reenterProgramme(c.admin, { exitStudentProgramId: out.exit.id, reason: 'returns to finish the degree' })
  assert.equal(back.status, 'active')
  assert.equal(back.programId, c.programId)
  assert.equal(back.isPrimary, true)
  assert.equal(back.curriculumId, s.parentCur.id)
  const audit = await ac.degreeAudit(c.admin, { studentId: c.student.id })
  assert.equal(audit.programCode, 'BSC')
  assert.equal(audit.creditsEarned, 8)
  const rows = await declarations(c)
  assert.equal(rows.filter((r) => r.status === 'active').length, 1)
  assert.equal(rows.filter((r) => r.status === 'completed').length, 1, 'the exit award stays')
})

test('re-entry refuses while the parent programme is live, and a non-exit declaration', async () => {
  const c = await campus()
  const s = await scenario(c)
  await assert.rejects(
    () => ac.reenterProgramme(c.admin, { exitStudentProgramId: s.decl.id, reason: 'returns to finish the degree' }),
    (e: unknown) => ['not_an_exit_of_programme', 'not_found'].includes(errorCode(e) ?? ''),
  )
  const out = await ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' })
  await ac.reenterProgramme(c.admin, { exitStudentProgramId: out.exit.id, reason: 'returns to finish the degree' })
  await assert.rejects(
    () => ac.reenterProgramme(c.admin, { exitStudentProgramId: out.exit.id, reason: 'returns to finish the degree' }),
    (e: unknown) => errorCode(e) === 'exists',
  )
  await assert.rejects(
    () => ac.reenterProgramme(c.faculty, { exitStudentProgramId: out.exit.id, reason: 'returns to finish the degree' }),
    (e: unknown) => errorCode(e) === 'forbidden',
  )
})

test('re-entry after seven years is refused', async () => {
  const c = await campus()
  const s = await scenario(c)
  const out = await ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' })
  await backdate(s.decl.id, 7 * 366 + 2)
  await assert.rejects(
    () => ac.reenterProgramme(c.admin, { exitStudentProgramId: out.exit.id, reason: 'returns to finish the degree' }),
    (e: unknown) => errorCode(e) === 'reentry_window_closed' && (e as { status?: number }).status === 409,
  )
})

test('a second re-entry is refused once seven years have passed since the first declaration', async () => {
  const c = await campus()
  const s = await scenario(c)
  const first = await ac.exitWithAward(c.admin, { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' })
  const back = await ac.reenterProgramme(c.admin, { exitStudentProgramId: first.exit.id, reason: 'returns to finish the degree' })
  const second = await ac.exitWithAward(c.admin, { studentProgramId: back.id, exitProgramId: s.diploma.id, reason: 'leaves again after a year' })
  // The first parent declaration is the oldest; moving it back past seven years closes the window for good.
  await backdate(s.decl.id, 7 * 366 + 2)
  await assert.rejects(
    () => ac.reenterProgramme(c.admin, { exitStudentProgramId: second.exit.id, reason: 'returns once more' }),
    (e: unknown) => errorCode(e) === 'reentry_window_closed',
  )
})

test('an exit is not dated in the future, and a used exit award is not re-pointed (NEW-1250, 1251)', async () => {
  const c = await campus()
  const s = await scenario(c)
  const args = { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' }
  await assert.rejects(ac.exitWithAward(c.admin, { ...args, endedOn: '2999-01-01' }), (e) => errorCode(e) === 'invalid')
  await ac.exitWithAward(c.admin, args)
  await assert.rejects(
    ac.setProgramExit(c.admin, { programId: s.diploma.id, exitOfProgramId: null, exitAfterTerms: null }),
    (e) => errorCode(e) === 'exit_in_use',
  )
})

test('an exit is not dated before the end of a term the student has completions in (NEW-1251)', async () => {
  const c = await campus()
  const s = await scenario(c)
  const term = await ac.createTerm(c.admin, { code: 'ODD25', name: 'Odd 2025', startsOn: '2025-07-01', endsOn: '2025-12-15' })
  const z = await ac.createCourse(c.admin, { departmentId: c.deptId, code: 'Z1', title: 'Course Z', credits: 4 })
  await owner.query(
    `insert into academic_course_completions (institution_id, student_id, course_id, term_id, credits, passed, source) values ($1,$2,$3,$4,4,true,'internal')`,
    [c.id, c.student.id, z.id, term.id],
  )
  const args = { studentProgramId: s.decl.id, exitProgramId: s.diploma.id, reason: 'leaves after two years' }
  // Within the term, and on its last day: the declaration would not contain that day, so the term would have no programme.
  for (const endedOn of ['2025-08-01', '2025-12-15']) {
    await assert.rejects(ac.exitWithAward(c.admin, { ...args, endedOn }), (e) => errorCode(e) === 'invalid', endedOn)
  }
  await ac.exitWithAward(c.admin, { ...args, endedOn: '2025-12-16' })
})
