import { sql, type SQL } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { cursorColumn, finishPage, keyset, orderKeys, readPage, searchAny, type Page, type PageRequest, type SortSpec } from '@campusos/module-framework'
import { notify } from '@campusos/module-notices/api'
import { fieldError, LearnError, MODULE, safeLink, tenantOf, UUID, who, type Actor, type Choice, type Tx } from './core'
import { learnKeys } from '../schema'
import { addTrainingSchema, assignPeopleSchema, assignSchema, cancelEnrolmentsSchema, changeTrainingSchema, closeTrainingSchema, finishTrainingSchema, recordTrainingSchema, trainingIdSchema } from './schemas'

/**
 * Staff training (P2-39 g). Every "today" here is `public.campusos_today()`, the institution's day.
 */
export type Done = Promise<{ id: string; notice: string }>

/** At most this many in one group (and one call). */
export const MAX_PEOPLE = 5000
/** At most this many choices of who to assign. */
export const MAX_GROUPS = 300

export const noTraining = () => new LearnError(404, 'no_such_training', 'No such training.')
const closed = () => new LearnError(409, 'training_closed', 'This training is closed.')
const notOpen = () => new LearnError(409, 'not_open', 'An entry you chose is already finished or cancelled. Reload the page.')
const noLongerStaff = () => new LearnError(409, 'no_longer_staff', 'Someone you chose is no longer staff. Search again.')
const changedSince = () => new LearnError(409, 'changed_since', 'Someone changed this since you opened it. Reload the page.')
const forbidden = () => new LearnError(403, 'forbidden', 'Not permitted.')

const ADMINS = ['institution_admin', 'super_admin']

/** Administrators only; for an institution's own, the row in `users` decides and not the session. */
export async function requireAdmin(tx: Tx, actor: Actor): Promise<void> {
  if (!ADMINS.includes(actor.role)) throw forbidden()
  if (actor.role === 'super_admin') return
  const found = await tx.execute(sql`select 1 from users where id = ${actor.id} and institution_id = ${tenantOf(actor)}
    and role = 'institution_admin' and erased_at is null`)
  if (found.rows.length === 0) throw forbidden()
}

const actorIdOf = (actor: Actor) => (actor.role === 'super_admin' ? null : actor.id)

export async function todayOf(tx: Tx): Promise<string> {
  return (await tx.execute<{ day: string }>(sql`select public.campusos_today()::text as day`)).rows[0]!.day
}

export const dayFrom = (day: string, offset: number) => new Date(Date.parse(day) + offset * 86_400_000).toISOString().slice(0, 10) // locale-ok: arithmetic on the institution's day, already a date

/** Has the institution `hr` on, with its table there. */
export async function hrOn(tx: Tx, tenant: string): Promise<boolean> {
  const [at] = (await tx.execute<{ on: boolean }>(sql`select exists(select 1 from institution_modules where institution_id = ${tenant} and module_id = 'hr' and enabled)
    and to_regclass('public.hr_staff') is not null as on`)).rows
  return Boolean(at?.on)
}

const staffLogin = sql`('institution_admin', 'hod', 'faculty', 'accounts_staff', 'library_staff', 'hostel_staff')`

/**
 * Who is staff today (D2950), as columns staff_id, user_id, name, label, department, designation, for use as a subquery.
 * `name` is what a training record keeps; `label` may show a nameless login's address, and is for the search only.
 * With `hr` on: every staff record that has begun and not ended, and every staff login without one.
 */
export async function people(tx: Tx, tenant: string): Promise<SQL> {
  const hr = await hrOn(tx, tenant)
  const logins = sql`select null::uuid as staff_id, u.id as user_id, coalesce(left(nullif(btrim(u.name), ''), 200), 'Staff member without a name') as name, left(coalesce(nullif(btrim(u.name), ''), u.email), 200) as label, ''::text as department, ''::text as designation
    from users u where u.institution_id = ${tenant} and u.erased_at is null and u.role in ${staffLogin}`
  if (!hr) return logins
  return sql`select s.id as staff_id, u.id as user_id, left(btrim(s.name), 200) as name, left(btrim(s.name), 200) as label, coalesce(btrim(s.department), '') as department, coalesce(btrim(s.designation), '') as designation
    from hr_staff s
    left join users u on u.id = s.user_id and u.institution_id = s.institution_id and u.erased_at is null and u.role not in ('student', 'parent', 'pending')
   where s.institution_id = ${tenant} and s.joined_on <= public.campusos_today() and (s.left_on is null or s.left_on >= public.campusos_today()) and btrim(s.name) <> ''
  union all
  ${logins} and not exists (select 1 from hr_staff s where s.institution_id = ${tenant} and s.user_id = u.id)`
}

