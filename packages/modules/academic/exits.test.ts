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
