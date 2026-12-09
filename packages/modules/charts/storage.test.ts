import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { authDb, db, institutions, users, withTenant } from '@campusos/db'

/** Charts migration 0000 on a real database: tenant isolation, rights, constraints and the erasure hooks (P2-27 b1.15). */

// pg is a dependency of @campusos/db, not of this module.
const { Pool } = createRequire(new URL('../../db/package.json', import.meta.url))('pg') as { Pool: new (o: { connectionString?: string }) => { query(t: string, v?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> } }
const owner = new Pool({ connectionString: process.env.MIGRATION_DATABASE_URL })
const file = new URL('./migrations/0000_chart_definitions.sql', import.meta.url)
const ROLLBACK = `DROP FUNCTION IF EXISTS dpdp_retention.purge_charts(uuid), dpdp_subject.erase_charts(text);
DROP TABLE IF EXISTS public.charts_settings, public.charts_definitions;
DO $$ BEGIN
  -- The host creates plugin_migrations; platform CI applies module SQL without it.
  IF to_regclass('public.plugin_migrations') IS NOT NULL THEN
    DELETE FROM public.plugin_migrations WHERE module_id = 'charts';
  END IF;
END $$;`

let a = ''
let b = ''
const u = { a1: '', a2: '', b1: '' }
const def = JSON.stringify({ v: 1, title: 'x' })
const insert = (tenant: string, owner: string, extra = sql``) =>
  withTenant(tenant, (tx) => tx.execute(sql`insert into charts_definitions (institution_id, id, owner_user_id, definition) values (${tenant}::uuid, ${randomUUID()}::uuid, ${owner}, ${def}::jsonb) ${extra}`))
const count = async (tenant: string) => Number(((await withTenant(tenant, (tx) => tx.execute(sql`select count(*)::int n from charts_definitions`))).rows[0] as { n: number }).n)
const chain = (e: unknown) => { let t = ''; for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) t += x.message + '\n'; return t }
const refused = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => re.test(chain(e)))

before(async () => {
  await owner.query(ROLLBACK)
  for (const statement of readFileSync(file, 'utf8').split('--> statement-breakpoint')) await owner.query(statement)
  const rows = await authDb.insert(institutions).values([
    { slug: 'chart-store-a', name: 'A', allowedEmailDomains: ['csa.test'] },
    { slug: 'chart-store-b', name: 'B', allowedEmailDomains: ['csb.test'] },
  ]).returning({ id: institutions.id })
  a = rows[0]!.id; b = rows[1]!.id
  const people = await authDb.insert(users).values([
    { email: 'a1@csa.test', institutionId: a, role: 'accounts_staff', name: 'A1' },
    { email: 'a2@csa.test', institutionId: a, role: 'faculty', name: 'A2' },
    { email: 'b1@csb.test', institutionId: b, role: 'accounts_staff', name: 'B1' },
  ]).returning({ id: users.id })
  ;[u.a1, u.a2, u.b1] = people.map((p) => p.id) as [string, string, string]
})
after(async () => {
  await authDb.execute(sql`delete from institutions where slug like 'chart-store-%'`)
  await owner.end()
})

test('the pre-flight refuses a second run', async () => {
  await refused(owner.query(readFileSync(file, 'utf8').split('--> statement-breakpoint')[0]!), /pre-flight failed/)
})

test('a row belongs to one tenant: cross-tenant writes are refused and a missing tenant sees nothing', async () => {
  await insert(a, u.a1)
  await refused(insert(a, u.b1), /row-level security|violates/i)
  await refused(withTenant(b, (tx) => tx.execute(sql`insert into charts_definitions (institution_id, id, owner_user_id, definition) values (${a}::uuid, ${randomUUID()}::uuid, ${u.a1}, ${def}::jsonb)`)), /row-level security|violates/i)
  assert.equal(await count(b), 0)
  assert.equal(await count(a), 1)
  // As the application role with no tenant set, the table is empty whatever it holds.
  assert.equal(Number(((await db.execute(sql`select count(*)::int n from charts_definitions`)).rows[0] as { n: number }).n), 0)
})

test('the app role cannot truncate, and size, revision and share-role constraints hold', async () => {
  await refused(withTenant(a, (tx) => tx.execute(sql`truncate charts_definitions`)), /permission denied/i)
  const big = JSON.stringify({ v: 1, pad: 'x'.repeat(9000) })
  const bad = (set: string) => withTenant(a, (tx) => tx.execute(sql.raw(`update charts_definitions set ${set}`)))
  await refused(withTenant(a, (tx) => tx.execute(sql`update charts_definitions set definition = ${big}::jsonb`)), /charts_definition_size/)
  await refused(withTenant(a, (tx) => tx.execute(sql`update charts_definitions set definition = '{"v":2}'::jsonb`)), /charts_definition_object/)
  await refused(bad('revision = 0'), /charts_revision_positive/)
  await refused(bad(`share_role = 'student'`), /charts_share_role/)
  await refused(withTenant(a, (tx) => tx.execute(sql`insert into charts_settings (institution_id, colours) values (${a}::uuid, '{"#abc"}')`)), /charts_palette_valid/)
  await withTenant(a, (tx) => tx.execute(sql`insert into charts_settings (institution_id, colours) values (${a}::uuid, '{"#112233","#AABBCC"}') on conflict (institution_id) do update set colours = excluded.colours`))
})

test('erasure, retention and deleting the user all remove definitions; an erased user cannot gain new ones', async () => {
  await insert(a, u.a2)
  await insert(a, u.a2)
  const before = await count(a)
  assert.equal(chain(null), '')
  await authDb.execute(sql`update users set erased_at = now() where id = ${u.a2}`)
  await refused(insert(a, u.a2), /row-level security|violates/i)
  const erased = (await withTenant(a, (tx) => tx.execute(sql`select dpdp_subject.erase_charts(${u.a2}) as r`))).rows[0] as { r: { charts_definitions: number } }
  assert.equal(erased.r.charts_definitions, 2)
  assert.equal(await count(a), before - 2)
  await insert(b, u.b1)
  await authDb.execute(sql`delete from users where id = ${u.b1}`)
  assert.equal(await count(b), 0)
  const purged = (await owner.query('select dpdp_retention.purge_charts($1::uuid) as r', [a])).rows[0] as { r: { charts_definitions: number } }
  assert.equal(purged.r.charts_definitions, 0)
})
