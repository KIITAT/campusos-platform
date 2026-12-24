import { createHash } from 'node:crypto'
import { sql, type SQL } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { BadImage, cleanPhoto } from '@campusos/module-documents/api/photo'
import { notify } from '@campusos/module-notices/api'
import {
  UploadError,
  cursorColumn,
  finishPage,
  keyset,
  orderKeys,
  readPage,
  readUpload,
  searchAny,
  type Page,
  type SortSpec,
} from '@campusos/module-framework'
import { HostelError, requireWarden, tenantOf, type Actor, type Tx } from './operations'
import { assertBlockInScope } from './scope'
import { recipientsAt } from './wardens'
import {
  abilities,
  at,
  canAct,
  levelSince,
  loadTicket,
  requireTicketRole,
  ticketActor,
  visibleSql,
  type Can,
  type TicketCtx,
  type TicketRow,
} from './ticket-access'
import { raiseTicketSchema, ticketCategoriesSchema, ticketFiltersSchema, ticketPhotoSchema, ticketQuerySchema, type TicketFilters } from './schemas'
import { DEFAULT_CATEGORIES, LEVEL_LABEL, slaMinutes, levelMinutes, type CategoryDef, type Priority } from './tickets-rules'

const MODULE = 'hostel'
export const MAX_PHOTOS = 3
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024
export const MAX_OPEN_PER_STUDENT = 10

export const refOf = (id: string): string => id.slice(0, 8).toUpperCase()
export const ticketLink = (id: string): string => `/m/hostel/tickets?id=${id}`
const iso = (d: Date | string | null): string | null => (d ? at(d).toISOString() : null)

// --- categories --------------------------------------------------------------

export type Category = CategoryDef & { active: boolean }

/** The defaults, overridden and extended by the institution's rows (D1372). */
export async function categoryMap(tx: Tx, tenant: string): Promise<Map<string, Category>> {
  const map = new Map<string, Category>(DEFAULT_CATEGORIES.map((c) => [c.code, { ...c, active: true }]))
  const rows = (await tx.execute(sql`
    select code, label, resolve_minutes, escalate_after_minutes, active from hostel_ticket_categories where institution_id = ${tenant} order by code`)).rows as {
    code: string
    label: string
    resolve_minutes: number
    escalate_after_minutes: number
    active: boolean
  }[]
  for (const r of rows) {
    map.set(r.code, { code: r.code, label: r.label, resolveMinutes: Number(r.resolve_minutes), escalateAfterMinutes: Number(r.escalate_after_minutes), active: r.active })
  }
  return map
}

export async function categories(actor: Actor): Promise<Category[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const ctx = await ticketActor(tx, tenant, actor)
    if (!ctx.staff && !ctx.admin && actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
    return [...(await categoryMap(tx, tenant)).values()]
  })
}

/** Administrators set the service times (D1372); the merged result must keep at least one category active. */
export async function setCategories(actor: Actor, input: unknown): Promise<Category[]> {
  const tenant = tenantOf(actor)
  if (actor.role !== 'institution_admin' && actor.role !== 'super_admin') throw new HostelError(403, 'forbidden', 'only an administrator may set the service times')
  const d = ticketCategoriesSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    for (const c of d.categories) {
      if (c.escalateAfterMinutes > c.resolveMinutes) throw new HostelError(400, 'bad_input', `${c.label}: the escalation time cannot be longer than the service time`)
    }
    const merged = await categoryMap(tx, tenant)
    for (const c of d.categories) merged.set(c.code, c)
    if (![...merged.values()].some((c) => c.active)) throw new HostelError(400, 'bad_input', 'at least one category must stay active')
    for (const c of d.categories) {
      await tx.execute(sql`
        insert into hostel_ticket_categories (institution_id, code, label, resolve_minutes, escalate_after_minutes, active)
        values (${tenant}, ${c.code}, ${c.label}, ${c.resolveMinutes}, ${c.escalateAfterMinutes}, ${c.active})
        on conflict (institution_id, code) do update
          set label = excluded.label, resolve_minutes = excluded.resolve_minutes, escalate_after_minutes = excluded.escalate_after_minutes, active = excluded.active`)
    }
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.ticket_categories_set',
      entity: 'hostel_ticket_categories',
      entityId: tenant,
      reason: 'maintenance service times set',
      detail: { codes: d.categories.map((c) => c.code) },
    })
    return [...(await categoryMap(tx, tenant)).values()]
  })
}

