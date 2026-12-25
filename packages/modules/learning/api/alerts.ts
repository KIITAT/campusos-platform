import { sql } from 'drizzle-orm'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { notify, notifyEach } from '@campusos/module-notices/api'
import { MODULE, type Tx } from './core'

/** At most one message a student in this many hours, however much homework is set (D2723). */
export const ALERT_HOURS = 8

/** Neither message holds homework text (D2724): both leave the system by e-mail. */
const MESSAGES = {
  new: { title: 'New homework', body: 'New homework is posted. Open your homework list to see it.' },
  moved: { title: 'Homework time changed', body: 'The due time of some homework has changed. Open your homework list to see it.' },
}

/**
 * A guardian's own words: the pupil's list is not theirs, the child's page is. The child is named in the body only,
 * because a title can become the subject of an e-mail.
 */
const GUARDIAN = {
  new: { title: 'New homework for your child', body: (child: string) => `New homework is posted for ${child}. Open the child's page to see it.` },
  moved: { title: 'Homework time changed for your child', body: (child: string) => `The due time of some of ${child}'s homework has changed. Open the child's page to see it.` },
}

/** The students of a section on a lesson day. */
export const pupils = (sectionId: string, forDate: string) => sql`
  select m.user_id from academic_section_members m
    join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
   where m.section_id = ${sectionId} and ${sectionRosterOn(sql`m.section_id`, sql`${forDate}::date`)}`

/** Is the parent portal on here? Without it a guardian has no page, is not told and reads nothing. */
export async function portalOn(tx: Tx, institutionId: string): Promise<boolean> {
  // The parents module owns the function; without its migrations nobody is a guardian.
  const [at] = (await tx.execute<{ on: boolean }>(sql`select exists(select 1 from institution_modules where institution_id = ${institutionId} and module_id = 'parents' and enabled)
    and to_regprocedure('public.campusos_guardians_of(text[])') is not null as on`)).rows
  return Boolean(at?.on)
}

/** The verified guardians of the pupils just told, each with a link that opens that child. */
async function alertGuardians(tx: Tx, institutionId: string, studentIds: string[], what: keyof typeof GUARDIAN): Promise<void> {
  if (!(await portalOn(tx, institutionId))) return
  const ids = sql.join(studentIds.map((id) => sql`${id}`), sql`, `)
  const found = await tx.execute<{ student_id: string; guardian_id: string; child: string | null }>(sql`
    select distinct g.student_id, g.guardian_id, u.name as child
      from public.campusos_guardians_of(array[${ids}]::text[]) g join users u on u.id = g.student_id`)
  await notifyEach(tx, institutionId, MODULE, found.rows.filter((r) => !studentIds.includes(r.guardian_id)).map((r) => ({
    userId: r.guardian_id,
    title: GUARDIAN[what].title,
    body: GUARDIAN[what].body(r.child ?? 'your child'),
    link: `/m/parents?studentId=${r.student_id}`,
  })))
}

async function tell(tx: Tx, institutionId: string, userIds: string[], what: keyof typeof MESSAGES): Promise<void> {
  if (userIds.length === 0) return
  await notify(tx, institutionId, { moduleId: MODULE, userIds, ...MESSAGES[what], link: '/m/learning/me' })
  await alertGuardians(tx, institutionId, userIds, what)
}

/**
 * Tell the students of a class on the lesson day, and their guardians, that there is homework. The claim is one
 * statement, in student order, so two teachers cannot lock each other out.
 */
export async function alertClass(tx: Tx, institutionId: string, sectionId: string, forDate: string): Promise<void> {
  const claimed = await tx.execute<{ student_id: string }>(sql`
    insert into learn_alerts (institution_id, student_id, alerted_at)
    select ${institutionId}, p.user_id, now() from (${pupils(sectionId, forDate)}) p
     order by p.user_id
    on conflict (student_id) do update set alerted_at = excluded.alerted_at
     where learn_alerts.alerted_at < now() - make_interval(hours => ${ALERT_HOURS})
    returning student_id`)
  await tell(tx, institutionId, claimed.rows.map((r) => r.student_id), 'new')
}

/**
 * A moved due time is told every time, and neither reads nor writes the limit of new homework: a teacher corrects a
 * post just made, and the next new homework must still be told.
 */
export async function alertMoved(tx: Tx, institutionId: string, sectionId: string, forDate: string): Promise<void> {
  const found = await tx.execute<{ user_id: string }>(pupils(sectionId, forDate))
  await tell(tx, institutionId, found.rows.map((r) => r.user_id), 'moved')
}

/** After homework is withdrawn, the next homework of that class is told, so one set again is not silent. */
export async function forgetAlerts(tx: Tx, sectionId: string, forDate: string): Promise<void> {
  // Locked in student order first, as the claim takes them.
  await tx.execute(sql`delete from learn_alerts where student_id in (
    select student_id from learn_alerts where student_id in (${pupils(sectionId, forDate)}) order by student_id for update)`)
}
