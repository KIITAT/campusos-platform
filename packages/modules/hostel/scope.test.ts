import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { HostelError, addRooms, addScope, allocate, createBlock, getPolicy, setPolicy, type Actor } from './api'
import { covers, scopeOf, scopeSql, assertBlockInScope, assertStudentInScope } from './api/scope'
import { allocations, blocks, checkIns, curfewCases, leaves, latePasses, lateStayWindows, policy, presenceLog, rooms, visitors, wardenScopes } from './schema'

const SLUG = 'hscope-test'
const OTHER = 'hscope-other'
let inst: string
let other: string
const ids = { adm: '', chief: '', wa: '', wf2: '', nos: '', est: '', s1: '', s2: '', s3: '', s4: '', s5: '' }
let blockA = ''
let blockB = ''
const room: Record<string, string> = {}

const A = (id: string, role: Actor['role']): Actor => ({ id, email: `${id}@hscope.test`, role, institutionId: inst })
const staff = (id: string) => A(id, 'hostel_staff')
const code = (e: unknown) => (e as HostelError).code
const scope = (actor: Actor) => withTenant(inst, (tx) => scopeOf(tx, inst, actor))
const flag = (on: boolean) =>
  withTenant(inst, (tx) =>
    tx.execute(sql`insert into hostel_policy (institution_id, scoped_access) values (${inst}, ${on})
                   on conflict (institution_id) do update set scoped_access = excluded.scoped_access`),
  )

before(async () => {
  const rows = await authDb
    .insert(institutions)
    .values([
      { slug: SLUG, name: 'Scope College', allowedEmailDomains: ['hscope.test'] },
      { slug: OTHER, name: 'Other College', allowedEmailDomains: ['hscopeother.test'] },
    ])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: 'adm@hscope.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 'chief@hscope.test', institutionId: inst, role: 'hostel_staff', name: 'Chief' },
      { email: 'wa@hscope.test', institutionId: inst, role: 'hostel_staff', name: 'Block A Warden' },
      { email: 'wf2@hscope.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2 Warden' },
      { email: 'nos@hscope.test', institutionId: inst, role: 'hostel_staff', name: 'No Scope' },
      { email: 'est@hscope.test', institutionId: inst, role: 'hostel_staff', name: 'Estate Officer' },
      { email: 's1@hscope.test', institutionId: inst, role: 'student', name: 'S One' },
      { email: 's2@hscope.test', institutionId: inst, role: 'student', name: 'S Two' },
      { email: 's3@hscope.test', institutionId: inst, role: 'student', name: 'S Three' },
      { email: 's4@hscope.test', institutionId: inst, role: 'student', name: 'S Four' },
      { email: 's5@hscope.test', institutionId: inst, role: 'student', name: 'S Five (no bed)' },
    ])
    .returning({ id: users.id })
  ;[ids.adm, ids.chief, ids.wa, ids.wf2, ids.nos, ids.est, ids.s1, ids.s2, ids.s3, ids.s4, ids.s5] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string, string, string, string]
})

