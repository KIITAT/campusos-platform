import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'

const SLUG = 'htks-test'
const SLUG_B = 'htks-test-b'
let inst = ''
let instB = ''
const ids = { staff: '', s1: '', sB: '' }
let blockId = ''
let blockB = ''
let roomId = ''

const saysDb = (re: RegExp) => (e: unknown) => {
  let text = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) text += x.message + '\n'
  return re.test(text)
}

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([
      { slug: SLUG, name: 'Ticket College', allowedEmailDomains: ['htks.test'] },
      { slug: SLUG_B, name: 'Ticket College B', allowedEmailDomains: ['htksb.test'] },
    ])
    .returning({ id: institutions.id })
  ;[inst, instB] = rows.map((r) => r.id) as [string, string]
  const people = await authDb
    .insert(users)
    .values([
      { email: 'staff@htks.test', institutionId: inst, role: 'hostel_staff', name: 'Staff' },
      { email: 's1@htks.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 'sb@htksb.test', institutionId: instB, role: 'student', name: 'S B' },
    ])
    .returning({ id: users.id })
  ;[ids.staff, ids.s1, ids.sB] = people.map((p) => p.id) as [string, string, string]
  const b = (await authDb.execute(sql`
    insert into hostel_blocks (institution_id, code, name) values (${inst}, 'a', 'A'), (${instB}, 'a', 'A') returning id, institution_id`)).rows as {
    id: string
    institution_id: string
  }[]
  blockId = b.find((x) => x.institution_id === inst)!.id
  blockB = b.find((x) => x.institution_id === instB)!.id
  roomId = (
    (await authDb.execute(sql`
    insert into hostel_rooms (institution_id, block_id, number, floor, capacity) values (${inst}, ${blockId}, '201', 2, 2) returning id`)).rows[0] as { id: string }
  ).id
})

beforeEach(async () => {
  await authDb.execute(sql`delete from hostel_tickets where institution_id in (${inst}, ${instB})`)
  await authDb.execute(sql`delete from hostel_ticket_categories where institution_id in (${inst}, ${instB})`)
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG_B))
})

const ticket = async (over: Record<string, unknown> = {}, tenant = inst, who = ids.s1, block = blockId) => {
  const v = {
    category: 'water',
    priority: 'normal',
    title: 'No water',
    description: 'Tap is dry',
    status: 'open',
    level: 0,
    resolved_at: null,
    resolution_note: null,
    closed_at: null,
    closed_reason: null,
    rating: null,
    rating_comment: null,
    ...over,
  }
  const [r] = (
    await withTenant(tenant, (tx) =>
      tx.execute(sql`
    insert into hostel_tickets (institution_id, category, priority, title, description, raised_by, student_id, block_id, room_id, floor,
      status, level, due_at, level_due_at, resolved_at, resolution_note, closed_at, closed_reason, rating, rating_comment)
    values (${tenant}, ${v.category}, ${v.priority}, ${v.title}, ${v.description}, ${who}, ${who}, ${block}, ${tenant === inst ? roomId : null}, 2,
      ${v.status}, ${v.level}, now() + interval '4 hours', now() + interval '1 hour', ${v.resolved_at}, ${v.resolution_note}, ${v.closed_at}, ${v.closed_reason}, ${v.rating}, ${v.rating_comment})
    returning id`),
    )
  ).rows as { id: string }[]
  return r!.id
}

const event = (tenant: string, ticketId: string, kind = 'created', actor: string | null = null, reason: string | null = null) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`
    insert into hostel_ticket_events (institution_id, ticket_id, actor_id, kind, reason) values (${tenant}, ${ticketId}, ${actor}, ${kind}, ${reason}) returning id`),
  )

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const photo = (tenant: string, ticketId: string, over: { type?: string; size?: number; name?: string } = {}) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`
    insert into hostel_ticket_photos (institution_id, ticket_id, name, type, size, sha256, content)
    values (${tenant}, ${ticketId}, ${over.name ?? 'a.png'}, ${over.type ?? 'image/png'}, ${over.size ?? PNG.length}, 'x', ${PNG})`),
  )

