import { sql, type SQL } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { sectionRosterOn } from '@campusos/module-academic/api'
import { portalOn } from './alerts'
import { classList, fieldError, LearnError, noClass, notYourClass, parseTarget, refusing, safeLink, sectionOf, spaceFor, targetText, teachesTarget, tenantOf, UUID, who, type Actor, type Choice, type Target, type Tx } from './core'
import { addItemSchema, addUnitSchema, changeItemSchema, changeUnitSchema, confirmReadSchema, removeItemSchema, removeUnitSchema } from './schemas'
import { learnKeys } from '../schema'

/**
 * Material by unit (P2-39 e): a class's units hold pages, links and files. A training's space shares these tables and
 * none of this module's class rules: it is neither written nor read here.
 */

const UNITS = 60
const ITEMS = 500

const noMaterial = () => new LearnError(404, 'no_such_material', 'No such material.')
const tooMuch = () => new LearnError(409, 'too_much_material', `A class holds at most ${UNITS} units and ${ITEMS} pages, links and files.`)
const stale = () => new LearnError(409, 'changed_since', 'Someone changed this since you opened it. Reload the page.')

export type SpaceRow = { id: string; kind: string; target: Target | null; sectionId: string | null }

/** A training has no class, so nobody writes it from here. */
export async function mayWrite(tx: Tx, actor: Actor, space: SpaceRow): Promise<boolean> {
  return space.target !== null && (await teachesTarget(tx, actor, space.target))
}

type Found = { space: SpaceRow; unitId: string; itemId: string | null }

/** The unit, or the item with its unit, when both are live; else 404. */
async function find(tx: Tx, what: 'unit' | 'item', id: string): Promise<Found> {
  if (!new RegExp(`^${UUID}$`, 'i').test(id)) throw noMaterial()
  const [row] = (await tx.execute<Record<string, string | null>>(sql`
    select s.id, s.kind, s.offering_id, s.section_id, coalesce(s.section_id, o.section_id) as in_section, n.id as unit_id
      from learn_units n
      join learn_spaces s on s.id = n.space_id
      left join academic_offerings o on o.id = s.offering_id
     where n.removed_at is null and ${what === 'unit'
       ? sql`n.id = ${id}`
       : sql`n.id = (select i.unit_id from learn_items i where i.id = ${id} and i.removed_at is null)`}`)).rows
  if (!row) throw noMaterial()
  const target: Target | null = row.kind === 'class' ? { kind: 'class', offeringId: row.offering_id! } : row.kind === 'section' ? { kind: 'section', sectionId: row.section_id! } : null
  return { space: { id: row.id!, kind: row.kind!, target, sectionId: row.in_section ?? null }, unitId: row.unit_id!, itemId: what === 'item' ? id : null }
}

/** One class's writes wait for each other, so a limit and a position are counted on what the last one left. */
const lockSpace = (tx: Tx, spaceId: string) => tx.execute(sql`select 1 from learn_spaces where id = ${spaceId} for update`)

/** The unit or item, for somebody who teaches the class: its space locked, then read again. */
async function forWrite(tx: Tx, actor: Actor, what: 'unit' | 'item', id: string): Promise<Found> {
  const first = await find(tx, what, id)
  if (!(await mayWrite(tx, actor, first.space))) throw notYourClass()
  await lockSpace(tx, first.space.id)
  return find(tx, what, id)
}

/** Behind the highest, never past 999. */
const after = (from: SQL) => sql`(select least(coalesce(max(position), 0) + 1, 999) from ${from})`

/**
 * A place that is taken is made free: what stands on it, and whatever follows without a gap, moves one down
 * (NEW-2536). The class is locked by the caller, so two moves at once follow each other.
 */
async function makeRoom(tx: Tx, table: 'learn_units' | 'learn_items', parent: 'space_id' | 'unit_id', parentId: string, id: string, place: number): Promise<void> {
  const others = sql`${sql.raw(parent)} = ${parentId} and removed_at is null and id <> ${id}`
  const [{ free }] = (await tx.execute<{ free: number }>(sql`select min(p)::int as free from generate_series(${place}::int, 1000) p
    where not exists (select 1 from ${sql.raw(table)} where ${others} and position = p)`)).rows as [{ free: number }]
  if (free > 999) throw fieldError('position', 'There is no room to move the others past place 999. Choose a smaller place.')
  await tx.execute(sql`update ${sql.raw(table)} set position = position + 1 where ${others} and position >= ${place} and position < ${free}`)
}

