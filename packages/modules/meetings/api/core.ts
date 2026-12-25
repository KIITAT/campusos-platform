import { sql, type SQL } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { ADMIN, MEMBERS, STAFF, hasRole, type PluginActor, type Role } from '@campusos/module-framework'
import { sectionRosterOn } from '@campusos/module-academic/api'
import type { Provider } from './links'

export type Actor = PluginActor
export type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]
export { ADMIN, MEMBERS, STAFF }

export const OPEN_BEFORE_MIN = 15
export const OPEN_AFTER_MIN = 30
export const PROVIDER_LABEL: Record<Provider, string> = { zoom: 'Zoom', google_meet: 'Google Meet', teams: 'Microsoft Teams' }

/** `status` and `code` are what the host turns into the response. No message ever carries a meeting link. */
export class MeetingError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) { super(message) }
}
/** The fixed refusals; the meeting page shows the same words for a `refused` code in its address. */
export const MESSAGES = {
  link_not_allowed: [400, 'Paste the invitation link from Zoom (zoom.us/j/...), Google Meet (meet.google.com/...) or Microsoft Teams (teams.microsoft.com/...).'],
  link_in_text: [400, 'Put the link in the link field, not here.'],
  link_personal: [400, 'This link belongs to one person. Copy the invitation link that you would send to a guest.'],
  bad_time: [400, 'Choose an end after the start, at most 12 hours long, within the next 365 days.'],
  bad_time_zone: [400, 'Choose a time zone from the list.'],
  not_your_section: [403, 'You can invite only the classes that you teach.'],
  not_your_student: [403, 'You can invite only the parents of students you teach.'],
  nobody_invited: [400, 'Choose who to invite.'],
  too_many_people: [400, 'Invite at most 200 people by address.'],
  forbidden: [403, 'Your role cannot do this.'],
  cancel_only: [403, 'You may no longer invite this class or these parents, so you can remove invitations or cancel this meeting, but not change its title, note, time or link, or invite anybody else. A subject teacher counts as teaching only during a term, so in the holidays ask an administrator.'],
  not_host: [403, 'Only the person who made this meeting can change it.'],
  not_found: [404, 'There is no such meeting.'],
  time_zone_missing: [409, 'An administrator must first choose the time zone under Meetings, Settings.'],
  meeting_not_open: [409, 'You can join from 15 minutes before the start until 30 minutes after the end.'],
  meeting_cancelled: [409, 'This meeting was cancelled.'],
} as const
export type Refusal = keyof typeof MESSAGES
export const refusal = (code: Refusal) => new MeetingError(MESSAGES[code][0], code, MESSAGES[code][1])
export const unknownPeople = (places: readonly number[]) =>
  new MeetingError(400, 'unknown_people', `No colleague has the address in place ${places.slice(0, 10).join(', ')} of your list. Nothing was saved.`)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (id: unknown): id is string => typeof id === 'string' && UUID.test(id)

/** The role gate every operation starts with; the record checks come after it. */
export function tenant(actor: Actor, roles: readonly Role[] = MEMBERS): string {
  if (!actor.institutionId || !hasRole(actor.role, roles)) throw refusal('forbidden')
  return actor.institutionId
}

/** The caller's role as the database has it now (a session can carry an old one); erased or pending accounts are refused. */
export async function currentRole(tx: Tx, actor: Actor): Promise<Role> {
  const row = (await tx.execute(sql`select role from users where id = ${actor.id} and institution_id = ${actor.institutionId} and erased_at is null`)).rows[0] as { role: Role } | undefined
  if (!row || row.role === 'pending') throw refusal('forbidden')
  return row.role
}

export const isStaff = (role: Role) => hasRole(role, STAFF)
export const isAdmin = (role: Role) => hasRole(role, ADMIN)

/** Whether the institution has the entitlement on, read on the caller's own transaction. */
export async function entitled(tx: Tx, institutionId: string, moduleId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`select enabled from institution_modules where institution_id = ${institutionId} and module_id = ${moduleId}`)).rows as { enabled: boolean }[]
  return rows[0]?.enabled === true
}

export const ids = (list: readonly string[]) => `{${list.join(',')}}` // one array parameter

export async function findZone(tx: Tx, institutionId: string): Promise<string | null> {
  const r = (await tx.execute(sql`select time_zone from meetings_settings where institution_id = ${institutionId}`)).rows[0] as { time_zone: string } | undefined
  return r?.time_zone ?? null
}

/** The institution's zone, or 409 time_zone_missing. */
export async function zoneOf(tx: Tx, institutionId: string): Promise<string> {
  const zone = await findZone(tx, institutionId)
  if (!zone) throw refusal('time_zone_missing')
  return zone
}

/**
 * Whether parents count here: the module's function is installed and the institution has the module on.
 * Without that nobody is a guardian, so parents are neither offered, told nor let in.
 */
export async function parentsOn(tx: Tx, institutionId: string): Promise<boolean> {
  const [ok] = (await tx.execute(sql`select to_regprocedure('public.campusos_guardians_of(text[])') is not null as ok`)).rows as { ok: boolean }[]
  return ok?.ok === true && entitled(tx, institutionId, 'parents')
}

