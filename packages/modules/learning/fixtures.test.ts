import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { PluginActor, Role } from '@campusos/module-framework'

type Owner = { connect(): Promise<void>; query(q: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> }
/** An owner-role connection for set-up that the app role may not do. */
export async function ownerClient(): Promise<Owner> {
  const { Client } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Client: new (o: { connectionString?: string }) => Owner }
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await c.connect()
  return c
}

const tenants: string[] = []
/** Delete the institutions a test created (cascades to every learning table). */
export async function cleanup() {
  if (tenants.length === 0) return
  const { authDb, institutions } = await import('@campusos/db')
  const { inArray } = await import('drizzle-orm')
  await authDb.delete(institutions).where(inArray(institutions.id, tenants))
}

const PEOPLE = {
  admin: 'institution_admin', teacher: 'faculty', classTeacher: 'faculty', head: 'hod', otherHead: 'hod', stranger: 'faculty',
  student: 'student', classmate: 'student', parent: 'parent', unverified: 'parent', accounts: 'accounts_staff',
} satisfies Record<string, Role>
export type Who = keyof typeof PEOPLE

/** A college with one real `users` row for each person the tests need. */
export async function college() {
  const { authDb, institutions, users } = await import('@campusos/db')
  const slug = `learn-test-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ name: 'Test college', slug }).returning()
  const id = institution!.id
  tenants.push(id)
  const names = Object.keys(PEOPLE) as Who[]
  const rows = await authDb.insert(users).values(names.map((n) => ({ institutionId: id, role: PEOPLE[n], email: `${n}@${slug}.test`, name: `Person ${n}` }))).returning()
  const people = Object.fromEntries(names.map((n, i) => [n, rows[i]!])) as Record<Who, (typeof rows)[number]>
  const actor = (who: Who): PluginActor => ({ ...people[who], institutionId: id })
  return { id, slug, actor, people }
}

/** Switches the parent portal on, without which a guardian is nobody here. */
export async function portalOn(institutionId: string) {
  const { authDb, institutionModules } = await import('@campusos/db')
  await authDb.insert(institutionModules).values({ institutionId, moduleId: 'parents', enabled: true }).onConflictDoNothing()
}

/**
 * One department with a head, a programme, a section with a class teacher, a current term, a course, an offering
 * with a teacher and two students in the section; a second department with its own head; `parent` is a verified
 * guardian of `student`, `unverified` is not. Written as the owner.
 */
export async function classroom() {
  const c = await college()
  const owner = await ownerClient()
  try {
    const q = async (text: string, values: unknown[]) => (await owner.query(text, values)).rows[0]!.id as string
    const p = c.people
    const dept = await q(`insert into academic_departments (institution_id, code, name, hod_user_id) values ($1, 'D', 'Dept', $2) returning id`, [c.id, p.head.id])
    const otherDept = await q(`insert into academic_departments (institution_id, code, name, hod_user_id) values ($1, 'E', 'Other', $2) returning id`, [c.id, p.otherHead.id])
    const program = await q(`insert into academic_programs (institution_id, department_id, code, name, level, duration_terms) values ($1, $2, 'P', 'Program', 'undergraduate', 6) returning id`, [c.id, dept])
    const term = await q(`insert into academic_terms (institution_id, code, name, starts_on, ends_on) values ($1, 'T1', 'Term', current_date - 30, current_date + 30) returning id`, [c.id])
    const course = await q(`insert into academic_courses (institution_id, department_id, code, title, credits) values ($1, $2, 'C1', 'Course', 3) returning id`, [c.id, dept])
    const section = await q(`insert into academic_sections (institution_id, program_id, label, admission_year, class_teacher_id) values ($1, $2, 'A', 2026, $3) returning id`, [c.id, program, p.classTeacher.id])
    const offering = await q(`insert into academic_offerings (institution_id, term_id, course_id, section_id, faculty_user_id) values ($1, $2, $3, $4, $5) returning id`, [c.id, term, course, section, p.teacher.id])
    for (const who of [p.student.id, p.classmate.id]) await owner.query('insert into academic_section_members (institution_id, section_id, user_id) values ($1, $2, $3)', [c.id, section, who])
    await owner.query(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'mother', now())`, [c.id, p.parent.id, p.student.id])
    await owner.query(`insert into parent_links (institution_id, parent_id, student_id, relation) values ($1, $2, $3, 'father')`, [c.id, p.unverified.id, p.student.id])
    return { ...c, dept, otherDept, program, term, course, section, offering }
  } finally {
    await owner.end()
  }
}

/**
 * A company: no class, `hr` on. Seven people work in the kitchen (its name typed three ways), three of them with a
 * login, one has left and one begins tomorrow; two drive, without a login. `teacher`, `head` and `accounts` are
 * staff logins with no staff record.
 */
export async function company() {
  const { authDb, institutions, institutionModules, users } = await import('@campusos/db')
  const slug = `learn-co-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ name: 'Test company', slug }).returning()
  const id = institution!.id
  tenants.push(id)
  const login: Record<string, Role> = {
    admin: 'institution_admin', chef: 'faculty', porter: 'hostel_staff', packer: 'library_staff',
    teacher: 'faculty', head: 'hod', accounts: 'accounts_staff', student: 'student', parent: 'parent',
  }
  const names = Object.keys(login)
  const rows = await authDb.insert(users).values(names.map((n) => ({ institutionId: id, role: login[n]!, email: `${n}@${slug}.test`, name: `Person ${n}` }))).returning()
  const people = Object.fromEntries(names.map((n, i) => [n, rows[i]!])) as Record<string, (typeof rows)[number]>
  await authDb.insert(institutionModules).values({ institutionId: id, moduleId: 'hr', enabled: true })
  const actor = (who: string): PluginActor => ({ ...people[who]!, institutionId: id })
  const owner = await ownerClient()
  const staff: Record<string, string> = {}
  try {
    const add = async (name: string, department: string, designation: string, user: string | null = null, joined = -400, left: number | null = null) => {
      const found = await owner.query(`insert into hr_staff (institution_id, user_id, employee_code, name, designation, department, joined_on, left_on)
        values ($1, $2, $3, $4, $5, $6, public.campusos_today() + $7::int, public.campusos_today() + $8::int) returning id`,
        [id, user, `E${Object.keys(staff).length}`, name, designation, department, joined, left])
      staff[name] = found.rows[0]!.id as string
    }
    await add('Chef', 'Kitchen', 'Cook', people.chef!.id)
    await add('Porter', 'kitchen', 'Helper', people.porter!.id)
    await add('Packer', ' KITCHEN ', 'Helper', people.packer!.id)
    for (const n of ['Cleaner', 'Washer', 'Baker', 'Server']) await add(n, 'Kitchen', 'Helper')
    await add('Gone', 'Kitchen', 'Cook', null, -400, -1)
    await add('Coming', 'Kitchen', 'Cook', null, 1)
    await add('Driver one', 'Transport', 'Driver')
    await add('Driver two', 'Transport', 'Driver')
  } finally {
    await owner.end()
  }
  return { id, slug, actor, people, staff }
}