type Result = { id: string; notice: string; next?: string }
/** The class's material: where a removal leads, as the page of what was removed is gone. */
const classPage = (space: SpaceRow) => `/m/learning/material?target=${encodeURIComponent(targetText(space.target!))}`

/** A create that a repeated key does once. */
function once(actor: Actor, operation: string, request: Record<string, unknown>, notice: string, make: (tx: Tx, tenant: string) => Promise<string>): Promise<Result> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { value } = await withIdempotencyKey(
      tx,
      learnKeys,
      { institutionId: tenant, actorId: actor.id, operation, key: actor.idempotencyKey, request },
      async () => ({ id: await make(tx, tenant), notice }),
      async (id) => ({ id, notice }),
    )
    return value
  })
}

export async function addUnit(actor: Actor, input: unknown): Promise<Result> {
  const data = addUnitSchema.parse(input)
  const target = parseTarget(data.target)
  return once(actor, 'unit', data, 'Unit added.', async (tx, tenant) => {
    await sectionOf(tx, target)
    if (!(await teachesTarget(tx, actor, target))) throw notYourClass()
    const spaceId = await spaceFor(tx, actor, target)
    await lockSpace(tx, spaceId)
    const [{ n }] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from learn_units where space_id = ${spaceId} and removed_at is null`)).rows as [{ n: number }]
    if (n >= UNITS) throw tooMuch()
    const made = await tx.execute<{ id: string }>(sql`insert into learn_units (institution_id, space_id, title, position)
      values (${tenant}, ${spaceId}, ${data.title}, ${after(sql`learn_units where space_id = ${spaceId} and removed_at is null`)}) returning id`)
    const id = made.rows[0]!.id
    await audit(tx, { ...who(actor, tenant), action: 'learning.material_added', entity: 'learn_units', entityId: id, reason: 'unit added', detail: { target: targetText(target), title: data.title } })
    return id
  })
}

export async function changeUnit(actor: Actor, input: unknown): Promise<Result> {
  const data = changeUnitSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { space, unitId } = await forWrite(tx, actor, 'unit', data.unitId)
    const [old] = (await tx.execute<{ title: string; position: number }>(sql`select title, position from learn_units where id = ${unitId}`)).rows
    if (data.position !== old!.position) await makeRoom(tx, 'learn_units', 'space_id', space.id, unitId, data.position)
    await tx.execute(sql`update learn_units set title = ${data.title}, position = ${data.position} where id = ${unitId}`)
    await audit(tx, { ...who(actor, tenant), action: 'learning.material_changed', entity: 'learn_units', entityId: unitId, reason: 'unit changed', detail: { old, new: { title: data.title, position: data.position } } })
    return { id: unitId, notice: 'Saved.' }
  })
}

export async function removeUnit(actor: Actor, input: unknown): Promise<Result> {
  const data = removeUnitSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { space, unitId } = await forWrite(tx, actor, 'unit', data.unitId)
    await tx.execute(sql`update learn_units set removed_at = now() where id = ${unitId}`)
    await audit(tx, { ...who(actor, tenant), action: 'learning.material_removed', entity: 'learn_units', entityId: unitId, reason: 'unit removed' })
    return { id: unitId, notice: 'Unit removed.', next: classPage(space) }
  })
}


/** A page is its text; a link is its address, with a short note or none. */
function content(kind: string, body: string, link: string | undefined): { body: string; link: string | null } {
  if (kind === 'page') {
    if (!body.trim()) throw fieldError('body', 'Write the text of the page.')
    return { body, link: null }
  }
  if (body.length > 1000) throw fieldError('body', 'A note on a link is at most 1000 characters.')
  if (!link) throw fieldError('link', 'Give the address.')
  return { body, link: safeLink(link) }
}

export async function addItem(actor: Actor, input: unknown): Promise<Result> {
  const data = addItemSchema.parse(input)
  const { body, link } = content(data.kind, data.body, data.link)
  return once(actor, 'item', data, 'Added.', async (tx, tenant) => {
    const { space, unitId } = await forWrite(tx, actor, 'unit', data.unitId)
    const [{ n }] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from learn_items i join learn_units u on u.id = i.unit_id
      where u.space_id = ${space.id} and u.removed_at is null and i.removed_at is null`)).rows as [{ n: number }]
    if (n >= ITEMS) throw tooMuch()
    const made = await tx.execute<{ id: string }>(sql`insert into learn_items (institution_id, unit_id, kind, title, body, link_url, position)
      values (${tenant}, ${unitId}, ${data.kind}, ${data.title}, ${body}, ${link}, ${after(sql`learn_items where unit_id = ${unitId} and removed_at is null`)}) returning id`)
    const id = made.rows[0]!.id
    await audit(tx, { ...who(actor, tenant), action: 'learning.material_added', entity: 'learn_items', entityId: id, reason: `${data.kind} added`, detail: { unitId, kind: data.kind } })
    return id
  })
}

