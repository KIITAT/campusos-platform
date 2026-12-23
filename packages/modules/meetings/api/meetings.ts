import { sql, type SQL } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import type { Role } from '@campusos/module-framework'
import { notify } from '@campusos/module-notices/api'
import { parseMeetingLink, type Provider } from './links'
import {
  ADMIN, OPEN_AFTER_MIN, OPEN_BEFORE_MIN, PROVIDER_LABEL, STAFF, childrenIds, currentRole, displayName, findZone, ids, isAdmin, isUuid,
  logMeeting, reasonSql, recipients, refusal, tenant, unknownPeople, withoutLink, zoneOf, type Actor, type Tx,
} from './core'
import { createSchema, settingsSchema } from './schemas'

// ---- time zone ------------------------------------------------------------

/** The database does all the time arithmetic, so its list is the only one that counts. */
export async function zoneChoices(tx: Tx): Promise<string[]> {
  const rows = (await tx.execute(sql`select name from pg_timezone_names
     where name = 'UTC' or name ~ '^(Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific)/' order by name`)).rows as { name: string }[]
  return rows.map((r) => r.name)
}

export async function getSettings(actor: Actor): Promise<{ timeZone: string | null }> {
  const inst = tenant(actor, ADMIN)
  return withTenant(inst, async (tx) => {
    if (!isAdmin(await currentRole(tx, actor))) throw refusal('forbidden')
    return { timeZone: await findZone(tx, inst) }
  })
}

export async function setSettings(actor: Actor, input: unknown): Promise<{ notice: string }> {
  const inst = tenant(actor, ADMIN)
  const { timeZone } = settingsSchema.parse(input)
  return withTenant(inst, async (tx) => {
    if (!isAdmin(await currentRole(tx, actor))) throw refusal('forbidden')
    if (!(await zoneChoices(tx)).includes(timeZone)) throw refusal('bad_time_zone')
    await tx.execute(sql`insert into meetings_settings (institution_id, time_zone, updated_by) values (${inst}, ${timeZone}, ${actor.id})
      on conflict (institution_id) do update set time_zone = excluded.time_zone, updated_by = excluded.updated_by, updated_at = now()`)
    await logMeeting(tx, actor, 'meetings.settings-changed', inst, { timeZone })
    return { notice: 'Saved.' }
  })
}

// ---- times ----------------------------------------------------------------

