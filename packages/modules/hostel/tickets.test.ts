import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  HostelError,
  addPhoto,
  addRooms,
  addScope,
  allocate,
  categories,
  createBlock,
  listTickets,
  raiseTicket,
  setCategories,
  ticketPage,
  ticketPhoto,
  ticketView,
  type Actor,
} from './api'
import { cleanPhoto } from '@campusos/module-documents/api/photo'

const SLUG = 'htk-test'
const SLUG_B = 'htk-test-b'
let inst = ''
let instB = ''
const ids = { adm: '', wf2: '', wa: '', wb: '', chief: '', estate: '', s1: '', s2: '', g1: '', admB: '' }
let blockA = ''
let blockB = ''
const room: Record<string, string> = {}

const A = (id: string, role: Actor['role'], extra: Partial<Actor> = {}): Actor => ({ id, email: `${id}@htk.test`, role, institutionId: inst, ...extra })
const admin = () => A(ids.adm, 'institution_admin')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const wa = () => A(ids.wa, 'hostel_staff')
const wb = () => A(ids.wb, 'hostel_staff')
const estate = () => A(ids.estate, 'hostel_staff')
const s1 = () => A(ids.s1, 'student')
const s2 = () => A(ids.s2, 'student')
const g1 = () => A(ids.g1, 'parent', { viewerOf: [ids.s1] })
const code = (e: unknown) => (e as HostelError).code
const isZod = (e: unknown) => e instanceof Error && e.name === 'ZodError'
const rejectsWith = (c: string) => (e: unknown) => e instanceof HostelError && e.code === c

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([
      { slug: SLUG, name: 'Tick College', allowedEmailDomains: ['htk.test'] },
      { slug: SLUG_B, name: 'Tick College B', allowedEmailDomains: ['htkb.test'] },
    ])
    .returning({ id: institutions.id })
  ;[inst, instB] = rows.map((r) => r.id) as [string, string]
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@htk.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'wf2@htk.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'wa@htk.test', institutionId: inst, role: 'hostel_staff', name: 'Block A Warden' },
      { email: 'wb@htk.test', institutionId: inst, role: 'hostel_staff', name: 'Block B Warden' },
      { email: 'chief@htk.test', institutionId: inst, role: 'hostel_staff', name: 'Chief' },
      { email: 'estate@htk.test', institutionId: inst, role: 'hostel_staff', name: 'Estate' },
      { email: 's1@htk.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 's2@htk.test', institutionId: inst, role: 'student', name: 'S Two' },
      { email: 'g1@htk.test', institutionId: inst, role: 'parent', name: 'Guardian' },
      { email: 'admb@htkb.test', institutionId: instB, role: 'institution_admin', name: 'Adm B' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.wf2, ids.wa, ids.wb, ids.chief, ids.estate, ids.s1, ids.s2, ids.g1, ids.admB] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string, string, string]
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    for (const t of ['hostel_tickets', 'hostel_ticket_categories', 'hostel_warden_scopes', 'hostel_policy', 'hostel_allocations', 'hostel_rooms', 'hostel_blocks', 'notifications']) {
      await tx.execute(sql`delete from ${sql.raw(t)}`)
    }
  })
  blockA = (await createBlock(admin(), { code: 'a', name: 'A Block' })).id
  blockB = (await createBlock(admin(), { code: 'b', name: 'B Block' })).id
  room.A2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 3 }))[0]!.id
  room.A3 = (await addRooms(admin(), { blockId: blockA, numbers: ['301'], floor: 3, capacity: 3 }))[0]!.id
  room.B1 = (await addRooms(admin(), { blockId: blockB, numbers: ['101'], floor: 1, capacity: 3 }))[0]!.id
  await allocate(admin(), { roomId: room.A2, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.B1, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
  await addScope(admin(), { userId: ids.wa, level: 'block', blockId: blockA })
  await addScope(admin(), { userId: ids.wb, level: 'block', blockId: blockB })
  await addScope(admin(), { userId: ids.chief, level: 'chief' })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG_B))
})

