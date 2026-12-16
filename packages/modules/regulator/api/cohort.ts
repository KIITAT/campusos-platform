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