// --- shared helpers (also used by the lifecycle and the escalation) -----------

export interface EventInput {
  actorId: string | null
  kind: string
  fromLevel?: number | null
  toLevel?: number | null
  fromStatus?: string | null
  toStatus?: string | null
  reason?: string | null
  detail?: Record<string, unknown>
}

/** Events within one transaction must sort in the order written, so `at` is the clock, or the given time plus the time spent so far. */
export async function addEvent(tx: Tx, tenant: string, ticketId: string, e: EventInput, now?: Date): Promise<void> {
  await tx.execute(sql`
    insert into hostel_ticket_events (institution_id, ticket_id, at, actor_id, kind, from_level, to_level, from_status, to_status, reason, detail)
    values (${tenant}, ${ticketId}, ${now ? sql`${now.toISOString()}::timestamptz + (clock_timestamp() - transaction_timestamp())` : sql`clock_timestamp()`}, ${e.actorId}, ${e.kind}, ${e.fromLevel ?? null}, ${e.toLevel ?? null},
            ${e.fromStatus ?? null}, ${e.toStatus ?? null}, ${e.reason ?? null}, ${JSON.stringify(e.detail ?? {})}::jsonb)`)
}

/** Who holds a level for a ticket (D1378): floor, block and chief through the warden ladder, estate by its rows, admin by role. */
export async function holdersOf(tx: Tx, tenant: string, t: Pick<TicketRow, 'block_id' | 'floor'>, level: number): Promise<string[]> {
  const ids = (rows: unknown[]) => (rows as { id: string }[]).map((r) => r.id)
  if (level === 4) return ids((await tx.execute(sql`select id from users where institution_id = ${tenant} and role = 'institution_admin' and erased_at is null`)).rows)
  if (level === 3) {
    return ids(
      (await tx.execute(sql`
        select distinct s.user_id as id from hostel_warden_scopes s
          join users u on u.id = s.user_id and u.role = 'hostel_staff' and u.erased_at is null
         where s.institution_id = ${tenant} and s.level = 'estate'`)).rows,
    )
  }
  const [b] = (await tx.execute(sql`select warden_user_id from hostel_blocks where id = ${t.block_id}`)).rows as { warden_user_id: string | null }[]
  return recipientsAt(tx, tenant, { blockId: t.block_id, floor: Number(t.floor), wardenUserId: b?.warden_user_id ?? null }, (['floor', 'block', 'chief'] as const)[level]!)
}

export async function placeOf(tx: Tx, t: Pick<TicketRow, 'block_id' | 'room_id'>): Promise<{ blockCode: string; room: string }> {
  const [r] = (await tx.execute(sql`
    select b.code, r.number from hostel_blocks b left join hostel_rooms r on r.id = ${t.room_id} where b.id = ${t.block_id}`)).rows as { code: string; number: string | null }[]
  return { blockCode: r?.code ?? '', room: r?.number ?? 'common' }
}

/** One notification text to several people, never to the person who just acted (D1384). */
export async function tell(tx: Tx, tenant: string, userIds: string[], notThem: string | null, ticketId: string, title: string, body: string): Promise<void> {
  const to = [...new Set(userIds)].filter((u) => u !== notThem)
  if (to.length === 0) return
  await notify(tx, tenant, { userIds: to, moduleId: MODULE, title, body, link: ticketLink(ticketId) })
}

export const levelLabel = (level: number): string => LEVEL_LABEL[level] ?? 'administrator'

// --- raise -----------------------------------------------------------------

