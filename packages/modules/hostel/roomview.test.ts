import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { HostelError, addRooms, addScope, allocate, createBlock, raiseTicket, roomView, type Actor } from './api'
import { allocations, blocks, checkIns, curfewCases, eventCursors, lateStayWindows, latePasses, leaves, policy, presenceLog, rooms, visitors, wardenScopes } from './schema'

const SLUG = 'hroom-test'
let inst: string
const ids = { adm: '', wf2: '', wb: '', s1: '', s2: '', s3: '' }
let blockA = ''
let blockB = ''
const room: Record<string, string> = {}

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@hroom.test`, role, institutionId: inst })
const admin = () => A(ids.adm, 'institution_admin')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const code = (e: unknown) => (e as HostelError).code

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([{ slug: SLUG, name: 'Room College', allowedEmailDomains: ['hroom.test'] }])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hroom.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'wf2@hroom.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'wb@hroom.test', institutionId: inst, role: 'hostel_staff', name: 'Block B Warden' },
      { email: 's1@hroom.test', institutionId: inst, role: 'student', name: 'Beta Student' },
      { email: 's2@hroom.test', institutionId: inst, role: 'student', name: 'Alpha Student' },
      { email: 's3@hroom.test', institutionId: inst, role: 'student', name: 'Gamma Student' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.wf2, ids.wb, ids.s1, ids.s2, ids.s3] = people.map((p) => p.id) as [string, string, string, string, string, string]
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    for (const t of [presenceLog, curfewCases, latePasses, lateStayWindows, wardenScopes, policy, eventCursors, checkIns, leaves, visitors, allocations, rooms, blocks]) {
      await tx.delete(t)
    }
  })
  blockA = (await createBlock(admin(), { code: 'a', name: 'A Block' })).id
  blockB = (await createBlock(admin(), { code: 'b', name: 'B Block' })).id
  room.A2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 3 }))[0]!.id
  room.A3 = (await addRooms(admin(), { blockId: blockA, numbers: ['301'], floor: 3, capacity: 2 }))[0]!.id
  await allocate(admin(), { roomId: room.A2, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.A2, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.A3, studentId: ids.s3, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
  await addScope(admin(), { userId: ids.wb, level: 'block', blockId: blockB })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

test('occupants and capacity', async () => {
  const v = await roomView(wf2(), { roomId: room.A2 })
  assert.deepEqual([v.block.code, v.number, v.floor, v.capacity, v.occupied], ['a', '201', 2, 3, 2])
  assert.deepEqual(v.occupants.map((o) => o.name), ['Alpha Student', 'Beta Student'])
  assert.deepEqual(v.occupants.map((o) => o.studentId).sort(), [ids.s1, ids.s2].sort())
  // A vacated bed is not an occupant.
  const open = await withTenant(inst, (tx) => tx.select().from(allocations).where(eq(allocations.studentId, ids.s1)))
  await withTenant(inst, (tx) => tx.update(allocations).set({ vacatedOn: '2026-11-10' }).where(eq(allocations.id, open[0]!.id)))
  assert.equal((await roomView(admin(), { roomId: room.A2 })).occupied, 1)
})

test('a floor warden of another floor, or another block, is 403 out_of_scope', async () => {
  await assert.rejects(roomView(wf2(), { roomId: room.A3 }), (e) => code(e) === 'out_of_scope')
  await assert.rejects(roomView(A(ids.wb, 'hostel_staff'), { roomId: room.A2 }), (e) => code(e) === 'out_of_scope')
  assert.equal((await roomView(admin(), { roomId: room.A3 })).number, '301')
})

test('an unknown room is 404 no_such_room; a student is refused', async () => {
  await assert.rejects(roomView(admin(), { roomId: crypto.randomUUID() }), (e) => code(e) === 'no_such_room')
  await assert.rejects(roomView(A(ids.s1, 'student'), { roomId: room.A2 }), (e) => code(e) === 'forbidden')
})

test('room view lists its open tickets and not closed ones; inventory is null', async () => {
  assert.deepEqual((await roomView(admin(), { roomId: room.A2 })).tickets, [])
  const open = await raiseTicket(admin(), { category: 'water', title: 'No water', description: 'The tap is dry', roomId: room.A2 })
  const done = await raiseTicket(admin(), { category: 'electrical', title: 'Fan', description: 'The fan is dead', roomId: room.A2 })
  await raiseTicket(admin(), { category: 'water', title: 'Elsewhere', description: 'Another room tap', roomId: room.A3 })
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set status = 'cancelled', closed_at = now(), closed_reason = 'cancelled' where id = ${done.id}`))
  const v = await roomView(admin(), { roomId: room.A2 })
  assert.equal(v.tickets.length, 1)
  assert.deepEqual([v.tickets[0]!.id, v.tickets[0]!.ref, v.tickets[0]!.category, v.tickets[0]!.status, v.tickets[0]!.priority, v.tickets[0]!.overdue], [open.id, open.ref, 'Water supply', 'open', 'normal', false])
  assert.equal(v.tickets[0]!.dueAt, open.dueAt)
  assert.equal(v.inventory, null)
})
