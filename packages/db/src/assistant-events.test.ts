import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { authDb, db, withTenant } from './client'
import { eraseSubject, exportSubject } from './dpdp'
import { purgeExpired, RETENTION_SCHEDULE, trailExport } from './retention'
import { institutions, users } from './schema'

test('0021 journals the event table, versioned commitments and three restrictive policies', () => {
  const read = (file: string) => JSON.parse(readFileSync(new URL('../migrations/meta/' + file, import.meta.url), 'utf8'))
  assert.equal(read('_journal.json').entries.find((e: { idx: number }) => e.idx === 21)?.tag, '0021_assistant_events')
  const t = read('0021_snapshot.json').tables['public.assistant_events']
  assert.equal(t.columns.key_version.type, 'smallint')
  assert.equal(t.columns.key_version.notNull, true)
  assert.equal(t.columns.key_version.default, 1)
  assert.deepEqual(Object.keys(t.policies).sort(), ['assistant_erase', 'assistant_read', 'assistant_write'])
})

async function actor(t: TestContext) {
  const [inst] = await authDb.insert(institutions).values({ slug: 'ai-' + randomUUID(), name: 'Assistant test' }).returning()
  t.after(async () => { await authDb.delete(institutions).where(eq(institutions.id, inst!.id)) })
  const [user] = await authDb.insert(users).values({ institutionId: inst!.id, role: 'faculty' }).returning()
  return { institutionId: inst!.id, id: user!.id }
}
type Actor = Awaited<ReturnType<typeof actor>>
function event(a: Actor, turn = randomUUID(), ordinal = 0, kind = 'question') {
  return sql`insert into assistant_events(institution_id,actor_id,turn_id,ordinal,kind,status,commitment)
    values (${a.institutionId},${a.id},${turn},${ordinal},${kind},'received',repeat('a',64))`
}
const code = (expected: string) => (error: unknown) =>
  (error as { cause?: { code?: string } }).cause?.code === expected

test('tenant reads, live actor inserts, and per-turn uniqueness are enforced by PostgreSQL', async t => {
  const a = await actor(t), b = await actor(t), turn = randomUUID()
  const own = () => withTenant(a.institutionId, tx => tx.execute(event(a, turn)))
  await own()
  const read = sql`select key_version from assistant_events where turn_id = ${turn}`
  assert.deepEqual((await withTenant(a.institutionId, tx => tx.execute(read))).rows, [{ key_version: 1 }])
  assert.deepEqual((await withTenant(b.institutionId, tx => tx.execute(read))).rows, [])
  assert.deepEqual((await db.execute(read)).rows, [])
  await assert.rejects(own, code('23505'))
  await assert.rejects(withTenant(a.institutionId, tx => tx.execute(event(a, turn, 1))), code('23505'))
  await assert.rejects(withTenant(a.institutionId, tx => tx.execute(event({ ...a, id: b.id }))), code('42501'))
  await assert.rejects(withTenant(b.institutionId, tx => tx.execute(event(a))), code('42501'))
  const removed = await withTenant(a.institutionId, tx => tx.execute(sql`delete from assistant_events where actor_id=${a.id}`))
  assert.equal(removed.rowCount, 0)
})

test('even a blanket UPDATE grant cannot rewrite an event', async t => {
  const a = await actor(t)
  await withTenant(a.institutionId, tx => tx.execute(event(a)))
  // Test the broad grant in one owner transaction and roll it back.
  const rollback = new Error('roll back test grant')
  await assert.rejects(authDb.transaction(async tx => {
    await tx.execute(sql`grant update on assistant_events to campusos_app`)
    await tx.execute(sql`set local role campusos_app`)
    await tx.execute(sql`select set_config('app.institution_id', ${a.institutionId}, true)`)
    assert.equal((await tx.execute(sql`update assistant_events set status='failed' where actor_id=${a.id}`)).rowCount, 0)
    throw rollback
  }), e => e === rollback)
})

// Pair 4: erase, export, expire.
const owner = () => new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
const pg = createRequire(import.meta.url)('pg') as typeof import('pg')
async function ownerQuery(text: string, params: unknown[] = []) {
  const c = owner()
  await c.connect()
  try { return await c.query(text, params) } finally { await c.end() }
}
async function admin(a: Actor) {
  const [u] = await authDb.insert(users).values({ institutionId: a.institutionId, role: 'institution_admin' }).returning()
  return u!.id
}
const turns = (a: Actor) => ownerQuery('select turn_id from assistant_events where actor_id=$1', [a.id]).then(r => r.rowCount)

test('a subject export carries the safe event columns only', async t => {
  const a = await actor(t)
  await withTenant(a.institutionId, tx => tx.execute(event(a)))
  const { records } = await exportSubject(a.institutionId, a.id)
  const rows = records['assistant_events.actor_id'] as Record<string, unknown>[]
  assert.equal(rows.length, 1)
  assert.deepEqual(Object.keys(rows[0]!).sort(),
    ['kind', 'occurred_at', 'ordinal', 'row_count', 'source', 'status', 'tool', 'turn_id'])
})

test('erasing a subject deletes their events once, and only theirs', async t => {
  const a = await actor(t), b = await actor(t), by = { actorId: await admin(a), reason: 'assistant test' }
  await withTenant(a.institutionId, tx => tx.execute(event(a)))
  await withTenant(b.institutionId, tx => tx.execute(event(b)))
  assert.equal((await eraseSubject(a.institutionId, a.id, by)).redacted.assistant_events, 1)
  assert.equal(await turns(a), 0)
  assert.equal((await eraseSubject(a.institutionId, a.id, by)).redacted.assistant_events, 0)
  assert.equal(await turns(b), 1)
})

test('retention: dry run counts, a real purge deletes one institution\'s expired events only', async t => {
  const a = await actor(t), b = await actor(t)
  for (const x of [a, b]) {
    await withTenant(x.institutionId, tx => tx.execute(event(x)))
    await ownerQuery(`update assistant_events set occurred_at = now() - interval '31 days' where actor_id=$1`, [x.id])
    await withTenant(x.institutionId, tx => tx.execute(event(x)))
  }
  assert.ok(RETENTION_SCHEDULE.some(s => s.table === 'assistant_events' && s.module === 'core'))
  const dry = await purgeExpired({ dryRun: true, institutionId: a.institutionId })
  assert.equal(dry.institutions[0]!.purged.assistant_events, 1)
  assert.equal(await turns(a), 2)
  const real = await purgeExpired({ institutionId: a.institutionId })
  assert.equal(real.institutions[0]!.purged.assistant_events, 1)
  assert.equal(await turns(a), 1)
  assert.equal(await turns(b), 2)
})

test('the offboarding export lists each event with its actor and no commitment', async t => {
  const a = await actor(t)
  await withTenant(a.institutionId, tx => tx.execute(event(a)))
  const lines = []
  for await (const line of trailExport(a.institutionId)) if (line.kind === 'assistant_event') lines.push(line)
  assert.equal(lines.length, 1)
  assert.equal(lines[0]!.actor_id, a.id)
  assert.equal('commitment' in lines[0]!, false)
})
