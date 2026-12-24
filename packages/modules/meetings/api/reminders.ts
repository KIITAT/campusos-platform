import { sql } from 'drizzle-orm'
import { notify } from '@campusos/module-notices/api'
import { entitled, findZone, recipients, staffAccount, type Tx } from './core'
import { meetingLink } from './meetings'

/**
 * The five-minute job (decisions 2770 and 2778): remove the links of meetings that ended a day ago, and remind
 * the host and the invited once, 15 minutes before. Everything goes through the job's own transaction.
 */
export async function tick(tx: Tx, institutionId: string): Promise<{ reminded: number; cleared: number }> {
  const zone = (await entitled(tx, institutionId, 'meetings')) ? await findZone(tx, institutionId) : null
  if (!zone) return { reminded: 0, cleared: 0 }
  const cleared = (await tx.execute(sql`update meetings set url = null
    where institution_id = ${institutionId} and url is not null and ends_at < now() - interval '24 hours' returning id`)).rows.length
  // `skip locked`: a second tick leaves a meeting that another one is announcing. `no key update`: a Join writes a
  // row that refers to the meeting and must not wait for the job.
  const due = (await tx.execute(sql`select id, host_id, to_char(starts_at at time zone ${zone}, 'HH24:MI') as time from meetings
    where institution_id = ${institutionId} and status = 'scheduled' and reminded_at is null
      and exists (select 1 from users h where h.id = meetings.host_id and ${staffAccount(sql`h`)})
      and starts_at > now() and starts_at <= now() + interval '15 minutes'
    order by starts_at limit 100 for no key update skip locked`)).rows as { id: string; host_id: string; time: string }[]
  for (const m of due) {
    const userIds = [m.host_id, ...(await recipients(tx, institutionId, m.id, zone))]
    if (userIds.length > 0) {
      await notify(tx, institutionId, {
        userIds, moduleId: 'meetings', link: meetingLink(m.id),
        title: `Online meeting at ${m.time} (${zone})`, body: 'It starts soon. Open it in Pixan to join.',
      })
    }
    await tx.execute(sql`update meetings set reminded_at = now() where id = ${m.id}`)
  }
  return { reminded: due.length, cleared }
}
