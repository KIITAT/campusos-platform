import { sql } from 'drizzle-orm'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { notify } from '@campusos/module-notices/api'
import { MODULE, type Tx } from './core'

/** At most one message a student in this many hours, however much homework is set (D2723). */
export const ALERT_HOURS = 12

/**
 * Tell the students of a class on the lesson day, and their guardians, that there is homework. The message holds no
 * homework text (D2724). The claim is one statement, in student order, so two teachers cannot lock each other out.
 */
export async function alertClass(tx: Tx, institutionId: string, sectionId: string, forDate: string): Promise<void> {
  const claimed = await tx.execute<{ student_id: string }>(sql`
    insert into learn_alerts (institution_id, student_id, alerted_at)
    select ${institutionId}, m.user_id, now() from academic_section_members m
      join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
     where m.section_id = ${sectionId} and ${sectionRosterOn(sql`m.section_id`, sql`${forDate}::date`)}
     order by m.user_id
    on conflict (student_id) do update set alerted_at = excluded.alerted_at
     where learn_alerts.alerted_at < now() - make_interval(hours => ${ALERT_HOURS})
    returning student_id`)
  const userIds = claimed.rows.map((r) => r.student_id)
  if (userIds.length === 0) return
  await notify(tx, institutionId, {
    moduleId: MODULE,
    userIds,
    title: 'New homework',
    body: 'New homework is posted. Open your homework list to see it.',
    link: '/m/learning/me',
    alsoGuardians: { link: '/m/parents' },
  })
}
