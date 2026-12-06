import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { registerChartDatasets } from '@campusos/module-framework/chart-datasets'
import { addRooms, addScope, allocate, createBlock, type Actor } from './api'
import { plugin } from './plugin'

/** The hostel chart dataset (P2-27 b1.06): bed occupancy by block and floor, inside the asker's scope. */

const SLUG = 'hchart-test'
const OTHER = 'hchart-other'
let inst = ''
let other = ''
const ids = { adm: '', wf2: '', wa: '', nos: '', stu: '', s1: '', s2: '', s3: '', oadm: '' }
const A = (id: string, role: Actor['role'], tenant = inst): Actor => ({ id, email: `${id}@hchart.test`, role, institutionId: tenant })
const entry = () => plugin.chartLoaders!['hostel:bed-capacity']!
const load = (actor: Actor) => entry().load(actor as never, {}, new Date())
const flag = (on: boolean) =>
  withTenant(inst, (tx) => tx.execute(sql`insert into hostel_policy (institution_id, scoped_access) values (${inst}, ${on}) on conflict (institution_id) do update set scoped_access = excluded.scoped_access`))

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Chart Hostel', allowedEmailDomains: ['hchart.test'] },
    { slug: OTHER, name: 'Other Hostel', allowedEmailDomains: ['hchartother.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'adm@hchart.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'wf2@hchart.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2' },
    { email: 'wa@hchart.test', institutionId: inst, role: 'hostel_staff', name: 'Block A' },
    { email: 'nos@hchart.test', institutionId: inst, role: 'hostel_staff', name: 'No scope' },
    { email: 'stu@hchart.test', institutionId: inst, role: 'student', name: 'Student' },
    { email: 's1@hchart.test', institutionId: inst, role: 'student', name: 'S1' },
    { email: 's2@hchart.test', institutionId: inst, role: 'student', name: 'S2' },
    { email: 's3@hchart.test', institutionId: inst, role: 'student', name: 'S3' },
    { email: 'oadm@hchartother.test', institutionId: other, role: 'institution_admin', name: 'Other Adm' },
  ]).returning({ id: users.id })
  ;[ids.adm, ids.wf2, ids.wa, ids.nos, ids.stu, ids.s1, ids.s2, ids.s3, ids.oadm] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string, string]
  const adm = A(ids.adm, 'institution_admin')
  const a = (await createBlock(adm, { code: 'a', name: 'A Block' })).id
  const b = (await createBlock(adm, { code: 'b', name: 'B Block' })).id
  const r201 = (await addRooms(adm, { blockId: a, numbers: ['201', '202'], floor: 2, capacity: 2 }))
  const r301 = (await addRooms(adm, { blockId: a, numbers: ['301'], floor: 3, capacity: 3 }))
  const rb = (await addRooms(adm, { blockId: b, numbers: ['101'], floor: 1, capacity: 2 }))
  await allocate(adm, { roomId: r201[0]!.id, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: r301[0]!.id, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: rb[0]!.id, studentId: ids.s3, allocatedOn: '2026-11-01' })
  await addScope(adm, { userId: ids.wf2, level: 'floor', blockId: a, floor: 2 })
  await addScope(adm, { userId: ids.wa, level: 'block', blockId: a })
  await flag(true)
  // The other tenant has a block of its own.
  const oadm = A(ids.oadm, 'institution_admin', other)
  const ob = (await createBlock(oadm, { code: 'a', name: 'Their A' })).id
  await addRooms(oadm, { blockId: ob, numbers: ['1'], floor: 1, capacity: 9 })
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

test('the dataset is private to the hostel desk, needs canLoad and registers from a verified manifest', () => {
  const d = registerChartDatasets(plugin, structuredClone(plugin.manifest)).find((x) => x.id === 'hostel:bed-capacity')!
  assert.deepEqual([d.scope, d.shareable, d.rowCap, d.filters.length], ['assigned', false, 120, 0])
  assert.deepEqual(d.hierarchy, ['block', 'floor'])
  assert.deepEqual(d.pairs, [['occupied', 'beds']])
  assert.equal(typeof entry().canLoad, 'function')
})

test('an administrator sees every block and floor, with free beds and the percentage', async () => {
  const r = await load(A(ids.adm, 'institution_admin'))
  assert.equal(r.complete, true)
  assert.deepEqual(r.rows, [
    ['a', '2', 4, 1, 3, 25],
    ['a', '3', 3, 1, 2, 33.3],
    ['b', '1', 2, 1, 1, 50],
  ])
})

test('a floor warden sees only their floor, a block warden their block, another tenant never appears', async () => {
  assert.deepEqual((await load(A(ids.wf2, 'hostel_staff'))).rows, [['a', '2', 4, 1, 3, 25]])
  assert.deepEqual((await load(A(ids.wa, 'hostel_staff'))).rows.map((r) => r[1]), ['2', '3'])
})

test('a failing scope probe throws instead of answering no scope (NEW-676)', async () => {
  await assert.rejects(entry().canLoad!({ ...A(ids.wf2, 'hostel_staff'), institutionId: 'not-a-uuid' } as never))
})

test('no scope, a student or losing the scope yields no chart', async () => {
  await assert.rejects(load(A(ids.nos, 'hostel_staff')), /no hostel block|no_scope|assigned/i)
  await assert.rejects(load(A(ids.stu, 'student')), /not permitted/)
  assert.equal(await entry().canLoad!(A(ids.nos, 'hostel_staff') as never), false)
  assert.equal(await entry().canLoad!(A(ids.wf2, 'hostel_staff') as never), true)
  assert.equal(await entry().canLoad!(A(ids.stu, 'student') as never), false)
  await withTenant(inst, (tx) => tx.execute(sql`delete from hostel_warden_scopes where user_id = ${ids.wf2}`))
  assert.equal(await entry().canLoad!(A(ids.wf2, 'hostel_staff') as never), false)
})