interface Training { title: string; body: string; linkUrl: string | null; finish: 'self' | 'recorded'; days: number; revision: number; closed: boolean }

/** The training, or 404; `lock` makes two changes take turns. */
export async function loadTraining(tx: Tx, id: string, lock = false): Promise<Training> {
  if (lock) await tx.execute(sql`select 1 from learn_trainings where space_id = ${id} for update`)
  const [r] = (await tx.execute<Record<string, unknown>>(sql`
    select s.title, t.body, t.link_url, t.finish, t.days, t.revision, t.closed_at
      from learn_trainings t join learn_spaces s on s.id = t.space_id where t.space_id = ${id}`)).rows
  if (!r) throw noTraining()
  return { title: r.title as string, body: r.body as string, linkUrl: r.link_url as string | null, finish: r.finish as Training['finish'], days: r.days as number, revision: r.revision as number, closed: r.closed_at !== null }
}

/** What the audit log keeps of a version: the only place that shows which text somebody confirmed. */
const version = (t: { title: string; body: string; linkUrl: string | null }, revision: number) => ({ title: t.title, text: t.body, link: t.linkUrl, version: revision })

export async function addTraining(actor: Actor, input: unknown): Done {
  const data = addTrainingSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    const link = data.link ? safeLink(data.link) : null
    const { value } = await withIdempotencyKey(
      tx,
      learnKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'training', key: actor.idempotencyKey, request: data },
      async () => {
        const [space] = (await tx.execute<{ id: string }>(sql`insert into learn_spaces (institution_id, kind, title, created_by)
          values (${tenant}, 'training', ${data.title}, ${actorIdOf(actor)}) returning id`)).rows
        const id = space!.id
        await tx.execute(sql`insert into learn_trainings (space_id, institution_id, body, link_url, finish, days)
          values (${id}, ${tenant}, ${data.body}, ${link}, ${data.finish}, ${data.days})`)
        await audit(tx, { ...who(actor, tenant), action: 'learning.training_added', entity: 'learn_trainings', entityId: id, reason: 'training added', detail: version({ title: data.title, body: data.body, linkUrl: link }, 1) })
        return { id, notice: 'Training added.' }
      },
      async (id) => ({ id, notice: 'Training added.' }),
    )
    return value
  })
}

export async function changeTraining(actor: Actor, input: unknown): Done {
  const data = changeTrainingSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    const was = await loadTraining(tx, data.trainingId, true)
    if (was.closed) throw closed()
    if (was.revision !== data.revision || was.finish !== data.wasFinish || was.days !== data.wasDays) throw changedSince()
    const linkUrl = data.link ? safeLink(data.link) : null
    const next = { title: data.title, body: data.body, linkUrl }
    const retitled = data.title !== was.title
    if (retitled) await tx.execute(sql`update learn_spaces set title = ${data.title} where id = ${data.trainingId}`)
    // The database raises the version with the text or the link; the title lives in the space, so it is asked for here.
    const [now] = (await tx.execute<{ revision: number }>(sql`update learn_trainings set body = ${data.body}, link_url = ${linkUrl},
      finish = ${data.finish}, days = ${data.days}, revision = revision + ${retitled ? 1 : 0} where space_id = ${data.trainingId} returning revision`)).rows
    await audit(tx, { ...who(actor, tenant), action: 'learning.training_changed', entity: 'learn_trainings', entityId: data.trainingId, reason: 'training changed', detail: { before: { ...version(was, was.revision), finish: was.finish, days: was.days }, after: { ...version(next, now!.revision), finish: data.finish, days: data.days } } })
    return { id: data.trainingId, notice: 'Saved.' }
  })
}

export async function closeTraining(actor: Actor, input: unknown): Done {
  const data = closeTrainingSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    if ((await loadTraining(tx, data.trainingId, true)).closed) throw closed()
    await tx.execute(sql`update learn_trainings set closed_at = now() where space_id = ${data.trainingId}`)
    const gone = await tx.execute(sql`update learn_enrolments set cancelled_at = now(), cancel_reason = ${data.reason}
      where training_id = ${data.trainingId} and completed_on is null and cancelled_at is null returning id`)
    await audit(tx, { ...who(actor, tenant), action: 'learning.training_closed', entity: 'learn_trainings', entityId: data.trainingId, reason: data.reason, detail: { cancelled: gone.rows.length } })
    return { id: data.trainingId, notice: 'Training closed.' }
  })
}