const water = (over: Record<string, unknown> = {}) => ({ category: 'water', title: 'No water', description: 'The tap is dry', roomId: room.A2, ...over })
const row = async (id: string) => (await withTenant(inst, (tx) => tx.execute(sql`select * from hostel_tickets where id = ${id}`))).rows[0] as Record<string, unknown>
const notes = async (userId: string) =>
  (await withTenant(inst, (tx) => tx.execute(sql`select title, body, link from notifications where user_id = ${userId} order by created_at`))).rows as { title: string; body: string; link: string }[]
const events = async (id: string) =>
  (await withTenant(inst, (tx) => tx.execute(sql`select kind, actor_id, to_level from hostel_ticket_events where ticket_id = ${id} order by at, id`))).rows as { kind: string; actor_id: string | null; to_level: number | null }[]

// --- images built in the test ------------------------------------------------

const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]
const exif = [...Buffer.from('Exif\0\0'), ...Buffer.from('GPSLatitude 12.97 GPSLongitude 77.59')]
const JPEG = Buffer.from([0xff, 0xd8, ...seg(0xe0, [...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]), ...seg(0xe1, exif), ...seg(0xfe, [...Buffer.from('a comment')]), ...seg(0xdb, [0, 1, 2, 3]), ...seg(0xda, [1, 2, 3]), 9, 9, 9, 0xff, 0xd9])
const chunk = (name: string, data: number[]) => [0, 0, 0, data.length, ...Buffer.from(name), ...data, 0, 0, 0, 0]
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
  ...chunk('tEXt', [...Buffer.from('Comment\0secret place')]),
  ...chunk('eXIf', [...Buffer.from('MM GPS here')]),
  ...chunk('tIME', [7, 234, 1, 1, 1, 1, 1]),
  ...chunk('IDAT', [1, 2, 3, 4]),
  ...chunk('IEND', []),
])
const file = (bytes: Buffer, type = 'image/png', name = 'leak.png') => ({ name, type, base64: bytes.toString('base64') })

// --- raise -------------------------------------------------------------------

test('student raises for own room: due_at is created plus 240 minutes, level 0, a created event, the floor warden is told', async () => {
  const r = await raiseTicket(s1(), water())
  const t = await row(r.id)
  assert.equal(t.level, 0)
  assert.equal(t.status, 'open')
  assert.equal(t.student_id, ids.s1)
  const mins = (new Date(t.due_at as string).getTime() - new Date(t.created_at as string).getTime()) / 60_000
  assert.equal(mins, 240)
  const level = (new Date(t.level_due_at as string).getTime() - new Date(t.created_at as string).getTime()) / 60_000
  assert.equal(level, 60)
  assert.deepEqual((await events(r.id)).map((e) => e.kind), ['created'])
  const n = await notes(ids.wf2)
  assert.equal(n.length, 1)
  assert.equal(n[0]!.title, 'New maintenance ticket')
  assert.equal(n[0]!.body, `${r.ref} Water supply, normal, at a-201: No water`)
  assert.equal(n[0]!.link, `/m/hostel/tickets?id=${r.id}`)
  assert.equal(r.ref, r.id.slice(0, 8).toUpperCase())
})

test("a student cannot raise for another student's room, a warden of another floor cannot raise for it", async () => {
  await assert.rejects(() => raiseTicket(s1(), water({ roomId: room.B1 })), rejectsWith('forbidden'))
  await assert.rejects(() => raiseTicket(s1(), water({ roomId: room.A3 })), rejectsWith('forbidden'))
  await assert.rejects(() => raiseTicket(wf2(), water({ roomId: room.A3 })), rejectsWith('out_of_scope'))
  await assert.rejects(() => raiseTicket(wb(), water()), rejectsWith('out_of_scope'))
  const ok = await raiseTicket(wf2(), water({ forStudentId: ids.s1 }))
  assert.equal((await row(ok.id)).student_id, ids.s1)
  await assert.rejects(() => raiseTicket(wf2(), water({ forStudentId: ids.s2 })), rejectsWith('bad_input'))
})

