import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { parseMeetingLink, type Provider } from './links'
import {
  OPEN_AFTER_MIN, OPEN_BEFORE_MIN, childrenIds, currentRole, findZone, isAdmin, isUuid, logMeeting, reasonSql, refusal, staffAccount, tenant, MeetingError, type Actor,
} from './core'

/**
 * The only function in the product that returns a link. Who may have it is worked out now, at the press, from what
 * the database holds now; whoever may not see the meeting gets the same not_found, whatever the reason.
 */
export async function joinMeeting(actor: Actor, input: unknown): Promise<{ provider: Provider; url: string }> {
  const inst = tenant(actor)
  const meetingId = (input as { meetingId?: unknown } | null)?.meetingId
  if (!isUuid(meetingId)) throw refusal('not_found')
  return withTenant(inst, async (tx) => {
    // A removed account is refused as anybody else is.
    const role = await currentRole(tx, actor).catch((e: unknown) => {
      throw e instanceof MeetingError ? refusal('not_found') : e
    })
    const zone = await findZone(tx, inst)
    if (!zone) throw refusal('not_found')
    const children = role === 'parent' ? await childrenIds(tx, inst, actor.id) : []
    const row = (await tx.execute(sql`select m.status, m.url, m.safeguarded,
          not exists (select 1 from users h where h.id = m.host_id and ${staffAccount(sql`h`)}) as "hostLeft",
          now() >= m.starts_at - make_interval(mins => ${OPEN_BEFORE_MIN}) as begun,
          now() <= m.ends_at + make_interval(mins => ${OPEN_AFTER_MIN}) as "notOver",
          ${reasonSql(actor.id, role, children, zone)} as reason
        from meetings m where m.id = ${meetingId}`)).rows[0] as { status: string; url: string | null; safeguarded: boolean; hostLeft: boolean; begun: boolean; notOver: boolean; reason: 'host' | 'invited' | 'admin' | null } | undefined
    if (!row?.reason) throw refusal('not_found')
    if (row.status === 'cancelled' || row.hostLeft) throw refusal('meeting_cancelled')
    // The host may use the link from the start, to test it.
    if (!(row.reason === 'host' || row.begun) || !row.notOver || !row.url) throw refusal('meeting_not_open')
    const link = parseMeetingLink(row.url)
    if ('problem' in link) throw refusal('link_not_allowed')
    await tx.execute(sql`insert into meetings_opens (institution_id, meeting_id, user_id) values (${inst}, ${meetingId}, ${actor.id})
      on conflict (meeting_id, user_id) do update set last_at = now(), times = meetings_opens.times + 1`)
    // Who pressed Join is in meetings_opens. An administrator joining a meeting with children goes into the audit
    // log too, also when invited: the host can remove an invitation, and the records of opening are short-lived (D2775).
    if (row.reason !== 'host' && row.safeguarded && isAdmin(role)) await logMeeting(tx, actor, 'meeting.admin-joined', meetingId)
    return link
  })
}
