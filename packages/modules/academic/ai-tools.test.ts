import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { authorizeRoute } from '@campusos/module-framework'
import { registerAiTools } from '@campusos/module-framework/ai-tools'
import {
  addPrerequisite, createCourse, createCurriculum, createDepartment, createProgram, createRequirement, createTerm,
  listCurricula, listPrerequisites, listYears, setCurrentTerm, type Actor,
} from './api'
import { aiTools, projectors } from './ai-tools'
import { plugin } from './plugin'

/** The academic assistant tools (P2-25a1, pair 10): terms, curriculum and prerequisites, with no ids, titles or waivers. */

let n = 0
const SLUG = 'acad-ai-'

async function campus(total: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'AI College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Fac' },
      { email: `stu@${tag}.test`, institutionId: id, role: 'student', name: 'Stu' },
    ])
    .returning({ id: users.id })
  const a = (k: number, role: Actor['role']): Actor => ({ id: people[k]!.id, role, institutionId: id })
  const admin = a(0, 'institution_admin')
  const dept = await createDepartment(admin, { code: 'CSE', name: 'Computing' })
  const program = await createProgram(admin, { departmentId: dept.id, code: 'BTCS', name: 'B.Tech', level: 'undergraduate', durationTerms: 8 })
  const cur = await createCurriculum(admin, { programId: program.id, catalogYear: 2025, totalCredits: total })
  const mk = (code: string, title: string) => createCourse(admin, { departmentId: dept.id, code, title, credits: 4 })
  const [cs102, ds201, ma201] = [await mk('CS102', 'Secret Title One'), await mk('DS201', 'Secret Title Two'), await mk('MA201', 'Secret Title Three')]
  await createRequirement(admin, { curriculumId: cur.id, code: 'CORE', title: 'Core', kind: 'core', minCredits: 40, courseIds: [cs102.id] })
  await createRequirement(admin, { curriculumId: cur.id, code: 'ELEC', title: 'Elective pool', kind: 'elective', minCredits: 12, courseIds: [ds201.id] })
  await addPrerequisite(admin, { courseId: ds201.id, requiresCourseId: cs102.id, minGradePoints: 6 })
  await addPrerequisite(admin, { courseId: ds201.id, requiresCourseId: ma201.id, kind: 'corequisite' })
  const older = await createTerm(admin, { code: 'T2025', name: 'Year 2025-26', startsOn: '2025-07-01', endsOn: '2026-03-31' })
  const newer = await createTerm(admin, { code: 'T2026', name: 'Year 2026-27', startsOn: '2026-07-01', endsOn: '2027-03-31' })
  await setCurrentTerm(admin, { termId: newer.id })
  void older
  return { id, admin, faculty: a(1, 'faculty'), student: a(2, 'student') }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const project = (id: string, raw: unknown, args: Record<string, string | number> = {}) => projectors[id]!(raw, args)
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/

test('the descriptors validate and register from a verified manifest', () => {
  assert.deepEqual(aiTools.map((t) => t.id), ['academic_terms', 'academic_curriculum', 'academic_prerequisite'])
  assert.deepEqual(registerAiTools(plugin, structuredClone(plugin.manifest)).map((t) => t.id), aiTools.map((t) => t.id))
})

test('academic_terms gives label and current, never the term id', async () => {
  const c = await campus(160)
  const all = project('academic_terms', await listYears(c.student))
  assert.deepEqual(all.rows, [['Year 2026-27', true], ['Year 2025-26', false]])
  assert.deepEqual(project('academic_terms', await listYears(c.faculty), { current: 'true' }).rows, [['Year 2026-27', true]])
  assert.doesNotMatch(JSON.stringify(all), UUID)
})

test('academic_curriculum gives the credits and one row per requirement, per tenant', async () => {
  const [one, two] = [await campus(160), await campus(150)]
  const a = project('academic_curriculum', await listCurricula(one.admin), { programCode: 'btcs', catalogYear: 2025 })
  const b = project('academic_curriculum', await listCurricula(two.admin), { programCode: 'BTCS', catalogYear: 2025 })
  assert.deepEqual(a.rows, [['BTCS', '2025', 160, 'CORE', 'core', 40], ['BTCS', '2025', 160, 'ELEC', 'elective', 12]])
  assert.equal(b.rows[0]![2], 150)
  assert.doesNotMatch(JSON.stringify([a, b]), new RegExp(`${UUID.source}|Core computing|Elective pool|programName|minCourses`))
  assert.deepEqual(project('academic_curriculum', await listCurricula(one.admin), { programCode: 'BTCS', catalogYear: 2031 }).rows, [])
})

test('academic_prerequisite lists the edges of one course without titles or waivers', async () => {
  const c = await campus(160)
  const out = project('academic_prerequisite', await listPrerequisites(c.admin), { courseCode: 'ds201' })
  assert.deepEqual(out.rows, [['DS201', 'CS102', 'prerequisite', '6'], ['DS201', 'MA201', 'corequisite', null]])
  assert.deepEqual(project('academic_prerequisite', await listPrerequisites(c.admin), { courseCode: 'CS102' }).rows, [])
  assert.doesNotMatch(JSON.stringify(out), new RegExp(`${UUID.source}|Secret Title|waiver`, 'i'))
  assert.throws(() => project('academic_prerequisite', [{ courseCode: 1 }], { courseCode: 'X' }), /shape/)
})

test('the role sets follow the routes: students read terms only, faculty read no curriculum', async () => {
  const c = await campus(160)
  const roles = (id: string) => aiTools.find((t) => t.id === id)!.roles
  assert.ok(roles('academic_terms').includes('student'))
  assert.ok(!roles('academic_curriculum').includes('student') && !roles('academic_curriculum').includes('faculty'))
  assert.ok(roles('academic_prerequisite').includes('hod'))
  for (const t of aiTools) {
    const route = plugin.routes.find((r) => r.method === 'GET' && r.path === t.paths[0])!
    for (const r of t.roles) assert.equal(authorizeRoute(plugin.manifest, route, r), 'allow')
    if (t.id !== 'academic_terms') {
      assert.equal(authorizeRoute(plugin.manifest, route, 'student'), 'deny')
      assert.equal(authorizeRoute(plugin.manifest, route, 'faculty'), 'deny')
    }
  }
  await assert.rejects(() => listCurricula(c.student))
})