export async function changeItem(actor: Actor, input: unknown): Promise<Result> {
  const data = changeItemSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { itemId, unitId } = await forWrite(tx, actor, 'item', data.itemId)
    const [old] = (await tx.execute<{ kind: string; revision: number; title: string; body: string; link: string | null; position: number }>(sql`
      select kind, revision, title, body, link_url as link, position from learn_items where id = ${itemId}`)).rows
    const { kind, revision, ...was } = old!
    if (revision !== data.revision) throw stale()
    const { body, link } = content(kind, data.body, data.link)
    if (data.position !== was.position) await makeRoom(tx, 'learn_items', 'unit_id', unitId, itemId!, data.position)
    await tx.execute(sql`update learn_items set title = ${data.title}, body = ${body}, link_url = ${link}, position = ${data.position} where id = ${itemId}`)
    await audit(tx, { ...who(actor, tenant), action: 'learning.material_changed', entity: 'learn_items', entityId: itemId!, reason: `${kind} changed`, detail: { old: was, new: { title: data.title, body, link, position: data.position } } })
    return { id: itemId!, notice: 'Saved.' }
  })
}

export async function removeItem(actor: Actor, input: unknown): Promise<Result> {
  const data = removeItemSchema.parse(input)
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { space, itemId } = await forWrite(tx, actor, 'item', data.itemId)
    await tx.execute(sql`update learn_items set removed_at = now() where id = ${itemId}`)
    await audit(tx, { ...who(actor, tenant), action: 'learning.material_removed', entity: 'learn_items', entityId: itemId!, reason: 'removed' })
    return { id: itemId!, notice: 'Removed.', next: classPage(space) }
  })
}

/** A student of the section today. */
const inSection = (sectionId: SQL | string) => sql`select m.user_id from academic_section_members m
    join users u on u.id = m.user_id and u.role = 'student' and u.erased_at is null
   where m.section_id = ${sectionId} and ${sectionRosterOn(sql`m.section_id`, sql`public.campusos_today()`)}`

/** Is this person a guardian of exactly this student, where the parent portal is on? */
async function guardianOf(tx: Tx, actor: Actor, studentId: string): Promise<boolean> {
  if (!(await portalOn(tx, tenantOf(actor)))) return false
  const found = await tx.execute(sql`select 1 from public.campusos_guardians_of(array[${studentId}]::text[]) where guardian_id = ${actor.id}`)
  return found.rows.length > 0
}

/** Who reads: staff of the class, a student in its section today, or such a student's guardian; else nobody. */
export type MaterialReader = { as: 'staff' } | { as: 'student' | 'guardian'; studentId: string }

export async function materialReader(tx: Tx, actor: Actor, space: SpaceRow, studentId?: string): Promise<MaterialReader | null> {
  if (!space.target || !space.sectionId) return null
  if (await mayWrite(tx, actor, space)) return { as: 'staff' }
  const has = async (id: string) => (await tx.execute(sql`select 1 from (${inSection(space.sectionId!)}) p where p.user_id = ${id}`)).rows.length > 0
  if (await has(actor.id)) return { as: 'student', studentId: actor.id }
  if (studentId && (await has(studentId)) && (await guardianOf(tx, actor, studentId))) return { as: 'guardian', studentId }
  return null
}