/** Children for whom this person is a guardian now; [] without the parents module. */
export async function childrenIds(tx: Tx, institutionId: string, userId: string): Promise<string[]> {
  if (!(await parentsOn(tx, institutionId))) return []
  const rows = (await tx.execute(sql`select distinct g.student_id
      from public.campusos_guardians_of(array(select l.student_id from parent_links l where l.parent_id = ${userId})) g
     where g.guardian_id = ${userId}`)).rows as { student_id: string }[]
  return rows.map((r) => r.student_id)
}

/**
 * SQL over a `users` row: still a member of staff. Once the organiser is not, the meeting is over for everybody
 * else: nobody joins, nobody is reminded and the invited see it as cancelled. Nobody gains a right by it.
 */
export const staffAccount = (u: SQL) => sql`(${u}.erased_at is null and ${u}.role::text = any(${ids(STAFF)}::text[]))`

export const todayIn = (zone: string) => sql`(now() at time zone ${zone})::date`

/**
 * SQL over `meetings m`: why this person may see the row: 'host', 'invited', 'admin', or null.
 * The role is the one in the database now, `children` comes from childrenIds, `zone` from zoneOf.
 * The invitation is worked out now: a pupil who left the class yesterday is not invited today.
 */
export function reasonSql(me: string, role: Role, children: readonly string[], zone: string): SQL {
  const today = todayIn(zone)
  const staff = sql`${isStaff(role)}::boolean`
  return sql`case
    when m.host_id = ${me} and ${staff} then 'host'
    when exists (select 1 from meetings_invites i where i.meeting_id = m.id and (
         (i.kind = 'user' and i.user_id = ${me} and ${staff})
      or (i.kind = 'all_staff' and ${staff})
      or (i.kind = 'section' and ${role === 'student'}::boolean and ${sectionRosterOn(sql`i.section_id`, today)}
          and exists (select 1 from academic_section_members s where s.section_id = i.section_id and s.user_id = ${me}))
      or (i.kind = 'section_parents' and ${role === 'parent'}::boolean and ${sectionRosterOn(sql`i.section_id`, today)}
          and exists (select 1 from academic_section_members s where s.section_id = i.section_id and s.user_id = any(${ids(children)}::text[])))
      or (i.kind = 'student_parents' and ${role === 'parent'}::boolean and i.student_id = any(${ids(children)}::text[]))
    )) then 'invited'
    when m.safeguarded and ${isAdmin(role)}::boolean then 'admin'
    end`
}

/**
 * Everyone invited now, the host left out; the same rules as reasonSql read the other way. It starts from the
 * invitations and reads only the accounts they name, so its cost follows the size of the audience, not of the
 * institution. A kind of invitation counts only for the roles it is meant for.
 */
export async function recipients(tx: Tx, institutionId: string, meetingId: string, zone: string): Promise<string[]> {
  const today = todayIn(zone)
  const invite = (kind: string) => sql`i.meeting_id = ${meetingId} and i.kind = ${kind}`
  const staffRoles = sql`${ids(STAFF)}::text[]`
  const guardians = (students: SQL) => sql`select g.guardian_id, 'parent' from public.campusos_guardians_of(array(${students})) g`
  const parents = await parentsOn(tx, institutionId)
    ? sql`union all ${guardians(sql`select s.user_id from meetings_invites i join academic_section_members s on s.section_id = i.section_id where ${invite('section_parents')} and ${sectionRosterOn(sql`i.section_id`, today)}`)}
          union all ${guardians(sql`select i.student_id from meetings_invites i where ${invite('student_parents')}`)}`
    : sql``
  const rows = (await tx.execute(sql`with named(id, kind) as (
         select i.user_id, 'staff' from meetings_invites i where ${invite('user')}
         union all select x.id, 'staff' from meetings_invites i join users x on x.institution_id = i.institution_id and x.role::text = any(${staffRoles}) where ${invite('all_staff')}
         union all select s.user_id, 'student' from meetings_invites i join academic_section_members s on s.section_id = i.section_id
           where ${invite('section')} and ${sectionRosterOn(sql`i.section_id`, today)}
         ${parents})
     select distinct u.id from named n join users u on u.id = n.id
     where u.erased_at is null and u.id <> (select m.host_id from meetings m where m.id = ${meetingId})
       and ((n.kind = 'staff' and u.role::text = any(${staffRoles})) or (n.kind <> 'staff' and u.role::text = n.kind))
     order by u.id`)).rows as { id: string }[]
  return rows.map((r) => r.id)
}

/** Ids, counts and the provider only: never a title, a name or a link. */
export const logMeeting = (tx: Tx, actor: Actor, action: string, entityId: string, detail?: Record<string, unknown>) =>
  audit(tx, { institutionId: actor.institutionId!, actorId: actor.id, actorEmail: null, moduleId: 'meetings', action, entity: 'meeting', entityId, reason: action, detail })

export async function displayName(tx: Tx, userId: string): Promise<string> {
  const r = (await tx.execute(sql`select coalesce(nullif(btrim(name), ''), 'Someone') as n from users where id = ${userId}`)).rows[0] as { n: string } | undefined
  return r?.n ?? 'Someone'
}

/**
 * For a statement whose parameters hold a link. A database error repeats its parameters in its text, and the
 * host logs that text, so the error is replaced, without a cause.
 */
export function withoutLink<T>(statement: PromiseLike<T>): PromiseLike<T> {
  return statement.then((done) => done, (failed: { cause?: { code?: string } }) => {
    const code = failed.cause?.code
    throw new Error(`meetings: the meeting could not be saved${code ? ` (database ${code})` : ''}`)
  })
}
