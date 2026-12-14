import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { addRooms, addScope, allocate, createBlock, type Actor } from './api'
import { readLandingChart } from './landing-chart'
import { pages } from './pages'

/** The Rooms landing chart (P2-27a step 5): beds by block, inside the asker's scope. */

const SLUG = 'hland-test'
const OTHER = 'hland-other'
let inst = ''
let other = ''
const ids = { adm: '', wf2: '', wa: '', nos: '', stu: '', s1: '', s2: '', s3: '', oadm: '' }
const A = (id: string, role: Actor['role'], tenant = inst): Actor => ({ id, email: `${id}@hland.test`, role, institutionId: tenant })

before(async () => {
  const rows = await authDb.insert(institutions).values([
    { slug: SLUG, name: 'Landing Hostel', allowedEmailDomains: ['hland.test'] },
    { slug: OTHER, name: 'Other Hostel', allowedEmailDomains: ['hlandother.test'] },
  ]).returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'adm@hland.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
    { email: 'wf2@hland.test', institutionId: inst, role: 'hostel_staff', name: 'Floor 2' },
    { email: 'wa@hland.test', institutionId: inst, role: 'hostel_staff', name: 'Block A' },
    { email: 'nos@hland.test', institutionId: inst, role: 'hostel_staff', name: 'No scope' },
    { email: 'stu@hland.test', institutionId: inst, role: 'student', name: 'Student' },
    { email: 's1@hland.test', institutionId: inst, role: 'student', name: 'S1' },
    { email: 's2@hland.test', institutionId: inst, role: 'student', name: 'S2' },
    { email: 's3@hland.test', institutionId: inst, role: 'student', name: 'S3' },
    { email: 'oadm@hlandother.test', institutionId: other, role: 'institution_admin', name: 'Other Adm' },
  ]).returning({ id: users.id })
  ;[ids.adm, ids.wf2, ids.wa, ids.nos, ids.stu, ids.s1, ids.s2, ids.s3, ids.oadm] = people.map((p) => p.id) as [string, string, string, string, string, string, string, string, string]
  const adm = A(ids.adm, 'institution_admin')
  const a = (await createBlock(adm, { code: 'a', name: 'A Block' })).id
  const b = (await createBlock(adm, { code: 'b', name: 'B Block' })).id
  const r201 = await addRooms(adm, { blockId: a, numbers: ['201', '202'], floor: 2, capacity: 2 })
  const r301 = await addRooms(adm, { blockId: a, numbers: ['301'], floor: 3, capacity: 3 })
  const rb = await addRooms(adm, { blockId: b, numbers: ['101'], floor: 1, capacity: 2 })
  await allocate(adm, { roomId: r201[0]!.id, studentId: ids.s1, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: r301[0]!.id, studentId: ids.s2, allocatedOn: '2026-11-01' })
  await allocate(adm, { roomId: rb[0]!.id, studentId: ids.s3, allocatedOn: '2026-11-01' })
  await addScope(adm, { userId: ids.wf2, level: 'floor', blockId: a, floor: 2 })
  await addScope(adm, { userId: ids.wa, level: 'block', blockId: a })
  await withTenant(inst, (tx) => tx.execute(sql`insert into hostel_policy (institution_id, scoped_access) values (${inst}, true) on conflict (institution_id) do update set scoped_access = true`))
  const oadm = A(ids.oadm, 'institution_admin', other)
  const ob = (await createBlock(oadm, { code: 'a', name: 'Their A' })).id
  await addRooms(oadm, { blockId: ob, numbers: ['1'], floor: 1, capacity: 9 })
})
after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

test('an administrator sees every block, floors rolled up; the other tenant never appears', async () => {
  assert.deepEqual(await readLandingChart(A(ids.adm, 'institution_admin')), [{ block: 'a', occupied: 2, free: 5 }, { block: 'b', occupied: 1, free: 1 }])
})

test('a floor warden sees their floor only, whatever block filter the rooms list has', async () => {
  assert.deepEqual(await readLandingChart(A(ids.wf2, 'hostel_staff')), [{ block: 'a', occupied: 1, free: 3 }])
  assert.deepEqual(await readLandingChart(A(ids.wa, 'hostel_staff')), [{ block: 'a', occupied: 2, free: 5 }])
})

test('no scope or a student gets no chart', async () => {
  await assert.rejects(readLandingChart(A(ids.nos, 'hostel_staff')))
  await assert.rejects(readLandingChart(A(ids.stu, 'student')), /./)
})

test('the page loads the chart only when asked and draws it only with its key', async () => {
  const page = pages.find((p) => p.path === '/')!
  const req = new Request('http://x/')
  assert.deepEqual(await page.loadChartBlocks!(A(ids.adm, 'institution_admin') as never, req, []), {})
  assert.deepEqual(Object.keys(await page.loadChartBlocks!(A(ids.adm, 'institution_admin') as never, req, ['beds-by-block'])), ['p227_beds_by_block'])
  const chart = (d: Record<string, unknown>) => page.sections({ ...d, blocks: [], rooms: [] }).find((s) => s.kind === 'chart')
  assert.equal(chart({}), undefined)
  assert.deepEqual(chart({ p227_beds_by_block: [] }), { kind: 'chart', id: 'beds-by-block', title: 'Beds by block', type: 'bar', rows: 'p227_beds_by_block', x: 'block',
    unit: 'number', series: [{ key: 'occupied', label: 'Occupied' }, { key: 'free', label: 'Free' }], empty: 'No data for these filters.' })
})