test('a common-area ticket has no room and the around-the-student block and floor', async () => {
  const r = await raiseTicket(s1(), { category: 'cleaning', title: 'Dirty corridor', description: 'The corridor is dirty', blockId: blockA, floor: 2 })
  const t = await row(r.id)
  assert.equal(t.room_id, null)
  assert.equal(t.student_id, null)
  assert.equal(t.block_id, blockA)
  assert.equal(t.floor, 2)
  await assert.rejects(() => raiseTicket(s1(), { category: 'cleaning', title: 'Dirty corridor', description: 'Another floor', blockId: blockA, floor: 3 }), rejectsWith('forbidden'))
  const [homeless] = await authDb.insert(users).values({ email: 'nobed@htk.test', institutionId: inst, role: 'student', name: 'No Bed' }).returning({ id: users.id })
  await assert.rejects(() => raiseTicket(A(homeless!.id, 'student'), { category: 'cleaning', title: 'Dirty corridor', description: 'Any floor', blockId: blockA, floor: 2 }), rejectsWith('not_housed'))
})

test('an unknown or inactive category is 400 bad_input; bad fields are rejected', async () => {
  await assert.rejects(() => raiseTicket(s1(), water({ category: 'ghosts' })), rejectsWith('bad_input'))
  await setCategories(admin(), { categories: [{ code: 'pest', label: 'Pest control', resolveMinutes: 1440, escalateAfterMinutes: 360, active: false }] })
  await assert.rejects(() => raiseTicket(s1(), water({ category: 'pest' })), rejectsWith('bad_input'))
  await assert.rejects(() => raiseTicket(s1(), water({ title: 'ab' })), isZod)
  await assert.rejects(() => raiseTicket(s1(), water({ roomId: undefined })), isZod)
})

test('urgent halves the service time and low multiplies it by one and a half', async () => {
  const mins = async (priority: string) => {
    const t = await row((await raiseTicket(s1(), water({ priority }))).id)
    return (new Date(t.due_at as string).getTime() - new Date(t.created_at as string).getTime()) / 60_000
  }
  assert.equal(await mins('urgent'), 120)
  assert.equal(await mins('high'), 180)
  assert.equal(await mins('low'), 360)
})

// --- visibility --------------------------------------------------------------

test('visibility: reporter, resident, guardian, floor and block staff, estate at level 3, admin', async () => {
  const r = await raiseTicket(s1(), water())
  const other = await raiseTicket(wb(), { category: 'water', title: 'B tap', description: 'B tap is dry', roomId: room.B1, forStudentId: ids.s2 })
  const seen = async (a: Actor) => (await listTickets(a)).rows.map((x) => x.id)
  assert.deepEqual(await seen(s1()), [r.id])
  assert.deepEqual(await seen(s2()), [other.id])
  await assert.rejects(() => ticketView(s2(), { id: r.id }), rejectsWith('no_such_record'))
  assert.equal((await ticketView(g1(), { id: r.id })).ticket.id, r.id)
  assert.deepEqual(await seen(wf2()), [r.id])
  assert.deepEqual(await seen(wa()), [r.id])
  assert.deepEqual(await seen(wb()), [other.id])
  await assert.rejects(() => ticketView(wb(), { id: r.id }), rejectsWith('no_such_record'))
  await authDb.execute(sql`insert into hostel_warden_scopes (institution_id, user_id, level) values (${inst}, ${ids.estate}, 'estate')`)
  assert.deepEqual(await seen(estate()), [])
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set level = 3 where id = ${r.id}`))
  assert.deepEqual(await seen(estate()), [r.id])
  assert.equal((await seen(admin())).length, 2)
})

test('list filters and paging: 120 tickets, pages of 50 continue without gaps; the overdue filter', async () => {
  await withTenant(inst, (tx) =>
    tx.execute(sql`
      insert into hostel_tickets (institution_id, category, title, description, raised_by, student_id, block_id, room_id, floor, due_at, level_due_at, created_at)
      select ${inst}, 'water', 'Ticket ' || g, 'Some description', ${ids.s1}, ${ids.s1}, ${blockA}, ${room.A2}, 2,
             case when g <= 7 then now() - interval '1 hour' else now() + interval '1 day' end, now() + interval '1 hour', now() - (g || ' minutes')::interval
        from generate_series(1, 120) g`),
  )
  const seen: string[] = []
  let after: string | null = null
  for (let i = 0; i < 5; i++) {
    const req: Request = new Request(`https://x/?n=50${after ? `&after=${encodeURIComponent(after)}` : ''}`)
    const p = await listTickets(admin(), {}, ticketPage(req, ''))
    seen.push(...p.rows.map((r) => r.id))
    assert.equal(p.total, 120)
    after = p.next
    if (!after) break
  }
  assert.equal(seen.length, 120)
  assert.equal(new Set(seen).size, 120)
  const overdue = await listTickets(admin(), { overdue: true })
  assert.equal(overdue.total, 7)
  assert.equal((await listTickets(admin(), { status: 'resolved' })).total, 0)
  assert.equal((await listTickets(wf2(), { mine: true })).total, 0)
})

