import { sql, type SQL } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import type { Role } from '@campusos/module-framework'
import { notify } from '@campusos/module-notices/api'
import { holdsAddress, parseMeetingLink, type Provider } from './links'
import {
  ADMIN, OPEN_AFTER_MIN, OPEN_BEFORE_MIN, PROVIDER_LABEL, STAFF, childrenIds, currentRole, displayName, findZone, guardiansInstalled, ids, isAdmin, isUuid,
  logMeeting, reasonSql, recipients, refusal, staffAccount, tenant, unknownPeople, withoutLink, zoneOf, type Actor, type Tx,
} from './core'
import { mayInviteParentsOf, mayInviteSection } from './audience'
import { createSchema, inviteSchema, meetingIdSchema, settingsSchema, uninviteSchema, updateSchema } from './schemas'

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

/** What the settings page shows: the zone and every zone that can be chosen. */
export async function settingsChoices(actor: Actor) {
  const inst = tenant(actor, ADMIN)
  return withTenant(inst, async (tx) => {
    if (!isAdmin(await currentRole(tx, actor))) throw refusal('forbidden')
    const zones = (await zoneChoices(tx)).map((z) => ({ value: z, label: z }))
    const timeZone = await findZone(tx, inst)
    // Nothing is chosen for the institution: an empty choice comes first.
    return { timeZone, zones: timeZone ? zones : [{ value: '', label: 'Choose a time zone' }, ...zones] }
  })
}

