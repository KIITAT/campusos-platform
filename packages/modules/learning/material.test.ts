import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient } from './fixtures.test'

/** P2-39 e2: the teacher fills a unit. */

after(cleanup)

const api = () => import('./api')
const refused = (status: number, code: string) => (e: { status?: number; code?: string }) => e.status === status && e.code === code
type Room = Awaited<ReturnType<typeof classroom>>

async function rows(text: string, values: unknown[] = []) {
  const owner = await ownerClient()
  try {
    return (await owner.query(text, values)).rows
  } finally {
    await owner.end()
  }
}
const target = (r: Room) => `offering:${r.offering}`
const units = async (r: Room) => Number((await rows('select count(*)::int as n from learn_units where institution_id = $1 and removed_at is null', [r.id]))[0]!.n)

test("the class's teacher, class teacher, head and administrator write; four others do not", async () => {
  const { addUnit, changeUnit, removeUnit, addItem, changeItem, removeItem } = await api()
  const r = await classroom()
  for (const who of ['teacher', 'classTeacher', 'head', 'admin'] as const) {
    const { id: unitId, notice } = await addUnit(r.actor(who), { target: target(r), title: `Week of ${who}` })
    assert.equal(notice, 'Unit added.')
    const { id: itemId } = await addItem(r.actor(who), { unitId, kind: 'page', title: 'Notes', body: 'Line one\r\nline two' })
    await changeItem(r.actor(who), { itemId, revision: 1, title: 'Notes', body: 'Better', position: 2 })
    await changeUnit(r.actor(who), { unitId, title: `Week ${who}`, position: 3 })
    await removeItem(r.actor(who), { itemId })
    await removeUnit(r.actor(who), { unitId })
  }
  const { id: unitId } = await addUnit(r.actor('teacher'), { target: target(r), title: 'Week 1' })
  const { id: itemId } = await addItem(r.actor('teacher'), { unitId, kind: 'link', title: 'Video', link: 'https://a.example/v' })
  for (const who of ['stranger', 'otherHead', 'student', 'parent'] as const) {
    const actor = r.actor(who)
    const no = (e: { status?: number }) => e.status === 403 || e.status === 404
    await assert.rejects(addUnit(actor, { target: target(r), title: 'x' }), no, who)
    await assert.rejects(addItem(actor, { unitId, kind: 'page', title: 'x', body: 'y' }), no, who)
    await assert.rejects(changeUnit(actor, { unitId, title: 'x', position: 1 }), no, who)
    await assert.rejects(removeUnit(actor, { unitId }), no, who)
    await assert.rejects(changeItem(actor, { itemId, revision: 1, title: 'x', link: 'https://a.example/x', position: 1 }), no, who)
    await assert.rejects(removeItem(actor, { itemId }), no, who)
  }
  assert.equal(await units(r), 1)
  assert.equal((await rows('select revision from learn_items where id = $1 and removed_at is null', [itemId]))[0]!.revision, 1)
  const elsewhere = await classroom()
  await assert.rejects(removeUnit(elsewhere.actor('admin'), { unitId }), refused(404, 'no_such_material'))
  await assert.rejects(removeUnit(r.actor('teacher'), { unitId: randomUUID() }), refused(404, 'no_such_material'))
  // The trail keeps the old and the new text, as for a post.
  const [change] = await rows(`select detail from audit_log where institution_id = $1 and action = 'learning.material_changed' and entity = 'learn_items' order by at, id limit 1`, [r.id])
  assert.ok(JSON.stringify(change!.detail).includes('line two') && JSON.stringify(change!.detail).includes('Better'))
})

test('nothing of a training can be written here', async () => {
  const { addItem, removeUnit, mayWrite } = await api()
  const r = await classroom()
  const space = (await rows(`insert into learn_spaces (institution_id, kind, title) values ($1, 'training', 'Fire drill') returning id`, [r.id]))[0]!.id as string
  const unitId = (await rows(`insert into learn_units (institution_id, space_id, title, position) values ($1, $2, 'x', 1) returning id`, [r.id, space]))[0]!.id as string
  await assert.rejects(addItem(r.actor('admin'), { unitId, kind: 'page', title: 'x', body: 'y' }), refused(403, 'not_your_class'))
  await assert.rejects(removeUnit(r.actor('admin'), { unitId }), refused(403, 'not_your_class'))
  const { withTenant } = await import('@campusos/db')
  for (const role of ['admin', 'teacher'] as const) {
    assert.equal(await withTenant(r.id, (tx) => mayWrite(tx, r.actor(role), { id: space, kind: 'training', target: null, sectionId: null })), false)
  }
})