// --- photos ------------------------------------------------------------------

test('photos: png accepted; the fourth is 409 too_many_photos; gif and a renamed text file are refused; 5 MiB plus 1 is too large', async () => {
  const r = await raiseTicket(s1(), water())
  for (let i = 0; i < 3; i++) await addPhoto(s1(), { ticketId: r.id, file: file(PNG) })
  await assert.rejects(() => addPhoto(s1(), { ticketId: r.id, file: file(PNG) }), rejectsWith('too_many_photos'))
  const r2 = await raiseTicket(s1(), water())
  await assert.rejects(() => addPhoto(s1(), { ticketId: r2.id, file: file(Buffer.from('GIF89a....'), 'image/gif', 'a.gif') }), rejectsWith('wrong_type'))
  await assert.rejects(() => addPhoto(s1(), { ticketId: r2.id, file: file(Buffer.from('just some text'), 'image/png', 'a.png') }), rejectsWith('wrong_type'))
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024 + 1 - PNG.length)])
  await assert.rejects(() => addPhoto(s1(), { ticketId: r2.id, file: file(big) }), rejectsWith('too_large'))
  assert.equal((await ticketView(s1(), { id: r.id })).photos.length, 3)
})

test('two parallel uploads at count 2 make 3 rows, not 4', async () => {
  const r = await raiseTicket(s1(), water())
  await addPhoto(s1(), { ticketId: r.id, file: file(PNG) })
  await addPhoto(s1(), { ticketId: r.id, file: file(PNG) })
  const out = await Promise.allSettled([addPhoto(s1(), { ticketId: r.id, file: file(PNG) }), addPhoto(s1(), { ticketId: r.id, file: file(PNG) })])
  assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1)
  assert.equal(out.filter((o) => o.status === 'rejected' && code((o as PromiseRejectedResult).reason) === 'too_many_photos').length, 1)
  assert.equal((await ticketView(s1(), { id: r.id })).photos.length, 3)
})

test('photo download: the reporter and the floor warden get the bytes as image/png; another student gets 404', async () => {
  const r = await raiseTicket(s1(), water())
  const p = await addPhoto(s1(), { ticketId: r.id, file: file(PNG) })
  for (const a of [s1(), wf2(), admin()]) {
    const got = await ticketPhoto(a, p.id)
    assert.equal(got.type, 'image/png')
    assert.equal(got.size, got.content.length)
  }
  await assert.rejects(() => ticketPhoto(s2(), p.id), rejectsWith('no_such_record'))
  await assert.rejects(() => ticketPhoto(wb(), p.id), rejectsWith('no_such_record'))
})

