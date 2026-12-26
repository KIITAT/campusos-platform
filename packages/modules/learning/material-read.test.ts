import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { classroom, cleanup, ownerClient, portalOn } from './fixtures.test'

/** P2-39 e3: the right people read; a confirmation is the student's own. */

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

/** A class with one unit that holds a page and a link, and one empty unit. */
async function filled() {
  const { addUnit, addItem } = await api()
  const r = await classroom()
  await portalOn(r.id)
  const target = `offering:${r.offering}`
  const { id: unitId } = await addUnit(r.actor('teacher'), { target, title: 'Week 1' })
  await addUnit(r.actor('teacher'), { target, title: 'Week 2' })
  const { id: page } = await addItem(r.actor('teacher'), { unitId, kind: 'page', title: 'Notes', body: 'Halves and quarters' })
  const { id: link } = await addItem(r.actor('teacher'), { unitId, kind: 'link', title: 'Video', link: 'https://a.example/v' })
  return { r, target, unitId, page, link }
}
const child = (r: Room) => r.people.student.id

test('a stranger to the class gets 404 for the class, the item and its link, and so does every guardian without the portal', async () => {
  const { materialOf, itemView, openItemLink, materialClasses } = await api()
  const { r, target, page, link } = await filled()
  const { authDb, users, institutionModules } = await import('@campusos/db')
  const [outsider] = await authDb.insert(users).values({ institutionId: r.id, role: 'student', email: `out@${r.slug}.test` }).returning()
  const no = async (actor: ReturnType<Room['actor']>, studentId?: string) => {
    await assert.rejects(materialOf(actor, target, studentId), refused(404, 'no_such_class'))
    for (const id of [page, randomUUID(), 'x']) await assert.rejects(itemView(actor, id, studentId), { code: 'no_such_material', message: 'No such material.' })
    await assert.rejects(openItemLink(actor, link, studentId), refused(404, 'no_such_material'))
  }
  await no({ ...outsider!, institutionId: r.id })
  await no(r.actor('unverified'), child(r))
  await no(r.actor('parent'), r.people.classmate.id)
  await no(r.actor('parent'))
  await no(r.actor('stranger'))
  const res = await openItemLink(r.actor('student'), link)
  assert.deepEqual([res.status, res.headers.get('location'), res.headers.get('referrer-policy')], [303, 'https://a.example/v', 'no-referrer'])
  assert.equal((await openItemLink(r.actor('parent'), link, child(r))).status, 303)
  await assert.rejects(openItemLink(r.actor('student'), page), refused(404, 'no_such_material'))
  const { and, eq } = await import('drizzle-orm')
  await authDb.update(institutionModules).set({ enabled: false }).where(and(eq(institutionModules.institutionId, r.id), eq(institutionModules.moduleId, 'parents')))
  await no(r.actor('parent'), child(r))
  assert.deepEqual(await materialClasses(r.actor('parent'), child(r)), [])
})

test('a student reads from the day they join and not after they leave; a promoted section counts no more', async () => {
  const { materialOf, itemView, materialClasses } = await api()
  const { r, target, page } = await filled()
  assert.deepEqual(await materialClasses(r.actor('student')), [{ value: target, label: 'C1 Course' }])
  const view = await materialOf(r.actor('student'), target)
  assert.deepEqual([view.as, view.units.map((u) => [u.title, u.items.map((i) => [i.title, i.kind, i.state])])], ['student', [['Week 1', [['Notes', 'page', ''], ['Video', 'link', '']]]]])
  assert.deepEqual((await materialOf(r.actor('teacher'), target)).units.map((u) => u.title), ['Week 1', 'Week 2'])
  await rows('delete from academic_section_members where section_id = $1 and user_id = $2', [r.section, child(r)])
  await assert.rejects(materialOf(r.actor('student'), target), refused(404, 'no_such_class'))
  await assert.rejects(itemView(r.actor('student'), page), refused(404, 'no_such_material'))
  assert.deepEqual(await materialClasses(r.actor('student')), [])
  await rows('insert into academic_section_members (institution_id, section_id, user_id) values ($1, $2, $3)', [r.id, r.section, child(r)])
  assert.equal((await itemView(r.actor('student'), page)).body, 'Halves and quarters')
  await rows('update academic_sections set school_promoted_at = now() where id = $1', [r.section])
  await assert.rejects(itemView(r.actor('student'), page), refused(404, 'no_such_material'))
  // Nor is it in the list of classes (NEW-2541).
  assert.deepEqual(await materialClasses(r.actor('student')), [])
  assert.deepEqual(await materialClasses(r.actor('parent'), child(r)), [])
})