/** D1377: a student for their own room or block floor, a warden inside the scope, an administrator anywhere. */
export async function raiseTicket(actor: Actor, input: unknown) {
  const tenant = requireTicketRole(actor, 'mutate')
  const d = raiseTicketSchema.parse(input)
  const student = actor.role === 'student'
  if (!student) requireWarden(actor)

  return withTenant(tenant, async (tx) => {
    const cats = await categoryMap(tx, tenant)
    const cat = cats.get(d.category)
    if (!cat || !cat.active) throw new HostelError(400, 'bad_input', 'unknown or inactive category')

    let blockId: string
    let floor: number
    let roomId: string | null = null
    let studentId: string | null = null

    if (student) {
      if (d.forStudentId && d.forStudentId !== actor.id) throw new HostelError(403, 'forbidden', 'you can only report your own room')
      const [home] = (await tx.execute(sql`
        select a.room_id, r.block_id, r.floor::int as floor from hostel_allocations a join hostel_rooms r on r.id = a.room_id
         where a.student_id = ${actor.id} and a.vacated_on is null limit 1`)).rows as { room_id: string; block_id: string; floor: number }[]
      if (!home) throw new HostelError(400, 'not_housed', 'you have no bed in the hostel')
      if (d.roomId ? d.roomId !== home.room_id : d.blockId !== home.block_id || Number(d.floor) !== Number(home.floor)) {
        throw new HostelError(403, 'forbidden', 'you can only report your own room or the common area of your own floor')
      }
      blockId = home.block_id
      floor = Number(home.floor)
      if (d.roomId) {
        roomId = d.roomId
        studentId = actor.id
      }
      // Two requests at once must not both slip under the cap.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'hostel-tickets:' + actor.id}))`)
      const [open] = (await tx.execute(sql`
        select count(*)::int as n from hostel_tickets where raised_by = ${actor.id} and status not in ('closed', 'cancelled')`)).rows as { n: number }[]
      if (Number(open?.n) >= MAX_OPEN_PER_STUDENT) {
        throw new HostelError(409, 'too_many_open', `you have ${MAX_OPEN_PER_STUDENT} open tickets; ask your warden`)
      }
    } else if (d.roomId) {
      const [room] = (await tx.execute(sql`select block_id, floor::int as floor from hostel_rooms where id = ${d.roomId}`)).rows as { block_id: string; floor: number }[]
      if (!room) throw new HostelError(404, 'no_such_room', 'no such room')
      await assertBlockInScope(tx, tenant, actor, room.block_id, Number(room.floor))
      blockId = room.block_id
      floor = Number(room.floor)
      roomId = d.roomId
      if (d.forStudentId) {
        const [bed] = (await tx.execute(sql`
          select 1 from hostel_allocations where student_id = ${d.forStudentId} and room_id = ${d.roomId} and vacated_on is null`)).rows
        if (!bed) throw new HostelError(400, 'bad_input', 'that student does not sleep in this room')
        studentId = d.forStudentId
      }
    } else {
      const [b] = (await tx.execute(sql`select id from hostel_blocks where id = ${d.blockId!}`)).rows
      if (!b) throw new HostelError(404, 'no_such_block', 'no such block')
      if (d.forStudentId) throw new HostelError(400, 'bad_input', 'a common-area ticket concerns no one resident')
      await assertBlockInScope(tx, tenant, actor, d.blockId!, Number(d.floor))
      blockId = d.blockId!
      floor = Number(d.floor)
    }

    const p = d.priority as Priority
    const [row] = (await tx.execute(sql`
      insert into hostel_tickets (institution_id, category, priority, title, description, raised_by, student_id, block_id, room_id, floor, due_at, level_due_at)
      values (${tenant}, ${d.category}, ${p}, ${d.title}, ${d.description}, ${actor.id}, ${studentId}, ${blockId}, ${roomId}, ${floor},
              now() + make_interval(mins => ${slaMinutes(cat.resolveMinutes, p)}), now() + make_interval(mins => ${levelMinutes(cat.escalateAfterMinutes, p)}))
      returning id, due_at`)).rows as { id: string; due_at: Date | string }[]
    const id = row!.id
    await addEvent(tx, tenant, id, { actorId: actor.id, kind: 'created', toLevel: 0, toStatus: 'open', detail: { category: d.category, priority: p } })

    const place = await placeOf(tx, { block_id: blockId, room_id: roomId })
    const holders = await holdersOf(tx, tenant, { block_id: blockId, floor }, 0)
    await tell(
      tx,
      tenant,
      holders,
      actor.id,
      id,
      'New maintenance ticket',
      `${refOf(id)} ${cat.label}, ${p}, at ${place.blockCode}-${place.room}: ${d.title}`,
    )
    return { id, ref: refOf(id), status: 'open' as const, level: 0, dueAt: at(row!.due_at).toISOString() }
  })
}

// --- list ------------------------------------------------------------------

