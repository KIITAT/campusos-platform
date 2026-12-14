import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { Role } from '@campusos/module-framework'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

const api = () => import('./api')
const code = (e: unknown) => (e as { code?: string }).code

/** Staff users 1..n, plus `extra` roles after them. */
async function staffRoom(n = 3) {
  const { createConversation } = await api()
  const c = await college(['institution_admin', ...Array<Role>(n).fill('faculty')])
  const room = await createConversation(c.actor(0), { kind: 'group', userIds: [c.actor(1).id, c.actor(2).id] })
  return { c, room: room.id }
}

/** Run owner SQL with triggers off (the way a test backdates a message that the guard protects). */
async function ownerBackdate(sqlText: string, values: unknown[]) {
  const owner = await ownerClient()
  try {
    await owner.query('begin')
    await owner.query('set local session_replication_role = replica')
    await owner.query(sqlText, values)
    await owner.query('commit')
  } finally { await owner.end() }
}

test('two concurrent sends get consecutive sequence numbers', async () => {
  const { sendMessage } = await api()
  const { c, room } = await staffRoom()
  const holder = await ownerClient()
  try {
    await holder.query('begin')
    await holder.query('select 1 from chat_conversations where id = $1 for update', [room])
    const one = sendMessage(c.actor(0), { conversationId: room, body: 'one' })
    const two = sendMessage(c.actor(1), { conversationId: room, body: 'two' })
    const deadline = Date.now() + 10_000
    for (;;) {
      const r = await holder.query('select count(*)::int as n from pg_locks where not granted')
      if ((r.rows[0]!.n as number) >= 2) break
      if (Date.now() > deadline) throw new Error('timed out waiting for both sends to wait on the conversation row')
      await new Promise((r2) => setTimeout(r2, 25))
    }
    await holder.query('commit')
    const seqs = (await Promise.all([one, two])).map((r) => r.seq).sort()
    assert.deepEqual(seqs, [1, 2])
  } finally { await holder.end() }
})

test('a removed member can no longer read', async () => {
  const { sendMessage, listMessages, createConversation, addMembers, removeMember } = await api()
  const { c } = await staffRoom()
  const room = await createConversation(c.actor(0), { kind: 'private_channel', name: 'x' })
  await addMembers(c.actor(0), { conversationId: room.id, userIds: [c.actor(1).id] })
  await sendMessage(c.actor(0), { conversationId: room.id, body: 'hello' })
  assert.equal((await listMessages(c.actor(1), { conversationId: room.id })).messages.length, 1)
  await removeMember(c.actor(0), { conversationId: room.id, userId: c.actor(1).id })
  await assert.rejects(listMessages(c.actor(1), { conversationId: room.id }), (e) => code(e) === 'not_a_member')
})

test('parents and students cannot write in meeting chat', async () => {
  const { sendMessage, listMessages, ensureMeetingConversation, addMeetingMember } = await api()
  const { withTenant } = await import('@campusos/db')
  const c = await college(['faculty', 'parent', 'parent', 'student'])
  const conv = await withTenant(c.id, async (tx) => {
    const id = await ensureMeetingConversation(tx, c.id, '00000000-0000-4000-8000-000000000001', 'PTM', c.actor(0).id, true)
    for (const i of [1, 2, 3]) await addMeetingMember(tx, c.id, id, c.actor(i).id)
    return id
  })
  await assert.rejects(sendMessage(c.actor(1), { conversationId: conv, body: 'hi' }), (e) => code(e) === 'meeting_chat_read_only')
  await assert.rejects(sendMessage(c.actor(3), { conversationId: conv, body: 'hi' }), (e) => code(e) === 'meeting_chat_read_only')
  const sent = await sendMessage(c.actor(0), { conversationId: conv, body: 'welcome' })
  assert.equal(sent.seq, 1)
  assert.equal((await listMessages(c.actor(2), { conversationId: conv })).messages.length, 1)
})

test('a lapsed parent link stops sending', async () => {
  const { sendMessage, listMessages, createConversation } = await api()
  const c = await college(['institution_admin', 'faculty', 'student', 'parent'])
  const owner = await ownerClient()
  try {
    await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(2).id, parent: c.actor(3).id })
    const conv = await createConversation(c.actor(3), { kind: 'guardian', studentId: c.actor(2).id, staffId: c.actor(1).id })
    await sendMessage(c.actor(3), { conversationId: conv.id, body: 'before' })
    await owner.query('update parent_links set verified_at = null where parent_id = $1', [c.actor(3).id])
    await assert.rejects(sendMessage(c.actor(3), { conversationId: conv.id, body: 'after' }), (e) => code(e) === 'relation_ended')
    assert.equal((await listMessages(c.actor(3), { conversationId: conv.id })).messages.length, 1)
    // the teacher stops teaching: the staff side is refused too
    await owner.query('update parent_links set verified_at = now() where parent_id = $1', [c.actor(3).id])
    await owner.query('update academic_offerings set faculty_user_id = null where institution_id = $1', [c.id])
    await assert.rejects(sendMessage(c.actor(1), { conversationId: conv.id, body: 'no longer mine' }), (e) => code(e) === 'relation_ended')
    // an administrator passes the staff side
    await owner.query('insert into chat_members (institution_id, conversation_id, user_id) values ($1, $2, $3)', [c.id, conv.id, c.actor(0).id])
    assert.equal((await sendMessage(c.actor(0), { conversationId: conv.id, body: 'admin step in' })).seq, 2)
  } finally { await owner.end() }
})

