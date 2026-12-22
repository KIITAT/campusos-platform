import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { authDb, withTenant } from './client'
import { EXPORT_POLICY } from './dpdp-policy'
import { RATE_LIMITS } from './rate-limit'
import { institutions, users } from './schema'

/** P2-34, step c1: the offline switch, device keys and held commands, each inside one institution. */

const TABLES = ['offline_settings', 'offline_devices', 'offline_held']
const KEY = 'A'.repeat(43) + '='

async function actor(t: TestContext) {
  const [inst] = await authDb.insert(institutions).values({ slug: 'off-' + randomUUID(), name: 'Offline test' }).returning()
  t.after(async () => { await authDb.delete(institutions).where(eq(institutions.id, inst!.id)) })
  const [user] = await authDb.insert(users).values({ institutionId: inst!.id, role: 'accounts_staff' }).returning()
  return { institutionId: inst!.id, id: user!.id }
}
type Who = { institutionId: string; id: string }
const inside = (a: Who, q: ReturnType<typeof sql>) => withTenant(a.institutionId, (tx) => tx.execute(q))
const code = (expected: string) => (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === expected

const setting = (a: Who, into = a) => inside(a, sql`insert into offline_settings (institution_id, enabled) values (${into.institutionId}, true)`)
const device = (a: Who, into = a, dataKey = KEY) => inside(a, sql`insert into offline_devices (institution_id, user_id, code, label, data_key)
  values (${into.institutionId}, ${into.id}, 'A7K2', 'Office PC', ${dataKey})`)
const held = (a: Who, commandId: string, into = a, body: string | null = '{}') => inside(a, sql`insert into offline_held (institution_id, id, author_id, handed_by, kind, summary, body, code, message, uncertain, captured_at)
  values (${into.institutionId}, ${commandId}, ${into.id}, ${into.id}, 'fees.payment', 'Slip A7K2-0001', ${body}::jsonb, 'period_closed', 'closed', false, now())`)

test('0027 is journalled', () => {
  const read = (file: string) => JSON.parse(readFileSync(new URL('../migrations/meta/' + file, import.meta.url), 'utf8'))
  assert.equal(read('_journal.json').entries.find((e: { idx: number }) => e.idx === 27)?.tag, '0027_offline')
  for (const t of TABLES) assert.ok(read('0027_snapshot.json').tables['public.' + t])
})

test('another institution sees and writes none of the three tables', async (t) => {
  const a = await actor(t), b = await actor(t)
  await setting(a); await device(a); await held(a, randomUUID())
  for (const table of TABLES) {
    assert.equal((await inside(a, sql.raw(`select 1 from ${table}`))).rows.length, 1, table)
    assert.equal((await inside(b, sql.raw(`select 1 from ${table}`))).rows.length, 0, table)
  }
  await assert.rejects(setting(b, a), code('42501'))
  await assert.rejects(device(b, a), code('42501'))
  await assert.rejects(held(b, randomUUID(), a), code('42501'))
})

test('the application role can never delete or truncate', async (t) => {
  const a = await actor(t)
  await setting(a); await device(a); await held(a, randomUUID())
  for (const table of TABLES) {
    await assert.rejects(inside(a, sql.raw(`delete from ${table}`)), code('42501'), table)
    await assert.rejects(inside(a, sql.raw(`truncate ${table}`)), code('42501'), table)
  }
})

test('a held row keeps its body until settled, and none after', async (t) => {
  const a = await actor(t)
  const id = randomUUID()
  await assert.rejects(held(a, randomUUID(), a, null), code('23514'))
  await held(a, id)
  await assert.rejects(inside(a, sql`update offline_held set outcome = 'not_needed', settled_at = now(), body = null where id = ${id}`), code('23514'))
  await assert.rejects(inside(a, sql`update offline_held set outcome = 'not_needed', settled_at = now(), settled_note = 'not needed now' where id = ${id}`), code('23514'))
  await inside(a, sql`update offline_held set outcome = 'not_needed', settled_at = now(), settled_note = 'not needed now', body = null where id = ${id}`)
})

test('a device key has the shape of 32 bytes', async (t) => {
  const a = await actor(t)
  await assert.rejects(device(a, a, 'short'), code('23514'))
})

test('the same command id in two institutions is two records', async (t) => {
  const a = await actor(t), b = await actor(t)
  const id = randomUUID()
  await held(a, id); await held(b, id)
})

test('deleting an institution removes its rows', async (t) => {
  const a = await actor(t)
  await setting(a); await device(a); await held(a, randomUUID())
  await authDb.delete(institutions).where(eq(institutions.id, a.institutionId))
  for (const table of TABLES) {
    assert.equal((await authDb.execute(sql`select 1 from ${sql.raw(table)} where institution_id = ${a.institutionId}`)).rows.length, 0, table)
  }
})

test('the export leaves out the key and the bodies, and the limits are declared', () => {
  assert.equal(EXPORT_POLICY.offline_settings, 'exclude')
  assert.deepEqual(EXPORT_POLICY.offline_devices, { omit: ['data_key'] })
  assert.deepEqual(EXPORT_POLICY.offline_held, { omit: ['body', 'message', 'summary'] })
  const limits = RATE_LIMITS as Record<string, { limit: number; windowSeconds: number }>
  assert.deepEqual(limits['offline.read'], { limit: 60, windowSeconds: 60 })
  assert.deepEqual(limits['offline.write'], { limit: 300, windowSeconds: 60 })
})