const SORTS: SortSpec = {
  created: { dir: 'desc', keys: [{ sql: sql.raw('t.created_at'), type: 'timestamptz' }, { sql: sql.raw('t.id'), type: 'uuid' }] },
  due: { dir: 'asc', keys: [{ sql: sql.raw('t.due_at'), type: 'timestamptz' }, { sql: sql.raw('t.id'), type: 'uuid' }] },
  status: { dir: 'asc', keys: [{ sql: sql.raw('t.status'), type: 'text' }, { sql: sql.raw('t.id'), type: 'uuid' }] },
}
export const ticketPage = (req: Request, prefix: string) => readPage(req, prefix, SORTS, 'created', 50)

export interface TicketListRow {
  id: string
  ref: string
  category: string
  categoryLabel: string
  priority: string
  title: string
  status: string
  level: number
  blockCode: string
  room: string
  floor: number
  dueAt: string
  overdue: boolean
  createdAt: string
  raisedByName: string | null
}

/** Tickets the caller may see, newest first, a page at a time (D1386). */
export async function listTickets(actor: Actor, input: unknown = {}, page = ticketPage(new Request('https://x/'), '')): Promise<Page<TicketListRow>> {
  const tenant = requireTicketRole(actor, 'mutate')
  const f: TicketFilters = ticketFiltersSchema.parse(input)
  const keys = SORTS[page.sort]!.keys
  return withTenant(tenant, async (tx) => {
    const ctx = await ticketActor(tx, tenant, actor)
    if (!ctx.staff && !ctx.admin && actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
    const conds: (SQL | undefined)[] = [
      visibleSql(ctx),
      f.status ? sql`t.status = ${f.status}` : undefined,
      f.level != null ? sql`t.level = ${f.level}` : undefined,
      f.category ? sql`t.category = ${f.category}` : undefined,
      f.blockId ? sql`t.block_id = ${f.blockId}` : undefined,
      f.floor != null ? sql`t.floor = ${f.floor}` : undefined,
      f.overdue ? sql`(t.due_at < now() and t.status not in ('closed', 'cancelled'))` : undefined,
      (f.mine ?? actor.role === 'student') ? sql`(t.raised_by = ${actor.id} or t.student_id = ${actor.id})` : undefined,
      searchAny(page.q, [sql`t.title`, sql`t.description`]),
    ]
    const where = sql.join(conds.filter((c): c is SQL => !!c), sql` and `)
    const cats = await categoryMap(tx, tenant)
    const rows = (await tx.execute(sql`
      select t.id, t.category, t.priority, t.title, t.status, t.level::int as level, b.code as "blockCode", coalesce(r.number, 'common') as room,
             t.floor::int as floor, t.due_at as "dueAt", (t.due_at < now() and t.status not in ('closed', 'cancelled')) as overdue,
             t.created_at as "createdAt", u.name as "raisedByName", ${cursorColumn(keys)} as _cursor
        from hostel_tickets t
        join hostel_blocks b on b.id = t.block_id
        left join hostel_rooms r on r.id = t.room_id
        left join users u on u.id = t.raised_by
       where ${where} ${keyset(keys, page) ? sql`and ${keyset(keys, page)}` : sql``}
       order by ${sql.join(orderKeys(keys, page.dir), sql`, `)}
       limit ${page.limit + 1}`)).rows as (Omit<TicketListRow, 'ref' | 'categoryLabel' | 'dueAt' | 'createdAt'> & { dueAt: Date | string; createdAt: Date | string; _cursor: string[] })[]
    const [{ n }] = (await tx.execute(sql`select count(*)::int as n from hostel_tickets t where ${where}`)).rows as [{ n: number }]
    return finishPage(
      rows.map((r) => ({
        ...r,
        ref: refOf(r.id),
        categoryLabel: cats.get(r.category)?.label ?? r.category,
        level: Number(r.level),
        floor: Number(r.floor),
        dueAt: at(r.dueAt).toISOString(),
        createdAt: at(r.createdAt).toISOString(),
      })),
      page,
      Number(n),
    )
  })
}

// --- view ------------------------------------------------------------------

export interface TicketView {
  ticket: {
    id: string
    ref: string
    category: string
    categoryLabel: string
    priority: string
    title: string
    description: string
    status: string
    level: number
    levelLabel: string
    blockId: string
    blockCode: string
    roomId: string | null
    room: string
    floor: number
    raisedBy: string
    raisedByName: string | null
    studentId: string | null
    studentName: string | null
    assignedTo: string | null
    assignedToName: string | null
    createdAt: string
    resolvedAt: string | null
    closedAt: string | null
    resolutionNote: string | null
    closedReason: string | null
    rating: number | null
    ratingComment: string | null
    reopenCount: number
  }
  events: {
    id: string
    at: string
    kind: string
    actorId: string | null
    actorName: string | null
    fromLevel: number | null
    toLevel: number | null
    fromStatus: string | null
    toStatus: string | null
    reason: string | null
    detail: Record<string, unknown>
  }[]
  photos: { id: string; name: string; size: number; type: string }[]
  sla: { dueAt: string; levelDueAt: string; overdue: boolean; minutesLeft: number }
  can: Can
}

export async function ticketViewWithin(tx: Tx, ctx: TicketCtx, id: string, now = new Date()): Promise<TicketView> {
  const t = await loadTicket(tx, ctx, id)
  const cats = await categoryMap(tx, ctx.tenant)
  const place = await placeOf(tx, t)
  const names = (await tx.execute(sql`
    select id, name from users where id in (${sql.join([t.raised_by, t.student_id, t.assigned_to].filter((x): x is string => !!x).map((x) => sql`${x}`), sql`, `)})`)).rows as { id: string; name: string | null }[]
  const nameOf = (u: string | null) => (u ? (names.find((n) => n.id === u)?.name ?? null) : null)
  const events = (await tx.execute(sql`
    select e.id, e.at, e.kind, e.actor_id as "actorId", u.name as "actorName", e.from_level as "fromLevel", e.to_level as "toLevel",
           e.from_status as "fromStatus", e.to_status as "toStatus", e.reason, e.detail
      from hostel_ticket_events e left join users u on u.id = e.actor_id where e.ticket_id = ${id} order by e.at, e.id`)).rows as TicketView['events'][number][] & { at: Date | string }[]
  const photos = (await tx.execute(sql`select id, name, size, type from hostel_ticket_photos where ticket_id = ${id} order by created_at, id`)).rows as TicketView['photos']
  const due = at(t.due_at)
  const since = await levelSince(tx, t)
  return {
    ticket: {
      id: t.id,
      ref: refOf(t.id),
      category: t.category,
      categoryLabel: cats.get(t.category)?.label ?? t.category,
      priority: t.priority,
      title: t.title,
      description: t.description,
      status: t.status,
      level: Number(t.level),
      levelLabel: levelLabel(Number(t.level)),
      blockId: t.block_id,
      blockCode: place.blockCode,
      roomId: t.room_id,
      room: place.room,
      floor: Number(t.floor),
      raisedBy: t.raised_by,
      raisedByName: nameOf(t.raised_by),
      studentId: t.student_id,
      studentName: nameOf(t.student_id),
      assignedTo: t.assigned_to,
      assignedToName: nameOf(t.assigned_to),
      createdAt: at(t.created_at).toISOString(),
      resolvedAt: iso(t.resolved_at),
      closedAt: iso(t.closed_at),
      resolutionNote: t.resolution_note,
      closedReason: t.closed_reason,
      rating: t.rating,
      ratingComment: t.rating_comment,
      reopenCount: Number(t.reopen_count),
    },
    events: events.map((e) => ({ ...e, at: at(e.at as unknown as Date | string).toISOString(), fromLevel: e.fromLevel ?? null, toLevel: e.toLevel ?? null })),
    photos: photos.map((p) => ({ ...p, size: Number(p.size) })),
    sla: {
      dueAt: due.toISOString(),
      levelDueAt: at(t.level_due_at).toISOString(),
      overdue: due.getTime() < now.getTime() && t.status !== 'closed' && t.status !== 'cancelled',
      minutesLeft: Math.floor((due.getTime() - now.getTime()) / 60_000),
    },
    can: abilities(t, ctx, now, since),
  }
}

export async function ticketView(actor: Actor, input: unknown): Promise<TicketView> {
  const tenant = requireTicketRole(actor, 'read')
  const { id } = ticketQuerySchema.parse(input)
  return withTenant(tenant, async (tx) => ticketViewWithin(tx, await ticketActor(tx, tenant, actor), id))
}

// --- photos ----------------------------------------------------------------

/** D1381: png or jpeg, 5 MiB, three to a ticket, location and other metadata stripped before it is stored. */
export async function addPhoto(actor: Actor, input: unknown) {
  const tenant = requireTicketRole(actor, 'mutate')
  const d = ticketPhotoSchema.parse(input)
  let file
  try {
    file = readUpload(d.file, { types: ['image/png', 'image/jpeg'], maxBytes: MAX_PHOTO_BYTES, what: 'the photo' })
  } catch (e) {
    if (e instanceof UploadError) throw new HostelError(400, e.code, e.message)
    throw e
  }
  let content: Buffer
  try {
    content = cleanPhoto(Buffer.from(file.bytes), file.type as 'image/png' | 'image/jpeg')
  } catch (e) {
    if (e instanceof BadImage) throw new HostelError(400, 'wrong_type', `the photo is not a readable ${file.type}`)
    throw e
  }
  return withTenant(tenant, async (tx) => {
    const ctx = await ticketActor(tx, tenant, actor)
    // The row lock serialises two uploads: the count below is then the true one.
    const t = await loadTicket(tx, ctx, d.ticketId, true)
    if (t.raised_by !== actor.id && !canAct(t, ctx)) throw new HostelError(403, 'forbidden', 'not permitted')
    if (t.status === 'closed' || t.status === 'cancelled') throw new HostelError(409, 'bad_move', 'that change is not allowed from the current status')
    const [n] = (await tx.execute(sql`select count(*)::int as n from hostel_ticket_photos where ticket_id = ${t.id}`)).rows as { n: number }[]
    if (Number(n?.n) >= MAX_PHOTOS) throw new HostelError(409, 'too_many_photos', `a ticket holds at most ${MAX_PHOTOS} photos`)
    const [row] = (await tx.execute(sql`
      insert into hostel_ticket_photos (institution_id, ticket_id, name, type, size, sha256, content, added_by)
      values (${tenant}, ${t.id}, ${file.name}, ${file.type}, ${content.length}, ${createHash('sha256').update(content).digest('hex')}, ${content}, ${actor.id})
      returning id`)).rows as { id: string }[]
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'photo_added', detail: { photoId: row!.id } })
    return { id: row!.id, name: file.name, size: content.length, type: file.type }
  })
}