test('a diary class has its own material, and training is never listed or read here', async () => {
  const { addUnit, addItem, materialClasses, materialOf, itemView } = await api()
  const { r } = await filled()
  const { id: unitId } = await addUnit(r.actor('classTeacher'), { target: `section:${r.section}`, title: 'Rules' })
  await addItem(r.actor('classTeacher'), { unitId, kind: 'page', title: 'Uniform', body: 'Blue' })
  assert.deepEqual((await materialClasses(r.actor('student'))).map((c) => c.label), ['C1 Course', 'Class material'])
  assert.equal((await materialOf(r.actor('student'), `section:${r.section}`)).units.length, 1)
  const space = (await rows(`insert into learn_spaces (institution_id, kind, title) values ($1, 'training', 'Fire drill') returning id`, [r.id]))[0]!.id as string
  const unit = (await rows(`insert into learn_units (institution_id, space_id, title, position) values ($1, $2, 'x', 1) returning id`, [r.id, space]))[0]!.id as string
  const item = (await rows(`insert into learn_items (institution_id, unit_id, kind, title, body, position) values ($1, $2, 'page', 'x', 'y', 1) returning id`, [r.id, unit]))[0]!.id as string
  for (const who of ['student', 'teacher', 'admin'] as const) await assert.rejects(itemView(r.actor(who), item), refused(404, 'no_such_material'), who)
  assert.equal((await materialClasses(r.actor('student'))).length, 2)
})

test('the guardian sees titles and what was read, and cannot confirm', async () => {
  const { materialOf, itemView, confirmRead, materialClasses } = await api()
  const { r, target, page } = await filled()
  await confirmRead(r.actor('student'), { itemId: page, revision: 1 })
  assert.deepEqual(await materialClasses(r.actor('parent'), child(r)), [{ value: target, label: 'C1 Course' }])
  assert.deepEqual(await materialClasses(r.actor('parent')), [])
  const view = await materialOf(r.actor('parent'), target, child(r))
  assert.deepEqual([view.as, view.units[0]!.items.map((i) => i.state)], ['guardian', ['Read', '']])
  const one = await itemView(r.actor('parent'), page, child(r))
  assert.deepEqual([one.as, one.state, one.readers, one.linkUrl], ['guardian', 'Read', undefined, undefined])
  await assert.rejects(confirmRead(r.actor('parent'), { itemId: page, revision: 1 }), refused(403, 'forbidden'))
  await assert.rejects(confirmRead(r.actor('teacher'), { itemId: page, revision: 1 }), refused(403, 'forbidden'))
})

