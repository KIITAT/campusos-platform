import { sql } from 'drizzle-orm'
import { hasTable, type Tx } from './common'

/**
 * Who was on which programme, and who finished when, read once per return. A past year is told from the dates of a
 * declaration, never from `is_primary`, which the product clears when a declaration ends (NEW-1219).
 */

export interface Person {
  studentId: string
  programId: string
  category: string | null
  gender: string | null
  religion: string | null
  pwbd: boolean
  nationality: string
}

export interface Decl extends Person {
  declaredOn: string
  endedOn: string | null
}

/**
 * Every declaration with any length, the one to prefer first (decision 2168: primary, then latest). A declaration of
 * no length is an exit award (decision 2156), not time on the programme.
 */
export async function declarations(tx: Tx): Promise<Decl[]> {
  const r = await tx.execute(sql`
    select sp.student_id as "studentId", sp.program_id as "programId", sp.declared_on::text as "declaredOn", sp.ended_on::text as "endedOn",
           p.category, f.gender, f.religion, coalesce(f.pwbd, false) as pwbd, coalesce(f.nationality, 'IN') as nationality
      from academic_student_programs sp
      left join academic_student_profiles p on p.student_id = sp.student_id
      left join regulator_student_facts f on f.student_id = sp.student_id
     where sp.ended_on is null or sp.ended_on > sp.declared_on
     order by sp.is_primary desc, sp.declared_on desc, sp.id`)
  return r.rows as unknown as Decl[]
}

const firstBy = <T>(list: T[], key: (x: T) => string): T[] => {
  const out = new Map<string, T>()
  for (const x of list) if (!out.has(key(x))) out.set(key(x), x)
  return [...out.values()]
}

/** One declaration per student on the date, among the programmes counted. */
export const onDate = (decls: Decl[], asOn: string, programIds: { has(id: string): boolean }): Decl[] =>
  firstBy(decls.filter((d) => programIds.has(d.programId) && d.declaredOn <= asOn && (d.endedOn === null || d.endedOn > asOn)), (d) => d.studentId)

/** Each student and programme once, however often they re-entered it. */
export const joined = (decls: Decl[]): Decl[] => firstBy(decls, (d) => `${d.studentId}:${d.programId}`)

export interface Certificate {
  studentId: string
  programId: string
  conferredOn: string
  /** When the student finished: the end of their last passed term (a doctorate: of the declaration), not the convocation (NEW-1601). */
  finishedOn: string
  /** The academic year they finished in (decision 2180). */
  year: number
}

/**
 * Live certificates, each tied to its programme through the declaration it was issued on, so a recoded programme
 * keeps its graduates (NEW-1605). Null without Ceremonies.
 */
export async function certificates(tx: Tx): Promise<Certificate[] | null> {
  if (!(await hasTable(tx, 'ceremony_certificates'))) return null
  const r = await tx.execute(sql`
    select c.student_id as "studentId", d.program_id as "programId", c.conferred_on::text as "conferredOn",
           coalesce(last.ends_on, d.ended_on, c.conferred_on)::text as "finishedOn",
           (extract(year from coalesce(last.starts_on, d.ended_on, c.conferred_on))::int
             - (extract(month from coalesce(last.starts_on, d.ended_on, c.conferred_on))::int < 6)::int) as year
      from ceremony_certificates c
      join ceremony_candidates k on k.id = c.candidate_id
      join academic_student_programs d on d.id = k.student_program_id
      join academic_programs pg on pg.id = d.program_id
      left join (select student_id, count(*) > 1 as many from academic_student_programs group by student_id) n on n.student_id = c.student_id
      left join lateral (
        select t.starts_on, t.ends_on from academic_course_completions x join academic_terms t on t.id = x.term_id
         where x.student_id = c.student_id and x.passed and t.starts_on <= coalesce(d.ended_on, c.conferred_on)
           -- A term still running at the convocation is a later programme's. A doctorate's coursework ends years early.
           and t.ends_on <= c.conferred_on and pg.level <> 'doctoral'
         -- With a second declaration, a term with a course of the certified curriculum comes first; else the latest term.
         -- shortcut: with a second declaration, too early when the last term holds only open electives or equivalent
         -- courses, too late when a later curriculum lists a course too. Needs completions tied to a programme.
         -- shortcut: a course passed again for improvement dates the degree by the repeat (V-14).
         -- shortcut: a backlog in a term starting after the declaration was ended is ignored (V-15).
         order by (not coalesce(n.many, false) or exists (select 1 from academic_requirements rq join academic_requirement_courses rc on rc.requirement_id = rq.id
                           where rq.curriculum_id = d.curriculum_id and rc.course_id = x.course_id)) desc, t.ends_on desc
         limit 1) last on true
     where c.docstatus = 'submitted'`)
  return r.rows as unknown as Certificate[]
}