/** `Everybody (42)`, then each department and each designation with its number, in its most frequent spelling. */
export async function groupChoices(actor: Actor): Promise<Choice[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    const all = await people(tx, tenant)
    const found = await tx.execute<{ kind: string; value: string; label: string; n: number }>(sql`
      with p as (${all})
      select * from (
        select 'all' as kind, '' as value, '' as label, count(*)::int as n from p
        union all
        select 'department', lower(department), mode() within group (order by department), count(*)::int from p where department <> '' and length(department) <= 200 group by 2
        union all
        select 'designation', lower(designation), mode() within group (order by designation), count(*)::int from p where designation <> '' and length(designation) <= 200 group by 2
      ) g where n > 0 order by kind <> 'all', kind, value limit ${MAX_GROUPS}`)
    const WORD: Record<string, string> = { department: 'Department', designation: 'Designation' }
    return found.rows.map((g) => (g.kind === 'all'
      ? { value: 'all', label: `Everybody (${g.n})` }
      : { value: `${g.kind}:${g.value}`, label: `${WORD[g.kind]}: ${g.label} (${g.n})` }))
  })
}

type Group = { kind: 'all' | 'department' | 'designation'; value: string }

function parseGroup(group: string): Group {
  if (group === 'all') return { kind: 'all', value: '' }
  const at = group.indexOf(':')
  const kind = group.slice(0, at)
  if (at < 0 || (kind !== 'department' && kind !== 'designation') || at === group.length - 1) throw noGroup()
  return { kind, value: group.slice(at + 1) }
}
const noGroup = () => new LearnError(400, 'no_such_group', 'Nobody is in this group.')

const inGroup = (g: Group) => (g.kind === 'all' ? sql`true` : g.kind === 'department' ? sql`lower(p.department) = ${g.value}` : sql`lower(p.designation) = ${g.value}`)

/** `again`: only who has it open is left out. `first`: and who finished it. `new`: and who was ever taken off it. */
type Mode = 'again' | 'first' | 'new'

type Made = { id: string; user_id: string | null }

async function enrol(tx: Tx, actor: Actor, trainingId: string, source: SQL, where: SQL, dueOn: string, mode: Mode): Promise<Made[]> {
  const held = mode === 'again' ? sql`e.completed_on is null and e.cancelled_at is null` : mode === 'first' ? sql`e.cancelled_at is null` : sql`true`
  return (await tx.execute<Made>(sql`
    insert into learn_enrolments (institution_id, training_id, staff_id, user_id, person_name, due_on, assigned_by)
    with held as materialized (select e.staff_id, e.login from ${await entries(tx)} e where e.training_id = ${trainingId} and ${held})
    select ${tenantOf(actor)}, ${trainingId}, p.staff_id, p.user_id, p.name, ${dueOn}::date, ${actor.id}
      from (${source}) p
     where ${where}
       and not exists (select 1 from held h where h.staff_id = p.staff_id)
       and not exists (select 1 from held h where h.login = p.user_id)
     order by p.name, p.staff_id, p.user_id
    on conflict do nothing
    returning id, user_id`)).rows
}

/**
 * Before anybody is enrolled: an open entry lets go of a login its staff record no longer has, and an entry made
 * before the person had a login gets it, unless that login has an open entry of its own.
 */
async function linkLogins(tx: Tx, tenant: string, trainingId: string): Promise<void> {
  if (!(await staffTable(tx))) return
  await tx.execute(sql`update learn_enrolments e set user_id = null from hr_staff s
    where e.training_id = ${trainingId} and e.staff_id = s.id and e.completed_on is null and e.cancelled_at is null
      and e.user_id is not null and e.user_id is distinct from s.user_id`)
  if (!(await hrOn(tx, tenant))) return
  await tx.execute(sql`update learn_enrolments e set user_id = u.id
    from hr_staff s
    join users u on u.id = s.user_id and u.institution_id = s.institution_id and u.erased_at is null and u.role not in ('student', 'parent', 'pending')
   where e.training_id = ${trainingId} and e.staff_id = s.id and e.user_id is null and e.cancelled_at is null
     and not exists (select 1 from learn_enrolments o where o.training_id = e.training_id and o.user_id = u.id and o.completed_on is null and o.cancelled_at is null)`)
}