/** What a page needs to decide which forms to offer. The operations check again. */
export async function formState(actor: Actor): Promise<{ staff: boolean; admin: boolean; hasZone: boolean; parents: boolean; picker: boolean }> {
  const inst = tenant(actor)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    return {
      staff: STAFF.includes(role), admin: isAdmin(role), hasZone: (await findZone(tx, inst)) !== null,
      parents: await guardiansInstalled(tx), picker: isAdmin(role) || role === 'hod' || role === 'faculty',
    }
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
  if (wall < '1900') return false // The database has no year 0.
  const d = new Date(`${wall}:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(wall)
}

const instantOf = (wall: string, zone: string) => {
  if (!isDate(wall)) throw refusal('bad_time')
  return sql`${wall}::timestamp at time zone ${zone}`
}

/**
 * The instants of a start and an end, checked by the database's clock; else bad_time. `newStart` is false when a
 * change keeps the stored start, which may then lie in the past: a host can still extend a running meeting.
 */
async function instants(tx: Tx, start: SQL, end: SQL, newStart = true): Promise<{ start: string; end: string; soon: boolean }> {
  const [r] = (await tx.execute(sql`select s::text as start, e::text as "end",
        e > s and e <= s + interval '12 hours' and (not ${newStart}::boolean or (s > now() - interval '15 minutes' and s < now() + interval '365 days')) as ok,
        s < now() + interval '20 minutes' as soon
      from (select ${start} as s, ${end} as e) t`)).rows as { start: string; end: string; ok: boolean; soon: boolean }[]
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

/** A link is a key: in a title or a note it would be read without pressing Join, and outlive a cancellation. */
function assertNoAddress(...texts: (string | undefined)[]) {
  if (texts.some((t) => t !== undefined && holdsAddress(t))) throw refusal('link_in_text')
}

// ---- invitations ------------------------------------------------------------

type Audience = { emails?: string; allStaff?: boolean; sectionId?: string; students?: boolean; parents?: boolean; studentId?: string }

/**
 * Writes the invitations asked for. A colleague is named by e-mail address; an address without one is reported by
 * its place in the list, never repeated: the host puts the message into the page's address. A student is never
 * invited by name: only as one of a class, and one student only through the parents (decision 2773). Any row for a
 * class or for parents makes the meeting safeguarded, for good.
 */
async function addInvites(tx: Tx, actor: Actor, role: Role, zone: string, meetingId: string, hostId: string, input: Audience): Promise<number> {
  if (input.allStaff && !isAdmin(role)) throw refusal('forbidden')
  const inst = actor.institutionId!
  const typed = (input.emails ?? '').split(/[,;\s]+/).filter(Boolean).map((a) => a.toLowerCase())
  const wanted = [...new Set(typed)]
  const classKinds = [...(input.students ? ['section' as const] : []), ...(input.parents ? ['section_parents' as const] : [])]
  // A class without a tick, or a tick without a class, is nobody.
  if (Boolean(input.sectionId) !== classKinds.length > 0) throw refusal('nobody_invited')
  if (wanted.length === 0 && !input.allStaff && !input.sectionId && !input.studentId) throw refusal('nobody_invited')
  if ((input.parents || input.studentId) && !(await guardiansInstalled(tx))) throw refusal('nobody_invited')
  if (wanted.length > 50) throw refusal('too_many_people')
  if (input.sectionId) await mayInviteSection(tx, actor, role, input.sectionId, zone)
  if (input.studentId) await mayInviteParentsOf(tx, actor, role, input.studentId, zone)
  const found = wanted.length === 0 ? [] : (await tx.execute(sql`select id, lower(email) as email from users
      where institution_id = ${inst} and erased_at is null and role::text = any(${ids(STAFF)}::text[])
        and lower(email) in (select jsonb_array_elements_text(${JSON.stringify(wanted)}::jsonb))`)).rows as { id: string; email: string }[]
  const known = new Set(found.map((f) => f.email))
  const places = typed.flatMap((address, i) => (known.has(address) ? [] : [i + 1]))
  if (places.length > 0) throw unknownPeople(places)
  let added = 0
  const add = async (kind: 'user' | 'all_staff' | 'section' | 'section_parents' | 'student_parents', who: { user?: string; section?: string; student?: string } = {}) => {
    added += (await tx.execute(sql`insert into meetings_invites (institution_id, meeting_id, kind, user_id, section_id, student_id, added_by)
      values (${inst}, ${meetingId}, ${kind}, ${who.user ?? null}, ${who.section ?? null}, ${who.student ?? null}, ${actor.id}) on conflict do nothing returning id`)).rows.length
  }
  for (const f of found) if (f.id !== hostId) await add('user', { user: f.id })
  if (input.allStaff) await add('all_staff')
  for (const kind of classKinds) await add(kind, { section: input.sectionId })
  if (input.studentId) await add('student_parents', { student: input.studentId })
  if (input.sectionId || input.studentId) await tx.execute(sql`update meetings set safeguarded = true where id = ${meetingId}`)
  const [n] = (await tx.execute(sql`select count(*)::int as n from meetings_invites where meeting_id = ${meetingId} and kind = 'user'`)).rows as { n: number }[]
  if (n!.n > 200) throw refusal('too_many_people')
  return added
}

// ---- create -----------------------------------------------------------------

export async function createMeeting(actor: Actor, input: unknown): Promise<{ id: string; notice: string; next: string }> {
  const inst = tenant(actor, STAFF)
  const data = createSchema.parse(input)
  assertNoAddress(data.title, data.note)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    if (!STAFF.includes(role)) throw refusal('forbidden')
    const zone = await zoneOf(tx, inst)
    const link = parseMeetingLink(data.link)
    if ('problem' in link) throw refusal(link.problem)
    const t = await instants(tx, instantOf(data.startsAt, zone), instantOf(data.endsAt, zone))
    // A meeting this close has no reminder: its invitation is the reminder.
    const made = await withoutLink(tx.execute(sql`insert into meetings (institution_id, title, note, host_id, provider, url, starts_at, ends_at, reminded_at)
      values (${inst}, ${data.title}, ${data.note?.trim() || null}, ${actor.id}, ${link.provider}, ${link.url}, ${t.start}::timestamptz, ${t.end}::timestamptz,
        ${t.soon ? sql`now()` : sql`null`}) returning id`))
    const id = (made.rows[0] as { id: string }).id
    const count = await addInvites(tx, actor, role, zone, id, actor.id, data)
    if (count === 0) throw refusal('nobody_invited')
    await logMeeting(tx, actor, 'meeting.created', id, { provider: link.provider, invites: count })
    // A class may have nobody in it today.
    await tell(tx, inst, id, await recipients(tx, id, zone), `Online meeting on ${await whenOf(tx, id, zone)}`, `${await displayName(tx, actor.id)} invites you. Open it in Pixan to join.`)
    return { id, notice: 'Saved. The people you invited have been told.', next: meetingLink(id) }
  })
}

// ---- change, cancel, invite ---------------------------------------------------

type Locked = { title: string; note: string | null; url: string | null; status: string; hostLeft: boolean; over: boolean; start: string; end: string; startWall: string; endWall: string }

/**
 * The meeting, locked until the change is committed, for someone who may change it: the host, or an administrator
 * when a student or a parent is invited. Two changes at once wait for each other.
 */
async function locked(tx: Tx, actor: Actor, meetingId: string) {
  const inst = actor.institutionId!
  const role = await currentRole(tx, actor)
  const zone = await findZone(tx, inst)
  if (!zone || !isUuid(meetingId)) throw refusal('not_found')
  await tx.execute(sql`select 1 from meetings where id = ${meetingId} for update`)
  const children = role === 'parent' ? await childrenIds(tx, actor.id) : []
  const wall = (column: SQL) => sql`to_char(${column} at time zone ${zone}, 'YYYY-MM-DD"T"HH24:MI')`
  const row = (await tx.execute(sql`select m.title, m.note, m.url, m.status, m.safeguarded, m.host_id, m.ends_at <= now() as over,
      not exists (select 1 from users h where h.id = m.host_id and ${staffAccount(sql`h`)}) as "hostLeft",
      m.starts_at::text as start, m.ends_at::text as "end", ${wall(sql`m.starts_at`)} as "startWall", ${wall(sql`m.ends_at`)} as "endWall",
      ${reasonSql(actor.id, role, children, zone)} as reason
    from meetings m where m.id = ${meetingId}`)).rows[0] as (Locked & { safeguarded: boolean; host_id: string; reason: Reason | null }) | undefined
  if (!row?.reason) throw refusal('not_found')
  if (row.reason !== 'host' && !(row.safeguarded && isAdmin(role))) throw refusal('not_host')
  return { inst, role, zone, meeting: row, hostId: row.host_id }
}

/** A cancelled or ended meeting is not changed. */
function assertOpen(meeting: Locked, cancelling = false) {
  // Cancelling is still allowed when the organiser left: it removes the link for good.
  if (meeting.status === 'cancelled' || (meeting.hostLeft && !cancelling)) throw refusal('meeting_cancelled')
  if (meeting.over) throw refusal('meeting_not_open')
}

async function tell(tx: Tx, inst: string, meetingId: string, userIds: string[], title: string, body: string) {
  if (userIds.length > 0) await notify(tx, inst, { userIds, moduleId: 'meetings', link: meetingLink(meetingId), title, body })
}

export async function updateMeeting(actor: Actor, input: unknown): Promise<{ notice: string }> {
  tenant(actor, STAFF)
  const data = updateSchema.parse(input)
  assertNoAddress(data.title, data.note)
  return withTenant(actor.institutionId!, async (tx) => {
    const { inst, zone, meeting } = await locked(tx, actor, data.meetingId)
    assertOpen(meeting)
    let url: string | null = null
    let provider: Provider | null = null
    if (data.link !== undefined) {
      const link = parseMeetingLink(data.link)
      if ('problem' in link) throw refusal(link.problem)
      if (link.url !== meeting.url) ({ url, provider } = link)
    }
    const title = data.title !== undefined && data.title !== meeting.title ? data.title : null
    const note = data.note !== undefined && data.note.trim() !== (meeting.note ?? '') ? data.note.trim() : null
    const newStart = data.startsAt !== undefined && data.startsAt !== meeting.startWall
    const newEnd = data.endsAt !== undefined && data.endsAt !== meeting.endWall
    const t = newStart || newEnd
      ? await instants(tx, newStart ? instantOf(data.startsAt!, zone) : sql`${meeting.start}::timestamptz`, newEnd ? instantOf(data.endsAt!, zone) : sql`${meeting.end}::timestamptz`, newStart)
      : null
    const fields = [title !== null && 'title', note !== null && 'note', newStart && 'startsAt', newEnd && 'endsAt'].filter((f): f is string => Boolean(f))
    if (fields.length === 0 && url === null) return { notice: 'Nothing changed.' }
    const sets = [sql`updated_at = now()`]
    if (title !== null) sets.push(sql`title = ${title}`)
    if (note !== null) sets.push(sql`note = ${note || null}`)
    if (url !== null) sets.push(sql`url = ${url}`, sql`provider = ${provider}`)
    if (t) sets.push(sql`starts_at = ${t.start}::timestamptz`, sql`ends_at = ${t.end}::timestamptz`)
    if (t && newStart) sets.push(t.soon ? sql`reminded_at = now()` : sql`reminded_at = null`)
    await withoutLink(tx.execute(sql`update meetings set ${sql.join(sets, sql`, `)} where id = ${data.meetingId}`))
    await logMeeting(tx, actor, 'meeting.changed', data.meetingId, { fields, ...(url !== null ? { linkReplaced: true } : {}) })
    if (t || url !== null) {
      await tell(tx, inst, data.meetingId, await recipients(tx, data.meetingId, zone), `Online meeting changed: ${await whenOf(tx, data.meetingId, zone)}`, 'Open it in Pixan to join. An older link no longer counts.')
    }
    return { notice: 'Saved.' }
  })
}

export async function cancelMeeting(actor: Actor, input: unknown): Promise<{ notice: string }> {
  tenant(actor, STAFF)
  const { meetingId } = meetingIdSchema.parse(input)
  return withTenant(actor.institutionId!, async (tx) => {
    const { inst, zone, meeting } = await locked(tx, actor, meetingId)
    const answer = { notice: 'Cancelled. The link was removed.' }
    if (meeting.status === 'cancelled') return answer
    assertOpen(meeting, true)
    const told = await recipients(tx, meetingId, zone)
    await tx.execute(sql`update meetings set status = 'cancelled', url = null, updated_at = now() where id = ${meetingId}`)
    await logMeeting(tx, actor, 'meeting.cancelled', meetingId)
    await tell(tx, inst, meetingId, told, `Online meeting cancelled: ${await whenOf(tx, meetingId, zone)}`, `${await displayName(tx, actor.id)} cancelled it.`)
    return answer
  })
}

export async function invite(actor: Actor, input: unknown): Promise<{ notice: string }> {
  tenant(actor, STAFF)
  const data = inviteSchema.parse(input)
  return withTenant(actor.institutionId!, async (tx) => {
    const { inst, role, zone, meeting, hostId } = await locked(tx, actor, data.meetingId)
    assertOpen(meeting)
    const before = new Set(await recipients(tx, data.meetingId, zone))
    const added = await addInvites(tx, actor, role, zone, data.meetingId, hostId, data)
    if (added > 0) await logMeeting(tx, actor, 'meeting.invited', data.meetingId, { invites: added })
    const fresh = (await recipients(tx, data.meetingId, zone)).filter((id) => !before.has(id))
    await tell(tx, inst, data.meetingId, fresh, `Online meeting on ${await whenOf(tx, data.meetingId, zone)}`, `${await displayName(tx, hostId)} invites you. Open it in Pixan to join.`)
    return { notice: 'Saved. The people you added have been told.' }
  })
}

export async function uninvite(actor: Actor, input: unknown): Promise<{ notice: string }> {
  tenant(actor, STAFF)
  const { inviteId } = uninviteSchema.parse(input)
  if (!isUuid(inviteId)) throw refusal('not_found')
  return withTenant(actor.institutionId!, async (tx) => {
    const found = (await tx.execute(sql`select meeting_id from meetings_invites where id = ${inviteId}`)).rows[0] as { meeting_id: string } | undefined
    if (!found) throw refusal('not_found')
    const { meeting } = await locked(tx, actor, found.meeting_id)
    assertOpen(meeting)
    const gone = (await tx.execute(sql`delete from meetings_invites where id = ${inviteId} returning id`)).rows
    if (gone.length === 0) throw refusal('not_found')
    await logMeeting(tx, actor, 'meeting.uninvited', found.meeting_id, { invites: 1 })
    return { notice: 'Removed. If this person already opened the link, change the link as well.' }
  })
}

// ---- read -------------------------------------------------------------------

export type MeetingRow = {
  id: string; title: string; when: string; until: string; zone: string; host: string; provider: string
  status: 'scheduled' | 'cancelled'; canJoin: boolean
}
export type Reason = 'host' | 'invited' | 'admin'
export type MeetingView = MeetingRow & {
  note: string | null; reason: Reason; hasLink: boolean; safeguarded: boolean; ended: boolean
  invites?: { id: string; who: string }[]
  opens?: { name: string; first: string; times: number }[]
}
type Found = MeetingRow & { note: string | null; reason: Reason; hasLink: boolean; safeguarded: boolean; ended: boolean }

/** Meetings this person may see, with why. Never selects the link, only whether there is one. */
async function visible(tx: Tx, actor: Actor, role: Role, zone: string, where: SQL, past = false): Promise<Found[]> {
  const children = role === 'parent' ? await childrenIds(tx, actor.id) : []
  const rows = (await tx.execute(sql`select * from (
      select m.id, m.title, m.note, m.safeguarded,
        -- A meeting whose window is over keeps what it was.
        case when now() <= m.ends_at + make_interval(mins => ${OPEN_AFTER_MIN}) and not ${staffAccount(sql`h`)} then 'cancelled' else m.status end as status, m.provider, m.url is not null as "hasLink",
        ${wallSql(sql`m.starts_at`, zone)} as "when", ${wallSql(sql`m.ends_at`, zone)} as until, ${zone}::text as zone,
        coalesce(nullif(btrim(h.name), ''), 'Someone') as host, m.starts_at,
        now() >= m.starts_at - make_interval(mins => ${OPEN_BEFORE_MIN}) as begun,
        now() <= m.ends_at + make_interval(mins => ${OPEN_AFTER_MIN}) as "notOver", m.ends_at <= now() as ended,
        ${reasonSql(actor.id, role, children, zone)} as reason
      from meetings m join users h on h.id = m.host_id where ${where}
    ) v where reason is not null
      ${past ? sql`and (reason in ('host', 'admin') or (safeguarded and ${isAdmin(role)}::boolean)) order by starts_at desc, id limit 100` : sql`order by starts_at, id limit 200`}`)).rows as (Omit<Found, 'canJoin'> & { begun: boolean; notOver: boolean })[]
  return rows.map((r) => ({
    id: r.id, title: r.title, note: r.note, when: r.when, until: r.until, zone: r.zone, host: r.host,
    provider: PROVIDER_LABEL[r.provider as Provider], status: r.status, reason: r.reason, hasLink: r.hasLink, safeguarded: r.safeguarded, ended: r.ended,
    canJoin: r.status === 'scheduled' && r.hasLink && r.notOver && (r.reason === 'host' || r.begun),
  }))
}

/** `past`: meetings that are over, for the host and, when children were invited, the administrators. */
export async function listMeetings(actor: Actor, options: { past?: boolean } = {}): Promise<MeetingRow[]> {
  const inst = tenant(actor)
  return withTenant(inst, async (tx) => {
    const role = await currentRole(tx, actor)
    const zone = await findZone(tx, inst)
    if (!zone) return [] // Nothing can have been created yet.
    const over = sql`m.ends_at <= now() - make_interval(mins => ${OPEN_AFTER_MIN})`
    const rows = await visible(tx, actor, role, zone, options.past ? over : sql`not (${over})`, options.past)
    return rows.map((r) => ({ id: r.id, title: r.title, when: r.when, until: r.until, zone: r.zone, host: r.host, provider: r.provider, status: r.status, canJoin: r.canJoin }))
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
          when i.kind = 'section' then 'Students of ' || p.code || ' ' || s.label || ' (' || s.admission_year || ')'
          when i.kind = 'section_parents' then 'Parents of ' || p.code || ' ' || s.label || ' (' || s.admission_year || ')'
          else 'Parents of ' || coalesce(nullif(btrim(st.name), ''), 'a student') end as who
        from meetings_invites i left join users u on u.id = i.user_id left join users st on st.id = i.student_id
          left join academic_sections s on s.id = i.section_id left join academic_programs p on p.id = s.program_id
        where i.meeting_id = ${meetingId} order by i.added_at, who`)).rows as { id: string; who: string }[]
    const opens = (await tx.execute(sql`select coalesce(nullif(btrim(u.name), ''), 'Someone') as name, ${wallSql(sql`o.first_at`, zone!)} as first, o.times
        from meetings_opens o join users u on u.id = o.user_id where o.meeting_id = ${meetingId} order by o.first_at, name`)).rows as { name: string; first: string; times: number }[]
    return { ...found, invites, opens }
  })
}
