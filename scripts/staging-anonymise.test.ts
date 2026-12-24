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
  // A teacher's words about people, on a post still shown and on a withdrawn one.
  const space = (await client.query(`insert into learn_spaces (institution_id, kind, title) values ($1, 'training', 'Induction') returning id`, [inst])).rows[0]!.id
  for (const withdrawn of [false, true]) {
    await client.query(
      `insert into learn_posts (institution_id, space_id, kind, title, body, link_url, for_date, time_zone, withdrawn_at, withdraw_reason)
       values ($1, $2, 'diary', 'Asha Verma', 'Ask Asha Verma', 'https://a.example/asha', current_date, 'UTC', $3, $4)`,
      [inst, space, withdrawn ? new Date() : null, withdrawn ? 'Asha Verma left the school' : null],
    )
  }
  // A pupil's own words, what the teacher said back, and why one pupil has more time. The guards ask for a real
  // class; what is tested here is the script, so they are off while the rows are written.
  await client.query('set session_replication_role = replica')
  const homework = (await client.query(`insert into learn_posts (institution_id, space_id, kind, title, for_date, due_at, time_zone, accepts)
    values ($1, $2, 'homework', 'x', current_date, now(), 'UTC', 'text') returning id`, [inst, space])).rows[0]!.id
  await client.query(`insert into learn_submissions (institution_id, post_id, student_id, attempt, body, feedback, returned_at)
    values ($1, $2, $3, 1, 'I am Asha Verma', 'Well done, Asha', now())`, [inst, homework, staffId])
  await client.query(`insert into learn_extensions (institution_id, post_id, student_id, due_at, reason) values ($1, $2, $3, now(), 'Asha was in hospital')`, [inst, homework, staffId])
  await client.query('set session_replication_role = origin')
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
    const work = (await client.query('select body, feedback from learn_submissions where institution_id = $1', [inst])).rows
    assert.deepEqual(work, [{ body: 'Removed for staging', feedback: 'Removed for staging' }])
    // The erasure of the person removes the extension, and the teacher's reason with it.
    assert.deepEqual((await client.query('select reason from learn_extensions where institution_id = $1', [inst])).rows, [])
    const posts = (await client.query('select title, body, link_url, withdraw_reason from learn_posts where institution_id = $1 and kind = \'diary\' order by withdrawn_at nulls first', [inst])).rows
    const blank = { title: 'Removed for staging', body: '', link_url: null }
    assert.deepEqual(posts, [{ ...blank, withdraw_reason: null }, { ...blank, withdraw_reason: 'removed for staging' }])
    assert.equal(invited.length, 1)
    assert.match(invited[0].email, /@staging.invalid$/)
  } finally {
    await client.query('ROLLBACK')
  }
})
