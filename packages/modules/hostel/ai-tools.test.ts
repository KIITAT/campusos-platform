import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like } from 'drizzle-orm'
import { authDb, institutions, users } from '@campusos/db'
import { authorizeRoute } from '@campusos/module-framework'
import { registerAiTools } from '@campusos/module-framework/ai-tools'
import { addRooms, addScope, allocate, createBlock, listBlocks, listRooms, type Actor } from './api'
import { aiTools, projectors } from './ai-tools'
import { plugin } from './plugin'

/**
 * The hostel assistant tools (P2-25a1, pair 9, R12 and NEW-401). `listRooms`
 * returns resident names and e-mail addresses beside the counts; the model must
 * see only block, room, floor, capacity and occupied.
 */

let n = 0
const SLUG = 'host-ai-'

async function hostel(rooms: number, residents: number) {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'AI College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `wa@${tag}.test`, institutionId: id, role: 'hostel_staff', name: 'Warden A' },
      { email: `stu@${tag}.test`, institutionId: id, role: 'student', name: 'Secret Resident' },
      { email: `stu2@${tag}.test`, institutionId: id, role: 'student', name: 'Another Resident' },
    ])
    .returning({ id: users.id })
  const a = (k: number, role: Actor['role'], m: string): Actor => ({ id: people[k]!.id, email: `${m}@${tag}.test`, role, institutionId: id })
  const admin = a(0, 'institution_admin', 'adm')
  const warden = a(1, 'hostel_staff', 'wa')
  const blockA = await createBlock(admin, { code: 'a', name: 'A Block' })
  const blockB = await createBlock(admin, { code: 'b', name: 'B Block' })
  const ra = await addRooms(admin, { blockId: blockA.id, numbers: Array.from({ length: rooms }, (_, k) => `10${k + 1}`), floor: 1, capacity: 2 })
  await addRooms(admin, { blockId: blockB.id, numbers: ['201'], floor: 2, capacity: 4 })
  for (let k = 0; k < residents; k++) await allocate(admin, { roomId: ra[0]!.id, studentId: people[2 + k]!.id, allocatedOn: '2026-11-01' })
  await addScope(admin, { userId: warden.id, level: 'block', blockId: blockA.id })
  return { id, admin, warden, student: a(2, 'student', 'stu') }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const project = (id: string, raw: unknown, args: Record<string, string | number> = {}) => projectors[id]!(raw, args)

test('the descriptors validate and register from a verified manifest', () => {
  assert.deepEqual(aiTools.map((t) => t.id), ['hostel_blocks', 'hostel_rooms', 'hostel_beds'])
  assert.deepEqual(registerAiTools(plugin, structuredClone(plugin.manifest)).map((t) => t.id), aiTools.map((t) => t.id))
  // R12: rooms are read whole and filtered by block code on the host; there is no second GET.
  assert.deepEqual(aiTools.find((t) => t.id === 'hostel_rooms')!.paths, ['/rooms'])
  assert.deepEqual(aiTools.find((t) => t.id === 'hostel_beds')!.paths, ['/rooms'])
})

test('hostel_blocks lists code and name only, in the warden scope', async () => {
  const c = await hostel(2, 0)
  assert.deepEqual(project('hostel_blocks', await listBlocks(c.admin)).rows, [['a', 'A Block'], ['b', 'B Block']])
  assert.deepEqual(project('hostel_blocks', await listBlocks(c.warden)).rows, [['a', 'A Block']])
  assert.deepEqual(project('hostel_blocks', await listBlocks(c.admin), { blockCode: 'B' }).rows, [['b', 'B Block']])
  assert.doesNotMatch(JSON.stringify(project('hostel_blocks', await listBlocks(c.admin))), /wardenUserId|kind|[0-9a-f]{8}-[0-9a-f]{4}-/)
})

test('NEW-401: hostel_rooms never carries a resident, e-mail, allocation id or fee', async () => {
  const [one, two] = [await hostel(2, 2), await hostel(3, 1)]
  const raw = await listRooms(one.admin)
  assert.ok(JSON.stringify(raw).includes('Secret Resident'), 'the source does return residents, so the whitelist matters')
  const out = project('hostel_rooms', raw)
  assert.deepEqual(out.rows, [['a', '101', 1, 2, 2], ['a', '102', 1, 2, 0], ['b', '201', 2, 4, 0]])
  assert.doesNotMatch(JSON.stringify(out), /Resident|@|[0-9a-f]{8}-[0-9a-f]{4}-|termFee|allocat/i)
  assert.deepEqual(project('hostel_rooms', await listRooms(two.admin), { blockCode: 'A' }).rows.length, 3)
  assert.deepEqual(project('hostel_rooms', raw, { blockCode: 'b' }).rows, [['b', '201', 2, 4, 0]])
  assert.deepEqual(project('hostel_rooms', raw, { blockCode: 'zz' }).rows, [])
})

test('hostel_rooms and hostel_beds follow the warden scope the source enforced', async () => {
  const c = await hostel(2, 1)
  assert.deepEqual(project('hostel_rooms', await listRooms(c.warden)).rows.map((r) => r[0]), ['a', 'a'])
  assert.deepEqual(project('hostel_beds', await listRooms(c.warden)).rows, [['a', 4, 1, 3]])
  assert.deepEqual(project('hostel_beds', await listRooms(c.admin)).rows, [['a', 4, 1, 3], ['b', 4, 0, 4]])
  assert.deepEqual(project('hostel_beds', await listRooms(c.admin), { blockCode: 'b' }).rows, [['b', 4, 0, 4]])
  assert.equal(project('hostel_beds', await listRooms(c.admin)).complete, true)
  assert.throws(() => project('hostel_beds', [{ blockCode: 'a', capacity: 'x' }]), /shape/)
})

test('a student and a faculty member are refused every hostel source', async () => {
  const c = await hostel(1, 0)
  for (const t of aiTools) {
    assert.ok(t.roles.every((r) => ['institution_admin', 'super_admin', 'hostel_staff'].includes(r)))
    for (const path of t.paths) {
      const route = plugin.routes.find((r) => r.method === 'GET' && r.path === path)!
      assert.equal(authorizeRoute(plugin.manifest, route, 'student'), 'deny')
      assert.equal(authorizeRoute(plugin.manifest, route, 'faculty'), 'deny')
      for (const r of t.roles) assert.equal(authorizeRoute(plugin.manifest, route, r), 'allow')
    }
  }
  await assert.rejects(() => listRooms(c.student))
})