test('after a removal the teacher goes back to the class, not to what is gone', async () => {
  const { addUnit, addItem, removeUnit, removeItem } = await api()
  const r = await classroom()
  const next = `/m/learning/material?target=${encodeURIComponent(target(r))}`
  const { id: unitId } = await addUnit(r.actor('teacher'), { target: target(r), title: 'Week 1' })
  const { id: itemId } = await addItem(r.actor('teacher'), { unitId, kind: 'page', title: 'Notes', body: 'a' })
  assert.equal((await removeItem(r.actor('teacher'), { itemId })).next, next)
  assert.equal((await removeUnit(r.actor('teacher'), { unitId })).next, next)
})

test('one unit is shown to those who change it and to nobody else', async () => {
  const { addUnit, unitView } = await api()
  const r = await classroom()
  const { id: unitId } = await addUnit(r.actor('teacher'), { target: target(r), title: 'Week 1' })
  assert.deepEqual(await unitView(r.actor('head'), unitId), { unitId, title: 'Week 1', position: 1 })
  for (const who of ['stranger', 'otherHead', 'student', 'parent'] as const) await assert.rejects(unitView(r.actor(who), unitId), refused(403, 'not_your_class'), who)
  await assert.rejects(unitView((await classroom()).actor('admin'), unitId), refused(404, 'no_such_material'))
  const space = (await rows(`insert into learn_spaces (institution_id, kind, title) values ($1, 'training', 'Fire drill') returning id`, [r.id]))[0]!.id as string
  const training = (await rows(`insert into learn_units (institution_id, space_id, title, position) values ($1, $2, 'x', 1) returning id`, [r.id, space]))[0]!.id as string
  await assert.rejects(unitView(r.actor('admin'), training), refused(403, 'not_your_class'))
})

test('the same key adds one unit', async () => {
  const { addUnit } = await api()
  const r = await classroom()
  const actor = { ...r.actor('teacher'), idempotencyKey: `unit-${randomUUID()}` }
  const input = { target: target(r), title: 'Week 1' }
  assert.equal((await addUnit(actor, input)).id, (await addUnit(actor, input)).id)
  assert.equal(await units(r), 1)
})

