import { after, test } from 'node:test'
import assert from 'node:assert/strict'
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
      const w = await authDb.execute(sql`select count(*)::int n from pg_locks where locktype = 'transactionid' and not granted`)
      if (Number((w.rows[0] as { n: number }).n) >= 2) break
      await new Promise((res) => setTimeout(res, 50))
    }
  })
  const results = await both!
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.equal(results.filter((x) => x.status === 'rejected' && errorCode(x.reason) === 'exit_chain').length, 1)
})
