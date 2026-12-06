import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  HostelError, addRooms, addScope, allocate, createBlock, decidePass, grantLeave, listBlocks, listCases, listPasses, listRooms, listWindows,
  mark, myHostel, resolveCase, rollCall, studentPresence, vacate, visitorIn, visitorLog, type Actor,
} from './api'
import { allocations, blocks, checkIns, curfewCases, leaves, latePasses, lateStayWindows, policy, presenceLog, rooms, visitors, wardenScopes } from './schema'

const SLUG = 'hscopeenf-test'
let inst: string
const ids = { adm: '', chief: '', wa: '', wf2: '', nos: '', s1: '', s2: '', s3: '', s4: '', s5: '', par: '' }
let blockA = ''
let blockB = ''
const room: Record<string, string> = {}
let NIGHT = '' // the database's today: listPasses looks only at recent nights

const A = (id: string, role: Actor['role'], extra: Partial<Actor> = {}): Actor => ({ id, email: `${id}@hscopeenf.test`, role, institutionId: inst, ...extra })
const admin = () => A(ids.adm, 'institution_admin')
const chief = () => A(ids.chief, 'hostel_staff')
const wa = () => A(ids.wa, 'hostel_staff')
const wf2 = () => A(ids.wf2, 'hostel_staff')
const nos = () => A(ids.nos, 'hostel_staff')
const code = (e: unknown) => (e as HostelError).code
const refused = (c: string) => (e: unknown) => code(e) === c
const flag = (on: boolean) =>
  withTenant(inst, (tx) =>
    tx.execute(sql`insert into hostel_policy (institution_id, scoped_access) values (${inst}, ${on})
                   on conflict (institution_id) do update set scoped_access = excluded.scoped_access`),
  )
const names = (rows: { name?: string | null; studentId?: string }[]) => rows.map((r) => r.studentId).sort()
const caseOf = async (studentId: string) =>
  (await withTenant(inst, (tx) => tx.select().from(curfewCases).where(eq(curfewCases.studentId, studentId))))[0]!
const reads = () =>
  withTenant(inst, async (tx) => ((await tx.execute(sql`select count(*)::int as n from sensitive_reads where subject_id = any(${`{${ids.s2},${ids.s3}}`}::text[])`)).rows[0] as { n: number }).n)

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([{ slug: SLUG, name: 'Enforce College', allowedEmailDomains: ['hscopeenf.test'] }])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  NIGHT = ((await authDb.execute(sql`select current_date::text as d`)).rows[0] as { d: string }).d
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hscopeenf.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'chief@hscopeenf.test', institutionId: inst, role: 'hostel_staff', name: 'Chief' },
      { email: 'wa@hscopeenf.test', institutionId: inst, role: 'hostel_staff', name: 'Block A Warden' },
      { email: 'wf2@hscopeenf.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'nos@hscopeenf.test', institutionId: inst, role: 'hostel_staff', name: 'No Scope' },
      { email: 's1@hscopeenf.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 's2@hscopeenf.test', institutionId: inst, role: 'student', name: 'S Two' },
      { email: 's3@hscopeenf.test', institutionId: inst, role: 'student', name: 'S Three' },
      { email: 's4@hscopeenf.test', institutionId: inst, role: 'student', name: 'S Four' },
      { email: 's5@hscopeenf.test', institutionId: inst, role: 'student', name: 'S Five' },
      { email: 'par@hscopeenf.test', institutionId: inst, role: 'parent', name: 'Parent' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.chief, ids.wa, ids.wf2, ids.nos, ids.s1, ids.s2, ids.s3, ids.s4, ids.s5, ids.par] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string, string, string, string]
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    for (const t of [presenceLog, curfewCases, latePasses, lateStayWindows, wardenScopes, policy, checkIns, leaves, visitors, allocations, rooms, blocks]) {
      await tx.delete(t)
    }
  })
  blockA = (await createBlock(admin(), { code: 'a', name: 'A Block' })).id
  blockB = (await createBlock(admin(), { code: 'b', name: 'B Block' })).id
  room.A1 = (await addRooms(admin(), { blockId: blockA, numbers: ['101'], floor: 1, capacity: 2 }))[0]!.id
  room.A2 = (await addRooms(admin(), { blockId: blockA, numbers: ['201'], floor: 2, capacity: 2 }))[0]!.id
  room.A3 = (await addRooms(admin(), { blockId: blockA, numbers: ['301'], floor: 3, capacity: 2 }))[0]!.id
  room.B1 = (await addRooms(admin(), { blockId: blockB, numbers: ['101'], floor: 1, capacity: 2 }))[0]!.id
  await allocate(admin(), { roomId: room.A1, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.A2, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.A3, studentId: ids.s3, allocatedOn: '2026-11-01' })
  await allocate(admin(), { roomId: room.B1, studentId: ids.s4, allocatedOn: '2026-11-01' })
  await addScope(admin(), { userId: ids.chief, level: 'chief' })
  await addScope(admin(), { userId: ids.wa, level: 'block', blockId: blockA })
  await addScope(admin(), { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
})