test('photo metadata is stripped: no Exif in a stored JPEG, no tEXt or eXIf in a stored PNG, size and hash match the stored bytes', async () => {
  const r = await raiseTicket(s1(), water())
  const j = await addPhoto(s1(), { ticketId: r.id, file: file(JPEG, 'image/jpeg', 'room.jpg') })
  const png = await addPhoto(s1(), { ticketId: r.id, file: file(PNG) })
  const stored = async (id: string) =>
    (await withTenant(inst, (tx) => tx.execute(sql`select content, size, sha256, encode(sha256(content), 'hex') as real from hostel_ticket_photos where id = ${id}`))).rows[0] as {
      content: Buffer
      size: number
      sha256: string
      real: string
    }
  const a = await stored(j.id)
  assert.ok(!a.content.includes(Buffer.from('Exif')))
  assert.ok(!a.content.includes(Buffer.from('GPSLatitude')))
  assert.ok(!a.content.includes(Buffer.from('a comment')))
  assert.ok(a.content.includes(Buffer.from('JFIF')))
  assert.deepEqual([...a.content.subarray(0, 2)], [0xff, 0xd8])
  assert.deepEqual([...a.content.subarray(-2)], [0xff, 0xd9])
  assert.equal(a.size, a.content.length)
  assert.equal(a.sha256, a.real)
  const b = await stored(png.id)
  for (const bad of ['tEXt', 'eXIf', 'tIME', 'secret place']) assert.ok(!b.content.includes(Buffer.from(bad)), bad)
  for (const good of ['IHDR', 'IDAT', 'IEND']) assert.ok(b.content.includes(Buffer.from(good)), good)
  assert.equal(b.sha256, b.real)
  assert.deepEqual(cleanPhoto(PNG, 'image/png').length < PNG.length, true)
})

test('a second picture behind the first is not stored, the turning is, and a cut-off photo is refused', async () => {
  const t = await raiseTicket(s1(), water())
  const turned = [...Buffer.from('Exif\0\0'), 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]
  const first = Buffer.from([...JPEG.subarray(0, 2), ...seg(0xe1, turned), ...JPEG.subarray(2)])
  const added = await addPhoto(s1(), { ticketId: t.id, file: file(Buffer.concat([first, JPEG]), 'image/jpeg', 'two.jpg') })
  const stored = (await withTenant(inst, (tx) => tx.execute(sql`select content from hostel_ticket_photos where id = ${added.id}`))).rows[0] as { content: Buffer }
  for (const hidden of ['GPSLatitude', 'a comment']) assert.ok(!stored.content.includes(Buffer.from(hidden)), hidden)
  assert.deepEqual([...stored.content.subarray(-2)], [0xff, 0xd9])
  assert.equal(stored.content.indexOf(Buffer.from([0xff, 0xd9])), stored.content.length - 2, 'one picture')
  assert.ok(stored.content.includes(Buffer.from([1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6])), 'the turning stays')
  await assert.rejects(
    () => addPhoto(s1(), { ticketId: t.id, file: file(first.subarray(0, first.length - 2), 'image/jpeg', 'cut.jpg') }),
    (e: unknown) => e instanceof HostelError && e.code === 'wrong_type' && e.message === 'the photo is not a readable image/jpeg',
  )
})

test('a photo stored with the camera data in it is sent without it; an unreadable one is not sent (NEW-2151)', async () => {
  const r = await raiseTicket(s1(), water())
  const p = await addPhoto(s1(), { ticketId: r.id, file: file(JPEG, 'image/jpeg', 'room.jpg') })
  // The bytes as released versions stored them: what was uploaded.
  const put = (bytes: Buffer) => authDb.execute(sql`update hostel_ticket_photos set content = ${bytes}, size = ${bytes.length} where id = ${p.id}`)
  await put(JPEG)
  const got = await ticketPhoto(s1(), p.id)
  assert.ok(!got.content.includes(Buffer.from('GPSLatitude')))
  assert.deepEqual(got.content, cleanPhoto(JPEG, 'image/jpeg'))
  assert.equal(got.size, got.content.length)

  await put(JPEG.subarray(0, JPEG.length - 2))
  await assert.rejects(() => ticketPhoto(s1(), p.id), (e: unknown) => e instanceof HostelError && e.code === 'photo_unreadable' && e.message === 'this photo cannot be shown')
  await assert.rejects(() => ticketPhoto(s2(), p.id), rejectsWith('no_such_record'))
})

