import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  HostelError,
  acknowledge,
  addRooms,
  addScope,
  allocate,
  assignTicket,
  cancelTicket,
  confirmTicket,
  createBlock,
  raiseTicket,
  reopenTicket,
  setTicketStatus,
  ticketView,
  type Actor,
} from './api'

const SLUG = 'htf-test'
let inst = ''
const ids = { adm: '', wf2: '', wf2b: '', wa: '', s1: '', s2: '' }
let blockA = ''
const room: Record<string, string> = {}

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@htf.test`, role, institutionId: inst })
const admin = () => A(ids.adm, 'institution_admin')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const wf2b = () => A(ids.wf2b, 'hostel_staff')
const wa = () => A(ids.wa, 'hostel_staff')
const s1 = () => A(ids.s1, 'student')
const s2 = () => A(ids.s2, 'student')
const rejectsWith = (c: string) => (e: unknown) => e instanceof HostelError && e.code === c
const isZod = (e: unknown) => e instanceof Error && e.name === 'ZodError'

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Flow College', allowedEmailDomains: ['htf.test'] }).returning({ id: institutions.id })
  inst = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@htf.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'wf2@htf.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'wf2b@htf.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Second' },
      { email: 'wa@htf.test', institutionId: inst, role: 'hostel_staff', name: 'Block A Warden' },
      { email: 's1@htf.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 's2@htf.test', institutionId: inst, role: 'student', name: 'S Two' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.wf2, ids.wf2b, ids.wa, ids.s1, ids.s2] = people.map((p) => p.id) as [string, string, string, string, string, string]
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    for (const t of ['hostel_tickets', 'hostel_ticket_categories', 'hostel_warden_scopes', 'hostel_policy', 'hostel_allocations', 'hostel_rooms', 'hostel_blocks', 'notifications']) {
      await tx.execute(sql`delete from ${sql.raw(t)}`)
    }
  })
  blockA = (await createBlock(admin(), { code: 'a', name: 'A Block' })).id
  room.A2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 3 }))[0]!.id
  await allocate(admin(), { roomId: room.A2, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.A2, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
  await addScope(admin(), { userId: ids.wf2b, level: 'floor', blockId: blockA, floor: 2 })
  await addScope(admin(), { userId: ids.wa, level: 'block', blockId: blockA })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const raise = async (who: Actor = s1()) => (await raiseTicket(who, { category: 'water', title: 'No water', description: 'The tap is dry', roomId: room.A2 })).id
const row = async (id: string) => (await withTenant(inst, (tx) => tx.execute(sql`select * from hostel_tickets where id = ${id}`))).rows[0] as Record<string, unknown>
const minutes = (a: unknown, b: unknown) => Math.round((new Date(a as string).getTime() - new Date(b as string).getTime()) / 60_000)
const events = async (id: string) =>
  (await withTenant(inst, (tx) => tx.execute(sql`select kind, actor_id, from_status, to_status, from_level, to_level, reason from hostel_ticket_events where ticket_id = ${id} order by at, id`))).rows as {
    kind: string
    actor_id: string | null
    from_status: string | null
    to_status: string | null
    from_level: number | null
    to_level: number | null
    reason: string | null
  }[]
const notes = async (userId: string) =>
  (await withTenant(inst, (tx) => tx.execute(sql`select title, body from notifications where user_id = ${userId} order by created_at`))).rows as { title: string; body: string }[]
const setRow = (id: string, set: ReturnType<typeof sql>) => withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set ${set} where id = ${id}`))
const audits = async (action: string) =>
  (await authDb.execute(sql`select 1 from audit_log where institution_id = ${inst} and action = ${action}`)).rows.length

const resolve = (who: Actor, id: string, note = 'Plumber fixed the tap') => setTicketStatus(who, { ticketId: id, status: 'resolved', note })