beforeEach(async () => {
  await withTenant(inst, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test reset', true)`)
    for (const t of [presenceLog, curfewCases, latePasses, lateStayWindows, wardenScopes, policy, checkIns, leaves, visitors, allocations, rooms, blocks]) {
      await tx.delete(t)
    }
    await tx.execute(sql`delete from hostel_discipline`)
  })
  blockA = (await createBlock(A(ids.adm, 'institution_admin'), { code: 'a', name: 'A Block' })).id
  blockB = (await createBlock(A(ids.adm, 'institution_admin'), { code: 'b', name: 'B Block' })).id
  const adm = A(ids.adm, 'institution_admin')
  room.A1 = (await addRooms(adm, { blockId: blockA, numbers: ['101'], floor: 1, capacity: 2 }))[0]!.id
  room.A2 = (await addRooms(adm, { blockId: blockA, numbers: ['201'], floor: 2, capacity: 2 }))[0]!.id
  room.A3 = (await addRooms(adm, { blockId: blockA, numbers: ['301'], floor: 3, capacity: 2 }))[0]!.id
  room.B1 = (await addRooms(adm, { blockId: blockB, numbers: ['101'], floor: 1, capacity: 2 }))[0]!.id
  await allocate(adm, { roomId: room.A1, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: room.A2, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: room.A3, studentId: ids.s3, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: room.B1, studentId: ids.s4, allocatedOn: '2026-11-01' })
  await addScope(adm, { userId: ids.chief, level: 'chief' })
  await addScope(adm, { userId: ids.wa, level: 'block', blockId: blockA })
  await addScope(adm, { userId: ids.wf2, level: 'floor', blockId: blockA, floor: 2 })
  await addScope(adm, { userId: ids.est, level: 'estate' })
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

test('admin is unrestricted', async () => {
  const s = await scope(A(ids.adm, 'institution_admin'))
  assert.equal(s.unrestricted, true)
  assert.equal(s.none, false)
  assert.equal(covers(s, blockB, 9), true)
  const sa = await scope(A(ids.adm, 'super_admin'))
  assert.equal(sa.unrestricted, true)
})

test('chief scope is unrestricted', async () => {
  const s = await scope(staff(ids.chief))
  assert.equal(s.unrestricted, true)
  await flag(true)
  assert.equal((await scope(staff(ids.chief))).unrestricted, true)
})

test('block scope covers every floor of its block only', async () => {
  const s = await scope(staff(ids.wa))
  assert.equal(s.unrestricted, false)
  assert.equal(s.none, false)
  for (const f of [0, 1, 2, 3, 40]) assert.equal(covers(s, blockA, f), true)
  assert.equal(covers(s, blockB, 1), false)
})

test('floor scope covers only its floor', async () => {
  const s = await scope(staff(ids.wf2))
  assert.equal(covers(s, blockA, 2), true)
  assert.equal(covers(s, blockA, 1), false)
  assert.equal(covers(s, blockA, 3), false)
  assert.equal(covers(s, blockB, 2), false)
})

test('staff without rows unrestricted when scoped_access false, none when true', async () => {
  const off = await scope(staff(ids.nos))
  assert.equal(off.unrestricted, true)
  await flag(true)
  const on = await scope(staff(ids.nos))
  assert.equal(on.unrestricted, false)
  assert.equal(on.none, true)
  assert.equal(covers(on, blockA, 1), false)
})

test('estate-only staff has no resident scope', async () => {
  const s = await scope(staff(ids.est))
  assert.equal(s.none, true)
  assert.equal(s.unrestricted, false)
  // The flag does not matter: estate rows are rows, so the user is not "unscoped".
  await flag(false)
  assert.equal((await scope(staff(ids.est))).none, true)
})

test('scopeSql returns the expected residents for each case', async () => {
  const who = async (actor: Actor) => {
    const s = await scope(actor)
    const rows = await withTenant(inst, (tx) =>
      tx
        .select({ studentId: allocations.studentId })
        .from(allocations)
        .innerJoin(rooms, eq(rooms.id, allocations.roomId))
        .where(scopeSql(s, rooms.blockId, rooms.floor)),
    )
    return new Set(rows.map((r) => r.studentId))
  }
  const all = new Set([ids.s1, ids.s2, ids.s3, ids.s4])
  assert.deepEqual(await who(A(ids.adm, 'institution_admin')), all)
  assert.deepEqual(await who(staff(ids.chief)), all)
  assert.deepEqual(await who(staff(ids.wa)), new Set([ids.s1, ids.s2, ids.s3]))
  assert.deepEqual(await who(staff(ids.wf2)), new Set([ids.s2]))
  assert.deepEqual(await who(staff(ids.est)), new Set())
  await flag(true)
  assert.deepEqual(await who(staff(ids.nos)), new Set())
})

test('student with no allocation is visible only to unrestricted users', async () => {
  await withTenant(inst, async (tx) => {
    await assertStudentInScope(tx, inst, A(ids.adm, 'institution_admin'), ids.s5)
    await assertStudentInScope(tx, inst, staff(ids.chief), ids.s5)
    await assert.rejects(assertStudentInScope(tx, inst, staff(ids.wa), ids.s5), (e) => code(e) === 'out_of_scope')
    await assertStudentInScope(tx, inst, staff(ids.wa), ids.s3)
    await assert.rejects(assertStudentInScope(tx, inst, staff(ids.wf2), ids.s3), (e) => code(e) === 'out_of_scope')
    await assert.rejects(assertBlockInScope(tx, inst, staff(ids.wf2), blockB), (e) => code(e) === 'out_of_scope')
    await assertBlockInScope(tx, inst, staff(ids.wf2), blockA)
    await assert.rejects(assertBlockInScope(tx, inst, staff(ids.wf2), blockA, 3), (e) => code(e) === 'out_of_scope')
    await assert.rejects(assertBlockInScope(tx, inst, staff(ids.est), blockA), (e) => code(e) === 'no_scope')
  })
})

const policyInput = {
  curfewTime: '21:30', nudgeAfterMin: 10, wardenAfterMin: 30, womensWardenAfterMin: 15, guardianAfterMin: 60, walkBackMin: 20,
  caseWindowHours: 6, latePassLatestTime: '01:00', notifyWardenOnLibraryEntry: false, presenceRetentionDays: 90,
  reason: 'scope switch test',
}

test('PUT /policy sets scoped_access (admin) and rejects a warden', async () => {
  const adm = A(ids.adm, 'institution_admin')
  assert.equal((await getPolicy(adm)).scopedAccess, false)
  assert.equal((await setPolicy(adm, { ...policyInput, scopedAccess: true })).scopedAccess, true)
  assert.equal((await getPolicy(staff(ids.chief))).scopedAccess, true)
  // Omitting it leaves it as it is.
  assert.equal((await setPolicy(adm, policyInput)).scopedAccess, true)
  assert.equal((await setPolicy(adm, { ...policyInput, scopedAccess: false })).scopedAccess, false)
  await assert.rejects(setPolicy(staff(ids.wa), { ...policyInput, scopedAccess: true }), (e) => code(e) === 'forbidden')
})

const disc = (tx: Parameters<Parameters<typeof withTenant>[1]>[0], inst_: string, extra: Record<string, unknown> = {}) => {
  const v: Record<string, unknown> = { points: 3, action: 'warning', reason: 'noise after lights out', ...extra }
  return tx.execute(sql`insert into hostel_discipline (institution_id, student_id, points, action, reason, withdrawn_at, withdraw_reason)
    values (${inst_}, ${ids.s1}, ${v.points as number}, ${v.action as string}, ${v.reason as string}, ${(v.withdrawn_at as string) ?? null}, ${(v.withdraw_reason as string) ?? null})`)
}

test('hostel_discipline: RLS isolation, CHECK bounds, withdraw constraint', async () => {
  await withTenant(inst, (tx) => disc(tx, inst))
  const n = await withTenant(inst, async (tx) => ((await tx.execute(sql`select count(*)::int as n from hostel_discipline`)).rows[0] as { n: number }).n)
  assert.equal(n, 1)
  // Another institution sees none and cannot write into ours.
  const seen = await withTenant(other, async (tx) => ((await tx.execute(sql`select count(*)::int as n from hostel_discipline`)).rows[0] as { n: number }).n)
  assert.equal(seen, 0)
  await assert.rejects(withTenant(other, (tx) => disc(tx, inst)))
  // Bounds.
  await assert.rejects(withTenant(inst, (tx) => disc(tx, inst, { points: 0 })))
  await assert.rejects(withTenant(inst, (tx) => disc(tx, inst, { points: 21 })))
  await assert.rejects(withTenant(inst, (tx) => disc(tx, inst, { action: 'beating' })))
  await assert.rejects(withTenant(inst, (tx) => disc(tx, inst, { reason: 'no' })))
  // Withdrawn needs a reason and a reason needs a withdrawal.
  await assert.rejects(withTenant(inst, (tx) => disc(tx, inst, { withdrawn_at: '2026-11-02T10:00:00Z' })))
  await assert.rejects(withTenant(inst, (tx) => disc(tx, inst, { withdraw_reason: 'recorded in error' })))
  await withTenant(inst, (tx) => disc(tx, inst, { withdrawn_at: '2026-11-02T10:00:00Z', withdraw_reason: 'recorded in error' }))
})

test('a scoped hostel user with no rows gets a no_scope note on every page, not a thrown 403 (demo crawler: HTTP 500)', async () => {
  const { pages } = await import('./pages')
  await flag(true)
  const who = staff(ids.nos)
  for (const path of ['/', '/presence']) {
    const page = pages.find((p) => p.path === path)
    assert.ok(page, path)
    const data = await page.load(who, new Request(`https://x/m/hostel${path}`))
    assert.ok(page.sections(data).some((s) => s.kind === 'note' && /no hostel block/.test(s.text)), path)
  }
  await flag(false)
})

test('the presence page loads for the chief warden (the Date/string 500 of the demo crawler)', async () => {
  const { pages } = await import('./pages')
  const page = pages.find((p) => p.path === '/presence')!
  const data = await page.load(staff(ids.chief), new Request('https://x/m/hostel/presence'))
  assert.equal(data.__refused, undefined)
  assert.ok(Array.isArray(data.open) || Array.isArray(data.cases) || Object.keys(data).length > 0)
})