const category = (tenant: string, code: string, label: string, resolve: number, escalate: number) =>
  withTenant(tenant, (tx) =>
    tx.execute(sql`insert into hostel_ticket_categories (institution_id, code, label, resolve_minutes, escalate_after_minutes)
      values (${tenant}, ${code}, ${label}, ${resolve}, ${escalate})`),
  )

test('RLS isolation for each of the four tables', async () => {
  const tA = await ticket()
  const tB = await ticket({}, instB, ids.sB, blockB)
  await event(inst, tA)
  await event(instB, tB)
  await photo(inst, tA)
  await photo(instB, tB)
  await category(inst, 'water', 'Water', 60, 30)
  await category(instB, 'water', 'Water', 60, 30)
  for (const t of ['hostel_tickets', 'hostel_ticket_events', 'hostel_ticket_photos', 'hostel_ticket_categories']) {
    const rows = (await withTenant(inst, (tx) => tx.execute(sql`select institution_id from ${sql.raw(t)}`))).rows as { institution_id: string }[]
    assert.ok(rows.length >= 1, t)
    assert.ok(
      rows.every((r) => r.institution_id === inst),
      `${t} leaks another institution`,
    )
  }
  // An insert for another institution is refused by the policy.
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.execute(sql`insert into hostel_ticket_categories (institution_id, code, label, resolve_minutes, escalate_after_minutes) values (${instB}, 'x1', 'Label', 60, 30)`)),
    saysDb(/row-level security/),
  )
})

test('status, level, priority, title and description CHECKs refuse bad values', async () => {
  await assert.rejects(() => ticket({ status: 'done' }), saysDb(/hostel_tickets_status/))
  await assert.rejects(() => ticket({ level: 5 }), saysDb(/hostel_tickets_level/))
  await assert.rejects(() => ticket({ priority: 'asap' }), saysDb(/hostel_tickets_priority/))
  await assert.rejects(() => ticket({ title: 'ab' }), saysDb(/hostel_tickets_title/))
  await assert.rejects(() => ticket({ description: 'abcd' }), saysDb(/hostel_tickets_description/))
})

test('a resolved row without a note is refused', async () => {
  await assert.rejects(() => ticket({ status: 'resolved', resolved_at: new Date().toISOString() }), saysDb(/hostel_tickets_resolved/))
  await ticket({ status: 'resolved', resolved_at: new Date().toISOString(), resolution_note: 'fixed the tap' })
})

test('rating needs closed_reason confirmed', async () => {
  const now = new Date().toISOString()
  await assert.rejects(() => ticket({ status: 'closed', closed_at: now, closed_reason: 'auto', rating: 4 }), saysDb(/hostel_tickets_rating/))
  await assert.rejects(() => ticket({ status: 'closed', closed_at: now, closed_reason: 'confirmed', rating: 6 }), saysDb(/hostel_tickets_rating/))
  await assert.rejects(() => ticket({ status: 'open', rating: 3 }), saysDb(/hostel_tickets_rating/))
  await ticket({ status: 'closed', closed_at: now, closed_reason: 'confirmed', rating: 5, rating_comment: 'quick' })
  await assert.rejects(() => ticket({ status: 'closed', closed_at: now, closed_reason: 'confirmed', rating_comment: 'x' }), saysDb(/hostel_tickets_rating_comment/))
})

test('closed and cancelled need a close time and reason, others none', async () => {
  await assert.rejects(() => ticket({ status: 'closed' }), saysDb(/hostel_tickets_closed/))
  await assert.rejects(() => ticket({ status: 'open', closed_at: new Date().toISOString(), closed_reason: 'auto' }), saysDb(/hostel_tickets_closed/))
})

test('events: UPDATE of kind or detail refused, direct DELETE refused, deleting the ticket cascades its events', async () => {
  const t = await ticket()
  const [e] = (await event(inst, t)).rows as { id: string }[]
  await assert.rejects(() => withTenant(inst, (tx) => tx.execute(sql`update hostel_ticket_events set kind = 'closed' where id = ${e!.id}`)), saysDb(/append-only/))
  await assert.rejects(() => withTenant(inst, (tx) => tx.execute(sql`update hostel_ticket_events set detail = '{"a":1}' where id = ${e!.id}`)), saysDb(/append-only/))
  await assert.rejects(() => withTenant(inst, (tx) => tx.execute(sql`delete from hostel_ticket_events where id = ${e!.id}`)), saysDb(/append-only/))
  await withTenant(inst, (tx) => tx.execute(sql`delete from hostel_tickets where id = ${t}`))
  const left = (await withTenant(inst, (tx) => tx.execute(sql`select 1 from hostel_ticket_events where ticket_id = ${t}`))).rows
  assert.equal(left.length, 0)
})

