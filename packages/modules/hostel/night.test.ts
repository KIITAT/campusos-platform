import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutionModules, institutions, recordGuardianConsent, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { enterSession, type Actor as LibActor } from '@campusos/module-library/api'
import { HostelError, addRooms, addScope, allocate, createBlock, grantLeave, nightView, type Actor } from './api'
import { allocations, blocks, checkIns, curfewCases, eventCursors, lateStayWindows, latePasses, leaves, policy, presenceLog, rooms, visitors, wardenScopes } from './schema'

const SLUG = 'hnight-test'
let inst: string
const ids = { adm: '', lib: '', wf1: '', wf2: '', st: '' }
const res: string[] = [] // r1..r10
let blockA = ''
let blockB = ''
let roomF1 = ''
let roomF2 = ''

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@hnight.test`, role, institutionId: inst })
const admin = () => A(ids.adm, 'institution_admin')
const wf1 = () => A(ids.wf1, 'hostel_staff')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const librarian = (): LibActor => ({ id: ids.lib, email: 'lib@hnight.test', role: 'library_staff', institutionId: inst })
const code = (e: unknown) => (e as HostelError).code

// India time. Monday 2026-11-30 at 10:00 is a class hour; its hostel night is 2026-11-29, whose curfew passed at 21:30.
const MON = new Date('2026-11-30T10:00:00+05:30')
const NIGHT = '2026-11-29'
const at = (hhmm: string) => new Date(`2026-11-29T${hhmm}:00+05:30`)

const consent = (studentId: string, decision: 'given' | 'withdrawn' = 'given') =>
  withTenant(inst, (tx) =>
    recordGuardianConsent(tx, {
      institutionId: inst, studentId, purpose: 'hostel_presence', decision, basis: 'office_record',
      guardianId: null, recordedBy: ids.adm, note: 'office record for tests',
    }),
  )

const checkedIn = (studentId: string) =>
  withTenant(inst, (tx) =>
    tx.insert(checkIns).values({ institutionId: inst, blockId: blockA, studentId, onNight: NIGHT, status: 'present', method: 'manual', recordedAt: at('20:00'), recordedBy: ids.wf1 }),
  )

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

const enable = (moduleId: string) =>
  authDb
    .insert(institutionModules)
    .values({ institutionId: inst, moduleId, enabled: true })
    .onConflictDoUpdate({ target: [institutionModules.institutionId, institutionModules.moduleId], set: { enabled: true } })

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([{ slug: SLUG, name: 'Night College', allowedEmailDomains: ['hnight.test'] }])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hnight.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'lib@hnight.test', institutionId: inst, role: 'library_staff', name: 'Lib' },
      { email: 'wf1@hnight.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 1 Warden' },
      { email: 'wf2@hnight.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'st@hnight.test', institutionId: inst, role: 'student', name: 'A Student' },
      ...Array.from({ length: 10 }, (_, i) => ({ email: `r${i + 1}@hnight.test`, institutionId: inst, role: 'student' as const, name: `Resident ${String(i + 1).padStart(2, '0')}` })),
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.lib, ids.wf1, ids.wf2, ids.st] = people.slice(0, 5).map((p) => p.id) as [string, string, string, string, string]
  res.push(...people.slice(5).map((p) => p.id))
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
  roomF1 = (await addRooms(admin(), { blockId: blockA, numbers: ['101'], floor: 1, capacity: 10 }))[0]!.id
  roomF2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 10 }))[0]!.id
  for (const [i, s] of res.entries()) await allocate(admin(), { roomId: i < 6 ? roomF1 : roomF2, studentId: s, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.wf1, level: 'floor', blockId: blockA, floor: 1 })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

/** r1..r4 checked in, r5 and r6 on leave, r7 in the library (consent), r8 in class (consent), r9 and r10 nothing. */
async function tonight() {
  for (const s of res.slice(0, 4)) await checkedIn(s)
  for (const s of res.slice(4, 6)) await grantLeave(admin(), { studentId: s, fromOn: NIGHT, toOn: '2026-11-30', reason: 'family function' })
  await consent(res[6]!)
  await enterSession(librarian(), { studentId: res[6]! })
  await consent(res[7]!)
  await timetable(res[7]!)
}

test('a block with 10 residents: 4 checked in, 2 on leave, 1 in library (consent), 1 in class, 2 none: accounted 8, exceptions 2', async () => {
  await tonight()
  const v = await nightView(admin(), { blockId: blockA }, MON)
  assert.equal(v.night, NIGHT)
  assert.equal(v.block.code, 'a')
  assert.equal(v.floor, null)
  assert.deepEqual(v.summary, { residents: 10, accounted: 8, exceptions: 2, inLibrary: 1, onLeave: 2, inHostel: 4 })
  assert.deepEqual(v.exceptions.map((r) => r.studentId).sort(), [res[8], res[9]].sort())
  assert.equal(v.prefilled.length, 8)
  assert.deepEqual(v.prefilled.map((r) => r.evidence).sort(), ['checked_in', 'checked_in', 'checked_in', 'checked_in', 'class', 'leave', 'leave', 'library'])
  assert.equal(v.curfewAt, at('21:30').toISOString())
})

test('floor filter returns only that floor', async () => {
  await tonight()
  const v = await nightView(admin(), { blockId: blockA, floor: 2 }, MON)
  assert.equal(v.floor, 2)
  assert.deepEqual(v.summary, { residents: 4, accounted: 2, exceptions: 2, inLibrary: 1, onLeave: 0, inHostel: 0 })
  for (const r of [...v.prefilled, ...v.exceptions]) assert.equal(r.floor, 2)
})

test('without consent the library resident is an exception', async () => {
  await tonight()
  await consent(res[6]!, 'withdrawn')
  const v = await nightView(admin(), { blockId: blockA }, MON)
  assert.equal(v.summary.exceptions, 3)
  assert.ok(v.exceptions.some((r) => r.studentId === res[6]))
})

test('exceptions carry minutesPastCurfew after curfew and null before', async () => {
  const late = await nightView(admin(), { blockId: blockA }, at('22:00'))
  assert.equal(late.exceptions.length, 10)
  for (const r of late.exceptions) assert.equal(r.minutesPastCurfew, 30)
  const early = await nightView(admin(), { blockId: blockA }, at('20:00'))
  for (const r of early.exceptions) assert.equal(r.minutesPastCurfew, null)
  // A resident who checks in is no longer an exception.
  await checkedIn(res[0]!)
  const after = await nightView(admin(), { blockId: blockA }, at('22:00'))
  assert.equal(after.exceptions.length, 9)
  // The longest-late first, then room: all are 30, so room then name decide.
  assert.deepEqual(after.exceptions.map((r) => r.room), Array(9).fill(null).map((_, i) => (i < 5 ? '101' : '201')))
})

test('an open case id appears on the exception', async () => {
  await withTenant(inst, (tx) =>
    tx.insert(curfewCases).values({ institutionId: inst, studentId: res[8]!, blockId: blockA, night: NIGHT, curfewAt: at('21:30') }),
  )
  const v = await nightView(admin(), { blockId: blockA }, at('22:00'))
  const row = v.exceptions.find((r) => r.studentId === res[8])!
  assert.ok(row.caseId)
  assert.equal(v.exceptions.find((r) => r.studentId === res[9])!.caseId, null)
})

test('a floor warden of another floor is 403 out_of_scope; a floor warden without a floor sees only their floor', async () => {
  await assert.rejects(nightView(wf1(), { blockId: blockA, floor: 2 }, at('22:00')), (e) => code(e) === 'out_of_scope')
  await assert.rejects(nightView(wf1(), { blockId: blockB }, at('22:00')), (e) => code(e) === 'out_of_scope')
  const v = await nightView(wf2(), { blockId: blockA }, at('22:00'))
  assert.equal(v.summary.residents, 4)
  assert.ok([...v.exceptions, ...v.prefilled].every((r) => r.floor === 2))
})

test('1,001 residents is 400 too_many; a floor of them is fine', async () => {
  const big = (await createBlock(admin(), { code: 'big', name: 'Big Block' })).id
  const n = 1001
  const people = await authDb
    .insert(users)
    .values(Array.from({ length: n }, (_, i) => ({ email: `bulk${i}@hnight.test`, institutionId: inst, role: 'student' as const, name: `Bulk ${i}` })))
    .returning({ id: users.id })
  await withTenant(inst, async (tx) => {
    const rs = await tx
      .insert(rooms)
      .values(Array.from({ length: 51 }, (_, i) => ({ institutionId: inst, blockId: big, number: `B${i}`, floor: i + 1, capacity: 20 })))
      .returning({ id: rooms.id })
    await tx.insert(allocations).values(people.map((p, i) => ({ institutionId: inst, roomId: rs[Math.floor(i / 20)]!.id, studentId: p.id, allocatedOn: '2026-11-01', allocatedBy: ids.adm })))
  })
  await assert.rejects(nightView(admin(), { blockId: big }, at('22:00')), (e) => code(e) === 'too_many')
  const v = await nightView(admin(), { blockId: big, floor: 1 }, at('22:00'))
  assert.equal(v.summary.residents, 20)
})

test('a student and a parent are refused', async () => {
  await assert.rejects(nightView(A(ids.st, 'student'), { blockId: blockA }, at('22:00')), (e) => code(e) === 'forbidden')
  await assert.rejects(nightView(A(ids.st, 'parent'), { blockId: blockA }, at('22:00')), (e) => code(e) === 'forbidden')
})
