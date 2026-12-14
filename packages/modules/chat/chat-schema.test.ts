import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { cleanup, college, ownerClient } from './fixtures.test'

after(cleanup)

/** One conversation with one message in a fresh college, written as the owner (bypasses RLS). */
async function seed() {
  const c = await college()
  const owner = await ownerClient()
  try {
  const conv = (await owner.query(`insert into chat_conversations (institution_id, kind, name, created_by) values ($1, 'channel', 'general', $2) returning id`, [c.id, c.actor(0).id])).rows[0]!.id as string
  await owner.query(`insert into chat_members (institution_id, conversation_id, user_id, role) values ($1, $2, $3, 'owner')`, [c.id, conv, c.actor(0).id])
  const msg = (await owner.query(`insert into chat_messages (institution_id, conversation_id, seq, author_id, body) values ($1, $2, 1, $3, 'hello') returning id`, [c.id, conv, c.actor(0).id])).rows[0]!.id as string
  return { c, owner, conv, msg }
  } catch (e) { await owner.end(); throw e }
}

/** Run SQL as the application role inside a tenant, the way every module does. */
async function asApp<T>(institutionId: string, f: (q: (s: string) => Promise<{ rows: Record<string, unknown>[] }>) => Promise<T>): Promise<T> {
  const { withTenant } = await import('@campusos/db')
  const { sql } = await import('drizzle-orm')
  return withTenant(institutionId, async (tx) => f(async (text) => tx.execute(sql.raw(text)) as unknown as { rows: Record<string, unknown>[] }))
}

test('chat tables are tenant isolated', async () => {
  const a = await seed()
  const b = await seed()
  try {
    for (const t of ['chat_settings', 'chat_conversations', 'chat_members', 'chat_messages', 'chat_message_versions']) {
      const rows = await asApp(a.c.id, (q) => q(`select institution_id from ${t}`))
      assert.ok(rows.rows.every((r) => r.institution_id === a.c.id), `${t} leaked another institution's rows`)
    }
    const mine = await asApp(a.c.id, (q) => q('select id from chat_messages'))
    assert.deepEqual(mine.rows.map((r) => r.id), [a.msg])
  } finally { await a.owner.end(); await b.owner.end() }
})

test('a message cannot be re-pointed or undeleted', async () => {
  const s = await seed()
  try {
    const other = (await s.owner.query(`insert into chat_conversations (institution_id, kind, name, created_by) values ($1, 'channel', 'other', $2) returning id`, [s.c.id, s.c.actor(0).id])).rows[0]!.id as string
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_messages set conversation_id = '${other}' where id = '${s.msg}'`)), (e: { cause?: { code?: string }; code?: string }) => (e.cause?.code ?? e.code) === '23514')
    await asApp(s.c.id, (q) => q(`update chat_messages set deleted_at = now(), deleted_by = '${s.c.actor(0).id}' where id = '${s.msg}'`))
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_messages set deleted_at = null where id = '${s.msg}'`)), (e: { cause?: { code?: string }; code?: string }) => (e.cause?.code ?? e.code) === '23514')
  } finally { await s.owner.end() }
})

test('an edit keeps the previous body', async () => {
  const s = await seed()
  try {
    await asApp(s.c.id, (q) => q(`update chat_messages set body = 'hello again' where id = '${s.msg}'`))
    const m = (await s.owner.query('select version, body, edited_at from chat_messages where id = $1', [s.msg])).rows[0]!
    assert.equal(m.version, 2)
    assert.equal(m.body, 'hello again')
    assert.ok(m.edited_at)
    const v = (await s.owner.query('select version, body from chat_message_versions where message_id = $1', [s.msg])).rows
    assert.deepEqual(v, [{ version: 1, body: 'hello' }])
  } finally { await s.owner.end() }
})

test('a message cannot be deleted outside the purge', async () => {
  const s = await seed()
  try {
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_messages where id = '${s.msg}'`)), (e: { cause?: { code?: string }; code?: string }) => (e.cause?.code ?? e.code) === '23514')
  } finally { await s.owner.end() }
})

test('a new message notifies ids only', async () => {
  const s = await seed()
  const listener = await ownerClient()
  try {
    const got: string[] = []
    listener.on('notification', (m) => { if (m.channel === 'campusos_chat' && m.payload) got.push(m.payload) })
    await listener.query('listen campusos_chat')
    await s.owner.query(`insert into chat_messages (institution_id, conversation_id, seq, author_id, body) values ($1, $2, 2, $3, 'secret 4711')`, [s.c.id, s.conv, s.c.actor(0).id])
    const deadline = Date.now() + 5000
    while (!got.some((p) => JSON.parse(p).s === 2) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))
    const payload = got.find((p) => JSON.parse(p).s === 2)
    assert.ok(payload, 'no notification arrived')
    const parsed = JSON.parse(payload)
    assert.deepEqual(Object.keys(parsed).sort(), ['c', 'i', 'k', 's'])
    assert.equal(parsed.k, 'm')
    assert.ok(!payload.includes('4711'))
  } finally { await listener.end(); await s.owner.end() }
})
