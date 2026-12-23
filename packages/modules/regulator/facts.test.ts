import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { and, eq, like, sql } from 'drizzle-orm'
import { auditLog, authDb, institutions, users, withTenant } from '@campusos/db'
import * as ac from '@campusos/module-academic/api'
import * as reg from './api'
import * as imp from './imports'

/** Capturing statutory facts, by form and by CSV (P3-01c, decisions 2161, 2162, 2190). */

const SLUG = 'reg-facts-'
let n = 0
after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

type A = reg.Actor
async function college() {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Facts College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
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
  const as = (k: number, role: A['role']): A => ({ id: people[k]!.id, role, institutionId: id })
  const admin = as(0, 'institution_admin')
  const dept = await ac.createDepartment(admin as ac.Actor, { code: 'CSE', name: 'Computing' })
  const prog = await ac.createProgram(admin as ac.Actor, { departmentId: dept.id, code: 'BSC', name: 'BSc', level: 'undergraduate', durationTerms: 6 })
  return { id, tag, admin, faculty: as(1, 'faculty'), s1: as(2, 'student'), s2: as(3, 'student'), programId: prog.id }
}
const errorCode = (e: unknown) => (e as { code?: string }).code
const sensitive = (c: { id: string }) =>
  withTenant(c.id, async (tx) => (await tx.execute(sql`select kind, entity, entity_id, reader_id, subject_id, purpose from sensitive_reads where kind = 'regulator.facts'`)).rows as Record<string, string>[])

test('only an administrator saves facts', async () => {
  const c = await college()
  for (const who of [c.faculty, c.s1]) {
    await assert.rejects(() => reg.saveStudentFacts(who, { studentId: c.s1.id, gender: 'F' }), (e: unknown) => errorCode(e) === 'forbidden')
  }
  const row = await reg.saveStudentFacts(c.admin, { studentId: c.s1.id, gender: 'F' })
  assert.equal(row.gender, 'F')
})

test('a student reads their own facts and not another\'s', async () => {
  const c = await college()
  await reg.saveStudentFacts(c.admin, { studentId: c.s1.id, gender: 'F', religion: 'jain' })
  assert.equal((await reg.studentFacts(c.s1, c.s1.id)).religion, 'jain')
  await assert.rejects(() => reg.studentFacts(c.s2, c.s1.id), (e: unknown) => errorCode(e) === 'forbidden')
  await assert.rejects(() => reg.studentFacts(c.faculty, c.s1.id), (e: unknown) => errorCode(e) === 'forbidden')
})

test('a facts change is audited by field name without values', async () => {
  const c = await college()
  await reg.saveStudentFacts(c.admin, { studentId: c.s1.id, gender: 'F' })
  const rows = await withTenant(c.id, (tx) => tx.select().from(auditLog).where(and(eq(auditLog.action, 'facts.updated'), eq(auditLog.entityId, c.s1.id))))
  assert.equal(rows.length, 1)
  const text = JSON.stringify(rows[0])
  assert.deepEqual((rows[0]!.detail as { fields: string[] }).fields, ['gender'])
  assert.doesNotMatch(JSON.stringify(rows[0]!.detail), /"F"/)
  assert.doesNotMatch(String(rows[0]!.reason), /\bF\b/)
  void text
  // Saving the same value again changes nothing and writes no audit row.
  await reg.saveStudentFacts(c.admin, { studentId: c.s1.id, gender: 'F' })
  assert.equal((await withTenant(c.id, (tx) => tx.select().from(auditLog).where(eq(auditLog.action, 'facts.updated')))).length, 1)
})

test('an administrator\'s read of a student\'s facts is a sensitive read', async () => {
  const c = await college()
  await reg.saveStudentFacts(c.admin, { studentId: c.s1.id, religion: 'sikh' })
  await reg.studentFacts(c.s1, c.s1.id)
  assert.equal((await sensitive(c)).length, 0, 'the student reading their own record is not logged')
  await reg.studentFacts(c.admin, c.s1.id)
  const rows = await sensitive(c)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.entity, 'regulator_student_facts')
  assert.equal(rows[0]!.subject_id, c.s1.id)
  assert.equal(rows[0]!.reader_id, c.admin.id)
  assert.equal(rows[0]!.purpose, 'statutory return')
})

