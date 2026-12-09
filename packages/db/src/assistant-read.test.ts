import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { appendEvent, commitment, withAssistantRead } from './assistant'
import { authDb, corePool, useSharedPool, withTenant, withTenantBatch } from './client'
import { RATE_LIMITS } from './rate-limit'
import { institutions, users } from './schema'

const pg = createRequire(import.meta.url)('pg') as typeof import('pg')

async function actor(t: TestContext) {
  const [inst] = await authDb.insert(institutions).values({ slug: 'ar-' + randomUUID(), name: 'Assistant read' }).returning()
  t.after(async () => { await authDb.delete(institutions).where(eq(institutions.id, inst!.id)) })
  const [user] = await authDb.insert(users).values({ institutionId: inst!.id, role: 'faculty' }).returning()
  return { institutionId: inst!.id, id: user!.id }
}
const says = (re: RegExp) => (e: unknown) => {
  let text = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) text += x.message + '\n'
  return re.test(text)
}
const setting = (name: string) => sql`select current_setting(${name}, true) as v`

test('a nested module withTenant joins the caller tenant, read-only, with the tool timeout', async t => {
  const a = await actor(t), b = await actor(t)
  await withAssistantRead(a.institutionId, async () => {
    const seen = await withTenant(a.institutionId, async tx => ({
      tenant: (await tx.execute(setting('app.institution_id'))).rows[0]!.v,
      readOnly: (await tx.execute(setting('transaction_read_only'))).rows[0]!.v,
      iso: (await tx.execute(setting('transaction_isolation'))).rows[0]!.v,
      timeout: (await tx.execute(setting('statement_timeout'))).rows[0]!.v,
    }))
    assert.deepEqual(seen, { tenant: a.institutionId, readOnly: 'on', iso: 'repeatable read', timeout: '3s' })
    await assert.rejects(withTenant(b.institutionId, async () => 1), /another institution/)
    await assert.rejects(
      withTenant(a.institutionId, tx => tx.execute(sql`update users set name = 'x' where id = ${a.id}`)),
      says(/read-only transaction/),
    )
  })
  await withAssistantRead(a.institutionId, async () => {
    const [timeout] = (await withTenant(a.institutionId, tx => tx.execute(setting('statement_timeout')))).rows
    assert.equal(timeout!.v, '10s')
  }, { statementTimeoutMs: 10000 })
})

test('the next ordinary transaction is writable and has no leftover setting', async t => {
  const a = await actor(t)
  await withAssistantRead(a.institutionId, async () => undefined)
  await withTenant(a.institutionId, async tx => {
    assert.equal((await tx.execute(setting('transaction_read_only'))).rows[0]!.v, 'off')
    await tx.execute(sql`update users set name = 'ok' where id = ${a.id}`)
  })
})

test('it refuses an existing outer transaction and a nested read', async t => {
  const a = await actor(t)
  await assert.rejects(withAssistantRead(a.institutionId, () => withAssistantRead(a.institutionId, async () => 1)), /outer/)
  await assert.rejects(withTenantBatch(a.institutionId, () => withAssistantRead(a.institutionId, async () => 1)), /outer/)
})

test('a slow read is cancelled at the statement timeout', async t => {
  const a = await actor(t)
  await assert.rejects(
    withAssistantRead(a.institutionId, () => withTenant(a.institutionId, tx => tx.execute(sql`select pg_sleep(4)`))),
    says(/statement timeout/),
  )
})

test('an event for an actor erased while the insert waits is refused', async t => {
  const a = await actor(t)
  const owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await owner.connect()
  t.after(() => owner.end())
  await owner.query('begin')
  await owner.query('select id from users where id = $1 for update', [a.id])
  const waiting = appendEvent(a, randomUUID(), 0, { kind: 'question', status: 'received', content: { q: 'x' } })
  await new Promise(r => setTimeout(r, 300))
  await owner.query(`update users set erased_at = now() where id = $1`, [a.id])
  await owner.query('commit')
  await assert.rejects(waiting, /actor/)
  assert.equal((await authDb.execute(sql`select 1 from assistant_events where actor_id = ${a.id}`)).rowCount, 0)
})

test('an event is committed under a versioned key and a retry must match the stored bytes', async t => {
  const a = await actor(t), turn = randomUUID()
  const e = { kind: 'question' as const, status: 'received' as const, content: { b: 2, a: [1, { d: 4, c: 3 }] } }
  await appendEvent(a, turn, 0, e)
  await appendEvent(a, turn, 0, { ...e, content: { a: [1, { c: 3, d: 4 }], b: 2 } })
  await assert.rejects(appendEvent(a, turn, 0, { ...e, content: { other: 1 } }), /commitment/)
  const row = (await withTenant(a.institutionId, tx => tx.execute<{ commitment: string; key_version: number }>(
    sql`select commitment, key_version from assistant_events where turn_id = ${turn}`))).rows[0]!
  assert.equal(row.key_version, 1)
  assert.equal(row.commitment, commitment(1, a, turn, 0, e.content))
  assert.notEqual(commitment(2, a, turn, 0, e.content), row.commitment)
  assert.notEqual(commitment(1, a, turn, 1, e.content), row.commitment)
  assert.notEqual(commitment(1, { ...a, id: 'x' }, turn, 0, e.content), row.commitment)
})

test('an unrecognised call is stored with no tool and no source, and bad values never reach the table', async t => {
  const a = await actor(t), turn = randomUUID()
  await appendEvent(a, turn, 1, { kind: 'tool', status: 'denied', content: 'unknown' })
  const row = (await withTenant(a.institutionId, tx => tx.execute(sql`select tool, source, row_count from assistant_events where turn_id = ${turn}`))).rows[0]
  assert.deepEqual(row, { tool: null, source: null, row_count: null })
  await assert.rejects(appendEvent(a, turn, 2, { kind: 'tool', status: 'ok', tool: 'Bad Tool', content: 1 }), /invalid/)
})

test('both assistant counter buckets are defined', () => {
  assert.deepEqual(RATE_LIMITS['assistant.ask'], { limit: 6, windowSeconds: 60 })
  assert.deepEqual(RATE_LIMITS['assistant.output'], { limit: 12, windowSeconds: 60 })
})

test('a second bundled copy of the package joins the host read-only batch (NEW-660)', async t => {
  const a = await actor(t)
  useSharedPool(corePool)
  // A variable specifier keeps the query string out of the typechecker (NEW-700); TSX still loads a distinct instance.
  const secondCopy = './client?second-copy'
  const copy = (await import(secondCopy)) as typeof import('./client')
  assert.notEqual(copy.withTenant, withTenant, 'the test needs a distinct module instance')
  await withAssistantRead(a.institutionId, async () => {
    const seen = await copy.withTenant(a.institutionId, async tx => (await tx.execute(setting('transaction_read_only'))).rows[0]!.v)
    assert.equal(seen, 'on')
  })
  await copy.withTenant(a.institutionId, async tx => {
    assert.equal((await tx.execute(setting('transaction_read_only'))).rows[0]!.v, 'off')
  })
})