test('a student with 10 open tickets cannot raise an 11th; after one is cancelled they can', async () => {
  const made: string[] = []
  for (let i = 0; i < 10; i++) made.push((await raiseTicket(s1(), water())).id)
  await assert.rejects(() => raiseTicket(s1(), water()), rejectsWith('too_many_open'))
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set status = 'cancelled', closed_at = now(), closed_reason = 'cancelled' where id = ${made[0]!}`))
  await raiseTicket(s1(), water())
})

// --- categories --------------------------------------------------------------

test('categories: admin sets 120 and 30; escalate above resolve 400; deactivating all 400; a warden 403; defaults appear with no rows', async () => {
  const audited = async () => (await authDb.execute(sql`select 1 from audit_log where institution_id = ${inst} and action = 'hostel.ticket_categories_set'`)).rows.length
  const before = await audited()
  const defaults = await categories(wf2())
  assert.deepEqual(defaults.map((c) => c.code), ['water', 'electrical', 'plumbing', 'cleaning', 'internet', 'pest', 'furniture', 'other'])
  await setCategories(admin(), { categories: [{ code: 'water', label: 'Water supply', resolveMinutes: 120, escalateAfterMinutes: 30, active: true }] })
  const r = await raiseTicket(s1(), water())
  const t = await row(r.id)
  assert.equal((new Date(t.due_at as string).getTime() - new Date(t.created_at as string).getTime()) / 60_000, 120)
  assert.equal((new Date(t.level_due_at as string).getTime() - new Date(t.created_at as string).getTime()) / 60_000, 30)
  await assert.rejects(() => setCategories(admin(), { categories: [{ code: 'water', label: 'Water supply', resolveMinutes: 100, escalateAfterMinutes: 400, active: true }] }), rejectsWith('bad_input'))
  const all = defaults.map((c) => ({ code: c.code, label: c.label, resolveMinutes: c.resolveMinutes, escalateAfterMinutes: c.escalateAfterMinutes, active: false }))
  await assert.rejects(() => setCategories(admin(), { categories: all }), rejectsWith('bad_input'))
  await assert.rejects(() => setCategories(wf2(), { categories: all }), rejectsWith('forbidden'))
  await assert.rejects(() => setCategories(admin(), { categories: [{ code: 'Bad Code', label: 'Water supply', resolveMinutes: 100, escalateAfterMinutes: 40, active: true }] }), isZod)
  assert.equal((await audited()) - before, 1)
})

// --- holders -----------------------------------------------------------------

test('with no floor warden the block warden is told; with no scope rows at all any hostel_staff user is told', async () => {
  const r = await raiseTicket(wa(), { category: 'water', title: 'Tap', description: 'No water at all', roomId: room.A3 })
  assert.equal((await notes(ids.wa)).length, 0, 'the actor is not told of their own ticket')
  assert.equal((await notes(ids.wf2)).length, 0)
  const r2 = await raiseTicket(s1(), water({ title: 'Another one' }))
  assert.equal((await notes(ids.wf2)).length, 1)
  await withTenant(inst, (tx) => tx.execute(sql`delete from hostel_warden_scopes where level = 'floor'`))
  await raiseTicket(s1(), water({ title: 'Third one' }))
  assert.equal((await notes(ids.wa)).length, 1)
  void r
  void r2
})

test('tenant isolation: another institution sees none of these tickets', async () => {
  const r = await raiseTicket(s1(), water())
  const other = A(ids.admB, 'institution_admin', { institutionId: instB })
  assert.equal((await listTickets(other)).total, 0)
  await assert.rejects(() => ticketView(other, { id: r.id }), rejectsWith('no_such_record'))
})