test('another institution\'s programme is 404 in saveIntake', async () => {
  const a = await college()
  const b = await college()
  await assert.rejects(() => reg.saveIntake(a.admin, { programId: b.programId, academicYear: 2025, sanctioned: 60 }), (e: unknown) => errorCode(e) === 'not_found')
  const row = await reg.saveIntake(a.admin, { programId: a.programId, academicYear: 2025, sanctioned: 60 })
  assert.equal(row.sanctioned, 60)
  const again = await reg.saveIntake(a.admin, { programId: a.programId, academicYear: 2025, sanctioned: 80 })
  assert.equal(again.sanctioned, 80)
})

test('cohortYearOf falls back to the academic year of the first declaration', async () => {
  const c = await college()
  await ac.declareProgram(c.admin as ac.Actor, { studentId: c.s1.id, programId: c.programId, declaredOn: '2026-02-10' })
  const year = await withTenant(c.id, (tx) => reg.cohortYearOf(tx, c.s1.id, c.programId))
  assert.equal(year, 2025)
  assert.equal(await withTenant(c.id, (tx) => reg.cohortYearOf(tx, c.s2.id, c.programId)), null)
  // A section's admission year wins when the student is in one.
  const sec = await ac.createSection(c.admin as ac.Actor, { programId: c.programId, label: 'A', admissionYear: 2024 })
  await ac.addSectionMember(c.admin as ac.Actor, { sectionId: sec.id, userId: c.s1.id })
  assert.equal(await withTenant(c.id, (tx) => reg.cohortYearOf(tx, c.s1.id, c.programId)), 2024)
})

test('settings keep the codes the portals issue, and refuse a malformed one', async () => {
  const c = await college()
  await assert.rejects(() => reg.saveSettings(c.admin, { udiseCode: '123' }), (e: unknown) => errorCode(e) === 'invalid' || (e as { name?: string }).name === 'ZodError')
  await assert.rejects(() => reg.saveSettings(c.faculty, { aisheCode: 'U-0001' }), (e: unknown) => errorCode(e) === 'forbidden')
  await reg.saveSettings(c.admin, { aisheCode: 'U-0001', udiseCode: '12345678901', stateCode: 'OD', nadOrgCode: 'ORG1' })
  const s = await reg.getSettings(c.admin)
  assert.equal(s.aisheCode, 'U-0001')
  assert.equal(s.udiseCode, '12345678901')
})

test('staff facts need HR, and a read of another person\'s staff facts is a sensitive read', async () => {
  const c = await college()
  await assert.rejects(() => reg.staffFacts(c.admin, randomUUID()), (e: unknown) => errorCode(e) === 'no_such_staff')
  const staffId = randomUUID()
  await withTenant(c.id, (tx) =>
    tx.execute(sql`insert into hr_staff (id, institution_id, user_id, employee_code, name, designation, joined_on) values (${staffId}, ${c.id}, ${c.faculty.id}, 'E1', 'Lecturer', 'Assistant Professor', '2020-07-01')`),
  )
  const saved = await reg.saveStaffFacts(c.admin, { staffId, gender: 'M', isTeaching: true, appointment: 'regular', highestQualification: 'phd', socialCategory: 'obc' })
  assert.equal(saved.userId, c.faculty.id, 'the login is copied from the HR record')
  await reg.staffFacts(c.faculty, staffId).catch(() => undefined)
  const own = await sensitive(c)
  void own
  await reg.staffFacts(c.admin, staffId)
  const rows = (await sensitive(c)).filter((r) => r.entity === 'regulator_staff_facts')
  assert.ok(rows.length >= 1)
  await assert.rejects(() => reg.saveStaffFacts(c.admin, { staffId: randomUUID(), gender: 'F' }), (e: unknown) => errorCode(e) === 'no_such_staff')
})

