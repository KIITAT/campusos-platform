import { createRequire } from 'node:module'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import * as ac from '@campusos/module-academic/api'
import type { Actor } from './api'

/** Shared set-up for the return tests (AISHE, NIRF, UDISE+, NAAC): a college, programmes, and students with facts. */

const { Pool } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as {
  Pool: new (o: { connectionString?: string }) => { query(t: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
}
export const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL })
let n = 0

export const cleanup = async (slug: string) => {
  await authDb.delete(institutions).where(like(institutions.slug, `${slug}%`))
}
export const closeOwner = () => owner.end()

export interface College {
  id: string
  tag: string
  admin: Actor
  faculty: Actor
  student: Actor
  deptId: string
}

export async function college(slug: string): Promise<College> {
  const tag = `${slug}${++n}-${Date.now()}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Returns College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Registrar' },
      { email: `fac@${tag}.test`, institutionId: id, role: 'faculty', name: 'Lecturer' },
      { email: `stu@${tag}.test`, institutionId: id, role: 'student', name: 'Own Student' },
    ])
    .returning({ id: users.id })
  const admin = { id: people[0]!.id, role: 'institution_admin', institutionId: id } as Actor
  const dept = await ac.createDepartment(admin as ac.Actor, { code: 'CSE', name: 'Computing' })
  return {
    id,
    tag,
    admin,
    faculty: { id: people[1]!.id, role: 'faculty', institutionId: id } as Actor,
    student: { id: people[2]!.id, role: 'student', institutionId: id } as Actor,
    deptId: dept.id,
  }
}

export async function programme(c: College, code: string, level: 'undergraduate' | 'postgraduate' | 'doctoral' | 'school' | 'diploma', durationTerms = 6, name = code) {
  const p = await ac.createProgram(c.admin as ac.Actor, { departmentId: c.deptId, code, name, level, durationTerms })
  return p.id
}

export interface StudentSpec {
  name?: string
  programId: string
  declaredOn: string
  endedOn?: string
  category?: string
  gender?: string
  religion?: string
  pwbd?: boolean
  nationality?: string
  roll?: string
  registration?: string
}

let s = 0
/** A student with a profile (category), facts and one primary declaration, all set as the owner. */
export async function student(c: College, spec: StudentSpec): Promise<string> {
  const k = ++s
  const [u] = await authDb
    .insert(users)
    .values({ email: `s${k}@${c.tag}.test`, institutionId: c.id, role: 'student', name: spec.name ?? `Student ${k}` })
    .returning({ id: users.id })
  const id = u!.id
  await owner.query(`insert into academic_student_profiles (student_id, institution_id, category, roll_no, registration_no) values ($1,$2,$3,$4,$5)`, [
    id, c.id, spec.category ?? null, spec.roll ?? `R${k}`, spec.registration ?? `REG${k}`,
  ])
  if (spec.gender || spec.religion || spec.pwbd || spec.nationality) {
    await owner.query(`insert into regulator_student_facts (student_id, institution_id, gender, religion, pwbd, nationality) values ($1,$2,$3,$4,$5,$6)`, [
      id, c.id, spec.gender ?? null, spec.religion ?? null, spec.pwbd ?? false, spec.nationality ?? 'IN',
    ])
  }
  await owner.query(`insert into academic_student_programs (institution_id, student_id, program_id, declared_on, ended_on, status) values ($1,$2,$3,$4,$5, $6::academic_enrolment_status)`, [
    c.id, id, spec.programId, spec.declaredOn, spec.endedOn ?? null, spec.endedOn ? 'withdrawn' : 'active',
  ])
  return id
}
