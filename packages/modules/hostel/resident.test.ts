import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { HostelError, addRooms, addScope, allocate, createBlock, grantLeave, raiseTicket, recordDiscipline, residentView, withdrawDiscipline, type Actor } from './api'
import { allocations, blocks, checkIns, curfewCases, eventCursors, lateStayWindows, latePasses, leaves, policy, presenceLog, rooms, visitors, wardenScopes } from './schema'

const SLUG = 'hres-test'
let inst: string
const ids = { adm: '', chief: '', wb: '', wf2: '', nos: '', s1: '', s2: '', s3: '', s4: '' }
let blockA = ''
let blockB = ''

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@hres.test`, role, institutionId: inst })
const admin = () => A(ids.adm, 'institution_admin')
const chief = () => A(ids.chief, 'hostel_staff')
const wb = () => A(ids.wb, 'hostel_staff') // block A
const wf2 = () => A(ids.wf2, 'hostel_staff') // floor 2 of A
const code = (e: unknown) => (e as HostelError).code
const refused = (c: string) => (e: unknown) => code(e) === c
const MON = new Date('2026-11-30T10:00:00+05:30')
const reads = () =>
  withTenant(inst, async (tx) => ((await tx.execute(sql`select count(*)::int as n from sensitive_reads where kind = 'hostel.student_record'`)).rows[0] as { n: number }).n)
const disc = (studentId: string, createdAt = 'now()', over: { points?: number; withdrawn?: boolean } = {}) =>
  authDb.execute(sql`
    insert into hostel_discipline (institution_id, student_id, points, action, reason, created_at, withdrawn_at, withdraw_reason)
    values (${inst}, ${studentId}, ${over.points ?? 4}, 'warning', 'noise after lights out', ${sql.raw(createdAt)},
            ${over.withdrawn ? sql`now()` : null}, ${over.withdrawn ? 'recorded in error' : null})`)

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([{ slug: SLUG, name: 'Resident College', allowedEmailDomains: ['hres.test'] }])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hres.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'chief@hres.test', institutionId: inst, role: 'hostel_staff', name: 'Chief' },
      { email: 'wb@hres.test', institutionId: inst, role: 'hostel_staff', name: 'Block A Warden' },
      { email: 'wf2@hres.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'nos@hres.test', institutionId: inst, role: 'hostel_staff', name: 'No Scope' },
      { email: 's1@hres.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 's2@hres.test', institutionId: inst, role: 'student', name: 'S Two' },
      { email: 's3@hres.test', institutionId: inst, role: 'student', name: 'S Three' },
      { email: 's4@hres.test', institutionId: inst, role: 'student', name: 'S Four' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.chief, ids.wb, ids.wf2, ids.nos, ids.s1, ids.s2, ids.s3, ids.s4] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string, string]
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    for (const t of [presenceLog, curfewCases, latePasses, lateStayWindows, wardenScopes, policy, eventCursors, checkIns, leaves, visitors, allocations, rooms, blocks]) {
      await tx.delete(t)
    }
    await tx.execute(sql`delete from hostel_discipline`)
    await tx.execute(sql`delete from academic_student_profiles`)
  })
  blockA = (await createBlock(admin(), { code: 'a', name: 'A Block' })).id
  blockB = (await createBlock(admin(), { code: 'b', name: 'B Block' })).id
  const a1 = (await addRooms(admin(), { blockId: blockA, numbers: ['101'], floor: 1, capacity: 4 }))[0]!.id
  const a2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 4 }))[0]!.id
  const b1 = (await addRooms(admin(), { blockId: blockB, numbers: ['101'], floor: 1, capacity: 4 }))[0]!.id
  await allocate(admin(), { roomId: a1, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: a2, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: b1, studentId: ids.s3, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.chief, level: 'chief' })
  await addScope(admin(), { userId: ids.wb, level: 'block', blockId: blockA })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

test('the view shows presence, 90-day cases, active points and leave', async () => {
  await grantLeave(admin(), { studentId: ids.s1, fromOn: '2026-11-29', toOn: '2026-12-02', reason: 'family function' })
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`
      insert into hostel_curfew_cases (institution_id, student_id, block_id, night, curfew_at, opened_at, resolved_at, resolution)
      values (${inst}, ${ids.s1}, ${blockA}, '2026-11-20', '2026-11-20T16:00:00Z', '2026-11-20T16:10:00Z', '2026-11-20T16:40:00Z', 'warden_verified'),
             (${inst}, ${ids.s1}, ${blockA}, '2026-05-01', '2026-05-01T16:00:00Z', '2026-05-01T16:10:00Z', '2026-05-01T16:40:00Z', 'warden_verified'),
             (${inst}, ${ids.s2}, ${blockA}, '2026-11-20', '2026-11-20T16:00:00Z', '2026-11-20T16:10:00Z', null, null)`)
  })
  await disc(ids.s1, `'2026-11-20T00:00:00Z'::timestamptz`)
  const v = await residentView(chief(), { studentId: ids.s1 }, MON)
  assert.equal(v.studentId, ids.s1)
  assert.equal(v.name, 'S One')
  assert.deepEqual([v.block, v.room, v.floor], ['a', '101', 1])
  assert.equal(v.presence.status, 'out_of_campus')
  assert.equal(v.lateComing.count, 1)
  assert.deepEqual(v.lateComing.cases.map((c) => [c.night, c.minutesToResolution, c.resolution]), [['2026-11-20', 30, 'warden_verified']])
  assert.equal(v.discipline.activePoints, 4)
  assert.equal(v.discipline.records.length, 1)
  assert.equal(v.onLeaveNow, true)
  assert.deepEqual(v.leave.map((l) => [l.fromOn, l.toOn]), [['2026-11-29', '2026-12-02']])
  assert.deepEqual(v.openIssues, [])
  assert.equal(v.canRecordDiscipline, true)
  assert.equal((await residentView(wf2(), { studentId: ids.s2 }, MON)).canRecordDiscipline, false)
  assert.equal((await residentView(wb(), { studentId: ids.s2 }, MON)).canRecordDiscipline, true)
})

test('opening the view writes one sensitive read of kind hostel.student_record; a refused view writes none', async () => {
  const before = await reads()
  await residentView(wb(), { studentId: ids.s1 }, MON)
  assert.equal(await reads(), before + 1)
  const row = (await withTenant(inst, async (tx) => (await tx.execute(sql`select reader_id, subject_id, purpose, entity from sensitive_reads where kind = 'hostel.student_record' order by at desc limit 1`)).rows))[0] as { reader_id: string; subject_id: string; purpose: string; entity: string }
  assert.deepEqual([row.reader_id, row.subject_id, row.purpose, row.entity], [ids.wb, ids.s1, 'warden follow-up', 'hostel_residents'])
  await assert.rejects(residentView(wf2(), { studentId: ids.s1 }, MON), refused('out_of_scope'))
  await assert.rejects(residentView(wb(), { studentId: ids.s3 }, MON), refused('out_of_scope'))
  await assert.rejects(residentView(A(ids.nos, 'student'), { studentId: ids.s1 }, MON), refused('forbidden'))
  assert.equal(await reads(), before + 1)
  await assert.rejects(residentView(admin(), { studentId: ids.adm }, MON), refused('no_such_resident'))
})

test('a floor warden cannot record discipline (403 forbidden); a block warden can; points above 20 are rejected', async () => {
  const input = { studentId: ids.s2, points: 5, action: 'warning', reason: 'noise after lights out' }
  await assert.rejects(recordDiscipline(wf2(), input), refused('forbidden'))
  const row = await recordDiscipline(wb(), input)
  assert.equal(row.points, 5)
  assert.equal(row.recordedBy, ids.wb)
  await recordDiscipline(chief(), { ...input, studentId: ids.s3 })
  await recordDiscipline(admin(), { ...input, studentId: ids.s3, action: 'fine' })
  await assert.rejects(recordDiscipline(wb(), { ...input, points: 21 }), (e) => e instanceof Error && e.name === 'ZodError')
  await assert.rejects(recordDiscipline(wb(), { ...input, reason: 'no' }), (e) => e instanceof Error && e.name === 'ZodError')
  await assert.rejects(recordDiscipline(wb(), { ...input, studentId: ids.s3 }), refused('out_of_scope'))
  await assert.rejects(recordDiscipline(A(ids.s1, 'student'), input), refused('forbidden'))
  const audited = (await withTenant(inst, async (tx) => (await tx.execute(sql`select count(*)::int as n from audit_log where action = 'hostel.discipline_recorded'`)).rows[0])) as { n: number }
  assert.equal(audited.n, 3)
})

test('withdraw by a chief; by a block warden 403; twice 409', async () => {
  const r = await recordDiscipline(wb(), { studentId: ids.s1, points: 5, action: 'warning', reason: 'noise after lights out' })
  await assert.rejects(withdrawDiscipline(wb(), { id: r.id, reason: 'recorded in error' }), refused('forbidden'))
  await assert.rejects(withdrawDiscipline(wf2(), { id: r.id, reason: 'recorded in error' }), refused('forbidden'))
  const w = await withdrawDiscipline(chief(), { id: r.id, reason: 'recorded in error' })
  assert.ok(w.withdrawnAt)
  assert.equal(w.withdrawnBy, ids.chief)
  await assert.rejects(withdrawDiscipline(admin(), { id: r.id, reason: 'recorded in error' }), refused('already_withdrawn'))
  await assert.rejects(withdrawDiscipline(admin(), { id: crypto.randomUUID(), reason: 'recorded in error' }), refused('no_such_record'))
  await assert.rejects(withdrawDiscipline(admin(), { id: r.id, reason: 'no' }), (e) => e instanceof Error && e.name === 'ZodError')
  // A withdrawn record stays on the record but no longer counts.
  const v = await residentView(admin(), { studentId: ids.s1 }, MON)
  assert.equal(v.discipline.activePoints, 0)
  assert.equal(v.discipline.records.length, 1)
  assert.equal(v.discipline.records[0]!.withdrawReason, 'recorded in error')
})

test('active points ignore withdrawn records and records older than 365 days', async () => {
  await disc(ids.s1, `now() - interval '5 days'`, { points: 3 })
  await disc(ids.s1, `now() - interval '20 days'`, { points: 2 })
  await disc(ids.s1, `now() - interval '30 days'`, { points: 10, withdrawn: true })
  await disc(ids.s1, `now() - interval '400 days'`, { points: 7 })
  const v = await residentView(admin(), { studentId: ids.s1 }, new Date())
  assert.equal(v.discipline.activePoints, 5)
  assert.equal(v.discipline.records.length, 4)
})

test('erasure blanks reason and withdraw_reason', async () => {
  await disc(ids.s1, `now() - interval '5 days'`)
  await disc(ids.s1, `now() - interval '6 days'`, { withdrawn: true })
  await disc(ids.s2, `now() - interval '5 days'`)
  const r = (await withTenant(inst, (tx) => tx.execute(sql`select dpdp_subject.erase_hostel(${ids.s1}) as r`))).rows[0] as { r: Record<string, number> }
  assert.equal(r.r.hostel_discipline, 2)
  const rows = (await authDb.execute(sql`select student_id, reason, withdraw_reason, withdrawn_at from hostel_discipline where institution_id = ${inst} order by student_id, created_at`)).rows as { student_id: string; reason: string; withdraw_reason: string | null; withdrawn_at: Date | null }[]
  for (const x of rows.filter((y) => y.student_id === ids.s1)) {
    assert.equal(x.reason, '[erased]')
    assert.equal(x.withdraw_reason === null, x.withdrawn_at === null)
    if (x.withdrawn_at) assert.equal(x.withdraw_reason, '[erased]')
  }
  assert.equal(rows.find((y) => y.student_id === ids.s2)!.reason, 'noise after lights out')
})

test('purge deletes records older than 3 years and keeps newer ones', async () => {
  await disc(ids.s1, `now() - interval '4 years'`)
  await disc(ids.s1, `now() - interval '2 years'`)
  const r = (await authDb.execute(sql`select dpdp_retention.purge_hostel(${inst}::uuid) as r`)).rows[0] as { r: Record<string, number> }
  assert.equal(r.r.hostel_discipline, 1)
  const n = (await authDb.execute(sql`select count(*)::int as n from hostel_discipline where institution_id = ${inst}`)).rows[0] as { n: number }
  assert.equal(n.n, 1)
})

test('the emergency contact appears only for in-scope staff', async () => {
  await withTenant(inst, (tx) =>
    tx.execute(sql`insert into academic_student_profiles (student_id, institution_id, emergency_contact) values (${ids.s2}, ${inst}, 'Mother, 98765 43210')`),
  )
  assert.equal((await residentView(wf2(), { studentId: ids.s2 }, MON)).emergencyContact, 'Mother, 98765 43210')
  await assert.rejects(residentView(wf2(), { studentId: ids.s1 }, MON), refused('out_of_scope'))
  assert.equal((await residentView(wb(), { studentId: ids.s1 }, MON)).emergencyContact, null)
})

test('an unscoped hostel_staff user, switch off, can neither record nor withdraw discipline (NEW-340)', async () => {
  const input = { studentId: ids.s1, points: 5, action: 'warning', reason: 'noise after lights out' }
  const made = await recordDiscipline(admin(), input)
  const nos = A(ids.nos, 'hostel_staff')
  await assert.rejects(recordDiscipline(nos, input), refused('forbidden'))
  await assert.rejects(withdrawDiscipline(nos, { id: made.id, reason: 'recorded in error' }), refused('forbidden'))
  // Reading stays as it was while the switch is off.
  assert.equal((await residentView(nos, { studentId: ids.s1 }, MON)).canRecordDiscipline, false)
  // A block row records whatever the switch says; the chief withdraws.
  await recordDiscipline(wb(), input)
  await withdrawDiscipline(chief(), { id: made.id, reason: 'recorded in error' })
})

test('discipline is recorded only against a resident with a bed (NEW-343)', async () => {
  await assert.rejects(recordDiscipline(admin(), { studentId: ids.s4, points: 2, action: 'warning', reason: 'noise after lights out' }), refused('not_a_resident'))
})

test('a second erasure blanks a withdraw_reason written after the first (NEW-344)', async () => {
  await authDb.execute(sql`insert into hostel_discipline (institution_id, student_id, points, action, reason, withdrawn_at, withdraw_reason)
    values (${inst}, ${ids.s1}, 3, 'warning', '[erased]', now(), 'withdrawn after the first erasure')`)
  await withTenant(inst, (tx) => tx.execute(sql`select dpdp_subject.erase_hostel(${ids.s1})`))
  const row = (await authDb.execute(sql`select withdraw_reason from hostel_discipline where student_id = ${ids.s1}`)).rows[0] as { withdraw_reason: string }
  assert.equal(row.withdraw_reason, '[erased]')
})

test("resident view lists the resident's open tickets", async () => {
  const mine = await raiseTicket(admin(), { category: 'water', title: 'No water', description: 'The tap is dry', roomId: (await withTenant(inst, (tx) => tx.execute(sql`select room_id from hostel_allocations where student_id = ${ids.s1} and vacated_on is null`))).rows[0]!.room_id as string, forStudentId: ids.s1 })
  const closed = await raiseTicket(admin(), { category: 'water', title: 'Old', description: 'An old issue', roomId: (await withTenant(inst, (tx) => tx.execute(sql`select room_id from hostel_allocations where student_id = ${ids.s1} and vacated_on is null`))).rows[0]!.room_id as string, forStudentId: ids.s1 })
  await withTenant(inst, (tx) => tx.execute(sql`update hostel_tickets set status = 'cancelled', closed_at = now(), closed_reason = 'cancelled' where id = ${closed.id}`))
  const v = await residentView(chief(), { studentId: ids.s1 }, MON)
  assert.deepEqual(v.openIssues!.map((i) => [i.id, i.ref, i.category, i.status, i.dueAt]), [[mine.id, mine.ref, 'Water supply', 'open', mine.dueAt]])
  assert.deepEqual((await residentView(chief(), { studentId: ids.s2 }, MON)).openIssues, [])
})
