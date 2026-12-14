import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { academy, cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

/**
 * P2-28b: the retention purge (decision 1956). The institution's setting rules a staff conversation; a conversation
 * with a parent or student keeps at least 365 days whatever the setting says.
 */

const api = () => import('./api')

async function school() {
  const { createConversation } = await api()
  const c = await college()
  const owner = await ownerClient()
  await academy(owner, c, { faculty: c.actor(1).id, student: c.actor(3).id, parent: c.actor(4).id })
  const guardian = await createConversation(c.actor(4), { kind: 'guardian', studentId: c.actor(3).id, staffId: c.actor(1).id })
  const dm = await createConversation(c.actor(1), { kind: 'dm', userId: c.actor(2).id })
  return { c, owner, guardian: guardian.id, dm: dm.id, admin: c.actor(0), F: c.actor(1), P: c.actor(4) }
}

/** Age a message as the owner, with triggers off (the guard protects `created_at`). */
async function age(owner: Awaited<ReturnType<typeof ownerClient>>, conversation: string, body: string, days: number) {
  await owner.query('begin')
  await owner.query('set local session_replication_role = replica')
  await owner.query(`update chat_messages set created_at = now() - make_interval(days => $3) where conversation_id = $1 and body = $2`, [conversation, body, days])
  await owner.query('commit')
}
const bodies = async (owner: Awaited<ReturnType<typeof ownerClient>>, conversation: string) =>
  (await owner.query('select body from chat_messages where conversation_id = $1 order by seq', [conversation])).rows.map((r) => r.body as string)

test('the purge removes old messages at 365 days and keeps a safeguarded one younger than 365 even with retention 30', async () => {
  const { sendMessage, setSettings } = await api()
  const s = await school()
  try {
    for (const body of ['dm old', 'dm young']) await sendMessage(s.F, { conversationId: s.dm, body })
    for (const body of ['guardian old', 'guardian young', 'guardian middle']) await sendMessage(s.P, { conversationId: s.guardian, body })
    await age(s.owner, s.dm, 'dm old', 400)
    await age(s.owner, s.guardian, 'guardian old', 400)
    await age(s.owner, s.guardian, 'guardian middle', 100)
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    assert.deepEqual(await bodies(s.owner, s.dm), ['dm young'])
    assert.deepEqual(await bodies(s.owner, s.guardian), ['guardian young', 'guardian middle'])

    await setSettings(s.admin, { retentionDays: 30 })
    await age(s.owner, s.dm, 'dm young', 40)
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    assert.deepEqual(await bodies(s.owner, s.dm), [], 'a staff conversation follows the setting')
    assert.deepEqual(await bodies(s.owner, s.guardian), ['guardian young', 'guardian middle'], 'a guardian conversation keeps 365 days under a 30-day setting')

    await setSettings(s.admin, { retentionDays: 3650 })
    await age(s.owner, s.guardian, 'guardian young', 500)
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    assert.deepEqual(await bodies(s.owner, s.guardian), ['guardian young', 'guardian middle'], 'a longer setting keeps it longer')
    assert.equal((await s.owner.query('select count(*)::int as n from chat_conversations where id = any($1)', [[s.dm, s.guardian]])).rows[0]!.n, 2, 'conversations stay')
  } finally { await s.owner.end() }
})

test('a reply is purged before its root and a root with a young reply stays', async () => {
  const { sendMessage } = await api()
  const s = await school()
  try {
    const root = await sendMessage(s.F, { conversationId: s.dm, body: 'root' })
    await sendMessage(s.F, { conversationId: s.dm, body: 'reply', threadRootId: root.id })
    await age(s.owner, s.dm, 'root', 400)
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    assert.deepEqual(await bodies(s.owner, s.dm), ['root', 'reply'], 'the root waits for its young reply')
    await age(s.owner, s.dm, 'reply', 400)
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    assert.deepEqual(await bodies(s.owner, s.dm), [])
  } finally { await s.owner.end() }
})
