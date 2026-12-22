import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users } from '@campusos/db'
import {
  addSectionMember,
  createCourse,
  createDepartment,
  createOffering,
  createTerm,
  createProgram,
  createSection,
  declareProgram,
  setClassTeacher,
  setStudentProfile,
  studentOverview,
  type Actor,
} from './api'

/**
 * The header and tabs of a student's record: identity from this module, and one
 * link per other module's page for that student, offered only when the module is
 * on, the viewer's role may open the page and the student is theirs to see for
 * that page's purpose. No figures: the modules that hold them sit above this one.
 */

const SLUG = 'acad-360-'
let n = 0

async function campus(on: string[]) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Overview College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  if (on.length) await authDb.insert(institutionModules).values(on.map((moduleId) => ({ institutionId: id, moduleId, enabled: true })))
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Office' },
      { email: `ct@${tag}.test`, institutionId: id, role: 'faculty', name: 'Class Teacher' },
      { email: `ot@${tag}.test`, institutionId: id, role: 'faculty', name: 'Unrelated Teacher' },
      { email: `s@${tag}.test`, institutionId: id, role: 'student', name: 'Asha Rao' },
      { email: `acc@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Accounts' },
      { email: `lec@${tag}.test`, institutionId: id, role: 'faculty', name: 'Subject Lecturer' },
    ])
    .returning({ id: users.id })
  const [adm, ct, ot, st, acc, lec] = people.map((p) => p.id) as [string, string, string, string, string, string]
  const admin: Actor = { id: adm, role: 'institution_admin', institutionId: id }
  const dept = await createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const program = await createProgram(admin, { departmentId: dept.id, code: 'BTCS', name: 'B.Tech Computing', level: 'undergraduate', durationTerms: 8 })
  const section = await createSection(admin, { programId: program.id, label: 'b', admissionYear: 2025 })
  await addSectionMember(admin, { sectionId: section.id, userId: st })
  await declareProgram(admin, { studentId: st, programId: program.id, isPrimary: true })
  await setStudentProfile(admin, { studentId: st, rollNo: 'CS25001', registrationNo: 'REG-9' })
  const day = (d: number) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10)
  const term = await createTerm(admin, { code: 't1', name: 'Now', startsOn: day(-30), endsOn: day(90) })
  const course = await createCourse(admin, { departmentId: dept.id, code: 'cs101', title: 'Programming', credits: 4 })
  await createOffering(admin, { termId: term.id, courseId: course.id, sectionId: section.id, facultyUserId: lec })
  await setClassTeacher(admin, { sectionId: section.id, email: `ct@${tag}.test` })
  return {
    id,
    student: st,
    admin,
    classTeacher: { id: ct, role: 'faculty', institutionId: id } as Actor,
    lecturer: { id: lec, role: 'faculty', institutionId: id } as Actor,
    stranger: { id: ot, role: 'faculty', institutionId: id } as Actor,
    self: { id: st, role: 'student', institutionId: id } as Actor,
    accounts: { id: acc, role: 'accounts_staff', institutionId: id } as Actor,
  }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const ALL = ['examinations', 'fees', 'mentoring', 'skills', 'documents', 'hostel']
const labels = (o: Awaited<ReturnType<typeof studentOverview>>) => o.links.map((l) => l.label)

test('the header carries identity, programme, status and class', async () => {
  const c = await campus(ALL)
  const o = await studentOverview(c.admin, c.student)
  assert.equal(o.header.name, 'Asha Rao')
  assert.equal(o.header.rollNo, 'CS25001')
  assert.equal(o.header.registrationNo, 'REG-9')
  assert.equal(o.header.programme, 'BTCS - B.Tech Computing')
  assert.equal(o.header.status, 'active')
  assert.deepEqual(o.header.classes, ['BTCS B 2025'])
})

test('an office sees every tab of an enabled module, each pointing at that student', async () => {
  const c = await campus(ALL)
  const o = await studentOverview(c.admin, c.student)
  assert.deepEqual(labels(o), ['Marks', 'Fees', 'Mentoring', 'Skills', 'Documents', 'Hostel'])
  const fees = o.links.find((l) => l.label === 'Fees')!
  assert.equal(fees.href, `/m/fees/student?studentId=${encodeURIComponent(c.student)}`)
})

test('a module that is not enabled gives no tab', async () => {
  const c = await campus(['fees', 'examinations'])
  assert.deepEqual(labels(await studentOverview(c.admin, c.student)), ['Marks', 'Fees'])
  const none = await campus([])
  assert.deepEqual((await studentOverview(none.admin, none.student)).links, [])
})

test('a class teacher gets only the tabs their role and relation allow', async () => {
  const c = await campus(ALL)
  // Not Fees (role), not Mentoring (no such relation), not Hostel (role).
  assert.deepEqual(labels(await studentOverview(c.classTeacher, c.student)), ['Marks', 'Skills', 'Documents'])
})

test('a student sees their own header and only the tabs their role may open', async () => {
  const c = await campus(ALL)
  const o = await studentOverview(c.self, c.student)
  assert.equal(o.header.name, 'Asha Rao')
  assert.deepEqual(labels(o), ['Marks', 'Documents'])
})

test('someone with no relation to the student is refused, and so is a cross-tenant id', async () => {
  const c = await campus(ALL)
  await assert.rejects(studentOverview(c.stranger, c.student), (e: { code?: string }) => e.code === 'not_your_student')
  const other = await campus(ALL)
  await assert.rejects(studentOverview(c.admin, other.student))
  await assert.rejects(studentOverview(other.admin, c.student))
})

test('a subject lecturer gets the name and the links their own relation allows, and nothing of the profile', async () => {
  const c = await campus(ALL)
  const o = await studentOverview(c.lecturer, c.student)
  assert.equal(o.profile, false)
  assert.equal(o.header.name, 'Asha Rao')
  assert.equal(o.header.rollNo, null)
  assert.equal(o.header.registrationNo, null)
  assert.deepEqual(labels(o), ['Marks', 'Skills', 'Documents'])
})

test('the accounts office gets the name and the fee link only', async () => {
  const c = await campus(ALL)
  const o = await studentOverview(c.accounts, c.student)
  assert.equal(o.profile, false)
  assert.equal(o.record, false)
  assert.deepEqual(labels(o), ['Fees'])
})

test('without the academic record the overview says so, instead of reporting nothing declared', async () => {
  const c = await campus(ALL)
  assert.equal((await studentOverview(c.admin, c.student)).record, true)
  const o = await studentOverview(c.accounts, c.student)
  assert.equal(o.record, false)
  assert.equal(o.header.programme, null)
  assert.deepEqual(o.header.classes, [])
  // A report-only host lets the profile through but the record is still not theirs.
  const ro = await studentOverview({ ...c.stranger, authzReportOnly: true } as Actor, c.student)
  assert.equal(ro.record, false)
})

test('a student reaches their own documents without a studentId, so signer documents show', async () => {
  const c = await campus(ALL)
  assert.equal((await studentOverview(c.self, c.student)).links.find((l) => l.label === 'Documents')!.href, '/m/documents')
  assert.equal((await studentOverview(c.admin, c.student)).links.find((l) => l.label === 'Documents')!.href, `/m/documents?studentId=${encodeURIComponent(c.student)}`)
})
