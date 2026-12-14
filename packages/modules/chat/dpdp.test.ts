import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

const api = () => import('./api')

test("an export never carries another person's deleted message text (NEW-995)", async () => {
  const { createConversation, sendMessage, deleteMessage } = await api()
  const { exportSubject } = await import('@campusos/db')
  const c = await college(['faculty', 'faculty', 'faculty'])
  const room = await createConversation(c.actor(0), { kind: 'group', userIds: [c.actor(1).id, c.actor(2).id] })
  const m = await sendMessage(c.actor(1), { conversationId: room.id, body: 'B private remark 9137' })
  await deleteMessage(c.actor(0), { messageId: m.id })
  const mine = await exportSubject(c.id, c.actor(0).id)
  assert.ok(!JSON.stringify(mine).includes('9137'), "the owner's export holds B's text")
  assert.ok(JSON.stringify((await exportSubject(c.id, c.actor(1).id)).records).includes('9137'), "the author's own export keeps their text")
})

test('erasure says that guardian messages are kept, and why (NEW-996)', async () => {
  const { createConversation, sendMessage } = await api()
  const { eraseSubject } = await import('@campusos/db')
  const c = await college(['institution_admin', 'faculty', 'faculty', 'student', 'parent'])
  const owner = await ownerClient()
  try {
    await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(3).id, parent: c.actor(4).id })
    const dm = await createConversation(c.actor(1), { kind: 'dm', userId: c.actor(2).id })
    await sendMessage(c.actor(1), { conversationId: dm.id, body: 'staff note' })
    const g = await createConversation(c.actor(4), { kind: 'guardian', studentId: c.actor(3).id, staffId: c.actor(1).id })
    await sendMessage(c.actor(1), { conversationId: g.id, body: 'about the child' })
    const receipt = await eraseSubject(c.id, c.actor(1).id, { actorId: c.actor(0).id, reason: 'test erasure of a teacher' })
    assert.equal(receipt.redacted.chat_messages, 1)
    assert.ok('chat_messages.author_id' in receipt.retained, 'the kept guardian message is on the receipt')
    assert.match(receipt.retainedBecause.chat_messages ?? '', /safeguarding/)
    const left = (await owner.query(`select body from chat_messages where author_id = $1 order by seq`, [c.actor(1).id])).rows.map((r) => r.body)
    assert.deepEqual(left.sort(), ['[erased]', 'about the child'])
  } finally { await owner.end() }
})

test('the retention schedule names the chat rule (NEW-996)', async () => {
  const { RETENTION_SCHEDULE } = await import('../../db/src/retention')
  assert.ok(RETENTION_SCHEDULE.some((r) => r.table === 'chat_messages' && r.module === 'chat'))
})