test('events: deleting a staff user sets actor_id null on their events and succeeds', async () => {
  const [u] = await authDb.insert(users).values({ email: 'gone@htks.test', institutionId: inst, role: 'hostel_staff', name: 'Gone' }).returning({ id: users.id })
  const t = await ticket()
  const [e] = (await event(inst, t, 'acknowledged', u!.id)).rows as { id: string }[]
  await authDb.delete(users).where(eq(users.id, u!.id))
  const [row] = (await withTenant(inst, (tx) => tx.execute(sql`select actor_id from hostel_ticket_events where id = ${e!.id}`))).rows as { actor_id: string | null }[]
  assert.equal(row!.actor_id, null)
})

test('events: setting reason to [erased] is allowed, setting it to any other text is refused', async () => {
  const t = await ticket()
  const [e] = (await event(inst, t, 'escalated_manual', ids.staff, 'it is still leaking')).rows as { id: string }[]
  await assert.rejects(() => withTenant(inst, (tx) => tx.execute(sql`update hostel_ticket_events set reason = 'changed my mind' where id = ${e!.id}`)), saysDb(/append-only/))
  await assert.rejects(
    () => withTenant(inst, (tx) => tx.execute(sql`update hostel_ticket_events set reason = '[erased]', actor_id = null where id = ${e!.id}`)),
    saysDb(/append-only/),
  )
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_ticket_events set reason = '[erased]' where id = ${e!.id}`))
  const [row] = (await withTenant(inst, (tx) => tx.execute(sql`select reason from hostel_ticket_events where id = ${e!.id}`))).rows as { reason: string }[]
  assert.equal(row!.reason, '[erased]')
})

test('event kind and reason length are checked', async () => {
  const t = await ticket()
  await assert.rejects(() => event(inst, t, 'whatever'), saysDb(/hostel_ticket_events_kind/))
  await assert.rejects(() => event(inst, t, 'escalated_manual', ids.staff, 'no'), saysDb(/hostel_ticket_events_reason/))
})

test('photo size must equal the bytes', async () => {
  const t = await ticket()
  await assert.rejects(() => photo(inst, t, { size: PNG.length + 1 }), saysDb(/hostel_ticket_photos_size/))
  await photo(inst, t)
})

test('photo type png or jpeg only', async () => {
  const t = await ticket()
  await assert.rejects(() => photo(inst, t, { type: 'image/gif' }), saysDb(/hostel_ticket_photos_type/))
  await photo(inst, t, { type: 'image/jpeg' })
})

test('category bounds', async () => {
  await assert.rejects(() => category(inst, 'Bad', 'Label', 60, 30), saysDb(/hostel_ticket_categories_code/))
  await assert.rejects(() => category(inst, 'okc', 'x', 60, 30), saysDb(/hostel_ticket_categories_label/))
  await assert.rejects(() => category(inst, 'okc', 'Label', 20, 15), saysDb(/hostel_ticket_categories_times/))
  await assert.rejects(() => category(inst, 'okc', 'Label', 43201, 30), saysDb(/hostel_ticket_categories_times/))
  await assert.rejects(() => category(inst, 'okc', 'Label', 60, 61), saysDb(/hostel_ticket_categories_times/))
  await assert.rejects(() => category(inst, 'okc', 'Label', 60, 14), saysDb(/hostel_ticket_categories_times/))
  await category(inst, 'okc', 'Label', 60, 60)
})

// --- privacy (P2-22c, D1383) -------------------------------------------------

test("erasure blanks a person's tickets and deletes their photos; staff events and the ticket rows remain", async () => {
  const t = await ticket({ status: 'closed', closed_at: new Date().toISOString(), closed_reason: 'confirmed', rating: 4, rating_comment: 'good', resolution_note: 'fixed it', resolved_at: new Date().toISOString() })
  const other = await ticket({}, inst, ids.staff)
  await photo(inst, t)
  await event(inst, t, 'escalated_manual', ids.s1, 'my own typed reason')
  await event(inst, t, 'escalated_manual', ids.staff, 'a warden typed this')
  await photo(inst, other)
  const [r] = (await withTenant(inst, (tx) => tx.execute(sql`select dpdp_subject.erase_hostel(${ids.s1}) as r`))).rows as { r: Record<string, number> }[]
  assert.equal(r!.r.hostel_tickets, 1)
  assert.equal(r!.r.hostel_ticket_photos, 1)
  assert.equal(r!.r.hostel_ticket_events, 1)
  const [row] = (await withTenant(inst, (tx) => tx.execute(sql`select title, description, resolution_note, rating_comment, status, rating from hostel_tickets where id = ${t}`))).rows as Record<string, unknown>[]
  assert.deepEqual([row!.title, row!.description, row!.resolution_note, row!.rating_comment, row!.status, row!.rating], ['[erased]', '[erased]', '[erased]', '[erased]', 'closed', 4])
  assert.equal((await withTenant(inst, (tx) => tx.execute(sql`select 1 from hostel_ticket_photos where ticket_id = ${t}`))).rows.length, 0)
  assert.equal((await withTenant(inst, (tx) => tx.execute(sql`select 1 from hostel_ticket_photos where ticket_id = ${other}`))).rows.length, 1)
  const ev = (await withTenant(inst, (tx) => tx.execute(sql`select actor_id, reason from hostel_ticket_events where ticket_id = ${t} order by reason`))).rows as { actor_id: string; reason: string }[]
  assert.deepEqual(ev.map((e) => e.reason).sort(), ['[erased]', 'a warden typed this'])
  // A second erasure changes nothing and still runs.
  const [again] = (await withTenant(inst, (tx) => tx.execute(sql`select dpdp_subject.erase_hostel(${ids.s1}) as r`))).rows as { r: Record<string, number> }[]
  assert.equal(again!.r.hostel_tickets, 0)
})

test('purge deletes tickets closed over 3 years ago with their events, keeps recent and active ones, and drops photos after 365 days', async () => {
  const at = (interval: string, status = 'closed') => ticket({ status, closed_at: status === 'closed' ? new Date(Date.now() - ms(interval)).toISOString() : null, closed_reason: status === 'closed' ? 'auto' : null })
  const ms = (i: string) => Number(i) * 86_400_000
  const old = await at('1200')
  const mid = await at('400')
  const fresh = await at('10')
  const active = await ticket({})
  for (const t of [old, mid, fresh, active]) await photo(inst, t)
  await event(inst, old)
  const [r] = (await authDb.execute(sql`select dpdp_retention.purge_hostel(${inst}::uuid) as r`)).rows as { r: Record<string, number> }[]
  assert.equal(r!.r.hostel_tickets, 1)
  assert.equal(r!.r.hostel_ticket_photos, 2)
  const left = (await authDb.execute(sql`select id from hostel_tickets where institution_id = ${inst}`)).rows.map((x) => (x as { id: string }).id).sort()
  assert.deepEqual(left, [mid, fresh, active].sort())
  assert.equal((await authDb.execute(sql`select 1 from hostel_ticket_events where ticket_id = ${old}`)).rows.length, 0)
  const photos = async (t: string) => (await authDb.execute(sql`select 1 from hostel_ticket_photos where ticket_id = ${t}`)).rows.length
  assert.deepEqual([await photos(mid), await photos(fresh), await photos(active)], [0, 1, 1])
})

test("purge for one institution leaves another's tickets alone", async () => {
  const old = new Date(Date.now() - 1200 * 86_400_000).toISOString()
  const a = await ticket({ status: 'closed', closed_at: old, closed_reason: 'auto' })
  const b = await ticket({ status: 'closed', closed_at: old, closed_reason: 'auto' }, instB, ids.sB, blockB)
  await authDb.execute(sql`select dpdp_retention.purge_hostel(${inst}::uuid)`)
  assert.equal((await authDb.execute(sql`select 1 from hostel_tickets where id = ${a}`)).rows.length, 0)
  assert.equal((await authDb.execute(sql`select 1 from hostel_tickets where id = ${b}`)).rows.length, 1)
})