test('floor warden acknowledges: acknowledged, assigned, event, reporter told; a second acknowledge is 409 already_taken, and two at once make one winner', async () => {
  const id = await raise()
  await acknowledge(wf2(), { ticketId: id })
  const t = await row(id)
  assert.equal(t.status, 'acknowledged')
  assert.equal(t.assigned_to, ids.wf2)
  assert.ok(t.acknowledged_at)
  const ev = await events(id)
  assert.deepEqual(ev.map((e) => e.kind), ['created', 'acknowledged'])
  assert.equal(ev[1]!.actor_id, ids.wf2)
  const n = await notes(ids.s1)
  assert.equal(n.at(-1)!.title, `Ticket ${id.slice(0, 8).toUpperCase()} taken`)
  assert.equal(n.at(-1)!.body, 'Floor 2 Warden has taken your ticket.')
  await assert.rejects(() => acknowledge(wf2b(), { ticketId: id }), rejectsWith('already_taken'))

  const id2 = await raise()
  const out = await Promise.allSettled([acknowledge(wf2(), { ticketId: id2 }), acknowledge(wf2b(), { ticketId: id2 })])
  assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1)
  assert.equal(out.filter((o) => o.status === 'rejected' && (o.reason as HostelError).code === 'already_taken').length, 1)
})

test('a floor warden cannot act on a level-1 ticket (403 forbidden) but the block warden can', async () => {
  const id = await raise()
  await setRow(id, sql`level = 1`)
  await assert.rejects(() => acknowledge(wf2(), { ticketId: id }), rejectsWith('forbidden'))
  await acknowledge(wa(), { ticketId: id })
  assert.equal((await row(id)).status, 'acknowledged')
  // A student or a stranger to the floor may not act at all.
  await assert.rejects(() => setTicketStatus(s1(), { ticketId: id, status: 'in_progress' }), rejectsWith('forbidden'))
})

test('resolve needs a note (400 note_required); with a note resolved_at is set and the reporter is told', async () => {
  const id = await raise()
  await acknowledge(wf2(), { ticketId: id })
  await assert.rejects(() => setTicketStatus(wf2(), { ticketId: id, status: 'resolved' }), rejectsWith('note_required'))
  await assert.rejects(() => setTicketStatus(wf2(), { ticketId: id, status: 'resolved', note: 'ok' }), rejectsWith('note_required'))
  await setTicketStatus(wf2(), { ticketId: id, status: 'in_progress' })
  assert.equal((await row(id)).status, 'in_progress')
  await resolve(wf2(), id)
  const t = await row(id)
  assert.equal(t.status, 'resolved')
  assert.ok(t.resolved_at)
  assert.equal(t.resolution_note, 'Plumber fixed the tap')
  const n = await notes(ids.s1)
  assert.equal(n.at(-1)!.title, `Ticket ${id.slice(0, 8).toUpperCase()} resolved`)
  assert.equal(n.at(-1)!.body, 'Please confirm it is fixed, or reopen it within 7 days.')
  await assert.rejects(() => setTicketStatus(wf2(), { ticketId: id, status: 'in_progress' }), rejectsWith('bad_move'))
})

test('bad moves: closed to open and open to closed are 409 bad_move', async () => {
  const id = await raise()
  await assert.rejects(() => confirmTicket(s1(), { ticketId: id, rating: 5 }), rejectsWith('bad_move'))
  await resolve(wf2(), id)
  await confirmTicket(s1(), { ticketId: id, rating: 4 })
  await assert.rejects(() => reopenTicket(s1(), { ticketId: id, reason: 'still broken' }), rejectsWith('bad_move'))
  await assert.rejects(() => setTicketStatus(wf2(), { ticketId: id, status: 'in_progress' }), rejectsWith('bad_move'))
  await assert.rejects(() => cancelTicket(wf2(), { ticketId: id, reason: 'no longer needed' }), rejectsWith('bad_move'))
  await assert.rejects(() => acknowledge(wf2(), { ticketId: id }), rejectsWith('bad_move'))
})

