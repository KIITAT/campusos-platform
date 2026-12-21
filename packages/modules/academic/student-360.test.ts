import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users } from '@campusos/db'
import {
  addSectionMember,
  createDepartment,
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
    ])
    .returning({ id: users.id })
  const [adm, ct, ot, st, acc] = people.map((p) => p.id) as [string, string, string, string, string]
  const admin: Actor = { id: adm, role: 'institution_admin', institutionId: id }
  const dept = await createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const program = await createProgram(admin, { departmentId: dept.id, code: 'BTCS', name: 'B.Tech Computing', level: 'undergraduate', durationTerms: 8 })
  const section = await createSection(admin, { programId: program.id, label: 'b', admissionYear: 2025 })
  await addSectionMember(admin, { sectionId: section.id, userId: st })
  await declareProgram(admin, { studentId: st, programId: program.id, isPrimary: true })
  await setStudentProfile(admin, { studentId: st, rollNo: 'CS25001', registrationNo: 'REG-9' })
  await setClassTeacher(admin, { sectionId: section.id, email: `ct@${tag}.test` })
  return {
    id,
    student: st,
    admin,
    classTeacher: { id: ct, role: 'faculty', institutionId: id } as Actor,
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
  await assert.rejects(studentOverview(c.accounts, c.student))
  const other = await campus(ALL)
  await assert.rejects(studentOverview(c.admin, other.student))
  await assert.rejects(studentOverview(other.admin, c.student))
})