/** The classes a person can open material of: staff the ones they teach, a student or guardian the ones that have some. */
export async function materialClasses(actor: Actor, studentId?: string): Promise<Choice[]> {
  if (actor.role !== 'student' && actor.role !== 'parent') return (await classList(actor)).choices
  return withTenant(tenantOf(actor), async (tx) => {
    const id = actor.role === 'student' ? actor.id : studentId
    if (!id || (actor.role === 'parent' && !(await guardianOf(tx, actor, id)))) return []
    const found = await tx.execute<Choice & Record<string, unknown>>(sql`
      select case when s.offering_id is null then 'section:' || s.section_id else 'offering:' || s.offering_id end as value,
             coalesce(c.code || ' ' || c.title, 'Class material') as label
        from learn_spaces s
        left join academic_offerings o on o.id = s.offering_id
        left join academic_courses c on c.id = o.course_id
        left join academic_terms t on t.id = o.term_id
        join academic_section_members m on m.section_id = coalesce(s.section_id, o.section_id) and m.user_id = ${id}
          and ${sectionRosterOn(sql`m.section_id`, sql`public.campusos_today()`)}
       where s.kind in ('class', 'section')
         and exists (select 1 from users u where u.id = m.user_id and u.role = 'student' and u.erased_at is null)
         and exists (select 1 from learn_units n where n.space_id = s.id and n.removed_at is null)
       order by case when t.id is null or current_date between t.starts_on and t.ends_on then 0 else 1 end, -- locale-ok: P2-30 cut b, the server day only ranks terms
             t.starts_on desc nulls last, label, value`)
    return found.rows.map(({ value, label }) => ({ value, label }))
  })
}

export type ReadState = '' | 'Read' | 'Read, changed since'
const stateOf = (read: number | null, revision: number): ReadState => (read === null ? '' : read === revision ? 'Read' : 'Read, changed since')

export interface MaterialItem {
  itemId: string
  kind: 'page' | 'link' | 'file'
  title: string
  position: number
  /** The student's own, or the guardian's child's. */
  state?: ReadState
  /** Staff: how many of the class today confirmed this version, of how many. */
  readBy?: number
  students?: number
}

export interface MaterialView {
  as: MaterialReader['as']
  units: { unitId: string; title: string; position: number; items: MaterialItem[] }[]
}

export async function materialOf(actor: Actor, target: string, studentId?: string): Promise<MaterialView> {
  const t = parseTarget(target)
  return withTenant(tenantOf(actor), async (tx) => {
    const sectionId = await sectionOf(tx, t)
    const column = sql.raw(t.kind === 'class' ? 'offering_id' : 'section_id')
    const [made] = (await tx.execute<{ id: string }>(sql`select id from learn_spaces where ${column} = ${t.kind === 'class' ? t.offeringId : t.sectionId}`)).rows
    // A class that has no space yet is read by the same rules, and has no units.
    const reader = await materialReader(tx, actor, { id: made?.id ?? '', kind: t.kind, target: t, sectionId }, studentId)
    if (!reader) throw noClass()
    if (!made) return { as: reader.as, units: [] }
    const found = await tx.execute<Record<string, string | number | null>>(sql`
      with roster as materialized (${inSection(sectionId)}),
      items as materialized (
        select i.id, i.unit_id, i.kind, i.title, i.position, i.revision, i.created_at from learn_items i
          join learn_units n on n.id = i.unit_id
         where n.space_id = ${made.id} and n.removed_at is null and i.removed_at is null),
      -- Once: joined row by row, each of these would be worked out again for every item.
      counted as materialized (${reader.as === 'staff'
        ? sql`select r.item_id, count(*)::int as n from learn_reads r join items i on i.id = r.item_id and i.revision = r.revision
                join roster p on p.user_id = r.user_id group by r.item_id`
        : sql`select r.item_id, r.revision as n from learn_reads r join items i on i.id = r.item_id where r.user_id = ${reader.studentId}`})
      select n.id as unit_id, n.title as unit_title, n.position as unit_position, i.id, i.kind, i.title, i.position, i.revision,
             c.n as counted, (select count(*)::int from roster) as students
        from learn_units n
        left join items i on i.unit_id = n.id
        left join counted c on c.item_id = i.id
       where n.space_id = ${made.id} and n.removed_at is null
       order by n.position, n.created_at, n.id, i.position, i.created_at, i.id`)
    const units: MaterialView['units'] = []
    for (const r of found.rows) {
      if (units.at(-1)?.unitId !== r.unit_id) units.push({ unitId: r.unit_id as string, title: r.unit_title as string, position: r.unit_position as number, items: [] })
      if (r.id === null) continue
      units.at(-1)!.items.push({
        itemId: r.id as string,
        kind: r.kind as MaterialItem['kind'],
        title: r.title as string,
        position: r.position as number,
        ...(reader.as === 'staff'
          ? { readBy: (r.counted as number | null) ?? 0, students: r.students as number }
          : { state: stateOf(r.counted as number | null, r.revision as number) }),
      })
    }
    // An empty unit is the teacher's work in hand.
    return { as: reader.as, units: reader.as === 'staff' ? units : units.filter((u) => u.items.length > 0) }
  })
}