test('edits keep history and close after 24 hours', async () => {
  const { sendMessage, editMessage } = await api()
  const { c, room } = await staffRoom()
  const m = await sendMessage(c.actor(0), { conversationId: room, body: 'first' })
  await editMessage(c.actor(0), { messageId: m.id, body: 'second' })
  const owner = await ownerClient()
  try {
    const row = (await owner.query('select version from chat_messages where id = $1', [m.id])).rows[0]!
    assert.equal(row.version, 2)
    assert.equal((await owner.query('select 1 from chat_message_versions where message_id = $1', [m.id])).rows.length, 1)
  } finally { await owner.end() }
  await assert.rejects(editMessage(c.actor(1), { messageId: m.id, body: 'not mine' }), (e) => code(e) === 'not_a_member' || code(e) === 'forbidden')
  await ownerBackdate(`update chat_messages set created_at = now() - interval '25 hours' where id = $1`, [m.id])
  await assert.rejects(editMessage(c.actor(0), { messageId: m.id, body: 'too late' }), (e) => code(e) === 'edit_window_closed')
})

test('search finds only my conversations', async () => {
  const { sendMessage, createConversation, searchMessages } = await api()
  const c = await college(['faculty', 'faculty', 'faculty', 'faculty'])
  const ab = await createConversation(c.actor(0), { kind: 'dm', userId: c.actor(1).id })
  const cd = await createConversation(c.actor(2), { kind: 'dm', userId: c.actor(3).id })
  await sendMessage(c.actor(0), { conversationId: ab.id, body: 'the timetable changed' })
  await sendMessage(c.actor(2), { conversationId: cd.id, body: 'the timetable is final' })
  const hits = await searchMessages(c.actor(0), { q: 'timetable' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.conversationId, ab.id)
})

test('a notification never carries message text', async () => {
  const { sendMessage, createConversation } = await api()
  const c = await college(['institution_admin', 'faculty', 'student', 'parent'])
  const owner = await ownerClient()
  try {
    await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(2).id, parent: c.actor(3).id })
    const conv = await createConversation(c.actor(3), { kind: 'guardian', studentId: c.actor(2).id, staffId: c.actor(1).id })
    await sendMessage(c.actor(3), { conversationId: conv.id, body: 'secret 4711' })
    const rows = (await owner.query(`select title, body, link from notifications where user_id = $1`, [c.actor(1).id])).rows as { title: string; body: string; link: string }[]
    const msg = rows.find((r) => r.title.startsWith('New message from'))
    assert.ok(msg, 'the teacher was told about the message')
    assert.equal(msg.body, 'Open Chat to read it.')
    assert.equal(msg.link, `/chat?c=${conv.id}`)
    assert.ok(!JSON.stringify(rows).includes('4711'))
    await sendMessage(c.actor(3), { conversationId: conv.id, body: 'second' })
    const again = (await owner.query(`select 1 from notifications where user_id = $1 and title like 'New message from%'`, [c.actor(1).id])).rows
    assert.equal(again.length, 1, 'at most one message notification in 15 minutes')
  } finally { await owner.end() }
})

test('a parent cannot read PTM chat after the meeting ends', async () => {
  const { ensureMeetingConversation, addMeetingMember, archiveMeetingConversation, listMessages } = await api()
  const { withTenant } = await import('@campusos/db')
  const c = await college(['faculty', 'parent'])
  const conv = await withTenant(c.id, async (tx) => {
    const id = await ensureMeetingConversation(tx, c.id, '00000000-0000-4000-8000-000000000002', 'PTM', c.actor(0).id, true)
    await addMeetingMember(tx, c.id, id, c.actor(1).id)
    return id
  })
  assert.equal((await listMessages(c.actor(1), { conversationId: conv })).messages.length, 0)
  await withTenant(c.id, (tx) => archiveMeetingConversation(tx, conv))
  await assert.rejects(listMessages(c.actor(1), { conversationId: conv }), (e) => code(e) === 'conversation_archived')
  assert.equal((await listMessages(c.actor(0), { conversationId: conv })).messages.length, 0)
})