const count = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`

/** Tell those who have one, keep the count in the audit log, and say what happened. */
async function finishAssigning(tx: Tx, actor: Actor, trainingId: string, made: Made[], group: string): Promise<string> {
  const tenant = tenantOf(actor)
  if (made.length === 0) return 'Nobody new. Everyone in this group has it already.'
  const told = await tx.execute<{ user_id: string }>(sql`select distinct user_id from learn_enrolments
    where id in (${sql.join(made.map((m) => sql`${m.id}::uuid`), sql`, `)}) and user_id is not null`)
  await notify(tx, tenant, {
    moduleId: MODULE,
    userIds: told.rows.map((r) => r.user_id),
    title: 'New training',
    body: 'You have a training to do. Open your training list to see it.',
    link: '/m/learning/training',
  })
  await audit(tx, { ...who(actor, tenant), action: 'learning.training_assigned', entity: 'learn_trainings', entityId: trainingId, reason: 'training assigned', detail: { group, count: made.length } })
  const without = made.length - told.rows.length
  return `Assigned to ${count(made.length)}.${without === 0 ? '' : ` ${without} of them ${without === 1 ? 'has' : 'have'} no login; the office records them.`}`
}

/** The locked training, open: two administrators take turns. */
async function openTraining(tx: Tx, trainingId: string): Promise<Training> {
  const t = await loadTraining(tx, trainingId, true)
  if (t.closed) throw closed()
  return t
}

const keyed = (tx: Tx, actor: Actor, operation: string, request: unknown, run: () => Promise<{ id: string; notice: string }>) =>
  withIdempotencyKey(tx, learnKeys, { institutionId: tenantOf(actor), actorId: actor.id, operation, key: actor.idempotencyKey, request }, run, async (id) => ({ id, notice: 'Saved.' }))
    .then((r) => r.value)

/** A group, now; with `later` it is stored, so that somebody who joins it is added. `group: 'new'` is `addNewPeople`. */
export async function assign(actor: Actor, input: unknown): Done {
  const data = assignSchema.parse(input)
  if (data.group === 'new') return addNewPeople(actor, { trainingId: data.trainingId })
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    return keyed(tx, actor, 'assign', data, async () => {
      await openTraining(tx, data.trainingId)
      const group = parseGroup(data.group)
      const today = await todayOf(tx)
      if (!data.dueOn || data.dueOn < today || data.dueOn > dayFrom(today, 366)) throw fieldError('dueOn', 'Choose a day from today to a year ahead.')
      const all = await people(tx, tenant)
      const [size] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from (${all}) p where ${inGroup(group)}`)).rows
      if (size!.n > MAX_PEOPLE) throw new LearnError(409, 'too_many_people', 'One training can be assigned to at most 5,000 people at once.')
      if (size!.n === 0) throw noGroup()
      await linkLogins(tx, tenant, data.trainingId)
      const made = await enrol(tx, actor, data.trainingId, all, inGroup(group), data.dueOn, data.again === 'yes' ? 'again' : 'first')
      let stopped = false
      if (data.later === 'yes') {
        await tx.execute(sql`insert into learn_training_groups (institution_id, training_id, kind, value)
          values (${tenant}, ${data.trainingId}, ${group.kind}, ${group.value}) on conflict do nothing`)
      } else {
        const gone = await tx.execute(sql`delete from learn_training_groups where training_id = ${data.trainingId} and kind = ${group.kind} and value = ${group.value} returning kind`)
        stopped = gone.rows.length > 0
      }
      const notice = await finishAssigning(tx, actor, data.trainingId, made, group.kind)
      return { id: data.trainingId, notice: stopped ? `${notice} People who join this group later are no longer added.` : notice }
    })
  })
}

/** Single people, due after the training's days; all of them must be staff, or nobody is added. */
export async function assignPeople(actor: Actor, input: unknown): Done {
  const data = assignPeopleSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    return keyed(tx, actor, 'assign-people', data, async () => {
      const t = await openTraining(tx, data.trainingId)
      const of = (prefix: string) => data.ids.filter((i) => i.startsWith(prefix)).map((i) => i.slice(prefix.length))
      const list = (values: string[]) => sql`array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`
      const staffIds = of('staff:')
      const userIds = of('user:')
      const chosen = sql`(${staffIds.length ? sql`p.staff_id::text = any(${list(staffIds)})` : sql`false`} or ${userIds.length ? sql`p.user_id = any(${list(userIds)})` : sql`false`})`
      const all = await people(tx, tenant)
      const found = (await tx.execute<{ staff_id: string | null; user_id: string | null }>(sql`select p.staff_id, p.user_id from (${all}) p where ${chosen}`)).rows
      const known = new Set(found.flatMap((p) => [p.staff_id && `staff:${p.staff_id}`, p.user_id && `user:${p.user_id}`]))
      if (data.ids.some((i) => !known.has(i))) throw noLongerStaff()
      await linkLogins(tx, tenant, data.trainingId)
      const made = await enrol(tx, actor, data.trainingId, all, chosen, dayFrom(await todayOf(tx), t.days), 'again')
      return { id: data.trainingId, notice: await finishAssigning(tx, actor, data.trainingId, made, 'single people') }
    })
  })
}