/** One unit, for those who change it. */
export async function unitView(actor: Actor, unitId: string): Promise<{ unitId: string; title: string; position: number }> {
  return withTenant(tenantOf(actor), async (tx) => {
    const { space } = await find(tx, 'unit', unitId)
    if (!(await mayWrite(tx, actor, space))) throw notYourClass()
    const [unit] = (await tx.execute<{ title: string; position: number }>(sql`select title, position from learn_units where id = ${unitId}`)).rows
    return { unitId, ...unit! }
  })
}

type ItemRow = { kind: MaterialItem['kind']; title: string; body: string; linkUrl: string | null; revision: number; position: number }

/** The item for whoever may read its class; a stranger learns nothing, not even that it exists. */
async function readItem(tx: Tx, actor: Actor, itemId: string, studentId?: string, lock = false) {
  const { space, unitId } = await find(tx, 'item', itemId)
  const reader = await materialReader(tx, actor, space, studentId)
  if (!reader) throw noMaterial()
  if (lock) await tx.execute(sql`select 1 from learn_items where id = ${itemId} for share`)
  const [item] = (await tx.execute<ItemRow>(sql`select kind, title, body, link_url as "linkUrl", revision, position from learn_items where id = ${itemId} and removed_at is null`)).rows
  if (!item) throw noMaterial()
  return { item, unitId, reader, sectionId: space.sectionId! }
}

export interface ItemView {
  itemId: string
  unitId: string
  kind: MaterialItem['kind']
  title: string
  body: string
  /** For "Open <host>"; null when this is no link. */
  linkHost: string | null
  revision: number
  position: number
  as: MaterialReader['as']
  state?: ReadState
  /** Staff only. */
  linkUrl?: string | null
  readers?: { name: string; state: ReadState }[]
}

export async function itemView(actor: Actor, itemId: string, studentId?: string): Promise<ItemView> {
  return withTenant(tenantOf(actor), async (tx) => {
    const { item, unitId, reader, sectionId } = await readItem(tx, actor, itemId, studentId)
    const { linkUrl, ...shown } = item
    const view = { itemId, unitId, ...shown, linkHost: linkUrl ? new URL(linkUrl).host : null, as: reader.as }
    if (reader.as !== 'staff') {
      // Only this student's row is read: nobody else's leaves the database for this page.
      const [mine] = (await tx.execute<{ revision: number }>(sql`select revision from learn_reads where item_id = ${itemId} and user_id = ${reader.studentId}`)).rows
      return { ...view, state: stateOf(mine?.revision ?? null, item.revision) }
    }
    const found = await tx.execute<{ name: string | null; revision: number | null }>(sql`
      select u.name, r.revision from (${inSection(sectionId)}) p
        join users u on u.id = p.user_id
        left join learn_reads r on r.item_id = ${itemId} and r.user_id = u.id
       order by u.name, u.id`)
    return { ...view, linkUrl, readers: found.rows.map((r) => ({ name: r.name ?? '', state: stateOf(r.revision, item.revision) })) }
  })
}

/** The way out to a stored address: the other site is not told where the reader came from. */
export async function openItemLink(actor: Actor, itemId: string, studentId?: string): Promise<Response> {
  return withTenant(tenantOf(actor), async (tx) => {
    const { item } = await readItem(tx, actor, itemId, studentId)
    if (item.kind !== 'link' || !item.linkUrl) throw noMaterial()
    return new Response(null, { status: 303, headers: { location: item.linkUrl, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' } })
  })
}

/** "I have read this", by the student for the version they saw. Not audited: it is the student's own note. */
export async function confirmRead(actor: Actor, input: unknown): Promise<Result> {
  const data = confirmReadSchema.parse(input)
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') throw new LearnError(403, 'forbidden', 'Not permitted.')
  // A unit removed while this was being sent is refused by the database's guard.
  return refusing(() => withTenant(tenant, async (tx) => {
    const { item, reader } = await readItem(tx, actor, data.itemId, undefined, true)
    if (reader.as !== 'student') throw noMaterial()
    if (item.revision !== data.revision) throw stale()
    await tx.execute(sql`insert into learn_reads (institution_id, item_id, user_id, revision)
      values (${tenant}, ${data.itemId}, ${actor.id}, ${data.revision})
      on conflict (item_id, user_id) do update set revision = excluded.revision`)
    return { id: data.itemId, notice: 'Noted.' }
  }))
}
