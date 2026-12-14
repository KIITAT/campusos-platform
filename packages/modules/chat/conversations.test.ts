import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { Role } from '@campusos/module-framework'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

const api = () => import('./api')
const code = (e: unknown) => (e as { code?: string }).code

/** admin 0, faculty F 1 and G 2, student S 3, parents P 4 and P2 5 (P verified for S, F teaches S's offering). */
async function school() {
  const c = await college()
  const owner = await ownerClient()
  const ids = await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(3).id, parent: c.actor(4).id })
  return { c, owner, ids, admin: c.actor(0), F: c.actor(1), G: c.actor(2), S: c.actor(3), P: c.actor(4), P2: c.actor(5) }
}

test("a parent may open a guardian conversation only with their child's teacher", async () => {
  const { createConversation } = await api()
  const s = await school()
  try {
    const first = await createConversation(s.P, { kind: 'guardian', studentId: s.S.id, staffId: s.F.id })
    const row = (await s.owner.query('select safeguarded, kind from chat_conversations where id = $1', [first.id])).rows[0]!
    assert.deepEqual(row, { safeguarded: true, kind: 'guardian' })
    await assert.rejects(createConversation(s.P, { kind: 'guardian', studentId: s.S.id, staffId: s.G.id }), (e) => code(e) === 'not_your_child_teacher')
    const again = await createConversation(s.P, { kind: 'guardian', studentId: s.S.id, staffId: s.F.id })
    assert.equal(again.id, first.id)
  } finally { await s.owner.end() }
})

test('a parent cannot reach another parent or a channel', async () => {
  const { createConversation, joinChannel } = await api()
  const s = await school()
  try {
    await assert.rejects(createConversation(s.P, { kind: 'dm', userId: s.P2.id }), (e) => code(e) === 'forbidden')
    const ch = await createConversation(s.admin, { kind: 'channel', name: 'general' })
    await assert.rejects(joinChannel(s.P, { conversationId: ch.id }), (e) => code(e) === 'forbidden')
  } finally { await s.owner.end() }
})

test('staff may open a guardian conversation only for a student they teach', async () => {
  const { createConversation } = await api()
  const s = await school()
  try {
    await assert.rejects(createConversation(s.G, { kind: 'guardian', studentId: s.S.id, parentId: s.P.id }), (e) => code(e) === 'not_your_student')
    const ok = await createConversation(s.admin, { kind: 'guardian', studentId: s.S.id, parentId: s.P.id })
    assert.ok(ok.id)
  } finally { await s.owner.end() }
})

test('students are refused chat', async () => {
  const { createConversation, listConversations } = await api()
  const s = await school()
  try {
    assert.deepEqual(await listConversations(s.S), [])
    await assert.rejects(createConversation(s.S, { kind: 'dm', userId: s.F.id }), (e) => code(e) === 'chat_not_for_students')
  } finally { await s.owner.end() }
})

test('a group has 3 to 20 staff', async () => {
  const { createConversation } = await api()
  const roles: Role[] = ['institution_admin', ...Array<Role>(22).fill('faculty'), 'parent']
  const c = await college(roles)
  const staff = (n: number) => Array.from({ length: n }, (_, i) => c.actor(i + 1).id)
  const ok = await createConversation(c.actor(0), { kind: 'group', userIds: staff(2) })
  assert.ok(ok.id)
  await assert.rejects(createConversation(c.actor(0), { kind: 'group', userIds: staff(20) }), (e) => code(e) === 'bad_members')
  await assert.rejects(createConversation(c.actor(0), { kind: 'group', userIds: [c.actor(1).id, c.actor(23).id] }), (e) => code(e) === 'bad_members')
})