/** A photo for whoever may see its ticket; anyone else gets 404. */
export async function ticketPhoto(actor: Actor, id: string) {
  const tenant = requireTicketRole(actor, 'read')
  return withTenant(tenant, async (tx) => {
    const ctx = await ticketActor(tx, tenant, actor)
    const [p] = (await tx.execute(sql`select ticket_id, name, type, size, content from hostel_ticket_photos where id = ${id}`)).rows as {
      ticket_id: string
      name: string
      type: string
      size: number
      content: Buffer
    }[]
    if (!p) throw new HostelError(404, 'no_such_record', 'no such photo')
    await loadTicket(tx, ctx, p.ticket_id)
    // Cleaned again as it is sent (NEW-2151): a stored row may hold more than the picture.
    let content: Buffer
    try {
      content = cleanPhoto(p.content, p.type as 'image/png' | 'image/jpeg')
    } catch (e) {
      if (!(e instanceof BadImage)) throw e
      console.warn(JSON.stringify({ event: 'hostel.photo_unreadable', photoId: id }))
      throw new HostelError(409, 'photo_unreadable', 'this photo cannot be shown')
    }
    return { name: p.name, type: p.type, size: content.length, content }
  })
}


/** A student's own bed, as the raise form needs it: the room, and the block and floor for its common area. */
export async function myPlace(actor: Actor): Promise<{ roomId: string; blockId: string; floor: number; label: string } | null> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const [h] = (await tx.execute(sql`
      select r.id as room_id, r.block_id, r.floor::int as floor, r.number, b.code
        from hostel_allocations a join hostel_rooms r on r.id = a.room_id join hostel_blocks b on b.id = r.block_id
       where a.student_id = ${actor.id} and a.vacated_on is null limit 1`)).rows as { room_id: string; block_id: string; floor: number; number: string; code: string }[]
    return h ? { roomId: h.room_id, blockId: h.block_id, floor: Number(h.floor), label: `${h.code}-${h.number}` } : null
  })
}
