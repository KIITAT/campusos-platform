import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutionModules, institutions, users, withTenant } from '@campusos/db'
import {
  HostelError,
  addRooms,
  addScope,
  allocate,
  createBlock,
  escalateTicket,
  raiseTicket,
  reopenTicket,
  setTicketStatus,
  ticketSweep,
  type Actor,
} from './api'
import { jobs } from './jobs'

const SLUG = 'hte-test'
let inst = ''
const ids = { adm: '', wf2: '', wa: '', chief: '', estate: '', s1: '', s2: '' }
let blockA = ''
const room: Record<string, string> = {}

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@hte.test`, role, institutionId: inst })
const admin = () => A(ids.adm, 'institution_admin')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const wa = () => A(ids.wa, 'hostel_staff')
const s1 = () => A(ids.s1, 'student')
const s2 = () => A(ids.s2, 'student')
const rejectsWith = (c: string) => (e: unknown) => e instanceof HostelError && e.code === c
const isZod = (e: unknown) => e instanceof Error && e.name === 'ZodError'
const MIN = 60_000

before(async () => {
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Escalation College', allowedEmailDomains: ['hte.test'] }).returning({ id: institutions.id })
  inst = i!.id
  await authDb.insert(institutionModules).values({ institutionId: inst, moduleId: 'hostel', enabled: true }).onConflictDoUpdate({ target: [institutionModules.institutionId, institutionModules.moduleId], set: { enabled: true } })
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hte.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'wf2@hte.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'wa@hte.test', institutionId: inst, role: 'hostel_staff', name: 'Block A Warden' },
      { email: 'chief@hte.test', institutionId: inst, role: 'hostel_staff', name: 'Chief' },
      { email: 'estate@hte.test', institutionId: inst, role: 'hostel_staff', name: 'Estate' },
      { email: 's1@hte.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 's2@hte.test', institutionId: inst, role: 'student', name: 'S Two' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.wf2, ids.wa, ids.chief, ids.estate, ids.s1, ids.s2] = people.map((p) => p.id) as [string, string, string, string, string, string, string]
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
  await addScope(admin(), { userId: ids.wa, level: 'block', blockId: blockA })
  await addScope(admin(), { userId: ids.chief, level: 'chief' })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

const raise = async () => (await raiseTicket(s1(), { category: 'water', title: 'No water', description: 'The tap is dry', roomId: room.A2 })).id
const row = async (id: string) => (await withTenant(inst, (tx) => tx.execute(sql`select * from hostel_tickets where id = ${id}`))).rows[0] as Record<string, unknown>
// Postgres keeps microseconds and a Date milliseconds: round up so a due time is never a hair ahead of the test clock.
const created = async (id: string) => new Date(new Date((await row(id)).created_at as string).getTime() + 1)
const sweep = (now: Date) => withTenant(inst, (tx) => ticketSweep(tx, inst, now))
const events = async (id: string) =>
  (await withTenant(inst, (tx) => tx.execute(sql`select kind, actor_id, from_level, to_level, reason from hostel_ticket_events where ticket_id = ${id} order by at, id`))).rows as {
    kind: string
    actor_id: string | null
    from_level: number | null
    to_level: number | null
    reason: string | null
  }[]
const notes = async (userId: string) =>
  (await withTenant(inst, (tx) => tx.execute(sql`select title, body from notifications where user_id = ${userId} order by created_at`))).rows as { title: string; body: string }[]
const ref = (id: string) => id.slice(0, 8).toUpperCase()
const estateOfficer = () => addScope(admin(), { userId: ids.estate, level: 'estate' })

test('no escalation at 59 minutes; at 60 the ticket moves floor to block with one auto event, and the block warden and reporter are told', async () => {
  const id = await raise()
  const t0 = await created(id)
  assert.deepEqual(await sweep(new Date(t0.getTime() + 59 * MIN)), { escalated: 0, breachedFinal: 0, closed: 0 })
  assert.equal((await row(id)).level, 0)
  const now = new Date(t0.getTime() + 60 * MIN)
  assert.deepEqual(await sweep(now), { escalated: 1, breachedFinal: 0, closed: 0 })
  const t = await row(id)
  assert.equal(t.level, 1)
  assert.equal(new Date(t.level_due_at as string).getTime(), now.getTime() + 60 * MIN)
  const ev = (await events(id)).filter((e) => e.kind === 'escalated_auto')
  assert.equal(ev.length, 1)
  assert.deepEqual([ev[0]!.from_level, ev[0]!.to_level, ev[0]!.reason, ev[0]!.actor_id], [0, 1, 'sla_breach', null])
  const w = await notes(ids.wa)
  assert.equal(w.at(-1)!.title, `Ticket ${ref(id)} escalated to block warden`)
  assert.equal(w.at(-1)!.body, 'The service time passed.')
  const r = await notes(ids.s1)
  assert.equal(r.at(-1)!.title, `Ticket ${ref(id)} passed up`)
  assert.equal(r.at(-1)!.body, 'Your ticket was passed up to the block warden.')
})

test('the chain climbs chief, estate (when an estate officer exists) and admin; with none, chief goes straight to admin with a no_holder event', async () => {
  await estateOfficer()
  const id = await raise()
  const t0 = await created(id)
  let now = t0
  const levels: number[] = []
  for (let i = 0; i < 4; i++) {
    now = new Date(now.getTime() + 60 * MIN)
    await sweep(now)
    levels.push(Number((await row(id)).level))
  }
  assert.deepEqual(levels, [1, 2, 3, 4])
  assert.equal((await events(id)).filter((e) => e.reason === 'no_holder').length, 0)

  await withTenant(inst, (tx) => tx.execute(sql`delete from hostel_warden_scopes where level = 'estate'`))
  const id2 = await raise()
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set level = 2, level_due_at = ${now.toISOString()}::timestamptz where id = ${id2}`))
  await sweep(now)
  assert.equal((await row(id2)).level, 4)
  const ev = (await events(id2)).filter((e) => e.kind === 'escalated_auto')
  assert.deepEqual(ev.map((e) => [e.from_level, e.to_level, e.reason]), [[2, 3, 'no_holder'], [3, 4, 'sla_breach']])
})