/** `2027-02-31T09:00` has the right shape and is no date. */
const isDate = (wall: string) => {
  const d = new Date(`${wall}:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(wall)
}

/** The instants a wall-clock start and end mean in the zone, checked by the database's clock; else bad_time. */
async function instants(tx: Tx, zone: string, startsAt: string, endsAt: string): Promise<{ start: string; end: string; soon: boolean }> {
  if (!isDate(startsAt) || !isDate(endsAt)) throw refusal('bad_time')
  const [r] = (await tx.execute(sql`select s::text as start, e::text as "end",
        e > s and e <= s + interval '12 hours' and s > now() - interval '15 minutes' and s < now() + interval '365 days' as ok,
        s < now() + interval '20 minutes' as soon
      from (select ${startsAt}::timestamp at time zone ${zone} as s, ${endsAt}::timestamp at time zone ${zone} as e) t`)).rows as { start: string; end: string; ok: boolean; soon: boolean }[]
  if (!r!.ok) throw refusal('bad_time')
  return r!
}

/** `2027-01-10 09:00`, in the zone. */
const wallSql = (column: SQL, zone: string) => sql`to_char(${column} at time zone ${zone}, 'YYYY-MM-DD HH24:MI')`

export async function whenOf(tx: Tx, meetingId: string, zone: string): Promise<string> {
  const [r] = (await tx.execute(sql`select ${wallSql(sql`starts_at`, zone)} as w from meetings where id = ${meetingId}`)).rows as { w: string }[]
  return `${r!.w} (${zone})`
}

export const meetingLink = (id: string) => `/m/meetings/meeting?id=${id}`

// ---- invitations ------------------------------------------------------------

/**
 * Writes the invitations asked for. A colleague is named by e-mail address; an address without one is reported by
 * its place in the list, never repeated: the host puts the message into the page's address.
 */
async function addInvites(tx: Tx, actor: Actor, role: Role, meetingId: string, hostId: string, input: { emails?: string; allStaff?: boolean }): Promise<number> {
  if (input.allStaff && !isAdmin(role)) throw refusal('forbidden')
  const inst = actor.institutionId!
  const typed = (input.emails ?? '').split(/[,;\s]+/).filter(Boolean).map((a) => a.toLowerCase())
  const wanted = [...new Set(typed)]
  if (wanted.length === 0 && !input.allStaff) throw refusal('nobody_invited')
  if (wanted.length > 50) throw refusal('too_many_people')
  const found = wanted.length === 0 ? [] : (await tx.execute(sql`select id, lower(email) as email from users
      where institution_id = ${inst} and erased_at is null and role::text = any(${ids(STAFF)}::text[])
        and lower(email) in (select jsonb_array_elements_text(${JSON.stringify(wanted)}::jsonb))`)).rows as { id: string; email: string }[]
  const known = new Set(found.map((f) => f.email))
  const places = typed.flatMap((address, i) => (known.has(address) ? [] : [i + 1]))
  if (places.length > 0) throw unknownPeople(places)
  let added = 0
  const add = async (kind: 'user' | 'all_staff', userId: string | null) => {
    added += (await tx.execute(sql`insert into meetings_invites (institution_id, meeting_id, kind, user_id, added_by)
      values (${inst}, ${meetingId}, ${kind}, ${userId}, ${actor.id}) on conflict do nothing returning id`)).rows.length
  }
  for (const f of found) if (f.id !== hostId) await add('user', f.id)
  if (input.allStaff) await add('all_staff', null)
  const [n] = (await tx.execute(sql`select count(*)::int as n from meetings_invites where meeting_id = ${meetingId} and kind = 'user'`)).rows as { n: number }[]
  if (n!.n > 200) throw refusal('too_many_people')
  return added
}

// ---- create -----------------------------------------------------------------

export async function createMeeting(actor: Actor, input: unknown): Promise<{ id: string; notice: string; next: string }> {
  const inst = tenant(actor, STAFF)
  const data = createSchema.parse(input)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    if (!STAFF.includes(role)) throw refusal('forbidden')
    const zone = await zoneOf(tx, inst)
    const link = parseMeetingLink(data.link)
    if ('problem' in link) throw refusal(link.problem)
    const t = await instants(tx, zone, data.startsAt, data.endsAt)
    // A meeting this close has no reminder: its invitation is the reminder.
    const made = await withoutLink(tx.execute(sql`insert into meetings (institution_id, title, note, host_id, provider, url, starts_at, ends_at, reminded_at)
      values (${inst}, ${data.title}, ${data.note?.trim() || null}, ${actor.id}, ${link.provider}, ${link.url}, ${t.start}::timestamptz, ${t.end}::timestamptz,
        ${t.soon ? sql`now()` : sql`null`}) returning id`))
    const id = (made.rows[0] as { id: string }).id
    const count = await addInvites(tx, actor, role, id, actor.id, data)
    if (count === 0) throw refusal('nobody_invited')
    await logMeeting(tx, actor, 'meeting.created', id, { provider: link.provider, invites: count })
    await notify(tx, inst, {
      userIds: await recipients(tx, id, zone), moduleId: 'meetings', link: meetingLink(id),
      title: `Online meeting on ${await whenOf(tx, id, zone)}`, body: `${await displayName(tx, actor.id)} invites you. Open it in Pixan to join.`,
    })
    return { id, notice: 'Saved. The people you invited have been told.', next: meetingLink(id) }
  })
}

// ---- read -------------------------------------------------------------------

export type MeetingRow = {
  id: string; title: string; when: string; until: string; zone: string; host: string; provider: string
  status: 'scheduled' | 'cancelled'; canJoin: boolean
}
export type Reason = 'host' | 'invited' | 'admin'
export type MeetingView = MeetingRow & {
  note: string | null; reason: Reason; hasLink: boolean; safeguarded: boolean
  invites?: { id: string; who: string }[]
  opens?: { name: string; first: string; times: number }[]
}
type Found = MeetingRow & { note: string | null; reason: Reason; hasLink: boolean; safeguarded: boolean }

/** Meetings this person may see, with why. Never selects the link, only whether there is one. */
async function visible(tx: Tx, actor: Actor, role: Role, zone: string, where: SQL): Promise<Found[]> {
  const children = role === 'parent' ? await childrenIds(tx, actor.id) : []
  const rows = (await tx.execute(sql`select * from (
      select m.id, m.title, m.note, m.status, m.safeguarded, m.provider, m.url is not null as "hasLink",
        ${wallSql(sql`m.starts_at`, zone)} as "when", ${wallSql(sql`m.ends_at`, zone)} as until, ${zone}::text as zone,
        coalesce(nullif(btrim(h.name), ''), 'Someone') as host, m.starts_at,
        now() >= m.starts_at - make_interval(mins => ${OPEN_BEFORE_MIN}) as begun,
        now() <= m.ends_at + make_interval(mins => ${OPEN_AFTER_MIN}) as "notOver",
        ${reasonSql(actor.id, role, children, zone)} as reason
      from meetings m join users h on h.id = m.host_id where ${where}
    ) v where reason is not null order by starts_at, id limit 200`)).rows as (Omit<Found, 'canJoin'> & { begun: boolean; notOver: boolean; starts_at: unknown })[]
  return rows.map(({ begun, notOver, starts_at: _, ...r }) => ({
    ...r,
    provider: PROVIDER_LABEL[r.provider as Provider],
    canJoin: r.status === 'scheduled' && r.hasLink && notOver && (r.reason === 'host' || begun),
  }))
}

export async function listMeetings(actor: Actor): Promise<MeetingRow[]> {
  const inst = tenant(actor)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const zone = await findZone(tx, inst)
    if (!zone) return [] // Nothing can have been created yet.
    const rows = await visible(tx, actor, role, zone, sql`m.ends_at > now() - make_interval(mins => ${OPEN_AFTER_MIN})`)
    return rows.map(({ note: _n, reason: _r, hasLink: _h, safeguarded: _s, ...row }) => row)
  })
}

export async function meetingView(actor: Actor, meetingId: string): Promise<MeetingView> {
  const inst = tenant(actor)
  if (!isUuid(meetingId)) throw refusal('not_found')
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const zone = await findZone(tx, inst)
    const [found] = zone ? await visible(tx, actor, role, zone, sql`m.id = ${meetingId}`) : []
    if (!found) throw refusal('not_found')
    if (found.reason !== 'host' && !(found.safeguarded && isAdmin(role))) return found
    const invites = (await tx.execute(sql`select i.id, case
          when i.kind = 'all_staff' then 'All staff'
          when i.kind = 'user' then coalesce(u.email, u.name)
          else coalesce(s.label, st.name, 'Invited') end as who
        from meetings_invites i left join users u on u.id = i.user_id left join users st on st.id = i.student_id
          left join academic_sections s on s.id = i.section_id
        where i.meeting_id = ${meetingId} order by i.added_at, who`)).rows as { id: string; who: string }[]
    const opens = (await tx.execute(sql`select coalesce(nullif(btrim(u.name), ''), 'Someone') as name, ${wallSql(sql`o.first_at`, zone!)} as first, o.times
        from meetings_opens o join users u on u.id = o.user_id where o.meeting_id = ${meetingId} order by o.first_at, name`)).rows as { name: string; first: string; times: number }[]
    return { ...found, invites, opens }
  })
}