/** Whoever is in a stored group and was never enrolled (D2952). */
export async function addNewPeople(actor: Actor, input: unknown): Done {
  const data = trainingIdSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    return keyed(tx, actor, 'add-new', data, async () => {
      const t = await openTraining(tx, data.trainingId)
      const due = dayFrom(await todayOf(tx), t.days)
      const all = await people(tx, tenant)
      const groups = (await tx.execute<Group & Record<string, unknown>>(sql`select kind, value from learn_training_groups where training_id = ${data.trainingId} order by kind, value`)).rows
      const made: Made[] = []
      await linkLogins(tx, tenant, data.trainingId)
      for (const g of groups) made.push(...await enrol(tx, actor, data.trainingId, all, inGroup(g), due, 'new'))
      return { id: data.trainingId, notice: await finishAssigning(tx, actor, data.trainingId, made, 'stored groups') }
    })
  })
}


export type TrainingState = 'open' | 'overdue' | 'done' | 'cancelled' | 'left'
export const STATE_WORDS: Record<TrainingState, string> = { open: 'Open', overdue: 'Overdue', done: 'Done', left: 'Left', cancelled: 'Cancelled' }

/** Is the staff table there at all, whether or not `hr` is on. */
async function staffTable(tx: Tx): Promise<boolean> {
  return (await tx.execute<{ there: boolean }>(sql`select to_regclass('public.hr_staff') is not null as there`)).rows[0]!.there
}

/**
 * The entries with `login`, whose each one is today (NEW-2417, 2418; `learn_entries_of` in the database): where there
 * is a staff record its present login decides, and `user_id` counts without one. A record that has no login any more
 * leaves its finished and cancelled entries with `user_id`, but not an open one (NEW-2475).
 */
async function entries(tx: Tx): Promise<SQL> {
  return (await staffTable(tx))
    ? sql`(select e.*, case when s.id is null or (s.user_id is null and (e.completed_on is not null or e.cancelled_at is not null)) then e.user_id else s.user_id end as login from learn_enrolments e left join hr_staff s on s.id = e.staff_id)`
    : sql`(select e.*, e.user_id as login from learn_enrolments e)`
}

/**
 * The state, computed when read (D2954), over an entry `e` and the staff of today `people`: cancelled, done, left,
 * overdue, open. Without `hr` nothing is known about somebody named only by a staff record, so they are not "left".
 */
const stateOf = (hr: boolean) => sql`case
  when e.cancelled_at is not null then 'cancelled'
  when e.completed_on is not null then 'done'
  when ${hr ? sql`true` : sql`not (e.login is null and e.staff_id is not null)`}
   and not exists (select 1 from people p where p.staff_id = e.staff_id)
   and not exists (select 1 from people p where p.user_id = e.login) then 'left'
  when e.due_on < public.campusos_today() then 'overdue'
  else 'open' end`

/** The entries `e` of one login, by the rule of `entries`. */
async function ownedBy(tx: Tx, userId: string): Promise<SQL> {
  return (await staffTable(tx))
    ? sql`(e.staff_id in (select s.id from hr_staff s where s.user_id = ${userId})
        or (e.user_id = ${userId} and not exists (select 1 from hr_staff s where s.id = e.staff_id
          and (s.user_id is not null or (e.completed_on is null and e.cancelled_at is null)))))`
    : sql`e.user_id = ${userId}`
}

export type MyTraining = { enrolmentId: string; trainingId: string; title: string; dueOn: string; completedOn: string | null; note: string | null; state: TrainingState }

/** The person's own, open ones first by due day, then finished ones, newest first. */
export async function myTrainings(actor: Actor): Promise<MyTraining[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const found = await tx.execute<MyTraining & Record<string, unknown>>(sql`
      with people as materialized (${await people(tx, tenant)})
      select e.id as "enrolmentId", e.training_id as "trainingId", s.title, e.due_on::text as "dueOn", e.completed_on::text as "completedOn", e.note, ${stateOf(await hrOn(tx, tenant))} as state
        from ${await entries(tx)} e join learn_spaces s on s.id = e.training_id
       where ${await ownedBy(tx, actor.id)} and e.cancelled_at is null
       order by e.completed_on is not null, case when e.completed_on is null then e.due_on end, e.completed_on desc, s.title, e.id
       limit 100`)
    return found.rows
  })
}

export type TrainingView = {
  trainingId: string
  title: string
  body: string
  linkHost: string | null
  finish: 'self' | 'recorded'
  revision: number
  days: number
  closed: boolean
  /** The reader's own entry, the open one first; `null` for an administrator without one. */
  entry: { id: string; dueOn: string; completedOn: string | null; state: TrainingState } | null
}