test('confirm by the reporter with rating 5 closes with reason confirmed; another student gets 404; bad ratings and long comments are refused', async () => {
  const id = await raise()
  await resolve(wf2(), id)
  await assert.rejects(() => confirmTicket(s2(), { ticketId: id, rating: 5 }), rejectsWith('no_such_record'))
  await assert.rejects(() => confirmTicket(s1(), { ticketId: id, rating: 0 }), isZod)
  await assert.rejects(() => confirmTicket(s1(), { ticketId: id, rating: 6 }), isZod)
  await assert.rejects(() => confirmTicket(s1(), { ticketId: id, rating: 5, comment: 'x'.repeat(501) }), isZod)
  await confirmTicket(s1(), { ticketId: id, rating: 5, comment: 'quick work' })
  const t = await row(id)
  assert.equal(t.status, 'closed')
  assert.equal(t.closed_reason, 'confirmed')
  assert.equal(t.rating, 5)
  assert.equal(t.rating_comment, 'quick work')
  assert.ok(t.closed_at)
  assert.deepEqual((await events(id)).slice(-2).map((e) => e.kind), ['rated', 'closed'])
})

test('a warden who raised the ticket for a resident: the resident (not only the reporter) may confirm', async () => {
  const id = (await raiseTicket(wf2(), { category: 'water', title: 'For s1', description: 'Raised by warden', roomId: room.A2, forStudentId: ids.s1 })).id
  await resolve(wf2(), id)
  await confirmTicket(s1(), { ticketId: id, rating: 3 })
  assert.equal((await row(id)).status, 'closed')
})

test('reopen within 7 days: open, count 1, half the service time, nobody assigned; the second reopen raises the level; day 8 is refused', async () => {
  const id = await raise()
  await acknowledge(wf2(), { ticketId: id })
  await resolve(wf2(), id)
  await reopenTicket(s1(), { ticketId: id, reason: 'it leaks again' })
  let t = await row(id)
  assert.equal(t.status, 'open')
  assert.equal(t.reopen_count, 1)
  assert.equal(t.assigned_to, null)
  assert.equal(t.level, 0)
  assert.equal(minutes(t.due_at, new Date()), 120)
  assert.equal(minutes(t.level_due_at, new Date()), 60)
  assert.equal(t.resolved_at, null)
  const holders = await notes(ids.wf2)
  assert.equal(holders.at(-1)!.title, `Ticket ${id.slice(0, 8).toUpperCase()} reopened`)
  assert.equal(holders.at(-1)!.body, 'it leaks again')
  await resolve(wf2(), id)
  await reopenTicket(s1(), { ticketId: id, reason: 'and again' })
  t = await row(id)
  assert.equal(t.reopen_count, 2)
  assert.equal(t.level, 1)
  await resolve(wa(), id)
  await setRow(id, sql`resolved_at = now() - interval '8 days'`)
  await assert.rejects(() => reopenTicket(s1(), { ticketId: id, reason: 'too late now' }), rejectsWith('reopen_window_closed'))
})

test('cancel by the reporter inside 60 minutes while open; at 61 minutes 409; after acknowledge 409; a warden who can act may cancel with a reason', async () => {
  const a = await raise()
  await cancelTicket(s1(), { ticketId: a })
  const t = await row(a)
  assert.equal(t.status, 'cancelled')
  assert.equal(t.closed_reason, 'cancelled')
  assert.ok(t.closed_at)
  const b = await raise()
  await setRow(b, sql`created_at = now() - interval '61 minutes'`)
  await assert.rejects(() => cancelTicket(s1(), { ticketId: b }), rejectsWith('cancel_window_closed'))
  const c = await raise()
  await acknowledge(wf2(), { ticketId: c })
  await assert.rejects(() => cancelTicket(s1(), { ticketId: c }), rejectsWith('bad_move'))
  await assert.rejects(() => cancelTicket(wf2(), { ticketId: c }), rejectsWith('reason_required'))
  await cancelTicket(wf2(), { ticketId: c, reason: 'duplicate of another ticket' })
  assert.equal((await row(c)).status, 'cancelled')
  await assert.rejects(() => cancelTicket(s2(), { ticketId: b }), rejectsWith('no_such_record'))
})

