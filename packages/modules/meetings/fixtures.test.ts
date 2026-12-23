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
/** Delete the institutions a test created (cascades to every meetings table). */
export async function cleanup() {
  if (tenants.length === 0) return
  const { authDb, institutions } = await import('@campusos/db')
  const { inArray } = await import('drizzle-orm')
  await authDb.delete(institutions).where(inArray(institutions.id, tenants))
}

/** A college with one user per role the tests need; every actor is a real `users` row. The meetings module is on. */
export async function college(roles: Role[] = ['institution_admin', 'faculty', 'faculty', 'student', 'parent', 'parent']) {
  const { authDb, institutions, users } = await import('@campusos/db')
  const slug = `meet-test-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ name: 'Test college', slug }).returning()
  const id = institution!.id
  tenants.push(id)
  const people = await authDb.insert(users).values(roles.map((role, index) => ({ institutionId: id, role, email: `${index}@${slug}.test`, name: `User ${index}` }))).returning()
  const actor = (index: number): PluginActor => ({ ...people[index]!, institutionId: id })
  const owner = await ownerClient()
  await owner.query(`insert into institution_modules (institution_id, module_id, enabled, enabled_at) values ($1, 'meetings', true, now())`, [id])
  await owner.end()
  return { id, slug, actor, people }
}

/** One current term, one section holding `student`, one offering taught by `faculty`; `parent` is verified for `student`. Written as the owner. */
export async function academy(owner: Owner, c: { id: string }, who: { faculty: string; student: string; parent?: string; classTeacher?: string }) {
  const q = async (text: string, values: unknown[]) => (await owner.query(text, values)).rows[0]!.id as string
  const dept = await q(`insert into academic_departments (institution_id, code, name) values ($1, 'D', 'Dept') returning id`, [c.id])
  const program = await q(`insert into academic_programs (institution_id, department_id, code, name, level, duration_terms) values ($1, $2, 'P', 'Program', 'undergraduate', 6) returning id`, [c.id, dept])
  const term = await q(`insert into academic_terms (institution_id, code, name, starts_on, ends_on) values ($1, 'T1', 'Term', current_date - 30, current_date + 30) returning id`, [c.id])
  const course = await q(`insert into academic_courses (institution_id, department_id, code, title, credits) values ($1, $2, 'C1', 'Course', 3) returning id`, [c.id, dept])
  const section = await q(`insert into academic_sections (institution_id, program_id, label, admission_year, class_teacher_id) values ($1, $2, 'A', 2026, $3) returning id`, [c.id, program, who.classTeacher ?? null])
  const offering = await q(`insert into academic_offerings (institution_id, term_id, course_id, section_id, faculty_user_id) values ($1, $2, $3, $4, $5) returning id`, [c.id, term, course, section, who.faculty])
  await owner.query(`insert into academic_section_members (institution_id, section_id, user_id) values ($1, $2, $3)`, [c.id, section, who.student])
  if (who.parent) await owner.query(`insert into parent_links (institution_id, parent_id, student_id, relation, verified_at) values ($1, $2, $3, 'mother', now())`, [c.id, who.parent, who.student])
  return { dept, program, term, course, section, offering }
}

/** A wall-clock time `minutes` from now in UTC, as a form sends it. */
export const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString().slice(0, 16)
/** An error's status and code, for assert.rejects. */
export const refused = (status: number, code: string) => (e: unknown) => {
  const got = e as { status?: number; code?: string }
  return got.status === status && got.code === code
}