test('a progression is audited without its detail, and an administrator deletes it', async () => {
  const c = await college()
  const p = await reg.recordProgression(c.admin, { studentId: c.s1.id, academicYear: 2025, kind: 'higher_studies', detail: 'MSc at a central university' })
  const trail = await withTenant(c.id, (tx) => tx.select().from(auditLog).where(eq(auditLog.action, 'progression.recorded')))
  assert.equal(trail.length, 1)
  assert.doesNotMatch(JSON.stringify(trail[0]), /central university/)
  await reg.deleteProgression(c.admin, { id: p.id })
  assert.equal((await withTenant(c.id, (tx) => tx.execute(sql`select 1 from regulator_progressions`))).rows.length, 0)
})

// --- imports -------------------------------------------------------------------

const spec = (id: string) => imp.imports.find((s) => s.id === id)!
const actorOf = (c: { admin: A }) => ({ id: c.admin.id, role: c.admin.role, institutionId: c.admin.institutionId }) as never

test('the student-facts import leaves blank cells unchanged', async () => {
  const c = await college()
  await reg.saveStudentFacts(c.admin, { studentId: c.s1.id, gender: 'F', religion: 'jain' })
  const out = await spec('student-facts').row(actorOf(c), { line: 2, values: { email: `s1@${c.tag}.test`, gender: '', religion: 'sikh', pwbd: '', mother_tongue: 'Odia' } }, new Map())
  assert.equal(out, 'updated')
  const f = await reg.studentFacts(c.admin, c.s1.id)
  assert.equal(f.gender, 'F', 'a blank cell leaves the field alone')
  assert.equal(f.religion, 'sikh')
  assert.equal(f.motherTongue, 'Odia')
})

test('the student-facts import finds a pupil without e-mail by roll number', async () => {
  const c = await college()
  await ac.setStudentProfile(c.admin as ac.Actor, { studentId: c.s2.id, rollNo: 'R-77', registrationNo: 'REG/2025/9' })
  await spec('student-facts').row(actorOf(c), { line: 2, values: { roll_no: 'r-77', gender: 'M' } }, new Map())
  await spec('student-facts').row(actorOf(c), { line: 3, values: { registration_no: 'reg/2025/9', nationality: 'NP' } }, new Map())
  const f = await reg.studentFacts(c.admin, c.s2.id)
  assert.equal(f.gender, 'M')
  assert.equal(f.nationality, 'NP')
  await assert.rejects(() => spec('student-facts').row(actorOf(c), { line: 4, values: { gender: 'M' } }, new Map()), /exactly one of/i)
  await assert.rejects(() => spec('student-facts').row(actorOf(c), { line: 5, values: { roll_no: 'nobody', gender: 'M' } }, new Map()), /no student/i)
  await assert.rejects(() => spec('student-facts').row(actorOf(c), { line: 6, values: { roll_no: 'r-77', email: 'x@y.test', gender: 'M' } }, new Map()), /exactly one of/i)
})

test('the intakes and progressions imports go through the operations', async () => {
  const c = await college()
  assert.equal(await spec('intakes').row(actorOf(c), { line: 2, values: { program_code: 'bsc', academic_year: '2025', sanctioned: '60' } }, new Map()), 'created')
  assert.equal(await spec('intakes').row(actorOf(c), { line: 3, values: { program_code: 'BSC', academic_year: '2025', sanctioned: '70' } }, new Map()), 'updated')
  assert.equal(await spec('progressions').row(actorOf(c), { line: 2, values: { email: `s1@${c.tag}.test`, academic_year: '2025', kind: 'higher_studies', detail: 'MSc' } }, new Map()), 'created')
  assert.equal(await spec('staff-facts').columns.some((x) => x.name === 'employee_code' && x.required), true)
})
