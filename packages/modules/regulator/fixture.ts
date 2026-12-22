import { createRequire } from 'node:module'
import * as ac from '@campusos/module-academic/api'
import type { Actor } from './api'

/** Shared set-up for the return tests (AISHE, NIRF, UDISE+, NAAC): a college, programmes, and students with facts. */

const { Pool } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as {
  Pool: new (o: { connectionString?: string }) => { query(t: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
}
export const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL })
let n = 0

export const cleanup = async (slug: string) => {
  await owner.query('delete from institutions where slug like $1', [`${slug}%`])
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

// The owner pool, not the app's auth connection: module code may not name it, fixtures included.
const insertUser = async (institutionId: string, email: string, role: string, name: string): Promise<string> =>
  (await owner.query(`insert into users (id, email, institution_id, role, name) values (gen_random_uuid()::text, $1, $2, $3, $4) returning id`, [email, institutionId, role, name])).rows[0]!.id as string

export async function college(slug: string): Promise<College> {
  const tag = `${slug}${++n}-${Date.now()}`
  const id = (await owner.query(`insert into institutions (slug, name, allowed_email_domains) values ($1, 'Returns College', $2) returning id`, [tag, [`${tag}.test`]])).rows[0]!.id as string
  const person = async (mail: string, role: string, name: string) => (await insertUser(id, `${mail}@${tag}.test`, role, name))
  const people = [{ id: await person('adm', 'institution_admin', 'Registrar') }, { id: await person('fac', 'faculty', 'Lecturer') }, { id: await person('stu', 'student', 'Own Student') }]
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
  const id = await insertUser(c.id, `s${k}@${c.tag}.test`, 'student', spec.name ?? `Student ${k}`)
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