test('wf2 listRooms returns only A floor 2 rooms; wa all of A and none of B; no-scope staff everything while the flag is off', async () => {
  assert.deepEqual((await listRooms(wf2())).map((r) => r.number + r.blockCode), ['201a'])
  assert.deepEqual((await listRooms(wa())).map((r) => r.blockCode + r.number).sort(), ['a101', 'a201', 'a301'])
  assert.equal((await listRooms(nos())).length, 4)
  assert.equal((await listRooms(chief())).length, 4)
  assert.equal((await listRooms(admin())).length, 4)
  // The residents inside a room list are filtered along with the rooms.
  assert.deepEqual((await listRooms(wf2()))[0]!.residents.map((r) => r.studentId), [ids.s2])
  assert.deepEqual((await listBlocks(wf2())).map((b) => b.code), ['a'])
  assert.deepEqual((await listBlocks(wa())).map((b) => b.code), ['a'])
  assert.deepEqual((await listBlocks(admin())).map((b) => b.code), ['a', 'b'])
  assert.deepEqual((await listBlocks(nos())).map((b) => b.code), ['a', 'b'])
})

test('wf2 mark on an A3 student is 403 out_of_scope; on an A2 student succeeds', async () => {
  await assert.rejects(mark(wf2(), { blockId: blockA, studentId: ids.s3, onNight: NIGHT, status: 'present' }), refused('out_of_scope'))
  const row = await mark(wf2(), { blockId: blockA, studentId: ids.s2, onNight: NIGHT, status: 'present' })
  assert.equal(row.studentId, ids.s2)
})

test('wf2 allocate into an A3 room is 403 out_of_scope; vacate an A3 resident 403', async () => {
  await assert.rejects(allocate(wf2(), { roomId: room.A3, studentId: ids.s5, allocatedOn: '2026-11-02' }), refused('out_of_scope'))
  const open = await withTenant(inst, (tx) => tx.select().from(allocations).where(eq(allocations.studentId, ids.s3)))
  await assert.rejects(vacate(wf2(), { allocationId: open[0]!.id, reason: 'moved out of the hostel' }), refused('out_of_scope'))
  // Inside the scope both work.
  const mine = await allocate(wf2(), { roomId: room.A2, studentId: ids.s5, allocatedOn: '2026-11-02' })
  await vacate(wf2(), { allocationId: mine.id, reason: 'moved out of the hostel' })
})

test('wf2 rollCall for block B 403; for block A lists only floor 2 residents', async () => {
  await assert.rejects(rollCall(wf2(), blockB, NIGHT), refused('out_of_scope'))
  const rc = await rollCall(wf2(), blockA, NIGHT)
  assert.deepEqual(names(rc.rows), [ids.s2])
  assert.deepEqual(names((await rollCall(wa(), blockA, NIGHT)).rows), [ids.s1, ids.s2, ids.s3].sort())
})

test('wf2 grantLeave for an A3 student 403; for an A2 student succeeds', async () => {
  await assert.rejects(grantLeave(wf2(), { studentId: ids.s3, fromOn: NIGHT, toOn: NIGHT, reason: 'family function' }), refused('out_of_scope'))
  await grantLeave(wf2(), { studentId: ids.s2, fromOn: NIGHT, toOn: NIGHT, reason: 'family function' })
})

test('wf2 visitorLog shows block A only; visitorIn for block B 403', async () => {
  await visitorIn(admin(), { blockId: blockA, name: 'Visitor A' })
  await visitorIn(admin(), { blockId: blockB, name: 'Visitor B' })
  assert.deepEqual((await visitorLog(wf2())).rows.map((v) => v.name), ['Visitor A'])
  assert.deepEqual((await visitorLog(wa())).rows.map((v) => v.name), ['Visitor A'])
  assert.deepEqual((await visitorLog(admin())).rows.map((v) => v.name).sort(), ['Visitor A', 'Visitor B'])
  await assert.rejects(visitorIn(wf2(), { blockId: blockB, name: 'Nope' }), refused('out_of_scope'))
  await visitorIn(wf2(), { blockId: blockA, name: 'Visitor A2' })
  // The visited resident must be inside the scope too (NEW-345).
  await assert.rejects(visitorIn(wf2(), { blockId: blockA, name: 'Nope', studentId: ids.s3 }), refused('out_of_scope'))
  await visitorIn(wf2(), { blockId: blockA, name: 'Fine', studentId: ids.s2 })
})

test('wf2 myHostel for an A3 student 403; for an A2 student fine', async () => {
  await assert.rejects(myHostel(wf2(), ids.s3), refused('out_of_scope'))
  assert.equal((await myHostel(wf2(), ids.s2)).roomNumber, '201')
  assert.equal((await myHostel(admin(), ids.s3)).roomNumber, '301')
})