test('two changes from the same version: the second is refused', async () => {
  const { addUnit, addItem, changeItem } = await api()
  const r = await classroom()
  const { id: unitId } = await addUnit(r.actor('teacher'), { target: target(r), title: 'Week 1' })
  const { id: itemId } = await addItem(r.actor('teacher'), { unitId, kind: 'page', title: 'Notes', body: 'a' })
  const both = await Promise.allSettled(['b', 'c'].map((body) => changeItem(r.actor('teacher'), { itemId, revision: 1, title: 'Notes', body, position: 1 })))
  assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected'])
  assert.ok(refused(409, 'changed_since')((both.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason))
})

test('the 61st unit and the 501st item are refused', async () => {
  const { addUnit, addItem } = await api()
  const r = await classroom()
  const { id: unitId } = await addUnit(r.actor('teacher'), { target: target(r), title: 'Week 1' })
  const [{ space_id }] = (await rows('select space_id from learn_units where id = $1', [unitId])) as [{ space_id: string }]
  await rows(`insert into learn_units (institution_id, space_id, title, position) select $1, $2, 'u' || n, 999 from generate_series(1, 58) n`, [r.id, space_id])
  const last = await Promise.allSettled([1, 2].map((n) => addUnit(r.actor('teacher'), { target: target(r), title: `Last ${n}` })))
  assert.deepEqual(last.map((x) => x.status).sort(), ['fulfilled', 'rejected'])
  assert.ok(refused(409, 'too_much_material')((last.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason))
  assert.equal(await units(r), 60)
  // Position: behind the highest, never past 999.
  assert.equal((await rows('select max(position)::int as n from learn_units where institution_id = $1', [r.id]))[0]!.n, 999)
  await rows(`insert into learn_items (institution_id, unit_id, kind, title, body, position) select $1, $2, 'page', 'p' || n, 'x', 1 from generate_series(1, 500) n`, [r.id, unitId])
  await assert.rejects(addItem(r.actor('teacher'), { unitId, kind: 'page', title: 'x', body: 'y' }), refused(409, 'too_much_material'))
})

test('a bad address is refused on the field, and each kind has its own text rules', async () => {
  const { addUnit, addItem } = await api()
  const r = await classroom()
  const { id: unitId } = await addUnit(r.actor('teacher'), { target: target(r), title: 'Week 1' })
  const add = (over: Record<string, unknown>) => addItem(r.actor('teacher'), { unitId, kind: 'link', title: 'x', ...over })
  const onField = (name: string) => (e: { issues?: { path: unknown[] }[] }) => e.issues?.[0]?.path[0] === name
  for (const link of ['http://a.example/x', 'https://me@a.example/x', 'https://localhost/x', undefined]) await assert.rejects(add({ link }), onField('link'), String(link))
  await assert.rejects(add({ link: 'https://a.example/x', body: 'x'.repeat(1001) }), onField('body'))
  await assert.rejects(add({ kind: 'page', body: '  ' }), onField('body'))
  await assert.rejects(add({ kind: 'page', body: 'x'.repeat(20_001) }), onField('body'))
  await add({ kind: 'page', body: 'x'.repeat(20_000) })
})

/** The live titles of a class's units, or of a unit's items, in the order they are shown, with their places. */
const order = async (table: 'learn_units' | 'learn_items', r: Room, unitId?: string) =>
  (await rows(`select title, position from ${table} where institution_id = $1 and removed_at is null${unitId ? ' and unit_id = $2' : ''} order by position, created_at, id`, unitId ? [r.id, unitId] : [r.id]))
    .map((x) => `${x.title} ${x.position}`)

test('a unit or a page moved to a taken place goes there, and the others move down (NEW-2536)', async () => {
  const { addUnit, changeUnit, addItem, changeItem } = await api()
  const r = await classroom()
  const units: string[] = []
  for (const title of ['A', 'B', 'C']) units.push((await addUnit(r.actor('teacher'), { target: target(r), title })).id)
  await changeUnit(r.actor('teacher'), { unitId: units[2]!, title: 'C', position: 1 })
  assert.deepEqual(await order('learn_units', r), ['C 1', 'A 2', 'B 3'])
  // Down to a taken place.
  await changeUnit(r.actor('teacher'), { unitId: units[2]!, title: 'C', position: 2 })
  assert.deepEqual(await order('learn_units', r), ['C 2', 'A 3', 'B 4'])
  const unitId = units[0]!
  const items: string[] = []
  for (const title of ['1', '2', '3']) items.push((await addItem(r.actor('teacher'), { unitId, kind: 'page', title, body: 'x' })).id)
  await changeItem(r.actor('teacher'), { itemId: items[2]!, revision: 1, title: '3', body: 'x', position: 1 })
  assert.deepEqual(await order('learn_items', r, unitId), ['3 1', '1 2', '2 3'])
  // Only the order moved: what a student confirmed is still the version there is.
  assert.deepEqual((await rows('select distinct revision from learn_items where unit_id = $1', [unitId])).map((x) => x.revision), [1])
  // The run ends at the first free place: what stands further down stays.
  await changeItem(r.actor('teacher'), { itemId: items[1]!, revision: 1, title: '2', body: 'x', position: 9 })
  await changeItem(r.actor('teacher'), { itemId: items[1]!, revision: 1, title: '2', body: 'x', position: 9 })
  await changeItem(r.actor('teacher'), { itemId: items[0]!, revision: 1, title: '1', body: 'x', position: 1 })
  assert.deepEqual(await order('learn_items', r, unitId), ['1 1', '3 2', '2 9'])
})

test('saving without a new place moves nothing, and the last place is not passed (NEW-2536)', async () => {
  const { addUnit, changeUnit } = await api()
  const r = await classroom()
  const units: string[] = []
  for (const title of ['A', 'B']) units.push((await addUnit(r.actor('teacher'), { target: target(r), title })).id)
  await rows('update learn_units set position = 1 where institution_id = $1', [r.id])
  await changeUnit(r.actor('teacher'), { unitId: units[1]!, title: 'B!', position: 1 })
  assert.deepEqual(await order('learn_units', r), ['A 1', 'B! 1'])
  await changeUnit(r.actor('teacher'), { unitId: units[0]!, title: 'A', position: 999 })
  await assert.rejects(changeUnit(r.actor('teacher'), { unitId: units[1]!, title: 'B', position: 999 }), (e: { name?: string; message?: string }) => e.name === 'ZodError' && /999/.test(e.message ?? ''))
  assert.deepEqual(await order('learn_units', r), ['B! 1', 'A 999'])
})

test('two people moving to the first place at once leave no two on one place (NEW-2536)', async () => {
  const { addUnit, changeUnit } = await api()
  const r = await classroom()
  const units: string[] = []
  for (const title of ['A', 'B', 'C', 'D']) units.push((await addUnit(r.actor('teacher'), { target: target(r), title })).id)
  for (let round = 0; round < 5; round++) {
    await Promise.all([[2, 'teacher'], [3, 'head']].map(([i, who]) => changeUnit(r.actor(who as 'teacher'), { unitId: units[i as number]!, title: 'CD'[(i as number) - 2]!, position: 1 })))
    const places = (await order('learn_units', r)).map((x) => Number(x.split(' ')[1]))
    assert.equal(new Set(places).size, 4, String(places))
    assert.equal(places[0], 1)
    await changeUnit(r.actor('teacher'), { unitId: units[0]!, title: 'A', position: 1 })
  }
})
