import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm'
import { users, withTenant } from '@campusos/db'
import {
  programs,
  sectionMembers,
  sections,
  studentPrograms,
  terms,
} from '@campusos/module-academic/schema'
import { studentCharges } from '../schema'

/**
 * Who is billed for a term, and for which programmes (ACC-19, decision 189).
 *
 * Fees follow the student's programme declarations, not section membership. A
 * section is a teaching cohort: nobody leaves one when they withdraw, an
 * elective puts a student in another programme's section, and an admitted
 * student may not be in one yet. A declaration is the record of what the
 * student reads, and it carries the dates they started and stopped.
 *
 * A declaration counts for a term when its dates overlap the term:
 *
 *   declared_on <= term ends  AND  (ended_on IS NULL OR ended_on > term starts)
 *   AND  (ended_on IS NULL OR ended_on > declared_on)
 *
 * The last clause drops a declaration ended the day it was made: a mistake
 * withdrawn at once, not a student who read the programme. So a student
 * withdrawn before the term is not billed for it, one who left
 * during it is (refund rules and drop credits handle the rest), and re-running
 * a past term next year gives the same roster. A school's class is a programme
 * until P1-13 decides otherwise; promotion ends one declaration and starts the
 * next, and the same rule bills the class the student is in.
 *
 * The one place the rule lives: the invoicing roster, the charges, the price
 * list in SQL, the dues report, scholarship assessment, the waiver check and the demand letter all
 * ask here, so they cannot disagree.
 */

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

/** Declarations whose dates overlap the term, which the caller joins in as `terms`. */
const overlapsTerm = and(
  lte(studentPrograms.declaredOn, terms.endsOn),
  or(isNull(studentPrograms.endedOn), gt(studentPrograms.endedOn, terms.startsOn)),
  or(isNull(studentPrograms.endedOn), gt(studentPrograms.endedOn, studentPrograms.declaredOn)),
)

/** The programmes this student is enrolled in for this term, primary first. */
export async function enrolledPrograms(
  tx: Tx,
  studentId: string,
  termId: string,
): Promise<{ programId: string; code: string }[]> {
  const rows = await tx
    .select({ programId: studentPrograms.programId, code: programs.code, isPrimary: studentPrograms.isPrimary })
    .from(studentPrograms)
    .innerJoin(terms, eq(terms.id, termId))
    .innerJoin(programs, eq(programs.id, studentPrograms.programId))
    .where(and(eq(studentPrograms.studentId, studentId), overlapsTerm))
    .orderBy(desc(studentPrograms.isPrimary), asc(programs.code))
  const seen = new Set<string>()
  return rows.filter((r) => !seen.has(r.programId) && seen.add(r.programId))
}

/**
 * Everyone billed for a term: enrolled in it, or owing a charge of their own
 * for it -- a backlog paper sat after the programme ended is still billed.
 */
export async function termRoster(tx: Tx, termId: string, studentId?: string | null) {
  const enrolled = await tx
    .selectDistinct({ studentId: studentPrograms.studentId })
    .from(studentPrograms)
    .innerJoin(terms, eq(terms.id, termId))
    .where(and(overlapsTerm, studentId ? eq(studentPrograms.studentId, studentId) : undefined))
  const owing = await tx
    .selectDistinct({ studentId: studentCharges.studentId })
    .from(studentCharges)
    .where(
      and(
        eq(studentCharges.termId, termId),
        isNull(studentCharges.cancelledAt),
        studentId ? eq(studentCharges.studentId, studentId) : undefined,
      ),
    )
  return people(tx, [...enrolled, ...owing].map((r) => r.studentId))
}

/**
 * Today's price list for a term, one row per charge line: the items of every
 * programme a student is enrolled in for it (the overlap rule above, in SQL)
 * and their own live charges. The waiver columns say how much of a line's
 * waiver the books have not yet been told about. Null `studentIds` means the
 * whole term.
 *
 * One line per programme and label: the most specific item for the student's
 * batch and category, category before batch (ACC-21, P1-03d). The batch is the
 * latest admission year among the student's sections of the programme, else the
 * year they declared it; the category is the one on their profile (P1-12a), `general` when none is set.
 * `waived` is the line's waiver amount and `due_on` its instalment date, null
 * for a student's own charges.
 */
