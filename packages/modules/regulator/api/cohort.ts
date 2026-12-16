import { sql } from 'drizzle-orm'
import { academicYearOf } from './years'
import type { Tx } from './common'

/**
 * The academic year a student started a programme in (decision 2168; NEW-1215): the latest admission year of the
 * student's sections of that programme, else the academic year of their earliest declaration of it, else null.
 * Used by the NAD files, AISHE (year of study), NIRF (cohorts) and UDISE+.
 */
export async function cohortYearOf(tx: Tx, studentId: string, programId: string): Promise<number | null> {
  const s = await tx.execute(sql`
    select max(sec.admission_year)::int as y
      from academic_section_members m
      join academic_sections sec on sec.id = m.section_id
     where m.user_id = ${studentId} and sec.program_id = ${programId}::uuid`)
  const fromSection = (s.rows[0] as { y: number | null }).y
  if (fromSection !== null) return fromSection
  const d = await tx.execute(sql`
    select min(declared_on)::text as d from academic_student_programs where student_id = ${studentId} and program_id = ${programId}::uuid`)
  const first = (d.rows[0] as { d: string | null }).d
  return first ? academicYearOf(first) : null
}

/**
 * `cohortYearOf` for many students in two statements: a map keyed `studentId:programId` (decision 2194). A student
 * with neither a section nor a declaration of the programme has no entry.
 */
export async function cohortYearsOf(tx: Tx, studentIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!studentIds.length) return out
  const list = sql.join(studentIds.map((id) => sql`${id}`), sql`, `)
  const secs = await tx.execute(sql`
    select m.user_id as s, sec.program_id as p, max(sec.admission_year)::int as y
      from academic_section_members m join academic_sections sec on sec.id = m.section_id
     where m.user_id in (${list}) group by m.user_id, sec.program_id`)
  for (const r of secs.rows as { s: string; p: string; y: number }[]) out.set(`${r.s}:${r.p}`, r.y)
  const decls = await tx.execute(sql`
    select student_id as s, program_id as p, min(declared_on)::text as d
      from academic_student_programs where student_id in (${list}) group by student_id, program_id`)
  for (const r of decls.rows as { s: string; p: string; d: string }[]) {
    const key = `${r.s}:${r.p}`
    if (!out.has(key)) out.set(key, academicYearOf(r.d))
  }
  return out
}