test('removing a member writes one audit row and a leave notification', async () => {
  const { createConversation, addMembers, removeMember } = await api()
  const c = await college(['institution_admin', 'faculty', 'faculty'])
  const owner = await ownerClient()
  const listener = await ownerClient()
  try {
    const conv = await createConversation(c.actor(0), { kind: 'private_channel', name: 'staff room' })
    await addMembers(c.actor(0), { conversationId: conv.id, userIds: [c.actor(1).id] })
    const got: string[] = []
    listener.on('notification', (m) => { if (m.channel === 'campusos_chat' && m.payload) got.push(m.payload) })
    await listener.query('listen campusos_chat')
    await removeMember(c.actor(0), { conversationId: conv.id, userId: c.actor(1).id })
    const deadline = Date.now() + 5000
    while (!got.some((p) => JSON.parse(p).k === 'l') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    const poke = JSON.parse(got.find((p) => JSON.parse(p).k === 'l')!)
    assert.equal(poke.u, c.actor(1).id)
    const rows = (await owner.query(`select action from audit_log where institution_id = $1 and action = 'chat.member-removed'`, [c.id])).rows
    assert.equal(rows.length, 1)
  } finally { await listener.end(); await owner.end() }
})

test("a class teacher of a promoted section no longer counts as the pupil's teacher", async () => {
  const { createConversation } = await api()
  const s = await school()
  try {
    await s.owner.query(`update academic_sections set class_teacher_id = $1, school_promoted_at = now() - interval '1 day' where id = $2`, [s.G.id, s.ids.section])
    await assert.rejects(createConversation(s.P, { kind: 'guardian', studentId: s.S.id, staffId: s.G.id }), (e) => code(e) === 'not_your_child_teacher')
    await s.owner.query(`update academic_sections set school_promoted_at = null where id = $1`, [s.ids.section])
    const ok = await createConversation(s.P, { kind: 'guardian', studentId: s.S.id, staffId: s.G.id })
    assert.ok(ok.id)
  } finally { await s.owner.end() }
})

test('a staff member who is not a member cannot be added to a public channel by someone outside it', async () => {
  const { createConversation, addMembers } = await api()
  const s = await school()
  try {
    const ch = await createConversation(s.admin, { kind: 'private_channel', name: 'x' })
    await assert.rejects(addMembers(s.F, { conversationId: ch.id, userIds: [s.G.id] }), (e) => code(e) === 'not_a_member')
  } finally { await s.owner.end() }
})

test("a teacher's student choices list only students they teach", async () => {
  const { studentChoices } = await api()
  const s = await school()
  try {
    await s.owner.query(`update users set name = 'Asha Rao' where id = $1`, [s.S.id])
    const req = (q: string) => new Request(`http://x.test/student-choices?q=${encodeURIComponent(q)}`)
    assert.deepEqual((await studentChoices(s.F, req('Asha Rao'))).hits.map((h) => h.id), [s.S.id])
    assert.deepEqual((await studentChoices(s.G, req('Asha Rao'))).hits, [])
    assert.deepEqual((await studentChoices(s.admin, req('Asha Rao'))).hits.map((h) => h.id), [s.S.id])
    await assert.rejects(studentChoices(s.P, req('Asha Rao')), (e) => code(e) === 'forbidden')
  } finally { await s.owner.end() }
})

test('staff without a student get the staff directory; a parent gets their child teachers', async () => {
  const { contacts } = await api()
  const s = await school()
  try {
    const dir = (await contacts(s.F, {})) as { id: string }[]
    assert.ok(dir.some((p) => p.id === s.G.id))
    assert.ok(!dir.some((p) => p.id === s.F.id), 'not yourself')
    assert.ok(!dir.some((p) => p.id === s.P.id), 'staff only')
    const mine = (await contacts(s.P, {})) as { studentId: string; teachers: { id: string }[] }[]
    assert.deepEqual(mine.map((c) => [c.studentId, c.teachers.map((t) => t.id)]), [[s.S.id, [s.F.id]]], 'a parent sees their child teachers, not the directory')
  } finally { await s.owner.end() }
})

test('a teacher finds a taught student even when twelve others match the name first (NEW-997)', async () => {
  const { studentChoices } = await api()
  const s = await school()
  try {
    await s.owner.query(`update users set name = 'Zed Common' where id = $1`, [s.S.id])
    for (let i = 0; i < 14; i++) await s.owner.query(`insert into users (id, institution_id, role, email, name) values ($1, $2, 'student', $3, $4)`, [`common-${i}-${s.c.id}`, s.c.id, `c${i}@${s.c.slug}.test`, `Aaa Common ${i}`])
    const req = new Request(`http://x.test/student-choices?q=${encodeURIComponent('Common')}`)
    assert.deepEqual((await studentChoices(s.F, req)).hits.map((h) => h.id), [s.S.id])
  } finally { await s.owner.end() }
})

test('the staff directory can be searched by name (NEW-998)', async () => {
  const { contacts } = await api()
  const s = await school()
  try {
    await s.owner.query(`update users set name = 'Unique Colleague' where id = $1`, [s.G.id])
    const hit = (await contacts(s.F, { q: 'unique' })) as { id: string }[]
    assert.deepEqual(hit.map((p) => p.id), [s.G.id])
  } finally { await s.owner.end() }
})

test('two owners filling a group at once cannot pass 20 members (NEW-1005)', async () => {
  const { createConversation, addMembers } = await api()
  const c = await college(['faculty', ...Array<Role>(22).fill('faculty')])
  const g = await createConversation(c.actor(0), { kind: 'group', userIds: [c.actor(1).id, c.actor(2).id] })
  const ids = (from: number) => Array.from({ length: 10 }, (_, i) => c.actor(from + i).id)
  const results = await Promise.allSettled([addMembers(c.actor(0), { conversationId: g.id, userIds: ids(3) }), addMembers(c.actor(0), { conversationId: g.id, userIds: ids(13) })])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const owner = await ownerClient()
  try {
    assert.ok(((await owner.query('select count(*)::int as n from chat_members where conversation_id = $1', [g.id])).rows[0]!.n as number) <= 20)
  } finally { await owner.end() }
})
