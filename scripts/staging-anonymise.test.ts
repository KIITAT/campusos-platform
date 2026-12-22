/**
 * The staging anonymiser (OPS-04, decision 389): refuses without the staging
 * switch, and inside a transaction removes names, e-mails, audit detail and
 * device tokens. Both tests roll back, so the database keeps its data.
 *
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/staging-anonymise.test.ts
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { eq } from '../packages/db/node_modules/drizzle-orm/index.js'
import { authDb, institutions, users } from '../packages/db/src/index'

const { Client } = createRequire(join(resolve(import.meta.dirname, '..'), 'packages/db/package.json'))('pg')
const sql = readFileSync(join(resolve(import.meta.dirname), 'staging-anonymise.sql'), 'utf8')

let client: InstanceType<typeof Client>
let inst: string
let userId: string
let staffId: string

before(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, 'p111-anon'))
  const [row] = await authDb.insert(institutions).values({ slug: 'p111-anon', name: 'Anon College', allowedEmailDomains: [] }).returning()
  inst = row!.id
  const [user] = await authDb.insert(users).values({ institutionId: inst, email: 'asha@p111.test', role: 'student' as never, name: 'Asha Verma' }).returning()
  userId = user!.id
  // Platform staff have no institution (P1-11 blocker 1).
  const [staff] = await authDb.insert(users).values({ institutionId: null, email: 'root@p111.test', role: 'super_admin' as never, name: 'Ravi Root' }).returning()
  staffId = staff!.id
  client = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await client.connect()
  await client.query(
    `insert into audit_log (institution_id, actor_id, actor_email, module_id, action, entity, entity_id, reason, detail)
     values ($1, $2, 'asha@p111.test', 'core', 'test', 'user', $2, 'because', $3)`,
    [inst, userId, JSON.stringify({ after: { name: 'Asha Verma' } })],
  )
  await client.query(`insert into assistant_events (institution_id, actor_id, turn_id, ordinal, kind, status, commitment) values ($1, $2, gen_random_uuid(), 0, 'question', 'received', repeat('a', 64))`, [inst, userId])
  // An invitation nobody accepted keeps only the invitee's address (review finding 5).
  await client.query(
    `insert into invitations (institution_id, email, role, token_hash, expires_at) values ($1, 'kavya@p111.test', 'student', md5(random()::text), now() + interval '1 day')`,
    [inst],
  )
})

after(async () => {
  await authDb.delete(users).where(eq(users.id, staffId))
  await client.end()
  await authDb.delete(institutions).where(eq(institutions.slug, 'p111-anon'))
})

test('refuses without the setting', async () => {
  await client.query('BEGIN')
  try {
    await assert.rejects(client.query(sql), /refusing to anonymise/)
  } finally {
    await client.query('ROLLBACK')
  }
})

test('anonymises inside the transaction', async () => {
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const u = (await client.query('select name, email, erased_at from users where id = $1', [userId])).rows[0]
    assert.equal(u.name, `Person ${userId.slice(0, 8)}`)
    assert.match(u.email, /@staging\.invalid$/)
    assert.equal(u.erased_at, null)
    const a = (await client.query('select detail, reason, actor_email from audit_log where institution_id = $1', [inst])).rows
    assert.ok(a.length > 0)
    for (const r of a) {
      assert.equal(r.detail, null)
      assert.equal(r.reason, 'redacted for staging')
      assert.equal(r.actor_email, null)
    }
    assert.equal((await client.query('select count(*)::int as n from device_tokens')).rows[0].n, 0)
    const staff = (await client.query('select name, email from users where id = $1', [staffId])).rows[0]
    assert.equal(staff.name, `Person ${staffId.slice(0, 8)}`)
    assert.match(staff.email, /@staging.invalid$/)
    const invited = (await client.query('select email from invitations where institution_id = $1', [inst])).rows
    assert.equal((await client.query('select count(*)::int as n from assistant_events')).rows[0].n, 0)
    assert.equal(invited.length, 1)
    assert.match(invited[0].email, /@staging.invalid$/)
  } finally {
    await client.query('ROLLBACK')
  }
})

// P2-20 D2643: a copy of the system must not be able to take money.
test('leaves no working payment link: new tokens, no checkout address, nothing waiting to be asked', async () => {
  const [{ id: connection }] = (await client.query(
    `insert into payments_connections (institution_id, gateway, mode, label) values ($1, 'stripe', 'test', 'Links') returning id`, [inst],
  )).rows
  for (const token of ['live-token-1', 'live-token-2']) {
    await client.query(
      `insert into payments_attempts (institution_id, connection_id, mode, kind, invoice_id, amount, currency, token, gateway_ref, checkout_url, state, expires_at, next_check_at)
       values ($1, $2, 'test', 'invoice', gen_random_uuid(), 100, 'INR', $3, 'gw_1', 'https://pay.example/live', 'open', now(), now())`,
      [inst, connection, token],
    )
  }
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const rows = (await client.query('select token, checkout_url, next_check_at from payments_attempts where connection_id = $1', [connection])).rows
    assert.equal(new Set(rows.map((r) => r.token)).size, 2)
    for (const r of rows) {
      assert.ok(!r.token.startsWith('live-token'))
      assert.deepEqual([r.checkout_url, r.next_check_at], [null, null])
    }
  } finally {
    await client.query('ROLLBACK')
  }
})
test('empties the sealed gateway keys and stops every connection', async () => {
  await client.query(
    `insert into payments_connections (institution_id, gateway, mode, label, state, sealed, sealed_pending, settings_pending)
     values ($1, 'razorpay', 'test', 'Fees', 'active', 'v1.sealed', 'v1.pending', '{"keyId":"x"}')`,
    [inst],
  )
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const rows = (await client.query('select state, sealed, sealed_pending, settings_pending from payments_connections')).rows
    assert.ok(rows.length > 0)
    for (const r of rows) assert.deepEqual(r, { state: 'stopped', sealed: null, sealed_pending: null, settings_pending: null })
  } finally {
    await client.query('ROLLBACK')
  }
})