test('wf2 createBlock and addRooms 403; admin and chief succeed', async () => {
  await assert.rejects(createBlock(wf2(), { code: 'z', name: 'Z' }), refused('out_of_scope'))
  await assert.rejects(addRooms(wf2(), { blockId: blockA, numbers: ['999'], floor: 2, capacity: 2 }), refused('out_of_scope'))
  await createBlock(admin(), { code: 'y', name: 'Y' })
  await createBlock(chief(), { code: 'x', name: 'X' })
})

test('parent and student roles are refused as before; a guardian reads their ward with scoped_access on', async () => {
  await flag(true)
  const parent = A(ids.par, 'parent', { viewerOf: [ids.s3] })
  assert.equal((await myHostel(parent, ids.s3)).roomNumber, '301')
  await assert.rejects(myHostel(parent, ids.s2), refused('forbidden'))
  assert.equal((await myHostel(A(ids.s3, 'student'))).roomNumber, '301')
  await assert.rejects(listRooms(A(ids.s3, 'student')), refused('forbidden'))
  await assert.rejects(rollCall(parent, blockA, NIGHT), refused('forbidden'))
})

const seed22a = async () => {
  await withTenant(inst, async (tx) => {
    for (const [s, b] of [[ids.s2, blockA], [ids.s3, blockA], [ids.s4, blockB]] as const) {
      await tx.insert(curfewCases).values({ institutionId: inst, studentId: s, blockId: b, night: NIGHT, curfewAt: new Date('2026-11-26T16:00:00Z') })
      await tx.insert(latePasses).values({ institutionId: inst, studentId: s, night: NIGHT, untilAt: new Date('2026-11-26T18:00:00Z'), reason: 'practical examination' })
    }
    await tx.insert(lateStayWindows).values([
      { institutionId: inst, blockId: blockA, fromOn: NIGHT, toOn: NIGHT, untilTime: '22:30', reason: 'block A window' },
      { institutionId: inst, blockId: blockB, fromOn: NIGHT, toOn: NIGHT, untilTime: '22:30', reason: 'block B window' },
      { institutionId: inst, blockId: null, fromOn: NIGHT, toOn: NIGHT, untilTime: '22:00', reason: 'every block window' },
    ])
  })
}

test('22a operations are scoped', async () => {
  await seed22a()
  const open = (await listCases(wf2())).rows
  assert.deepEqual(open.map((c) => c.studentId), [ids.s2])
  assert.equal((await listCases(wa())).rows.length, 2)
  assert.equal((await listCases(admin())).rows.length, 3)

  const before = await reads()
  const c3 = await caseOf(ids.s3)
  await assert.rejects(resolveCase(wf2(), { caseId: c3.id, resolution: 'warden_verified' }), refused('out_of_scope'))
  await assert.rejects(studentPresence(wf2(), ids.s3), refused('out_of_scope'))
  assert.equal(await reads(), before)
  const pass3 = (await withTenant(inst, (tx) => tx.select().from(latePasses).where(eq(latePasses.studentId, ids.s3))))[0]!
  await assert.rejects(decidePass(wf2(), { passId: pass3.id, decision: 'approved' }), refused('out_of_scope'))

  assert.deepEqual((await listPasses(wf2())).map((p) => p.studentId), [ids.s2])
  assert.equal((await listPasses(wa())).length, 2)
  assert.deepEqual((await listWindows(wf2())).map((w) => w.reason).sort(), ['block A window', 'every block window'])
  assert.equal((await listWindows(admin())).length, 3)

  // Inside the scope the same calls work.
  await studentPresence(wf2(), ids.s2)
  assert.equal(await reads(), before + 1)
  await resolveCase(wf2(), { caseId: (await caseOf(ids.s2)).id, resolution: 'warden_verified' })
})

test('no-scope staff with the flag on gets 403 no_scope from listRooms, listBlocks, rollCall, visitorLog and listCases', async () => {
  await flag(true)
  await seed22a()
  await assert.rejects(listRooms(nos()), refused('no_scope'))
  await assert.rejects(listBlocks(nos()), refused('no_scope'))
  await assert.rejects(rollCall(nos(), blockA, NIGHT), refused('no_scope'))
  await assert.rejects(visitorLog(nos()), refused('no_scope'))
  await assert.rejects(listCases(nos()), refused('no_scope'))
  await assert.rejects(listPasses(nos()), refused('no_scope'))
  await assert.rejects(mark(nos(), { blockId: blockA, studentId: ids.s2, onNight: NIGHT, status: 'present' }), refused('no_scope'))
  await assert.rejects(myHostel(nos(), ids.s2), refused('no_scope'))
  // Administrators and chiefs are unaffected.
  assert.equal((await listRooms(admin())).length, 4)
  assert.equal((await listRooms(chief())).length, 4)
})