test('at level 4 nothing further escalates; one sla_breached_final, a second sweep adds none, and admins are told once', async () => {
  const id = await raise()
  const t0 = await created(id)
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set level = 4 where id = ${id}`))
  const now = new Date(t0.getTime() + 5 * 60 * MIN)
  const first = await sweep(now)
  assert.equal(first.escalated, 0)
  assert.equal(first.breachedFinal, 1)
  assert.equal((await sweep(new Date(now.getTime() + 10 * MIN))).breachedFinal, 0)
  assert.equal((await events(id)).filter((e) => e.kind === 'sla_breached_final').length, 1)
  const n = (await notes(ids.adm)).filter((x) => x.title === `Ticket ${ref(id)} is past its service time`)
  assert.equal(n.length, 1)
  assert.equal(n[0]!.body, 'It is still open at the top of the chain.')
})

test('acknowledged and in_progress tickets still escalate; resolved, closed and cancelled never do', async () => {
  const mk = async (status: string) => {
    const id = await raise()
    const extra =
      status === 'resolved'
        ? sql`, resolved_at = now(), resolution_note = 'done'`
        : status === 'closed' || status === 'cancelled'
          ? sql`, closed_at = now(), closed_reason = ${status === 'closed' ? 'auto' : 'cancelled'}`
          : sql``
    await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set status = ${status}${extra} where id = ${id}`))
    return id
  }
  const act = [await mk('acknowledged'), await mk('in_progress')]
  const idle = [await mk('resolved'), await mk('closed'), await mk('cancelled')]
  const now = new Date(Date.now() + 61 * MIN)
  assert.equal((await sweep(now)).escalated, 2)
  for (const id of act) assert.equal((await row(id)).level, 1)
  for (const id of idle) assert.equal((await row(id)).level, 0)
})

test('manual: a floor warden escalates with a reason; the event carries actor, reason and levels; an audit row is written; a jump is one event', async () => {
  const id = await raise()
  await assert.rejects(() => escalateTicket(wf2(), { ticketId: id, reason: 'no' }), isZod)
  const before = (await authDb.execute(sql`select 1 from audit_log where institution_id = ${inst} and action = 'hostel.ticket_escalated'`)).rows.length
  await escalateTicket(wf2(), { ticketId: id, reason: 'the pump has been dead all day' })
  const ev = (await events(id)).filter((e) => e.kind === 'escalated_manual')
  assert.equal(ev.length, 1)
  assert.deepEqual([ev[0]!.actor_id, ev[0]!.reason, ev[0]!.from_level, ev[0]!.to_level], [ids.wf2, 'the pump has been dead all day', 0, 1])
  const after = (await authDb.execute(sql`select 1 from audit_log where institution_id = ${inst} and action = 'hostel.ticket_escalated'`)).rows.length
  assert.equal(after - before, 1)
  const w = await notes(ids.wa)
  assert.equal(w.at(-1)!.body, 'the pump has been dead all day')
  // The block warden may jump to the chief in one step.
  await escalateTicket(wa(), { ticketId: id, reason: 'needs the chief now', toLevel: 2 })
  assert.equal((await row(id)).level, 2)
  assert.equal((await events(id)).filter((e) => e.kind === 'escalated_manual').length, 2)
  await assert.rejects(() => escalateTicket(admin(), { ticketId: id, reason: 'going backwards', toLevel: 1 }), rejectsWith('bad_input'))
})