test('assign: the user must be hostel staff who cover the ticket', async () => {
  const id = await raise()
  await assert.rejects(() => assignTicket(wf2(), { ticketId: id, userId: ids.s2 }), rejectsWith('bad_input'))
  await assert.rejects(() => assignTicket(wf2(), { ticketId: id, userId: ids.adm }), rejectsWith('bad_input'))
  await assignTicket(wf2(), { ticketId: id, userId: ids.wf2b })
  assert.equal((await row(id)).assigned_to, ids.wf2b)
  await assert.rejects(() => assignTicket(s1(), { ticketId: id, userId: ids.wf2b }), rejectsWith('forbidden'))
})

test('every successful human act wrote one audit row of its D1389 action', async () => {
  const before = {
    assigned: await audits('hostel.ticket_assigned'),
    resolved: await audits('hostel.ticket_resolved'),
    rated: await audits('hostel.ticket_rated'),
    reopened: await audits('hostel.ticket_reopened'),
    cancelled: await audits('hostel.ticket_cancelled'),
  }
  const id = await raise()
  await assignTicket(wf2(), { ticketId: id, userId: ids.wf2b })
  await resolve(wf2(), id)
  await reopenTicket(s1(), { ticketId: id, reason: 'broken again' })
  await resolve(wf2(), id)
  await confirmTicket(s1(), { ticketId: id, rating: 4 })
  const c = await raise()
  await cancelTicket(s1(), { ticketId: c })
  assert.equal((await audits('hostel.ticket_assigned')) - before.assigned, 1)
  assert.equal((await audits('hostel.ticket_resolved')) - before.resolved, 2)
  assert.equal((await audits('hostel.ticket_rated')) - before.rated, 1)
  assert.equal((await audits('hostel.ticket_reopened')) - before.reopened, 1)
  assert.equal((await audits('hostel.ticket_cancelled')) - before.cancelled, 1)
})

test('events are in order and carry actor ids; the view says what the caller may do', async () => {
  const id = await raise()
  await acknowledge(wf2(), { ticketId: id })
  await setTicketStatus(wf2(), { ticketId: id, status: 'in_progress' })
  await resolve(wf2(), id)
  const ev = await events(id)
  assert.deepEqual(ev.map((e) => e.kind), ['created', 'acknowledged', 'status_changed', 'resolved'])
  assert.deepEqual(ev.map((e) => e.actor_id), [ids.s1, ids.wf2, ids.wf2, ids.wf2])
  assert.deepEqual(ev.map((e) => e.to_status), ['open', 'acknowledged', 'in_progress', 'resolved'])
  const mine = (await ticketView(s1(), { id })).can
  assert.deepEqual(mine, { acknowledge: false, setStatus: false, resolve: false, assign: false, escalate: false, cancel: false, confirm: true, reopen: true })
  const warden = (await ticketView(wf2(), { id })).can
  assert.equal(warden.confirm, false)
  assert.equal(warden.acknowledge, false)
  const fresh = await raise()
  const w = (await ticketView(wf2(), { id: fresh })).can
  assert.deepEqual([w.acknowledge, w.setStatus, w.resolve, w.assign, w.cancel], [true, true, true, true, true])
  assert.equal((await ticketView(admin(), { id: fresh })).can.acknowledge, true)
  assert.equal((await ticketView(s1(), { id: fresh })).can.cancel, true)
  assert.equal(minutes(new Date(), new Date()), 0)
})
