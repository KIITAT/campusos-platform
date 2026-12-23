import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as ac from '@campusos/module-academic/api'
import { enrolledPrograms, termRoster } from './api/enrolment'

/** A student who exits with an award is not billed for the term after it (P3-01b, NEW-1198). */

const SLUG = 'fees-exit-'
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

test("an exited student is not in the next term's billable declarations", async () => {
  const tag = `${SLUG}${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Exit Billing', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `s@${tag}.test`, institutionId: id, role: 'student', name: 'Student' },
    ])
    .returning({ id: users.id })
  const admin: ac.Actor = { id: people[0]!.id, role: 'institution_admin', institutionId: id }
  const studentId = people[1]!.id
  const dept = await ac.createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const parent = await ac.createProgram(admin, { departmentId: dept.id, code: 'BSC', name: 'BSc', level: 'undergraduate', durationTerms: 8 })
  const diploma = await ac.createProgram(admin, { departmentId: dept.id, code: 'DIP', name: 'Diploma', level: 'diploma', durationTerms: 4 })
  await ac.setProgramExit(admin, { programId: diploma.id, exitOfProgramId: parent.id, exitAfterTerms: 4 })
  const parentCur = await ac.createCurriculum(admin, { programId: parent.id, catalogYear: 2025, totalCredits: 160 })
  const exitCur = await ac.createCurriculum(admin, { programId: diploma.id, catalogYear: 2025, totalCredits: 4 })
  const course = await ac.createCourse(admin, { departmentId: dept.id, code: 'X1', title: 'X', credits: 4 })
  await ac.createRequirement(admin, { curriculumId: exitCur.id, code: 'CORE', title: 'Core', kind: 'core', minCredits: 4, courseIds: [course.id] })
  const decl = await ac.declareProgram(admin, { studentId, programId: parent.id, curriculumId: parentCur.id, declaredOn: day(-400) })
  await ac.recordCompletion(admin, { studentId, courseId: course.id, gradePoints: '8.00', gradeLabel: 'A', passed: true })
  const current = await ac.createTerm(admin, { code: 'T1', name: 'Current', startsOn: day(-60), endsOn: day(30) })
  const next = await ac.createTerm(admin, { code: 'T2', name: 'Next', startsOn: day(40), endsOn: day(160) })

  const before = await withTenant(id, (tx) => enrolledPrograms(tx, studentId, next.id))
  assert.equal(before.length, 1)

  await ac.exitWithAward(admin, { studentProgramId: decl.id, exitProgramId: diploma.id, reason: 'leaves with the diploma' })

  const after1 = await withTenant(id, (tx) => enrolledPrograms(tx, studentId, next.id))
  assert.deepEqual(after1, [])
  const roster = await withTenant(id, (tx) => termRoster(tx, next.id, studentId))
  assert.equal(roster.length, 0)
  // The exit award itself is never billed: it spans no time.
  const now = await withTenant(id, (tx) => enrolledPrograms(tx, studentId, current.id))
  assert.ok(!now.some((p) => p.programId === diploma.id))
})
