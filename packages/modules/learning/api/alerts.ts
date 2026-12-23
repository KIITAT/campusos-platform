import { sql } from 'drizzle-orm'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { notify } from '@campusos/module-notices/api'
import { MODULE, type Tx } from './core'

/** At most one message a student in this many hours, however much homework is set (D2723). */
export const ALERT_HOURS = 8

/** Neither message holds homework text (D2724): both leave the system by e-mail. */
const MESSAGES = {
  new: { title: 'New homework', body: 'New homework is posted. Open your homework list to see it.' },
  moved: { title: 'Homework time changed', body: 'The due time of some homework has changed. Open your homework list to see it.' },
}

/** The students of a section on a lesson day. */
export const pupils = (sectionId: string, forDate: string) => sql`
  select m.user_id from academic_section_members m
    join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
   where m.section_id = ${sectionId} and ${sectionRosterOn(sql`m.section_id`, sql`${forDate}::date`)}`

/**
 * Tell the students of a class on the lesson day that there is homework, or that its due time moved. The claim is
 * one statement, in student order, so two teachers cannot lock each other out. Guardians are not told: they have
 * no page that lists the homework yet.
 */
export async function alertClass(tx: Tx, institutionId: string, sectionId: string, forDate: string, what: keyof typeof MESSAGES = 'new'): Promise<void> {
  const claimed = await tx.execute<{ student_id: string }>(sql`
    insert into learn_alerts (institution_id, student_id, alerted_at)
    select ${institutionId}, p.user_id, now() from (${pupils(sectionId, forDate)}) p
     order by p.user_id
    on conflict (student_id) do update set alerted_at = excluded.alerted_at
     where learn_alerts.alerted_at < now() - make_interval(hours => ${ALERT_HOURS})
    returning student_id`)
  const userIds = claimed.rows.map((r) => r.student_id)
  if (userIds.length === 0) return
  await notify(tx, institutionId, { moduleId: MODULE, userIds, ...MESSAGES[what], link: '/m/learning/me' })
}

/** After homework is withdrawn, the next homework of that class is told, so one set again is not silent. */
export async function forgetAlerts(tx: Tx, sectionId: string, forDate: string): Promise<void> {
  // Locked in student order first, as the claim takes them.
  await tx.execute(sql`delete from learn_alerts where student_id in (
    select student_id from learn_alerts where student_id in (${pupils(sectionId, forDate)}) order by student_id for update)`)
}