test('the reporter may escalate only after 60 minutes at the level, and may not pick a level', async () => {
  const id = await raise()
  await assert.rejects(() => escalateTicket(s1(), { ticketId: id, reason: 'nobody has come yet' }), rejectsWith('too_early'))
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set created_at = now() - interval '61 minutes' where id = ${id}`))
  await assert.rejects(() => escalateTicket(s1(), { ticketId: id, reason: 'nobody has come yet', toLevel: 3 }), rejectsWith('bad_input'))
  await escalateTicket(s1(), { ticketId: id, reason: 'nobody has come yet' })
  assert.equal((await row(id)).level, 1)
  await assert.rejects(() => escalateTicket(s1(), { ticketId: id, reason: 'still nobody here' }), rejectsWith('too_early'))
  await assert.rejects(() => escalateTicket(s2(), { ticketId: id, reason: 'not my ticket at all' }), rejectsWith('no_such_record'))
})

test('a warden who cannot act (a lower level) cannot escalate', async () => {
  const id = await raise()
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set level = 1 where id = ${id}`))
  await assert.rejects(() => escalateTicket(wf2(), { ticketId: id, reason: 'I would like it higher' }), rejectsWith('forbidden'))
})

test('two sweeps at once escalate once, raise one final breach, and close one resolved ticket once', async () => {
  const id = await raise()
  const t0 = await created(id)
  const now = new Date(t0.getTime() + 60 * MIN)
  await Promise.all([sweep(now), sweep(now)])
  assert.equal((await events(id)).filter((e) => e.kind === 'escalated_auto').length, 1)
  assert.equal((await row(id)).level, 1)

  const top = await raise()
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set level = 4 where id = ${top}`))
  const later = new Date(t0.getTime() + 600 * MIN)
  await Promise.all([sweep(later), sweep(later)])
  assert.equal((await events(top)).filter((e) => e.kind === 'sla_breached_final').length, 1)
  assert.equal((await notes(ids.adm)).filter((x) => x.title.includes(ref(top))).length, 1)

  const done = await raise()
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set status = 'resolved', resolved_at = ${t0.toISOString()}::timestamptz, resolution_note = 'done' where id = ${done}`))
  const closing = new Date(t0.getTime() + 3 * 86_400_000)
  await Promise.all([sweep(closing), sweep(closing)])
  assert.equal((await events(done)).filter((e) => e.kind === 'closed').length, 1)
})

test('a resolved ticket nobody answers is closed after 3 days with reason auto and no rating; at 2 days 23 hours it is not', async () => {
  const id = await raise()
  const r0 = new Date(Date.now() - 10 * MIN)
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set status = 'resolved', resolved_at = ${r0.toISOString()}::timestamptz, resolution_note = 'done' where id = ${id}`))
  assert.equal((await sweep(new Date(r0.getTime() + (3 * 1440 - 60) * MIN))).closed, 0)
  assert.equal((await row(id)).status, 'resolved')
  assert.equal((await sweep(new Date(r0.getTime() + 3 * 1440 * MIN))).closed, 1)
  const t = await row(id)
  assert.equal(t.status, 'closed')
  assert.equal(t.closed_reason, 'auto')
  assert.equal(t.rating, null)
  assert.ok((await events(id)).some((e) => e.kind === 'closed'))
})

test('a sweep handles at most 200 tickets, the rest on the next run', async () => {
  await withTenant(inst, (tx) =>
    tx.execute(sql`
      insert into hostel_tickets (institution_id, category, title, description, raised_by, student_id, block_id, room_id, floor, due_at, level_due_at, created_at)
      select ${inst}, 'water', 'Ticket ' || g, 'Some description', ${ids.s1}, ${ids.s1}, ${blockA}, ${room.A2}, 2,
             now() + interval '1 day', now() - interval '1 minute', now() - interval '2 hours' from generate_series(1, 205) g`),
  )
  const now = new Date()
  assert.equal((await sweep(now)).escalated, 200)
  assert.equal((await sweep(now)).escalated, 5)
  assert.equal((await sweep(now)).escalated, 0)
})

test('a reopened ticket gets half the service time and escalates on its new level_due_at', async () => {
  const id = await raise()
  await setTicketStatus(wf2(), { ticketId: id, status: 'resolved', note: 'tap washer replaced' })
  await reopenTicket(s1(), { ticketId: id, reason: 'leaking once more' })
  const t = await row(id)
  const level = new Date(new Date(t.level_due_at as string).getTime() + 1)
  assert.equal((await sweep(new Date(level.getTime() - MIN))).escalated, 0)
  assert.equal((await sweep(level)).escalated, 1)
  assert.equal((await row(id)).level, 1)
})

test('the job is registered, runs every 5 minutes and sweeps the tenant it is given', async () => {
  const j = jobs.find((x) => x.kind === 'hostel.ticket-sweep')!
  assert.equal(j.everyMinutes, 5)
  const id = await raise()
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set level_due_at = now() - interval '1 minute' where id = ${id}`))
  await withTenant(inst, async (tx) => {
    await j.run(admin() as never, tx as never, {})
  })
  assert.equal((await row(id)).level, 1)
})
