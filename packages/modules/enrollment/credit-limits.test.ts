import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  createCourse,
  createDepartment,
  createOffering,
  createProgram,
  createSection,
  createTerm,
  declareProgram,
  setTermCalendar,
  type Actor as Academic,
} from '@campusos/module-academic/api'
import * as enr from './api'
import type { Actor } from './api'

/** Credit limits per term (P3-01a, decisions 2153 and 2154). */

let n = 0
const SLUG = 'creditlim-'

const day = (offset: number) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

const academic = (a: Actor): Academic => ({ id: a.id, role: a.role, institutionId: a.institutionId })
const errorCode = (e: unknown) => (e as { code?: string }).code

interface Campus {
  id: string
  admin: Actor
  faculty: Actor
  a: Actor
  deptId: string
  programId: string
  sectionId: string
}

async function campus(): Promise<Campus> {
  const tag = `${SLUG}${++n}-${Date.now()}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Credit College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Lecturer' },
      { email: `a@${tag}.test`, institutionId: id, role: 'student', name: 'Aiyla Student' },
    ])
    .returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, role: 'institution_admin', institutionId: id }
  const dept = await createDepartment(academic(admin), { code: 'CSE', name: 'Computing' })
  const program = await createProgram(academic(admin), {
    departmentId: dept.id,
    code: 'BTCS',
    name: 'B.Tech Computing',
    level: 'undergraduate',
    durationTerms: 8,
  })
  const section = await createSection(academic(admin), { programId: program.id, label: 'A', admissionYear: 2025 })
  return {
    id,
    admin,
    faculty: { id: people[1]!.id, role: 'faculty', institutionId: id },
    a: { id: people[2]!.id, role: 'student', institutionId: id },
    deptId: dept.id,
    programId: program.id,
    sectionId: section.id,
  }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function term(c: Campus) {
  const t = await createTerm(academic(c.admin), { code: `T${++n}`, name: 'Autumn', startsOn: day(-30), endsOn: day(60) })
  await setTermCalendar(academic(c.admin), {
    termId: t.id,
    registrationOpensOn: day(-10),
    registrationClosesOn: day(10),
    addDropEndsOn: day(5),
    withdrawEndsOn: day(30),
  })
  return t
}

async function offering(c: Campus, termId: string, credits: number) {
  const course = await createCourse(academic(c.admin), { departmentId: c.deptId, code: `C${++n}`, title: 'Course', credits })
  return createOffering(academic(c.admin), { termId, courseId: course.id, sectionId: c.sectionId })
}

// --- a.1 the table ----------------------------------------------------------

test('a credit limit row is tenant-isolated', async () => {
  const a = await campus()
  const b = await campus()
  await withTenant(a.id, (tx) =>
    tx.execute(sql`insert into enrollment_credit_limits (institution_id, program_id, term_kind, max_credits) values (${a.id}, ${a.programId}, 'regular', 24)`),
  )
  const other = await withTenant(b.id, (tx) => tx.execute(sql`select 1 from enrollment_credit_limits`))
  assert.equal(other.rows.length, 0)
  const own = await withTenant(a.id, (tx) => tx.execute(sql`select 1 from enrollment_credit_limits`))
  assert.equal(own.rows.length, 1)
})

// --- a.2 set and read --------------------------------------------------------

test('only an administrator sets a credit limit', async () => {
  const c = await campus()
  await assert.rejects(
    () => enr.setCreditLimit(c.faculty, { programId: null, termKind: 'regular', minCredits: 0, maxCredits: 24 }),
    (e: unknown) => errorCode(e) === 'forbidden',
  )
  const row = await enr.setCreditLimit(c.admin, { programId: null, termKind: 'regular', minCredits: 0, maxCredits: 24 })
  assert.equal(row.maxCredits, 24)
})

test('the programme row overrides the institution row in the credit load', async () => {
  const c = await campus()
  const t = await term(c)
  await declareProgram(academic(c.admin), { studentId: c.a.id, programId: c.programId })
  await enr.setCreditLimit(c.admin, { programId: null, termKind: 'regular', minCredits: 12, maxCredits: 24 })
  assert.equal((await enr.creditLoad(c.a, { termId: t.id })).maxCredits, 24)
  await enr.setCreditLimit(c.admin, { programId: c.programId, termKind: 'regular', minCredits: 10, maxCredits: 20 })
  const load = await enr.creditLoad(c.a, { termId: t.id })
  assert.equal(load.maxCredits, 20)
  assert.equal(load.minCredits, 10)
})

test('a credit load with no limit row has null limits', async () => {
  const c = await campus()
  const t = await term(c)
  const load = await enr.creditLoad(c.a, { termId: t.id })
  assert.equal(load.maxCredits, null)
  assert.equal(load.minCredits, null)
})

test('a minimum above the maximum is refused', async () => {
  const c = await campus()
  await assert.rejects(
    () => enr.setCreditLimit(c.admin, { programId: null, termKind: 'regular', minCredits: 10, maxCredits: 8 }),
    (e: unknown) => errorCode(e) === 'invalid',
  )
})

test("another institution's programme is 404", async () => {
  const c = await campus()
  const other = await campus()
  await assert.rejects(
    () => enr.setCreditLimit(c.admin, { programId: other.programId, termKind: 'regular', minCredits: 0, maxCredits: 24 }),
    (e: unknown) => errorCode(e) === 'not_found',
  )
})

test('a limit can be listed and deleted by an administrator only', async () => {
  const c = await campus()
  const row = await enr.setCreditLimit(c.admin, { programId: null, termKind: 'summer', minCredits: 0, maxCredits: 8 })
  assert.equal((await enr.listCreditLimits(c.faculty)).length, 1)
  await assert.rejects(() => enr.deleteCreditLimit(c.faculty, { id: row.id }), (e: unknown) => errorCode(e) === 'forbidden')
  await enr.deleteCreditLimit(c.admin, { id: row.id })
  assert.equal((await enr.listCreditLimits(c.admin)).length, 0)
})
