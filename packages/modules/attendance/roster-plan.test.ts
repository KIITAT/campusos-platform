import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { authDb, institutions, withTenant } from '@campusos/db'
import { pupilsOf } from './api/daily'

/**
 * P1-13c.2 review BLOCKER: the register's roster reads the promotion events in
 * `audit_log`. Without `entity = 'academic_sections'` the only index
 * (`audit_log_entity (entity, entity_id)`) cannot serve them, so every member row
 * scanned the whole hub's audit trail (43 s per register at two million rows).
 * The plan must reach the trail through that index, with the planner free to
 * choose a sequential scan, on a table big enough to make it want one.
 */

const SLUG = 'att-roster-plan'
const require = createRequire(`${import.meta.dirname}/../../db/package.json`)
// pg is the db package's driver, not this module's: a loose shape is enough for one bulk insert.
const pg = require('pg') as {
  Client: new (o: { connectionString?: string }) => { connect(): Promise<void>; query(q: string, p?: unknown[]): Promise<unknown>; end(): Promise<void> }
}
let inst = ''
let other = ''

before(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, `${SLUG}-other`))
  const [i] = await authDb.insert(institutions).values({ slug: SLUG, name: 'Plan School', allowedEmailDomains: [`${SLUG}.test`] }).returning({ id: institutions.id })
  inst = i!.id
  const [o] = await authDb.insert(institutions).values({ slug: `${SLUG}-other`, name: 'Other School', allowedEmailDomains: [`${SLUG}-other.test`] }).returning({ id: institutions.id })
  other = o!.id
  // The owner connection, triggers off for this session: a bulk trail the append-only and seal triggers would take minutes to accept.
  const c = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await c.connect()
  try {
    await c.query(`set session_replication_role = replica`)
    await c.query(
      `insert into audit_log (institution_id, module_id, action, entity, entity_id, reason, detail)
       select $1, 'fees', 'fees.payment_recorded', 'fee_payments', g::text, 'seed', '{}'::jsonb from generate_series(1, 150000) g`,
      [inst],
    )
    // Another tenant's promotions: the entity alone would still read every one of them.
    await c.query(
      `insert into audit_log (institution_id, module_id, action, entity, entity_id, reason, detail)
       select $1, 'academic', 'school.section_promoted', 'academic_sections', gen_random_uuid()::text, 'seed', '{"startedOn":"2026-04-01"}'::jsonb from generate_series(1, 100000) g`,
      [other],
    )
    await c.query('analyze audit_log')
  } finally {
    await c.end()
  }
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, `${SLUG}-other`))
})

test('a daily register never scans audit_log sequentially', async () => {
  const plan = await withTenant(inst, async (tx) => {
    const spy = {
      execute: async (query: Parameters<typeof tx.execute>[0]) => {
        const { rows } = await tx.execute<{ 'QUERY PLAN': string }>(sql`explain (costs off) ${query}`)
        return { rows: rows.map((r) => r['QUERY PLAN']) }
      },
    }
    return ((await pupilsOf(spy as never, randomUUID(), '2026-04-10')) as unknown as string[]).join('\n')
  })
  assert.match(plan, /audit_log/, plan)
  assert.ok(!/Seq Scan on audit_log/.test(plan), plan)
  assert.match(plan, /entity = 'academic_sections'/, plan)
  // Both subqueries look the section up by entity_id inside the index condition, not as a filter after the read.
  assert.ok((plan.match(/Index Cond: \(\(entity = 'academic_sections'::text\) AND \(entity_id = /g) ?? []).length >= 2, plan)
})
