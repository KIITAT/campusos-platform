import { sql } from 'drizzle-orm'
import { ZodError } from 'zod'
import { assertZone } from './time'
import { withTenant } from '@campusos/db'
import type { PluginActor, Role } from '@campusos/module-framework'

export type Actor = PluginActor
export type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

export const MODULE = 'learning'

export class LearnError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export const noClass = () => new LearnError(404, 'no_such_class', 'No such class.')
export const noPost = () => new LearnError(404, 'no_such_post', 'No such homework or diary entry.')
/** For a pupil or guardian who could have read it, and nothing else of the post. */
export const withdrawn = () => new LearnError(410, 'post_withdrawn', 'The teacher withdrew this.')
export const notYourClass = () => new LearnError(403, 'not_your_class', 'You do not teach this class.')

export const ERASED = 'This student\u2019s record has been erased. Nothing more can be written about them.'

/** What the database's guards refuse with, and what the person reads. */
const REFUSALS: Record<string, [code: string, message: string]> = {
  learn_read_target: ['changed_since', 'Someone changed this since you opened it. Reload the page.'],
  learn_submission_closed: ['closed', 'The last time to hand in has passed.'],
  learn_submission_not_open: ['not_open', 'Nothing is handed in for this homework.'],
  learn_submission_returned: ['already_returned', 'Your teacher has already returned this.'],
  learn_submission_erased: ['erased', ERASED],
  // Two hand-ins at the same moment: the second one lost, at the index or, once the first is stored, at the guard.
  learn_submission_attempt: ['changed_since', 'Someone changed this since you opened it. Reload the page.'],
  learn_submissions_attempt: ['changed_since', 'Someone changed this since you opened it. Reload the page.'],
}

export async function refusing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    const found = REFUSALS[(e as { cause?: { constraint?: string } }).cause?.constraint ?? '']
    if (found) throw new LearnError(409, ...found)
    throw e
  }
}

export function tenantOf(actor: Actor): string {
  if (!actor.institutionId) throw new LearnError(400, 'no_institution', 'An institution is required.')
  return actor.institutionId
}
export const isAdmin = (role: Role) => role === 'institution_admin' || role === 'super_admin'
export const who = (actor: Actor, institutionId: string) => ({ institutionId, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: MODULE })

export type Target = { kind: 'class'; offeringId: string } | { kind: 'section'; sectionId: string }

export const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/** `offering:<uuid>` or `section:<uuid>`; anything else is 404 no_such_class. */
export function parseTarget(value: string): Target {
  const match = new RegExp(`^(offering|section):(${UUID})$`, 'i').exec(value)
  if (!match) throw noClass()
  return match[1] === 'offering' ? { kind: 'class', offeringId: match[2]! } : { kind: 'section', sectionId: match[2]! }
}

export const targetText = (t: Target) => (t.kind === 'class' ? `offering:${t.offeringId}` : `section:${t.sectionId}`)

/** The section of the target, or 404 when this institution has no such class. */
export async function sectionOf(tx: Tx, t: Target): Promise<string> {
  const found = await tx.execute<{ section_id: string }>(
    t.kind === 'class'
      ? sql`select section_id from academic_offerings where id = ${t.offeringId}`
      : sql`select id as section_id from academic_sections where id = ${t.sectionId}`,
  )
  if (!found.rows[0]) throw noClass()
  return found.rows[0].section_id
}

/**
 * D2711 and D2712, as one condition over the offering `o` (null for a diary), its section `s`, programme `p`, course
 * `c` and the person `u`: the offering's teacher, the class teacher, the head of the department that owns the course
 * or the programme, or an administrator.
 */
const teaches = sql`(u.role = 'institution_admin'
  or (u.role in ('faculty', 'hod') and (
    o.faculty_user_id = u.id or s.class_teacher_id = u.id
    or exists (select 1 from academic_departments d where d.hod_user_id = u.id and d.id in (c.department_id, p.department_id)))))`

/** May this person post to it (D2711, D2712)? Reads the role from `users`, never from the session. */
export async function teachesTarget(tx: Tx, actor: Actor, t: Target): Promise<boolean> {
  // A super admin belongs to no institution and has no row in the tenant: the class only has to exist.
  if (actor.role === 'super_admin') return sectionOf(tx, t).then(() => true, () => false)
  const from =
    t.kind === 'class'
      ? sql`academic_offerings o
          join academic_sections s on s.id = o.section_id
          join academic_programs p on p.id = s.program_id
          join academic_courses c on c.id = o.course_id
          join users u on u.id = ${actor.id} and u.institution_id = o.institution_id and u.erased_at is null
          where o.id = ${t.offeringId}`
      : sql`academic_sections s
          join academic_programs p on p.id = s.program_id
          join users u on u.id = ${actor.id} and u.institution_id = s.institution_id and u.erased_at is null
          left join academic_offerings o on false
          left join academic_courses c on false
          where s.id = ${t.sectionId}`
  const found = await tx.execute(sql`select 1 from ${from} and ${teaches}`)
  return found.rows.length > 0
}

export interface Choice { value: string; label: string }

