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
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_messages where id = '${s.msg}'`)), (e: { cause?: { code?: string }; code?: string }) => (e.cause?.code ?? e.code) === '42501')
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

const sqlCode = (e: { cause?: { code?: string }; code?: string }) => e.cause?.code ?? e.code

test('the application role cannot delete messages, even with the purge switch set (NEW-990)', async () => {
  const s = await seed()
  try {
    await assert.rejects(asApp(s.c.id, async (q) => {
      await q(`select set_config('campusos.chat_purge', 'on', true)`)
      return q(`delete from chat_messages where id = '${s.msg}'`)
    }), (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '42501')
    assert.equal((await s.owner.query('select 1 from chat_messages where id = $1', [s.msg])).rows.length, 1)
    await assert.rejects(asApp(s.c.id, (q) => q(`select dpdp_retention.purge_chat('${s.c.id}')`)), (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '42501')
  } finally { await s.owner.end() }
})

test('the edit history cannot be deleted by the application role (NEW-990)', async () => {
  const s = await seed()
  try {
    await asApp(s.c.id, (q) => q(`update chat_messages set body = 'hello again' where id = '${s.msg}'`))
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_message_versions where message_id = '${s.msg}'`)), (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '23514')
    assert.equal((await s.owner.query('select 1 from chat_message_versions where message_id = $1', [s.msg])).rows.length, 1)
  } finally { await s.owner.end() }
})

test('an edit cannot be made to look unedited, and deleted_by cannot be rewritten (NEW-990)', async () => {
  const s = await seed()
  try {
    const bad = (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '23514'
    await asApp(s.c.id, (q) => q(`update chat_messages set body = 'hello again' where id = '${s.msg}'`))
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_messages set version = 1 where id = '${s.msg}'`)), bad)
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_messages set edited_at = null where id = '${s.msg}'`)), bad)
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_messages set deleted_by = '${s.c.actor(1).id}' where id = '${s.msg}'`)), bad)
    await asApp(s.c.id, (q) => q(`update chat_messages set deleted_at = now(), deleted_by = '${s.c.actor(0).id}' where id = '${s.msg}'`))
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_messages set deleted_by = '${s.c.actor(1).id}' where id = '${s.msg}'`)), bad)
    const m = (await s.owner.query('select version, deleted_by from chat_messages where id = $1', [s.msg])).rows[0]!
    assert.deepEqual(m, { version: 2, deleted_by: s.c.actor(0).id })
  } finally { await s.owner.end() }
})

test('the owner purge removes expired messages and their versions', async () => {
  const s = await seed()
  try {
    await asApp(s.c.id, (q) => q(`update chat_messages set body = 'hello again' where id = '${s.msg}'`))
    await s.owner.query('begin')
    await s.owner.query('set local session_replication_role = replica')
    await s.owner.query(`update chat_messages set created_at = now() - interval '2 years' where id = $1`, [s.msg])
    await s.owner.query('commit')
    await s.owner.query('select dpdp_retention.purge_chat($1)', [s.c.id])
    assert.equal((await s.owner.query('select 1 from chat_messages where id = $1', [s.msg])).rows.length, 0)
    assert.equal((await s.owner.query('select 1 from chat_message_versions where message_id = $1', [s.msg])).rows.length, 0)
  } finally { await s.owner.end() }
})