/** The training and the reader's own entry, or 404: administrators, and whoever has an entry that is not cancelled. */
async function readTraining(tx: Tx, actor: Actor, id: string) {
  if (!new RegExp(`^${UUID}$`, 'i').test(id)) throw noTraining()
  const tenant = tenantOf(actor)
  const training = await loadTraining(tx, id)
  const [entry] = (await tx.execute<NonNullable<TrainingView['entry']> & Record<string, unknown>>(sql`
    with people as materialized (${await people(tx, tenant)})
    select e.id, e.due_on::text as "dueOn", e.completed_on::text as "completedOn", ${stateOf(await hrOn(tx, tenant))} as state
      from ${await entries(tx)} e
     where e.training_id = ${id} and ${await ownedBy(tx, actor.id)} and e.cancelled_at is null
     order by e.completed_on is not null, e.completed_on desc, e.id limit 1`)).rows
  if (!entry && !(await requireAdmin(tx, actor).then(() => true, () => false))) throw noTraining()
  return { training, entry: entry ?? null }
}

export async function trainingView(actor: Actor, trainingId: string): Promise<TrainingView> {
  return withTenant(tenantOf(actor), async (tx) => {
    const { training, entry } = await readTraining(tx, actor, trainingId)
    const { title, body, finish, revision, days, closed, linkUrl } = training
    return { trainingId, title, body, finish, revision, days, closed, linkHost: linkUrl ? new URL(linkUrl).host : null, entry }
  })
}

export async function openTrainingLink(actor: Actor, trainingId: string): Promise<Response> {
  return withTenant(tenantOf(actor), async (tx) => {
    const { training } = await readTraining(tx, actor, trainingId)
    if (!training.linkUrl) throw noTraining()
    return new Response(null, { status: 303, headers: { location: training.linkUrl, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' } })
  })
}

/** "I have finished", once, on the version of the text the person has seen (D2955). */
export async function finishTraining(actor: Actor, input: unknown): Done {
  const data = finishTrainingSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => keyed(tx, actor, 'finish', data, async () => {
    const mine = await ownedBy(tx, actor.id)
    const [found] = (await tx.execute<{ training_id: string }>(sql`select e.training_id from learn_enrolments e where e.id = ${data.enrolmentId} and ${mine}`)).rows
    if (!found) throw noTraining()
    // The training first and shared, so that a change of its text waits, then the entry: the order closing takes.
    await tx.execute(sql`select 1 from learn_trainings where space_id = ${found.training_id} for share`)
    const training = await loadTraining(tx, found.training_id)
    // Every open entry of this person here (NEW-2419): an entry by login and one by staff record can both be theirs.
    const open = (await tx.execute<{ id: string }>(sql`select e.id from learn_enrolments e
      where e.training_id = ${found.training_id} and ${mine} and e.completed_on is null and e.cancelled_at is null order by e.id for update of e`)).rows.map((r) => r.id)
    if (training.finish === 'recorded') throw new LearnError(409, 'recorded_only', 'The office records this training. Ask your administrator.')
    if (!open.includes(data.enrolmentId)) throw notOpen()
    if (training.revision !== data.revision) throw changedSince()
    await tx.execute(sql`update learn_enrolments set completed_on = public.campusos_today(), source = 'self', completed_revision = ${training.revision},
      user_id = ${actor.id} where id in ${byId(open)}`)
    for (const id of open) await audit(tx, { ...who(actor, tenant), action: 'learning.training_finished', entity: 'learn_enrolments', entityId: id, reason: 'training finished', detail: { trainingId: found.training_id, version: training.revision } })
    return { id: found.training_id, notice: 'Recorded. Thank you.' }
  }))
}

const byId = (ids: string[]) => sql`(${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`

/** Before any entry, as closing and finishing do: the training, shared, in id order (NEW-2420). */
const shareTrainings = (tx: Tx, which: SQL) => tx.execute(sql`select 1 from learn_trainings where space_id in (${which}) order by space_id for share`)

/** The office records who did it; one row that is not open saves nothing. */
export async function recordTraining(actor: Actor, input: unknown): Done {
  const data = recordTrainingSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    return keyed(tx, actor, 'record', data, async () => {
      await shareTrainings(tx, sql`${data.trainingId}::uuid`)
      await loadTraining(tx, data.trainingId)
      const today = await todayOf(tx)
      if (data.completedOn > today || data.completedOn < dayFrom(today, -366)) throw fieldError('completedOn', 'Choose a day within the last year.')
      const ids = [...new Set(data.rows.filter((r) => r.done).map((r) => r.enrolmentId))]
      if (ids.length === 0) return { id: data.trainingId, notice: 'Nobody was ticked.' }
      // Every other open entry here of the people ticked is finished with theirs, as for the person (NEW-2478).
      // One lock over both, in id order.
      const others = (await tx.execute<{ id: string }>(sql`select o.id from ${await entries(tx)} c
        join ${await entries(tx)} o on o.training_id = c.training_id and o.login = c.login
        where c.id in ${byId(ids)} and c.training_id = ${data.trainingId} and o.completed_on is null and o.cancelled_at is null`)).rows
      const locked = (await tx.execute<{ id: string }>(sql`select id from learn_enrolments
        where id in ${byId([...ids, ...others.map((r) => r.id)])} and training_id = ${data.trainingId} and completed_on is null and cancelled_at is null
        order by id for update`)).rows.map((r) => r.id)
      if (ids.some((id) => !locked.includes(id.toLowerCase()))) throw notOpen()
      await tx.execute(sql`update learn_enrolments e set completed_on = ${data.completedOn}::date, source = 'recorded', completed_revision = t.revision,
        note = ${data.note || null}, recorded_by = ${actor.id} from learn_trainings t where t.space_id = e.training_id and e.id in ${byId(locked)}`)
      await audit(tx, { ...who(actor, tenant), action: 'learning.training_recorded', entity: 'learn_trainings', entityId: data.trainingId, reason: 'training recorded', detail: { count: ids.length, day: data.completedOn, entries: locked } })
      return { id: data.trainingId, notice: `Recorded for ${count(ids.length)}.` }
    })
  })
}

