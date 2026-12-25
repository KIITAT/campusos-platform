import { sql, type SQL } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { notify } from '@campusos/module-notices/api'
import { fieldError, LearnError, MODULE, safeLink, tenantOf, who, type Actor, type Choice, type Tx } from './core'
import { learnKeys } from '../schema'
import { addTrainingSchema, assignPeopleSchema, assignSchema, changeTrainingSchema, closeTrainingSchema, trainingIdSchema } from './schemas'

/**
 * Staff training (P2-39 g). Every "today" here is `public.campusos_today()`, the institution's day.
 */
export type Done = Promise<{ id: string; notice: string }>

/** At most this many in one group (and one call). */
export const MAX_PEOPLE = 5000

export const noTraining = () => new LearnError(404, 'no_such_training', 'No such training.')
const closed = () => new LearnError(409, 'training_closed', 'This training is closed.')
const notOpen = () => new LearnError(409, 'not_open', 'An entry you chose is already finished or cancelled. Reload the page.')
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
 * Who is staff today (D2950), as columns staff_id, user_id, name, department, designation, for use as a subquery.
 * With `hr` on: every staff record that has begun and not ended, and every staff login without one.
 */
export async function people(tx: Tx, tenant: string): Promise<SQL> {
  const hr = await hrOn(tx, tenant)
  const logins = sql`select null::uuid as staff_id, u.id as user_id, left(coalesce(nullif(btrim(u.name), ''), u.email), 200) as name, ''::text as department, ''::text as designation
    from users u where u.institution_id = ${tenant} and u.erased_at is null and u.role in ${staffLogin}`
  if (!hr) return logins
  return sql`select s.id as staff_id, u.id as user_id, left(btrim(s.name), 200) as name, coalesce(btrim(s.department), '') as department, coalesce(btrim(s.designation), '') as designation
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
    if (was.revision !== data.revision) throw changedSince()
    const linkUrl = data.link ? safeLink(data.link) : null
    const next = { title: data.title, body: data.body, linkUrl }
    const retitled = data.title !== was.title
    if (retitled) await tx.execute(sql`update learn_spaces set title = ${data.title} where id = ${data.trainingId}`)
    // The database raises the version with the text or the link; the title lives in the space, so it is asked for here.
    const [now] = (await tx.execute<{ revision: number }>(sql`update learn_trainings set body = ${data.body}, link_url = ${linkUrl},
      finish = ${data.finish}, days = ${data.days}, revision = revision + ${retitled ? 1 : 0} where space_id = ${data.trainingId} returning revision`)).rows
    await audit(tx, { ...who(actor, tenant), action: 'learning.training_changed', entity: 'learn_trainings', entityId: data.trainingId, reason: 'training changed', detail: { before: version(was, was.revision), after: version(next, now!.revision) } })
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
      ) g where n > 0 order by kind <> 'all', kind, value limit 300`)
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
    select ${tenantOf(actor)}, ${trainingId}, p.staff_id, p.user_id, p.name, ${dueOn}::date, ${actor.id}
      from (${source}) p
     where ${where}
       and not exists (select 1 from learn_enrolments e
                        where e.training_id = ${trainingId} and (e.staff_id = p.staff_id or e.user_id = p.user_id) and ${held})
     order by p.name, p.staff_id, p.user_id
    on conflict do nothing
    returning id, user_id`)).rows
}

/** An entry made before the person had a login gets it, unless that login has an open entry of its own. */
async function linkLogins(tx: Tx, tenant: string, trainingId: string): Promise<void> {
  if (!(await hrOn(tx, tenant))) return
  await tx.execute(sql`update learn_enrolments e set user_id = u.id
    from hr_staff s
    join users u on u.id = s.user_id and u.institution_id = s.institution_id and u.erased_at is null and u.role not in ('student', 'parent', 'pending')
   where e.training_id = ${trainingId} and e.staff_id = s.id and e.user_id is null and e.cancelled_at is null
     and not exists (select 1 from learn_enrolments o where o.training_id = e.training_id and o.user_id = u.id and o.completed_on is null and o.cancelled_at is null)`)
}

const count = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`

/** Link the logins, tell those who have one, keep the count in the audit log, and say what happened. */
async function finishAssigning(tx: Tx, actor: Actor, trainingId: string, made: Made[], group: string): Promise<string> {
  const tenant = tenantOf(actor)
  await linkLogins(tx, tenant, trainingId)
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
      if (data.ids.some((i) => !known.has(i))) throw notOpen()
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
      for (const g of groups) made.push(...await enrol(tx, actor, data.trainingId, all, inGroup(g), due, 'new'))
      return { id: data.trainingId, notice: await finishAssigning(tx, actor, data.trainingId, made, 'stored groups') }
    })
  })
}