// NEW-990 round 2: the guards hold even when the grants drift back (the web host's migrate.mjs grants
// the application role every privilege on every deploy) and never trust a setting the role can set.
const refused = (e: { cause?: { code?: string }; code?: string }) => ['42501', '23514'].includes(sqlCode(e) ?? '')
const guarded = (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '23514'

/** A guardian conversation (safeguarded) holding one parent message, edited once. */
async function guardianSeed() {
  const c = await college(['faculty', 'student', 'parent'])
  const owner = await ownerClient()
  try {
    const conv = (await owner.query(`insert into chat_conversations (institution_id, kind, created_by, student_id, dm_key, safeguarded) values ($1, 'guardian', $2, $3, $4, true) returning id`, [c.id, c.actor(2).id, c.actor(1).id, `${c.actor(0).id}:${c.actor(2).id}`])).rows[0]!.id as string
    const msg = (await owner.query(`insert into chat_messages (institution_id, conversation_id, seq, author_id, body) values ($1, $2, 1, $3, 'about the child') returning id`, [c.id, conv, c.actor(2).id])).rows[0]!.id as string
    await asApp(c.id, (q) => q(`update chat_messages set body = 'about the child, edited' where id = '${msg}'`))
    return { c, owner, conv, msg }
  } catch (e) { await owner.end(); throw e }
}

/** What migrate.mjs's blanket grant does to the chat tables on every deploy. */
const drift = (owner: { query: (s: string) => Promise<unknown> }) => owner.query('grant select, insert, update, delete on chat_messages, chat_conversations, chat_message_versions to campusos_app')
const undrift = (owner: { query: (s: string) => Promise<unknown> }) => owner.query('revoke delete on chat_messages, chat_conversations from campusos_app; revoke update on chat_message_versions from campusos_app')

test('with the blanket grant back, the application role still cannot delete or rewrite the record (NEW-990)', async () => {
  const s = await guardianSeed()
  try {
    await drift(s.owner)
    await assert.rejects(asApp(s.c.id, async (q) => { await q(`select set_config('campusos.chat_purge', 'on', true)`); return q(`delete from chat_messages where id = '${s.msg}'`) }), guarded)
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_conversations where id = '${s.conv}'`)), guarded)
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_message_versions where message_id = '${s.msg}'`)), guarded)
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_message_versions set body = 'forged history' where message_id = '${s.msg}'`)), guarded)
    const n = (await s.owner.query(`select (select count(*) from chat_messages where conversation_id = $1)::int m, (select count(*) from chat_message_versions where message_id = $2)::int v, (select body from chat_message_versions where message_id = $2) b`, [s.conv, s.msg])).rows[0]!
    assert.deepEqual(n, { m: 1, v: 1, b: 'about the child' })
  } finally { await undrift(s.owner); await s.owner.end() }
})

test('the application role holds no UPDATE on the history and no DELETE on conversations (NEW-990)', async () => {
  const s = await guardianSeed()
  try {
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_message_versions set body = 'forged history' where message_id = '${s.msg}'`)), (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '42501')
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_conversations where id = '${s.conv}'`)), (e: { cause?: { code?: string }; code?: string }) => sqlCode(e) === '42501')
  } finally { await s.owner.end() }
})

test('a conversation keeps its kind, student, pair and tenant, and a safeguard is never lifted (NEW-990)', async () => {
  const s = await guardianSeed()
  try {
    await drift(s.owner)
    for (const set of [`kind = 'group', student_id = null, dm_key = null`, `safeguarded = false`, `dm_key = 'other'`]) {
      await assert.rejects(asApp(s.c.id, (q) => q(`update chat_conversations set ${set} where id = '${s.conv}'`)), refused, set)
    }
    const other = await academyId(s.owner)
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_conversations set institution_id = '${other}' where id = '${s.conv}'`)), refused)
    await asApp(s.c.id, (q) => q(`update chat_conversations set name = null, archived_at = now() where id = '${s.conv}'`))
    const room = (await s.owner.query(`insert into chat_conversations (institution_id, kind, name, created_by) values ($1, 'channel', 'r', $2) returning id`, [s.c.id, s.c.actor(0).id])).rows[0]!.id as string
    await asApp(s.c.id, (q) => q(`update chat_conversations set safeguarded = true where id = '${room}'`))
    await assert.rejects(asApp(s.c.id, (q) => q(`update chat_conversations set safeguarded = false where id = '${room}'`)), refused)
  } finally { await undrift(s.owner); await s.owner.end() }
})
async function academyId(owner: { query: (s: string) => Promise<{ rows: Record<string, unknown>[] }> }) {
  return (await owner.query(`insert into institutions (slug, name) values ('chat-other-' || gen_random_uuid(), 'Other') returning id`)).rows[0]!.id as string
}

test('an erased author does not open a safeguarded message, and only the erased marker passes elsewhere (NEW-990)', async () => {
  const s = await guardianSeed()
  try {
    await s.owner.query('update users set erased_at = now() where id = $1', [s.c.actor(2).id])
    await asApp(s.c.id, (q) => q(`update chat_messages set body = 'rewritten while safeguarded' where id = '${s.msg}'`))
    const m = (await s.owner.query('select version from chat_messages where id = $1', [s.msg])).rows[0]!
    assert.equal(m.version, 3, 'the rewrite left no history row')
    assert.equal((await s.owner.query('select 1 from chat_message_versions where message_id = $1', [s.msg])).rows.length, 2)
    // history of a safeguarded message cannot be deleted even for an erased author
    await assert.rejects(asApp(s.c.id, (q) => q(`delete from chat_message_versions where message_id = '${s.msg}'`)), guarded)
  } finally { await s.owner.end() }
})

test('an institution delete by the owner still cascades through the guarded record', async () => {
  const s = await guardianSeed()
  try {
    await s.owner.query('delete from institutions where id = $1', [s.c.id])
    const n = (await s.owner.query(`select (select count(*) from chat_conversations where id = $1)::int c, (select count(*) from chat_message_versions where message_id = $2)::int v`, [s.conv, s.msg])).rows[0]!
    assert.deepEqual(n, { c: 0, v: 0 })
  } finally { await s.owner.end() }
})