/** Takes people off, or takes a wrong record back: the row stays, with the reason. */
export async function cancelEnrolments(actor: Actor, input: unknown): Done {
  const data = cancelEnrolmentsSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    return keyed(tx, actor, 'cancel', data, async () => {
      const ids = [...new Set(data.ids)]
      await shareTrainings(tx, sql`select training_id from learn_enrolments where id in ${byId(ids)}`)
      const found = await tx.execute<{ training_id: string }>(sql`select training_id from learn_enrolments where id in ${byId(ids)} and cancelled_at is null order by id for update`)
      if (found.rows.length !== ids.length) throw notOpen()
      await tx.execute(sql`update learn_enrolments set cancelled_at = now(), cancel_reason = ${data.reason} where id in ${byId(ids)}`)
      await audit(tx, { ...who(actor, tenant), action: 'learning.training_cancelled', entity: 'learn_enrolments', entityId: ids[0]!, reason: 'entries cancelled', detail: { ids } })
      return { id: found.rows[0]!.training_id, notice: `Cancelled for ${count(ids.length)}.` }
    })
  })
}

export type RegisterRow = {
  id: string
  name: string
  department: string
  designation: string
  assignedOn: string
  dueOn: string
  state: TrainingState
  completedOn: string | null
  by: string
  version: number | null
  note: string
}

const REGISTER_SORTS: SortSpec = {
  name: { dir: 'asc', keys: [{ sql: sql`r.name`, type: 'text' }, { sql: sql`r.id`, type: 'uuid' }] },
}
export const registerPage = (req: Request, prefix: string) => readPage(req, prefix, REGISTER_SORTS, 'name', 50)

/** Who must do it, by when, who did it and who says so; the host's `Export CSV` reads every page of it. */
export async function register(
  actor: Actor,
  trainingId: string,
  state: TrainingState | undefined,
  page: PageRequest,
): Promise<Page<RegisterRow> & { counts: Record<TrainingState, number> }> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    if (!new RegExp(`^${UUID}$`, 'i').test(trainingId)) throw noTraining()
    await loadTraining(tx, trainingId)
    const hr = await hrOn(tx, tenant)
    const base = sql`with people as materialized (${await people(tx, tenant)}),
      r as (
        select e.id, e.person_name as name,
               coalesce((select p.department from people p where p.staff_id = e.staff_id or p.user_id = e.login limit 1), '') as department,
               coalesce((select p.designation from people p where p.staff_id = e.staff_id or p.user_id = e.login limit 1), '') as designation,
               e.assigned_on::text as "assignedOn", e.due_on::text as "dueOn", e.completed_on::text as "completedOn",
               case e.source when 'self' then 'The person' when 'recorded' then coalesce((select u.name from users u where u.id = e.recorded_by), 'The office') else '' end as by,
               e.completed_revision as version, coalesce(e.cancel_reason, e.note, '') as note, ${stateOf(hr)} as state
          from ${await entries(tx)} e where e.training_id = ${trainingId}
      )`
    const keys = REGISTER_SORTS[page.sort]!.keys
    const where = sql.join([state ? sql`r.state = ${state}` : sql`true`, searchAny(page.q, [sql`r.name`]) ?? sql`true`], sql` and `)
    const found = await tx.execute<RegisterRow & { _cursor: string[] }>(sql`${base}
      select r.*, ${cursorColumn(keys)} as _cursor from r
       where ${where} and ${keyset(keys, page) ?? sql`true`}
       order by ${sql.join(orderKeys(keys, page.dir), sql`, `)} limit ${page.limit + 1}`)
    const [total] = (await tx.execute<{ n: number }>(sql`${base} select count(*)::int as n from r where ${where}`)).rows
    const counts: Record<TrainingState, number> = { open: 0, overdue: 0, done: 0, left: 0, cancelled: 0 }
    const by = await tx.execute<{ state: TrainingState; n: number }>(sql`${base} select state, count(*)::int as n from r group by state`)
    for (const row of by.rows) counts[row.state] = row.n
    return { ...finishPage(found.rows, page, total!.n), counts }
  })
}

