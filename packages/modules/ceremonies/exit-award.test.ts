import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users, withTenant } from '@campusos/db'
import * as ac from '@campusos/module-academic/api'
import * as lib from '../library/api'
import { createCeremony, issueCertificates, runEligibility, setCeremonyStatus, type Actor } from './api'
import { plugin } from './plugin'
import { certificates } from './schema'

/**
 * An exit award is issued through a ceremony exactly as a degree is, behind the same clearance (P3-01b, decision 2156).
 * No ceremonies source changes for it.
 */

const SLUG = 'cer-exit-'
let n = 0
before(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const DUES = 'Outstanding dues must be cleared before issuing this certificate.'

async function exited() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Exit Convocation', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Registrar' },
      { email: `desk@${tag}.test`, institutionId: id, role: 'library_staff', name: 'Desk' },
      { email: `s@${tag}.test`, institutionId: id, role: 'student', name: 'Esha Leaver' },
    ])
    .returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  const desk = { id: people[1]!.id, email: `desk@${tag}.test`, role: 'library_staff', institutionId: id } as lib.Actor
  const studentId = people[2]!.id
  const a = admin as ac.Actor
  await authDb.insert(institutionModules).values({ institutionId: id, moduleId: 'library', enabled: true }).onConflictDoUpdate({ target: [institutionModules.institutionId, institutionModules.moduleId], set: { enabled: true } })
  const dept = await ac.createDepartment(a, { code: 'CSE', name: 'Computing' })
  const parent = await ac.createProgram(a, { departmentId: dept.id, code: 'BSC', name: 'B.Sc (Honours)', level: 'undergraduate', durationTerms: 8 })
  const diploma = await ac.createProgram(a, { departmentId: dept.id, code: 'DIP', name: 'Diploma in Computing', level: 'diploma', durationTerms: 4 })
  await ac.setProgramExit(a, { programId: diploma.id, exitOfProgramId: parent.id, exitAfterTerms: 4 })
  const parentCur = await ac.createCurriculum(a, { programId: parent.id, catalogYear: 2025, totalCredits: 160 })
  const exitCur = await ac.createCurriculum(a, { programId: diploma.id, catalogYear: 2025, totalCredits: 4 })
  const course = await ac.createCourse(a, { departmentId: dept.id, code: `X${n}`, title: 'Algorithms', credits: 4 })
  await ac.createRequirement(a, { curriculumId: exitCur.id, code: 'CORE', title: 'Core', kind: 'core', minCredits: 4, courseIds: [course.id] })
  const decl = await ac.declareProgram(a, { studentId, programId: parent.id, curriculumId: parentCur.id, declaredOn: '2025-07-01' })
  await ac.recordCompletion(a, { studentId, courseId: course.id, gradePoints: '8.00', gradeLabel: 'A', passed: true })
  await ac.exitWithAward(a, { studentProgramId: decl.id, exitProgramId: diploma.id, reason: 'leaves with the diploma' })
  return { id, admin, desk, studentId, diplomaId: diploma.id }
}

async function openCeremony(c: Awaited<ReturnType<typeof exited>>) {
  const e = await createCeremony(c.admin, { name: 'Diploma Day', heldOn: '2026-12-10', venue: 'Main Hall', programIds: [c.diplomaId], guestLimit: 2 })
  await setCeremonyStatus(c.admin, { ceremonyId: e.id, status: 'open' })
  await runEligibility(c.admin, { ceremonyId: e.id })
  const job = plugin.jobs!.find((j) => j.kind === 'ceremonies.eligibility')!
  await withTenant(c.id, (tx) => job.run(c.admin as never, tx, { ceremonyId: e.id }))
  return e
}

test('an exit award is issued through a ceremony with clearance', async () => {
  const c = await exited()
  const e = await openCeremony(c)
  const out = await issueCertificates(c.admin, { ceremonyId: e.id })
  assert.equal(out.issued, 1)
  const [cert] = await withTenant(c.id, (tx) => tx.select().from(certificates))
  assert.equal(cert!.programCode, 'DIP')
  assert.equal(cert!.studentId, c.studentId)
})

test('an unreturned library book stops an exit award certificate as it stops a degree', async () => {
  const c = await exited()
  const e = await openCeremony(c)
  const title = await lib.createTitle(c.desk, { title: 'Clearance book', author: 'Author' })
  const [copy] = await lib.addCopies(c.desk, { titleId: title.id, accessionNos: ['EXIT-1'], replacement: '10.00' })
  await lib.issue(c.desk, { copyId: copy!.id, borrowerId: c.studentId })
  const refused = await issueCertificates(c.admin, { ceremonyId: e.id })
  assert.equal(refused.issued, 0)
  assert.deepEqual(refused.skipped.map((s) => s.reason), [DUES])
  assert.equal((await withTenant(c.id, (tx) => tx.select().from(certificates))).length, 0)
  await lib.returnCopy(c.desk, { copyId: copy!.id })
  assert.equal((await issueCertificates(c.admin, { ceremonyId: e.id })).issued, 1)
})
