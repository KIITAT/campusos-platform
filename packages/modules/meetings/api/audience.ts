/**
 * Who may be invited as a class or as parents (decision 2774). The rules are read now, in the institution's zone,
 * under row security: an id of another institution finds nothing.
 */
import { sql, type SQL } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import type { LookupResult, Role } from '@campusos/module-framework'
import { findStudentChoicesWithin, lookupQuery, lookupTimeout, sectionRosterOn } from '@campusos/module-academic/api'
import { STAFF, currentRole, findZone, guardiansInstalled, isAdmin, isUuid, refusal, tenant, todayIn, zoneOf, type Actor, type Tx } from './core'

/** A class teacher, or the faculty of an offering in a term that contains today. */
const teaches = (me: string, section: SQL, today: SQL) => sql`(
  exists (select 1 from academic_sections s where s.id = ${section} and s.class_teacher_id = ${me})
  or exists (select 1 from academic_offerings o join academic_terms t on t.id = o.term_id
       where o.section_id = ${section} and o.faculty_user_id = ${me} and ${today} between t.starts_on and t.ends_on))`

const invitable = (actor: Actor, role: Role, zone: string) => {
  const today = todayIn(zone)
  return sql`${sectionRosterOn(sql`sec.id`, today)} and (${isAdmin(role)}::boolean or ${teaches(actor.id, sql`sec.id`, today)})`
}

export async function mayInviteSection(tx: Tx, actor: Actor, role: Role, sectionId: string, zone: string): Promise<void> {
  if (!isUuid(sectionId)) throw refusal('not_your_section')
  const found = (await tx.execute(sql`select 1 from academic_sections sec where sec.id = ${sectionId} and ${invitable(actor, role, zone)}`)).rows.length
  if (!found) throw refusal('not_your_section')
}

/** The students of this member of staff today: chat's `teachesStudent`, with the institution's zone. */
const myStudents = (me: string, zone: string) => {
  const today = todayIn(zone)
  return sql`select m.user_id from academic_section_members m join academic_sections s on s.id = m.section_id
      where s.class_teacher_id = ${me} and ${sectionRosterOn(sql`m.section_id`, today)}
    union
    select m.user_id from academic_section_members m join academic_offerings o on o.section_id = m.section_id join academic_terms t on t.id = o.term_id
      where o.faculty_user_id = ${me} and ${sectionRosterOn(sql`m.section_id`, today)} and ${today} between t.starts_on and t.ends_on`
}

export async function mayInviteParentsOf(tx: Tx, actor: Actor, role: Role, studentId: string, zone: string): Promise<void> {
  const found = (await tx.execute(sql`select 1 from users u
     where u.id = ${studentId} and u.institution_id = ${actor.institutionId} and u.role = 'student' and u.erased_at is null
       and (${isAdmin(role)}::boolean or u.id in (${myStudents(actor.id, zone)}))`)).rows.length
  if (!found) throw refusal('not_your_student')
}

/** The classes this person may invite, for the select. */
export async function sectionChoices(actor: Actor): Promise<{ value: string; label: string }[]> {
  const inst = tenant(actor, STAFF)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const zone = await findZone(tx, inst)
    if (!zone || !STAFF.includes(role)) return []
    return (await tx.execute(sql`select sec.id as value, p.code || ' ' || sec.label || ' (' || sec.admission_year || ')' as label
        from academic_sections sec join academic_programs p on p.id = sec.program_id
       where ${invitable(actor, role, zone)} order by label, sec.id limit 300`)).rows as { value: string; label: string }[]
  })
}

/** The picker for one student's parents: the same rule, inside the query, so no list of all pupils is loaded. */
export async function studentChoices(actor: Actor, request: Request): Promise<LookupResult> {
  const inst = tenant(actor, STAFF)
  const query = lookupQuery(request)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    if (!STAFF.includes(role)) throw refusal('forbidden')
    if (!(await guardiansInstalled(tx))) return { hits: [] }
    const zone = await zoneOf(tx, inst)
    await lookupTimeout(tx)
    if (isAdmin(role)) return { hits: (await findStudentChoicesWithin(tx, inst, query, false)).map((h) => ({ ...h, href: null })) }
    const key = sql`lower(${query.q})`
    const rows = (await tx.execute(sql`
      with mine as (${myStudents(actor.id, zone)})
      select u.id, u.name, p.roll_no, p.registration_no
        from mine join users u on u.id = mine.user_id and u.institution_id = ${inst} and u.role = 'student' and u.erased_at is null
        left join academic_student_profiles p on p.student_id = u.id and p.institution_id = ${inst}
       where p.roll_key = ${key} or p.registration_key = ${key} or u.name_key = ${key}${query.like ? sql` or u.name_key like lower(${query.like}) escape '!'` : sql``}
       order by (p.roll_key = ${key} or p.registration_key = ${key}) desc, u.name_key, u.id limit 12`)).rows as { id: string; name: string | null; roll_no: string | null; registration_no: string | null }[]
    return { hits: rows.map((r) => ({ id: r.id, title: r.name?.trim() || 'Student', detail: r.roll_no ? `Roll ${r.roll_no}` : r.registration_no ? `Registration ${r.registration_no}` : null, href: null })) }
  })
}