test('message limits, threads, deletes and read marks', async () => {
  const { sendMessage, listMessages, deleteMessage, markRead, listConversations } = await api()
  const { c, room } = await staffRoom()
  await assert.rejects(sendMessage(c.actor(0), { conversationId: room, body: '   ' }), (e) => code(e) === 'message_empty')
  await assert.rejects(sendMessage(c.actor(0), { conversationId: room, body: 'x'.repeat(4001) }), (e) => code(e) === 'message_too_long')
  const root = await sendMessage(c.actor(0), { conversationId: room, body: 'x'.repeat(4000) })
  const reply = await sendMessage(c.actor(1), { conversationId: room, body: 'a reply', threadRootId: root.id })
  await assert.rejects(sendMessage(c.actor(2), { conversationId: room, body: 'nested', threadRootId: reply.id }), (e) => code(e) === 'bad_thread')
  const top = (await listMessages(c.actor(1), { conversationId: room })).messages
  assert.equal(top.length, 1)
  assert.equal(top[0]!.replyCount, 1)
  const thread = (await listMessages(c.actor(1), { conversationId: room, threadRootId: root.id })).messages
  assert.equal(thread.length, 1)
  const before = (await listConversations(c.actor(2))).find((x) => x.id === room)!
  assert.equal(before.unread, 2)
  await markRead(c.actor(2), { conversationId: room, seq: 99 })
  assert.equal((await listConversations(c.actor(2))).find((x) => x.id === room)!.unread, 0)
  await deleteMessage(c.actor(1), { messageId: reply.id })
  const after2 = (await listMessages(c.actor(0), { conversationId: room, threadRootId: root.id })).messages
  assert.equal(after2[0]!.deleted, true)
  assert.equal(after2[0]!.body, null)
})

test('a lapsed relation stops an edit in a guardian conversation too (NEW-991)', async () => {
  const { sendMessage, editMessage, createConversation } = await api()
  const c = await college(['institution_admin', 'faculty', 'student', 'parent'])
  const owner = await ownerClient()
  try {
    await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(2).id, parent: c.actor(3).id })
    const conv = await createConversation(c.actor(3), { kind: 'guardian', studentId: c.actor(2).id, staffId: c.actor(1).id })
    const m = await sendMessage(c.actor(3), { conversationId: conv.id, body: 'before' })
    await editMessage(c.actor(3), { messageId: m.id, body: 'edited while linked' })
    await owner.query('update parent_links set verified_at = null where parent_id = $1', [c.actor(3).id])
    await assert.rejects(editMessage(c.actor(3), { messageId: m.id, body: 'after the link ended' }), (e) => code(e) === 'relation_ended')
  } finally { await owner.end() }
})

test('a staff member who became a parent leaves the staff conversations (NEW-1004)', async () => {
  const { sendMessage, listMessages, searchMessages, listConversations } = await api()
  const { c, room } = await staffRoom()
  await sendMessage(c.actor(1), { conversationId: room, body: 'staff planning talk' })
  const owner = await ownerClient()
  try {
    await owner.query(`update users set role = 'parent' where id = $1`, [c.actor(1).id])
    await assert.rejects(sendMessage(c.actor(1), { conversationId: room, body: 'still here' }), (e) => code(e) === 'forbidden')
    await assert.rejects(listMessages(c.actor(1), { conversationId: room }), (e) => code(e) === 'forbidden')
    assert.deepEqual(await searchMessages(c.actor(1), { q: 'planning' }), [])
    assert.ok(!(await listConversations(c.actor(1))).some((x) => x.id === room))
  } finally { await owner.end() }
})

test('addMeetingMember only adds to meeting conversations (NEW-1003)', async () => {
  const { createConversation, addMeetingMember } = await api()
  const { withTenant } = await import('@campusos/db')
  const c = await college(['institution_admin', 'faculty', 'student', 'parent'])
  const owner = await ownerClient()
  try {
    await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(2).id, parent: c.actor(3).id })
    const conv = await createConversation(c.actor(3), { kind: 'guardian', studentId: c.actor(2).id, staffId: c.actor(1).id })
    await withTenant(c.id, (tx) => addMeetingMember(tx, c.id, conv.id, c.actor(0).id))
    assert.equal((await owner.query('select 1 from chat_members where conversation_id = $1', [conv.id])).rows.length, 2)
  } finally { await owner.end() }
})

test('the conversation list says whether I own the conversation', async () => {
  const { listConversations } = await api()
  const { c, room } = await staffRoom()
  assert.equal((await listConversations(c.actor(0))).find((x) => x.id === room)!.myRole, 'owner')
  assert.equal((await listConversations(c.actor(1))).find((x) => x.id === room)!.myRole, 'member')
})
