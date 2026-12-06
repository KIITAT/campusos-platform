import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutionModules, institutions, recordGuardianConsent, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { enterSession, type Actor as LibActor } from '@campusos/module-library/api'
import { HostelError, addRooms, addScope, allocate, createBlock, dashboard, grantLeave, type Actor } from './api'
import { allocations, blocks, checkIns, curfewCases, eventCursors, lateStayWindows, latePasses, leaves, policy, presenceLog, rooms, visitors, wardenScopes } from './schema'

const SLUG = 'hdash-test'
const LOAD = 'hdash-load'
let inst: string
let load: string
const ids = { adm: '', lib: '', wf2: '', st: '' }
const res: string[] = [] // r1..r7
let blockA = ''
let blockB = ''

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@hdash.test`, role, institutionId: inst })
const admin = () => A(ids.adm, 'institution_admin')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const librarian = (): LibActor => ({ id: ids.lib, email: 'lib@hdash.test', role: 'library_staff', institutionId: inst })
const code = (e: unknown) => (e as HostelError).code

// India time. Monday 2026-11-30 at 10:00 is a class hour; its hostel night is 2026-11-29.
const MON = new Date('2026-11-30T10:00:00+05:30')
const NIGHT = '2026-11-29'
const at = (hhmm: string, day = '29') => new Date(`2026-11-${day}T${hhmm}:00+05:30`)

const consent = (studentId: string, decision: 'given' | 'withdrawn' = 'given') =>
  withTenant(inst, (tx) =>
    recordGuardianConsent(tx, {
      institutionId: inst, studentId, purpose: 'hostel_presence', decision, basis: 'office_record',
      guardianId: null, recordedBy: ids.adm, note: 'office record for tests',
    }),
  )

const checkIn = (studentId: string, blockId: string, onNight = NIGHT, status: 'present' | 'absent' = 'present', recordedAt = at('20:00')) =>
  withTenant(inst, (tx) =>
    tx.insert(checkIns).values({ institutionId: inst, blockId, studentId, onNight, status, method: 'manual', recordedAt, recordedBy: ids.adm }),
  )

const enable = (moduleId: string) =>
  authDb
    .insert(institutionModules)
    .values({ institutionId: inst, moduleId, enabled: true })
    .onConflictDoUpdate({ target: [institutionModules.institutionId, institutionModules.moduleId], set: { enabled: true } })

async function timetable(memberId: string) {
  const adm = admin() as unknown as academic.Actor
  const n = Math.floor(Math.random() * 1e6)
  const dept = await academic.createDepartment(adm, { code: `D${n}`, name: 'Dept' })
  const prog = await academic.createProgram(adm, { departmentId: dept.id, code: `P${n}`, name: 'Prog', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(adm, { code: `T${n}`, name: 'Autumn', startsOn: '2026-08-01', endsOn: '2027-01-31' })
  const room = await academic.createRoom(adm, { code: `R${n}`, capacity: 60 })
  const course = await academic.createCourse(adm, { departmentId: dept.id, code: `C${n}`, title: 'Course', credits: 3 })
  const sec = await academic.createSection(adm, { programId: prog.id, label: 'A', admissionYear: 2025 })
  await academic.addSectionMember(adm, { sectionId: sec.id, userId: memberId })
  const off = await academic.createOffering(adm, { termId: term.id, courseId: course.id, sectionId: sec.id })
  await academic.createSlot(adm, { offeringId: off.id, roomId: room.id, dayOfWeek: 1, startsAt: '09:00', endsAt: '11:00' })
}

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([{ slug: SLUG, name: 'Dash College', allowedEmailDomains: ['hdash.test'] }])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hdash.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'lib@hdash.test', institutionId: inst, role: 'library_staff', name: 'Lib' },
      { email: 'wf2@hdash.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'st@hdash.test', institutionId: inst, role: 'student', name: 'A Student' },
      ...Array.from({ length: 7 }, (_, i) => ({ email: `r${i + 1}@hdash.test`, institutionId: inst, role: 'student' as const, name: `Resident ${i + 1}` })),
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.lib, ids.wf2, ids.st] = people.slice(0, 4).map((p) => p.id) as [string, string, string, string]
  res.push(...people.slice(4).map((p) => p.id))
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    await tx.execute(sql`delete from library_events`)
    await tx.execute(sql`delete from library_sessions`)
    for (const t of [presenceLog, curfewCases, latePasses, lateStayWindows, wardenScopes, policy, eventCursors, checkIns, leaves, visitors, allocations, rooms, blocks]) {
      await tx.delete(t)
    }
  })
  await enable('hostel')
  await enable('library')
  for (const s of res) await consent(s, 'withdrawn')
  blockA = (await createBlock(admin(), { code: 'a', name: 'A Block' })).id
  blockB = (await createBlock(admin(), { code: 'b', name: 'B Block' })).id
  const a1 = (await addRooms(admin(), { blockId: blockA, numbers: ['101'], floor: 1, capacity: 4 }))[0]!.id
  const a2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 4 }))[0]!.id
  const b1 = (await addRooms(admin(), { blockId: blockB, numbers: ['101'], floor: 1, capacity: 4 }))[0]!.id
  // A floor 1: r1, r2, r3. A floor 2: r4, r5. B floor 1: r6, r7.
  for (const [i, room] of [a1, a1, a1, a2, a2, b1, b1].entries()) await allocate(admin(), { roomId: room, studentId: res[i]!, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  if (load) await authDb.delete(institutions).where(eq(institutions.slug, LOAD))
})

/** r1 and r7 checked in, r2 on leave, r4 in the library, r5 in class (both with consent), r3 and r6 nothing. */
async function scene() {
  await checkIn(res[0]!, blockA)
  await checkIn(res[6]!, blockB)
  await grantLeave(admin(), { studentId: res[1]!, fromOn: NIGHT, toOn: '2026-11-30', reason: 'family function' })
  await consent(res[3]!)
  await enterSession(librarian(), { studentId: res[3]! })
  await consent(res[4]!)
  await timetable(res[4]!)
}

test('counts per status add up to residents', async () => {
  await scene()
  const v = await dashboard(admin(), {}, MON)
  assert.deepEqual(v.totals, { residents: 7, inHostel: 2, inLibrary: 1, inClass: 1, outOfCampus: 1, unknown: 2 })
  const sum = (t: typeof v.totals) => t.inHostel + t.inLibrary + t.inClass + t.outOfCampus + t.unknown
  assert.equal(sum(v.totals), v.totals.residents)
  const a = v.blocks.find((b) => b.code === 'a')!
  assert.deepEqual(a.totals, { residents: 5, inHostel: 1, inLibrary: 1, inClass: 1, outOfCampus: 1, unknown: 1 })
  assert.deepEqual(a.floors.map((f) => [f.floor, f.totals.residents]), [[1, 3], [2, 2]])
  const b = v.blocks.find((b) => b.code === 'b')!
  assert.deepEqual(b.totals, { residents: 2, inHostel: 1, inLibrary: 0, inClass: 0, outOfCampus: 0, unknown: 1 })
  for (const blk of v.blocks) assert.equal(blk.floors.reduce((n, f) => n + f.totals.residents, 0), blk.totals.residents)
  assert.equal(v.residents, undefined)
})

test('a floor warden sees only their floor and no other block row', async () => {
  await scene()
  const v = await dashboard(wf2(), {}, MON)
  assert.deepEqual(v.totals, { residents: 2, inHostel: 0, inLibrary: 1, inClass: 1, outOfCampus: 0, unknown: 0 })
  assert.deepEqual(v.blocks.map((b) => b.code), ['a'])
  assert.deepEqual(v.blocks[0]!.floors.map((f) => f.floor), [2])
  await assert.rejects(dashboard(wf2(), { blockId: blockB }, MON), (e) => code(e) === 'out_of_scope')
  await assert.rejects(dashboard(wf2(), { blockId: blockA, floor: 1 }, MON), (e) => code(e) === 'out_of_scope')
  await assert.rejects(dashboard(A(ids.st, 'student'), {}, MON), (e) => code(e) === 'forbidden')
})

test('coverage counts consent given over residents', async () => {
  await scene()
  await consent(res[0]!)
  const v = await dashboard(admin(), {}, MON)
  assert.deepEqual(v.coverage, { given: 3, total: 7 })
  assert.deepEqual((await dashboard(admin(), { blockId: blockB }, MON)).coverage, { given: 0, total: 2 })
  assert.deepEqual((await dashboard(wf2(), {}, MON)).coverage, { given: 2, total: 2 })
})

test('the status filter returns only that status', async () => {
  await scene()
  const v = await dashboard(admin(), { status: 'unknown' }, MON)
  assert.deepEqual(v.residents!.map((r) => r.studentId), [res[2], res[5]])
  assert.ok(v.residents!.every((r) => r.status === 'unknown'))
  const lib = await dashboard(admin(), { status: 'in_library' }, MON)
  assert.deepEqual(lib.residents!.map((r) => r.studentId), [res[3]])
  assert.equal((await dashboard(admin(), { blockId: blockB, status: 'unknown' }, MON)).residents!.length, 1)
  await assert.rejects(dashboard(admin(), { status: 'asleep' }, MON))
})

test('alerts: open_case, library_after_close, absent_three_nights each appear once for a crafted student and not for a clean one', async () => {
  await scene()
  await withTenant(inst, async (tx) => {
    await tx.insert(curfewCases).values({ institutionId: inst, studentId: res[2]!, blockId: blockA, night: NIGHT, curfewAt: at('21:30') })
    // r6 was seen leaving without a confirmed exit; r7 had one, then left properly.
    await tx.execute(sql`insert into hostel_presence_log (institution_id, student_id, at, kind, source) values
      (${inst}, ${res[5]!}, ${at('08:00', '30').toISOString()}::timestamptz, 'library_unconfirmed', 'library'),
      (${inst}, ${res[6]!}, ${at('08:00', '30').toISOString()}::timestamptz, 'library_unconfirmed', 'library'),
      (${inst}, ${res[6]!}, ${at('09:00', '30').toISOString()}::timestamptz, 'library_exited', 'library')`)
  })
  for (const n of ['2026-11-27', '2026-11-28', '2026-11-29']) await checkIn(res[1]!, blockA, n, 'absent', new Date(`${n}T20:00:00+05:30`))
  const v = await dashboard(admin(), {}, MON)
  const mine = (kind: string) => v.alerts.filter((a) => a.kind === kind).map((a) => a.studentId)
  assert.deepEqual(mine('open_case'), [res[2]])
  assert.deepEqual(mine('library_after_close'), [res[5]])
  assert.deepEqual(mine('absent_three_nights'), [res[1]])
  assert.equal(v.alerts.length, 3)
  assert.equal(v.openCases, 1)
  assert.ok(v.alerts.every((a) => a.name && a.room && a.since))
  // A floor warden of floor 2 sees none of them: they all concern floor 1 or block B.
  assert.equal((await dashboard(wf2(), {}, MON)).alerts.length, 0)
})

test('library_after_close follows the hostel night across midnight and clears on a later check-in (NEW-341)', async () => {
  const log = (hhmm: string, day: string, kind: string) =>
    withTenant(inst, (tx) => tx.execute(sql`insert into hostel_presence_log (institution_id, student_id, at, kind, source) values (${inst}, ${res[5]!}, ${at(hhmm, day).toISOString()}::timestamptz, ${kind}, 'library')`))
  await log('23:30', '29', 'library_unconfirmed')
  const count = async (now: Date) => (await dashboard(admin(), {}, now)).alerts.filter((a) => a.kind === 'library_after_close').length
  assert.equal(await count(at('23:45')), 1)
  assert.equal(await count(at('00:15', '30')), 1, 'still raised after midnight, in the same night')
  assert.equal(await count(at('12:30', '30')), 0, 'a new night')
  await checkIn(res[5]!, blockB, NIGHT, 'present', at('23:40'))
  assert.equal(await count(at('23:50')), 0, 'cleared by a later check-in')
})

test('a bed that starts after tonight is not a resident yet', async () => {
  const room = (await withTenant(inst, (tx) => tx.select().from(rooms).where(eq(rooms.number, '101'))))[0]!
  await allocate(admin(), { roomId: room.id, studentId: ids.st, allocatedOn: '2026-12-15' })
  assert.equal((await dashboard(admin(), {}, MON)).totals.residents, 7)
})

test('an administrator sees all blocks', async () => {
  const v = await dashboard(admin(), {}, MON)
  assert.deepEqual(v.blocks.map((b) => b.code), ['a', 'b'])
  assert.equal((await dashboard(admin(), { blockId: blockA, floor: 2 }, MON)).totals.residents, 2)
})

test('a dashboard for 5,000 residents answers in under 1,500 ms', async () => {
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: LOAD, name: 'Dash Load College', allowedEmailDomains: ['hdashload.test'] })
    .returning({ id: institutions.id })
  load = i!.id
  await authDb.insert(institutionModules).values({ institutionId: load, moduleId: 'hostel', enabled: true })
  // 10 blocks, 25 rooms of 20 beds on five floors, 5,000 residents, seeded in bulk as the auth role (it bypasses RLS).
  await authDb.execute(sql`
    insert into hostel_blocks (institution_id, code, name, kind)
    select ${load}, 'b' || n, 'Block ' || n, 'any' from generate_series(1, 10) n`)
  await authDb.execute(sql`
    insert into hostel_rooms (institution_id, block_id, number, floor, capacity)
    select ${load}, b.id, 'r' || r, 1 + (r % 5), 20 from hostel_blocks b, generate_series(1, 25) r where b.institution_id = ${load}`)
  await authDb.execute(sql`
    insert into users (id, email, institution_id, role, name)
    select gen_random_uuid()::text, 'load' || n || '@hdashload.test', ${load}, 'student', 'Load ' || n from generate_series(1, 5000) n`)
  await authDb.execute(sql`
    insert into hostel_allocations (institution_id, room_id, student_id, allocated_on)
    select ${load}, r.id, u.id, '2026-11-01'
      from (select id, row_number() over (order by email) as rn from users where institution_id = ${load} and role = 'student') u
      join (select id, row_number() over (order by block_id, number) as rn from hostel_rooms where institution_id = ${load}) r
        on r.rn = ((u.rn - 1) / 20) + 1`)
  await authDb.execute(sql`
    insert into guardian_consents (institution_id, student_id, purpose, decision, basis, note, notice_version)
    select ${load}, s.id, 'hostel_presence', 'given', 'office_record', 'load test', 'v1'
      from (select id from users where institution_id = ${load} and role = 'student' order by email limit 2000) s`)
  await authDb.execute(sql`
    insert into users (id, email, institution_id, role, name) values (gen_random_uuid()::text, 'adm@hdashload.test', ${load}, 'institution_admin', 'Load Admin')`)
  // Facts the rules read: 1,500 check-ins tonight, 500 residents on leave, 300 approved late passes (the load is meaningful only with them).
  await authDb.execute(sql`
    insert into hostel_check_ins (institution_id, block_id, student_id, on_night, status, method, recorded_at)
    select ${load}, r.block_id, a.student_id, '2026-11-29'::date, 'present', 'manual', '2026-11-29T20:00:00+05:30'
      from (select student_id, room_id, row_number() over (order by student_id) rn from hostel_allocations where institution_id = ${load}) a
      join hostel_rooms r on r.id = a.room_id where a.rn <= 1500`)
  await authDb.execute(sql`
    insert into hostel_leaves (institution_id, student_id, from_on, to_on, reason)
    select ${load}, student_id, '2026-11-28', '2026-12-02', 'family function'
      from (select student_id, row_number() over (order by student_id desc) rn from hostel_allocations where institution_id = ${load}) a where a.rn <= 500`)
  await authDb.execute(sql`
    insert into hostel_late_passes (institution_id, student_id, night, until_at, reason, status)
    select ${load}, student_id, '2026-11-29'::date, '2026-11-29T23:30:00+05:30', 'practical examination', 'approved'
      from (select student_id, row_number() over (order by student_id) rn from hostel_allocations where institution_id = ${load}) a where a.rn between 1501 and 1800`)
  for (const t of ['hostel_check_ins', 'hostel_leaves', 'hostel_late_passes', 'hostel_blocks', 'hostel_rooms', 'hostel_allocations', 'users', 'guardian_consents']) await authDb.execute(sql.raw(`analyze ${t}`))
  const [adm] = (await authDb.execute(sql`select id from users where institution_id = ${load} and role = 'institution_admin'`)).rows as { id: string }[]
  const actor: Actor = { id: adm!.id, email: 'adm@hdashload.test', role: 'institution_admin', institutionId: load }

  // The machine is shared: the budget is met if any of three attempts is inside it.
  let best = Infinity
  let v = await dashboard(actor, {}, MON)
  for (let attempt = 0; attempt < 3 && best >= 1500; attempt++) {
    const t0 = Date.now()
    v = await dashboard(actor, {}, MON)
    best = Math.min(best, Date.now() - t0)
  }
  assert.equal(v.totals.residents, 5000)
  assert.deepEqual(v.coverage, { given: 2000, total: 5000 })
  assert.equal(v.blocks.length, 10)
  assert.ok(best < 1500, `dashboard took ${best} ms`)
  // The list for one status is capped.
  assert.equal((await dashboard(actor, { status: 'unknown' }, MON)).residents!.length, 200)
  console.log(`dashboard load: ${best} ms for 5,000 residents`)
})