test('a page changed after reading says so, and an old version is not confirmed', async () => {
  const { confirmRead, changeItem, itemView, materialOf } = await api()
  const { r, target, page } = await filled()
  assert.equal((await confirmRead(r.actor('student'), { itemId: page, revision: 1 })).notice, 'Noted.')
  await changeItem(r.actor('teacher'), { itemId: page, revision: 1, title: 'Notes', body: 'Thirds', position: 1 })
  assert.equal((await itemView(r.actor('student'), page)).state, 'Read, changed since')
  await assert.rejects(confirmRead(r.actor('student'), { itemId: page, revision: 1 }), refused(409, 'changed_since'))
  await confirmRead(r.actor('student'), { itemId: page, revision: 2 })
  assert.equal((await itemView(r.actor('student'), page)).state, 'Read')
  const staff = await itemView(r.actor('teacher'), page)
  assert.deepEqual(staff.readers, [{ name: 'Person classmate', state: '' }, { name: 'Person student', state: 'Read' }])
  assert.deepEqual((await materialOf(r.actor('teacher'), target)).units[0]!.items.map((i) => [i.readBy, i.students]), [[1, 2], [0, 2]])
})

test("a student's answer holds no name and no number of others", async () => {
  const { confirmRead, itemView, materialOf } = await api()
  const { r, target, page } = await filled()
  await confirmRead(r.actor('classmate'), { itemId: page, revision: 1 })
  for (const seen of [await itemView(r.actor('student'), page), await materialOf(r.actor('student'), target)]) {
    const text = JSON.stringify(seen)
    assert.ok(!/readers|readBy|students|linkUrl|classmate/.test(text) && !text.includes(r.people.classmate.id), text)
  }
})

test("a teacher's export holds no confirmation of a student, the student's holds their own", async () => {
  const { confirmRead } = await api()
  const { r, page } = await filled()
  await confirmRead(r.actor('student'), { itemId: page, revision: 1 })
  const { exportSubject } = await import('@campusos/db')
  assert.ok(!JSON.stringify(await exportSubject(r.id, r.people.teacher.id)).includes('learn_reads'))
  assert.ok(JSON.stringify(await exportSubject(r.id, r.people.student.id)).includes('learn_reads'))
})

test('a full class of material opens quickly', async () => {
  const { materialOf } = await api()
  const { r, target, unitId } = await filled()
  await rows(`with made as (insert into users (id, institution_id, role, email, name)
      select gen_random_uuid()::text, $1, 'student', 'm' || n || '@' || $2 || '.test', 'Mo ' || n from generate_series(1, 300) n returning id)
    insert into academic_section_members (institution_id, section_id, user_id) select $1, $3, id from made`, [r.id, r.slug, r.section])
  await rows(`insert into learn_items (institution_id, unit_id, kind, title, body, position) select $1, $2, 'page', 'p' || n, 'x', 9 from generate_series(1, 450) n`, [r.id, unitId])
  const owner = await ownerClient()
  try {
    await owner.query('set session_replication_role = replica')
    await owner.query(`insert into learn_reads (institution_id, item_id, user_id, revision)
      select i.institution_id, i.id, m.user_id, 1 from learn_items i cross join academic_section_members m where i.institution_id = $1 and m.section_id = $2 and i.position = 9`, [r.id, r.section])
  } finally {
    await owner.end()
  }
  const started = performance.now()
  const view = await materialOf(r.actor('teacher'), target)
  const took = performance.now() - started
  assert.equal(view.units[0]!.items.length, 452)
  assert.deepEqual([view.units[0]!.items.at(-1)!.readBy, view.units[0]!.items.at(-1)!.students], [302, 302])
  assert.ok(took < 5000, `${Math.round(took)} ms`)
})

test('a verified guardian whose child is not in the class reads nothing of it (NEW-2541)', async () => {
  const { materialOf, itemView, openItemLink, materialClasses } = await api()
  const { r, target, page, link } = await filled()
  await rows('delete from academic_section_members where section_id = $1 and user_id = $2', [r.section, child(r)])
  await assert.rejects(materialOf(r.actor('parent'), target, child(r)), refused(404, 'no_such_class'))
  await assert.rejects(itemView(r.actor('parent'), page, child(r)), refused(404, 'no_such_material'))
  await assert.rejects(openItemLink(r.actor('parent'), link, child(r)), refused(404, 'no_such_material'))
  assert.deepEqual(await materialClasses(r.actor('parent'), child(r)), [])
})
