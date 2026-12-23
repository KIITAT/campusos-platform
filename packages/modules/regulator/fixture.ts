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
  /** How an ended declaration ended; default `withdrawn`. */
  status?: 'completed' | 'withdrawn' | 'transferred_out'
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
  const declaration = await declare(c, id, spec.programId, spec.declaredOn)
  // Ended the way the product ends one, which also takes the primary flag away (NEW-1219).
  if (spec.endedOn) await ac.endStudentProgram(c.admin as ac.Actor, { studentProgramId: declaration, status: spec.status ?? 'withdrawn', endedOn: spec.endedOn })
  return id
}

export async function declare(c: College, studentId: string, programId: string, declaredOn: string): Promise<string> {
  return (await owner.query(`insert into academic_student_programs (institution_id, student_id, program_id, declared_on) values ($1,$2,$3,$4) returning id`, [c.id, studentId, programId, declaredOn])).rows[0]!.id as string
}

/** A term and a passed course in it, for one or more students. Answers the course, for a curriculum. */
export async function completions(c: College, studentIds: string[], startsOn: string, endsOn: string): Promise<string> {
  const k = ++s
  const term = (await owner.query(`insert into academic_terms (institution_id, code, name, starts_on, ends_on) values ($1,$2,$2,$3,$4) returning id`, [c.id, `T${k}`, startsOn, endsOn])).rows[0]!.id
  const course = (await owner.query(`insert into academic_courses (institution_id, department_id, code, title, credits) values ($1,$2,$3,$3,4) returning id`, [c.id, c.deptId, `C${k}`])).rows[0]!.id
  await owner.query(
    `insert into academic_course_completions (institution_id, student_id, course_id, term_id, credits, passed, source)
     select $1, x, $2, $3, 4, true, 'internal' from unnest($4::text[]) x`,
    [c.id, course, term, studentIds],
  )
  return course as string
}

/** A curriculum naming these courses, held by every declaration of the programme. No courses: an open requirement only. */
export async function curriculum(c: College, programId: string, courseIds: string[]): Promise<void> {
  const id = (await owner.query(`insert into academic_curricula (institution_id, program_id, catalog_year, total_credits) values ($1,$2,2022,4) returning id`, [c.id, programId])).rows[0]!.id
  const req = (await owner.query(
    `insert into academic_requirements (institution_id, curriculum_id, code, title, kind, min_credits) values ($1,$2,'R','R',$3,4) returning id`,
    [c.id, id, courseIds.length ? 'core' : 'open'],
  )).rows[0]!.id
  await owner.query(`insert into academic_requirement_courses (institution_id, requirement_id, course_id) select $1, $2, x from unnest($3::uuid[]) x`, [c.id, req, courseIds])
  await owner.query(`update academic_student_programs set curriculum_id = $2 where program_id = $1`, [programId, id])
}

/** A submitted certificate for the student's declaration of a programme, conferred at a ceremony held that day. */
export async function certificate(c: College, studentId: string, programId: string, conferredOn: string): Promise<void> {
  const k = ++s
  const d = (await owner.query(`select d.id, p.code from academic_student_programs d join academic_programs p on p.id = d.program_id where d.student_id = $1 and d.program_id = $2 order by d.declared_on desc limit 1`, [studentId, programId])).rows[0]!
  const ceremony = (await owner.query(`insert into ceremony_events (institution_id, name, held_on, status) values ($1,$2,$3,'open') returning id`, [c.id, `Convocation ${k}`, conferredOn])).rows[0]!.id
  const candidate = (await owner.query(
    `insert into ceremony_candidates (institution_id, ceremony_id, student_id, student_program_id, program_code, program_name, credits_earned, eligible, audited_at)
     values ($1,$2,$3,$4,$5,$5,4,true,now()) returning id`,
    [c.id, ceremony, studentId, d.id, d.code],
  )).rows[0]!.id
  await owner.query(
    `insert into ceremony_certificates (institution_id, candidate_id, ceremony_id, student_id, serial, verification_code, student_name, program_code, program_name, credits_earned, conferred_on, audit, docstatus)
     values ($1,$2,$3,$4,$5,$5,'Name',$6,$6,4,$7,'{"complete":true}','submitted')`,
    [c.id, candidate, ceremony, studentId, `${c.tag}-S${k}`, d.code, conferredOn],
  )
}