/** Every class this person may post to, current term first; `more` when there are over 300. */
export async function classList(actor: Actor): Promise<{ choices: Choice[]; more: boolean }> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const all = actor.role === 'super_admin'
    const me = all ? sql`` : sql`join users u on u.id = ${actor.id} and u.institution_id = s.institution_id and u.erased_at is null`
    const may = all ? sql`true` : teaches
    const found = await tx.execute<Choice & Record<string, unknown>>(sql`
      select value, label from (
        select 'offering:' || o.id as value,
               c.code || ' ' || c.title || ', ' || p.code || ' ' || s.label || ' (' || t.code || ')' as label,
               case when current_date between t.starts_on and t.ends_on then 0 else 1 end as rank, t.starts_on -- locale-ok: P2-30 cut b, the server day only ranks terms
          from academic_offerings o
          join academic_sections s on s.id = o.section_id
          join academic_programs p on p.id = s.program_id
          join academic_courses c on c.id = o.course_id
          join academic_terms t on t.id = o.term_id
          ${me}
         where ${may}
        union all
        select 'section:' || s.id, p.code || ' ' || s.label || ', class diary', 0, null
          from academic_sections s
          join academic_programs p on p.id = s.program_id
          ${me}
          left join academic_offerings o on false
          left join academic_courses c on false
         where s.school_promoted_at is null and ${may}
      ) choices
      order by rank, starts_on desc nulls last, label, value
      limit 301`)
    const choices = found.rows.map(({ value, label }) => ({ value, label }))
    return { choices: choices.slice(0, 300), more: choices.length > 300 }
  })
}

export async function classChoices(actor: Actor): Promise<Choice[]> {
  return (await classList(actor)).choices
}

/** The space of the target, made on first use. */
export async function spaceFor(tx: Tx, actor: Actor, t: Target): Promise<string> {
  const column = sql.raw(t.kind === 'class' ? 'offering_id' : 'section_id')
  const id = t.kind === 'class' ? t.offeringId : t.sectionId
  // Waits on the unique index while another transaction makes the same space; the next statement then sees it.
  await tx.execute(sql`insert into learn_spaces (institution_id, kind, ${column}, created_by)
    values (${tenantOf(actor)}, ${t.kind}, ${id}, ${actor.role === 'super_admin' ? null : actor.id})
    on conflict do nothing`)
  const found = await tx.execute<{ id: string }>(sql`select id from learn_spaces where ${column} = ${id}`)
  return found.rows[0]!.id
}

export type PostRow = {
  id: string
  kind: 'homework' | 'diary'
  title: string
  body: string
  linkUrl: string | null
  forDate: string
  dueAt: Date | null
  timeZone: string
  revision: number
  withdrawnAt: Date | null
  accepts: 'none' | 'text' | 'file' | 'text_or_file'
  cutoffAt: Date | null
  sectionId: string
  target: Target
}

/** The post with its section and target; 404 no_such_post when absent. */
export async function loadPost(tx: Tx, id: string, lock: boolean | 'share' = false): Promise<PostRow> {
  if (!new RegExp(`^${UUID}$`, 'i').test(id)) throw noPost()
  // Locked first, then read: the read is a new statement, so it sees what a waited-for change left.
  // Shared: many pupils hand in at once without waiting for each other, and a teacher's change still waits for them.
  if (lock) await tx.execute(sql`select 1 from learn_posts where id = ${id} ${sql.raw(lock === 'share' ? 'for share' : 'for update')}`)
  const found = await tx.execute<Record<string, string | number | null>>(sql`
    select p.id, p.kind, p.title, p.body, p.link_url, p.for_date::text as for_date, p.due_at, p.time_zone, p.revision,
           p.withdrawn_at, p.accepts, p.cutoff_at, s.offering_id, coalesce(s.section_id, o.section_id) as section_id
      from learn_posts p
      join learn_spaces s on s.id = p.space_id
      left join academic_offerings o on o.id = s.offering_id
     where p.id = ${id}`)
  const r = found.rows[0]
  if (!r) throw noPost()
  return {
    id: r.id as string,
    kind: r.kind as PostRow['kind'],
    title: r.title as string,
    body: r.body as string,
    linkUrl: r.link_url as string | null,
    forDate: r.for_date as string,
    dueAt: r.due_at === null ? null : new Date(r.due_at as string),
    timeZone: r.time_zone as string,
    revision: r.revision as number,
    withdrawnAt: r.withdrawn_at === null ? null : new Date(r.withdrawn_at as string),
    accepts: r.accepts as PostRow['accepts'],
    cutoffAt: r.cutoff_at === null ? null : new Date(r.cutoff_at as string),
    sectionId: r.section_id as string,
    target: r.offering_id ? { kind: 'class', offeringId: r.offering_id as string } : { kind: 'section', sectionId: r.section_id as string },
  }
}

/**
 * A refusal that belongs to one field: the host reopens the form and marks that field, which it does only for a
 * validation error. It does not put back what was typed.
 */
export const fieldError = (field: string, message: string) => new ZodError([{ code: 'custom', path: [field], message, input: undefined }])

/**
 * https only, a host with a dot, no user name or password; else a refusal of `link`. The address comes back encoded,
 * which is what a `Location` header can carry, and it is that form that is at most 2,000 characters.
 */
export function safeLink(value: string): string {
  const bad = fieldError('link', 'The link must start with https:// and name a website, in at most 2,000 characters.')
  if ( !value.startsWith('https://') || /[\s\\]|\p{Cc}/u.test(value)) throw bad
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw bad
  }
  if (url.username || url.password || !url.hostname.slice(0, -1).includes('.') || url.href.length > 2000) throw bad
  return url.href
}

let zones: string[] | undefined

/** `UTC` and every named zone of the database that this process understands (D2722); read once. */
export async function zoneChoices(tx: Tx): Promise<Choice[]> {
  if (!zones) {
    const found = await tx.execute<{ name: string }>(sql`select name from pg_timezone_names order by name`)
    zones = ['UTC', ...found.rows.map((r) => r.name).filter((name) => {
      if (!name.includes('/') || /^(posix|right|Etc)\//.test(name)) return false
      try {
        return Boolean(assertZone(name))
      } catch {
        return false
      }
    })]
  }
  return zones.map((value) => ({ value, label: value }))
}