export function priceListSql(termId: string, studentIds: string[] | null): SQL {
  const only = (col: SQL) => (studentIds ? sql` and ${col} = any(array[${sql.join(studentIds.map((i) => sql`${i}`), sql`, `)}]::text[])` : sql``)
  // `e` is each student's programme with the two things the charges are chosen by; `f` chooses them once for each
  // group that shares all three (NEW-2648). `e` and `f` are joined on the group's one number: joined on the three
  // columns, PostgreSQL expects a handful of rows instead of one per student and line, and plans for that.
  return sql`
    with e as materialized (
      select e0.*, dense_rank() over (order by program_id, batch, category) as k
        from (select distinct on (sp.student_id, sp.program_id) sp.student_id, sp.program_id,
                     coalesce(b.batch, extract(year from sp.declared_on)::int) as batch,
                     coalesce(sp2.category, 'general') as category
                from academic_student_programs sp join academic_terms t on t.id = ${termId}::uuid
                left join (select m.user_id, s.program_id, max(s.admission_year) as batch
                             from academic_section_members m join academic_sections s on s.id = m.section_id
                            where true${only(sql`m.user_id`)}
                            group by m.user_id, s.program_id) b on b.user_id = sp.student_id and b.program_id = sp.program_id
                left join academic_student_profiles sp2 on sp2.student_id = sp.student_id
               where sp.declared_on <= t.ends_on
                 and (sp.ended_on is null or sp.ended_on > t.starts_on)
                 and (sp.ended_on is null or sp.ended_on > sp.declared_on)${only(sql`sp.student_id`)}
               order by sp.student_id, sp.program_id, sp.declared_on desc) e0),
    f as materialized (
      select k.k, x.id, x.amount_paise, x.due_on
        from (select distinct program_id, batch, category, k from e) k
        join lateral (
          select distinct on (fi.label) fi.id, fi.amount_paise, fi.due_on
            from fee_items fi
           where fi.program_id = k.program_id and fi.term_id = ${termId}::uuid
             and (fi.admission_year is null or fi.admission_year = k.batch)
             and (fi.category is null or fi.category = k.category)
           order by fi.label, (fi.category is not null) desc, (fi.admission_year is not null) desc) x on true)
    select e.student_id, f.id as fee_item_id, null::uuid as student_charge_id, f.amount_paise::bigint as charged,
           w.id as waiver_id, greatest(coalesce(w.amount_paise - w.posted_paise, 0), 0)::bigint as unposted_waived,
           coalesce(w.amount_paise, 0)::bigint as waived, (f.due_on at time zone 'UTC')::date as due_on
      from e join f on f.k = e.k
      left join fee_waivers w on w.fee_item_id = f.id and w.student_id = e.student_id
    union all
    select c.student_id, null::uuid, c.id, c.amount_paise::bigint, null::uuid, 0::bigint, 0::bigint, null::date
      from fee_student_charges c
     where c.term_id = ${termId}::uuid and c.cancelled_at is null${only(sql`c.student_id`)}`
}

async function people(tx: Tx, ids: string[]) {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return []
  return tx
    .select({ studentId: users.id, studentName: users.name, studentEmail: users.email })
    .from(users)
    .where(inArray(users.id, unique))
    .orderBy(asc(users.email))
}

/**
 * Students who sit in a section of a programme with charges this term, have
 * never been declared into that programme, and are enrolled in nothing else
 * this term. They are not billed, and the person issuing the term's charges is
 * told who they are: a forgotten declaration should be fixed, not silently go
 * unbilled. A student enrolled elsewhere and sitting in the section for an
 * elective is not one of them, and neither is one whose declaration ended.
 */
export async function notEnrolled(tx: Tx, termId: string, studentId?: string | null) {
  return tx
    .selectDistinct({
      studentId: sectionMembers.userId,
      studentName: users.name,
      studentEmail: users.email,
      programCode: programs.code,
    })
    .from(sectionMembers)
    .innerJoin(sections, eq(sections.id, sectionMembers.sectionId))
    .innerJoin(programs, eq(programs.id, sections.programId))
    .innerJoin(users, eq(users.id, sectionMembers.userId))
    .where(
      and(
        eq(users.role, 'student'),
        studentId ? eq(sectionMembers.userId, studentId) : undefined,
        // Plain SQL with table names: the outer row is named by its table,
        // never by a drizzle column (api-contracts' correlated-subquery guard).
        sql`exists (select 1 from fee_items f where f.program_id = academic_sections.program_id and f.term_id = ${termId})`,
        sql`not exists (
          select 1 from academic_student_programs sp
           where sp.student_id = academic_section_members.user_id and sp.program_id = academic_sections.program_id)`,
        sql`not exists (
          select 1 from academic_student_programs sp join academic_terms t on t.id = ${termId}
           where sp.student_id = academic_section_members.user_id
             and sp.declared_on <= t.ends_on and (sp.ended_on is null or sp.ended_on > t.starts_on)
             and (sp.ended_on is null or sp.ended_on > sp.declared_on))`,
      ),
    )
    .orderBy(asc(users.email), asc(programs.code))
}