export type TrainingRow = { id: string; title: string; people: number; done: number; overdue: number; closed: boolean }

/** Every training with how far it is, open ones first. */
export async function listTrainings(actor: Actor): Promise<TrainingRow[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    return (await tx.execute<TrainingRow & Record<string, unknown>>(sql`
      with people as materialized (${await people(tx, tenant)}),
      r as (select e.training_id, ${stateOf(await hrOn(tx, tenant))} as state from ${await entries(tx)} e)
      select t.space_id as id, s.title, count(r.state) filter (where r.state <> 'cancelled')::int as people,
             count(r.state) filter (where r.state = 'done')::int as done, count(r.state) filter (where r.state = 'overdue')::int as overdue,
             t.closed_at is not null as closed
        from learn_trainings t join learn_spaces s on s.id = t.space_id left join r on r.training_id = t.space_id
       group by t.space_id, s.title, t.closed_at, t.created_at
       order by closed, t.created_at desc, id`)).rows
  })
}

/** What a manager's page needs beside the register: the training, and the groups it was assigned to for later. */
export async function manageView(actor: Actor, trainingId: string): Promise<Training & { today: string; groups: string[] }> {
  return withTenant(tenantOf(actor), async (tx) => {
    await requireAdmin(tx, actor)
    if (!new RegExp(`^${UUID}$`, 'i').test(trainingId)) throw noTraining()
    const training = await loadTraining(tx, trainingId)
    const groups = (await tx.execute<Group & Record<string, unknown>>(sql`select kind, value from learn_training_groups where training_id = ${trainingId} order by kind, value`)).rows
    const word = { department: 'Department', designation: 'Designation' }
    return { ...training, today: await todayOf(tx), groups: groups.map((g) => (g.kind === 'all' ? 'Everybody' : `${word[g.kind]}: ${g.value}`)) }
  })
}

export type OpenEntry = { enrolmentId: string; name: string; department: string }

/** The entries nobody has finished or cancelled, by name, from the `from`th on. */
export async function openEntries(actor: Actor, trainingId: string, from: number, limit = 200): Promise<{ rows: OpenEntry[]; total: number }> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    if (!new RegExp(`^${UUID}$`, 'i').test(trainingId)) throw noTraining()
    await loadTraining(tx, trainingId)
    const open = sql`e.training_id = ${trainingId} and e.completed_on is null and e.cancelled_at is null`
    const rows = (await tx.execute<OpenEntry & Record<string, unknown>>(sql`
      with people as materialized (${await people(tx, tenant)})
      select e.id as "enrolmentId", e.person_name as name,
             coalesce((select p.department from people p where p.staff_id = e.staff_id or p.user_id = e.login limit 1), '') as department
        from ${await entries(tx)} e where ${open} order by e.person_name, e.id limit ${limit} offset ${from}`)).rows
    const [total] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from learn_enrolments e where ${open}`)).rows
    return { rows, total: total!.n }
  })
}

export type Found = { id: string; name: string; department: string; designation: string }

/** The first 100 people whose name holds `q`, to assign one by one. */
export async function searchPeople(actor: Actor, q: string): Promise<Found[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await requireAdmin(tx, actor)
    const all = await people(tx, tenant)
    return (await tx.execute<Found & Record<string, unknown>>(sql`
      select case when p.staff_id is null then 'user:' || p.user_id else 'staff:' || p.staff_id end as id, p.label as name, p.department, p.designation
        from (${all}) p where ${searchAny(q.trim().slice(0, 100) || null, [sql`p.label`]) ?? sql`true`}
       order by p.label, id limit 100`)).rows
  })
}
