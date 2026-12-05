import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { authDb, withTenant } from './client'
import { exportSubject } from './dpdp'
import { EXPORT_POLICY } from './dpdp-policy'
import { RATE_LIMITS } from './rate-limit'
import { institutions, users } from './schema'

async function actor(t: TestContext) {
  const [inst] = await authDb.insert(institutions).values({ slug: 'dl-' + randomUUID(), name: 'Dashboard test' }).returning()
  t.after(async () => { await authDb.delete(institutions).where(eq(institutions.id, inst!.id)) })
  const [user] = await authDb.insert(users).values({ institutionId: inst!.id, role: 'accounts_staff' }).returning()
  return { institutionId: inst!.id, id: user!.id }
}
const layout = (n = 1) => JSON.stringify({ v: 1, blocks: [{ ref: 'finance:cash', size: 's' }].slice(0, n) })
const save = (a: { institutionId: string; id: string }, json = layout()) =>
  withTenant(a.institutionId, tx => tx.execute(sql`insert into dashboard_layouts(institution_id,user_id,layout)
    values (${a.institutionId},${a.id},${json}::jsonb)
    on conflict (institution_id,user_id) do update set layout = excluded.layout, updated_at = now()`))
const count = (a: { institutionId: string; id: string }) =>
  withTenant(a.institutionId, tx => tx.execute(sql`select 1 from dashboard_layouts where user_id=${a.id}`)).then(r => r.rowCount)
const code = (expected: string) => (error: unknown) =>
  (error as { cause?: { code?: string } }).cause?.code === expected

test('0022 is journalled', () => {
  const read = (file: string) => JSON.parse(readFileSync(new URL('../migrations/meta/' + file, import.meta.url), 'utf8'))
  assert.equal(read('_journal.json').entries.find((e: { idx: number }) => e.idx === 22)?.tag, '0022_dashboard_layouts')
  assert.ok(read('0022_snapshot.json').tables['public.dashboard_layouts'])
})

test('a user upserts their row; another institution sees nothing', async t => {
  const a = await actor(t), b = await actor(t)
  await save(a)
  await save(a, layout(0))
  assert.equal(await count(a), 1)
  assert.equal((await withTenant(b.institutionId, tx => tx.execute(sql`select 1 from dashboard_layouts`))).rowCount, 0)
  await assert.rejects(withTenant(b.institutionId, tx => tx.execute(sql`insert into dashboard_layouts(institution_id,user_id,layout)
    values (${a.institutionId},${a.id},'{}'::jsonb)`)), code('42501'))
})

test('a live user can delete their own row (not 0021\'s erased-only policy)', async t => {
  const a = await actor(t)
  await save(a)
  const r = await withTenant(a.institutionId, tx => tx.execute(sql`delete from dashboard_layouts where user_id=${a.id}`))
  assert.equal(r.rowCount, 1)
})

test('the layout must be an object of at most 8 kB', async t => {
  const a = await actor(t)
  await assert.rejects(save(a, '[]'), code('23514'))
  await assert.rejects(save(a, JSON.stringify({ v: 1, pad: 'x'.repeat(9000) })), code('23514'))
})

test('deleting the user removes the row', async t => {
  const a = await actor(t)
  await save(a)
  await authDb.delete(users).where(eq(users.id, a.id))
  const { rows } = await authDb.execute(sql`select 1 from dashboard_layouts where user_id=${a.id}`)
  assert.equal(rows.length, 0)
})

test('the application role cannot truncate the table', async t => {
  const a = await actor(t)
  await assert.rejects(withTenant(a.institutionId, tx => tx.execute(sql`truncate dashboard_layouts`)), code('42501'))
})

test('the export class is declared and the export carries only this user\'s row', async t => {
  assert.equal(EXPORT_POLICY.dashboard_layouts, 'export')
  const a = await actor(t), b = await actor(t)
  await save(a); await save(b)
  const { records } = await exportSubject(a.institutionId, a.id)
  const rows = records['dashboard_layouts.user_id'] as Record<string, unknown>[]
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.user_id, a.id)
})

test('the write bucket exists', () => {
  assert.deepEqual(RATE_LIMITS['dashboard.write' as keyof typeof RATE_LIMITS], { limit: 20, windowSeconds: 60 })
})
