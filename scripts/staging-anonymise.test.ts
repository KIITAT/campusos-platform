/**
 * The staging anonymiser (OPS-04, decision 389): refuses without the staging
 * switch, and inside a transaction removes names, e-mails, audit detail and
 * device tokens. Both tests roll back, so the database keeps its data.
 *
 *   node --import ./packages/db/node_modules/tsx/dist/loader.mjs --test scripts/staging-anonymise.test.ts
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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
  await client.query(`insert into offline_devices (institution_id, user_id, code, label, data_key) values ($1, $2, 'A7K2', 'Asha phone', repeat('A', 43) || '=')`, [inst, userId])
  await client.query(
    `insert into offline_held (institution_id, id, author_id, kind, summary, body, code, message, uncertain, captured_at) values ($1, gen_random_uuid(), $2, 'fees.payment', 'Slip A7K2-0001: Asha Verma', '{}', 'period_closed', 'closed', false, now())`,
    [inst, userId],
  )
  const run = (await client.query(`insert into ai_runs (institution_id, agent, trigger_kind, started_by, code_version) values ($1, 'test_agent', 'person', $2, 'test/1') returning id`, [inst, userId])).rows[0].id
  await client.query(`insert into ai_settings (institution_id, agent, enabled, updated_by) values ($1, 'test_agent', true, $2)`, [inst, userId])
  await client.query(
    `insert into ai_proposals (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version)
     values ($1, $2, 'ai_test_agent', 's', '[{"who":"Asha Verma"}]', repeat('a', 64), '{"who":"Asha Verma"}', 'Asha Verma owes this', 'test/1')`,
    [inst, run],
  )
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
  // Staff training (P2-39 g): a closed training with its title, text, link and group, a finished record with its
  // note and a cancelled one with its reason. Every one of these the guards would refuse to change.
  await client.query(`insert into learn_trainings (space_id, institution_id, body, link_url, finish, days, closed_at)
    values ($1, $2, 'Ask Asha Verma', 'https://a.example/asha', 'self', 14, now())`, [space, inst])
  await client.query(`insert into learn_training_groups (institution_id, training_id, kind, value) values ($1, $2, 'department', 'asha verma team')`, [inst, space])
  await client.query(`insert into learn_enrolments (institution_id, training_id, user_id, person_name, due_on, completed_on, source, completed_revision, note, recorded_by)
    values ($1, $2, $3, 'Asha Verma', current_date, current_date, 'recorded', 1, 'Asha Verma held it', $3)`, [inst, space, userId])
  await client.query(`insert into learn_enrolments (institution_id, training_id, staff_id, person_name, due_on, cancelled_at, cancel_reason)
    values ($1, $2, gen_random_uuid(), 'Asha Verma', current_date, now(), 'Asha Verma asked for it')`, [inst, space])
  await client.query('set session_replication_role = origin')
})

after(async () => {
  await authDb.delete(users).where(eq(users.id, staffId))
  await client.end()
  await authDb.delete(institutions).where(eq(institutions.slug, 'p111-anon'))
})

test('a staging copy holds no meeting link', async () => {
  await client.query('BEGIN')
  try {
    for (const starts of ['1 day', '-3 hours']) {
      await client.query(
        `insert into meetings (institution_id, title, host_id, provider, url, starts_at, ends_at)
         values ($1, 'Review', $2, 'zoom', 'https://zoom.us/j/123456789', now() + $3::interval, now() + $3::interval + interval '1 hour')`,
        [inst, userId, starts],
      )
    }
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const left = (await client.query('select count(*)::int as n from meetings where institution_id = $1 and url is not null', [inst])).rows[0]
    assert.equal(left.n, 0)
  } finally {
    await client.query('ROLLBACK')
  }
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
    await client.query(`insert into workflow_doc_types (doc_type, module_id, label, mandatory) values ('ai_staging_case', 'core', 'Test', true)`)
    await client.query(
      `insert into workflow_requests (institution_id, doc_type, doc_id, fingerprint, amount_paise, steps, creator_id, title, link)
       values ($1, 'ai_staging_case', 'x', repeat('a', 64), 0, '[{"kind":"role","approver":"institution_admin"}]', $2, 'Waiting', '/m/core')`,
      [inst, userId],
    )
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const left = (await client.query(`select (select count(*)::int from ai_proposals) as proposals, (select count(*)::int from ai_runs) as runs,
      (select count(*)::int from ai_settings where enabled) as agents_on, (select status from workflow_requests where institution_id = $1 and doc_type = 'ai_staging_case') as request`, [inst])).rows[0]
    assert.deepEqual(left, { proposals: 0, runs: 0, agents_on: 0, request: 'withdrawn' })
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
    for (const t of ['offline_held', 'offline_devices']) assert.equal((await client.query(`select count(*)::int as n from ${t}`)).rows[0].n, 0, t)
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
    assert.deepEqual((await client.query('select title from learn_spaces where institution_id = $1 and kind = \'training\'', [inst])).rows, [{ title: 'Training' }])
    assert.deepEqual((await client.query('select body, link_url from learn_trainings where institution_id = $1', [inst])).rows, [{ body: '', link_url: null }])
    assert.equal((await client.query('select count(*)::int as n from learn_training_groups where institution_id = $1', [inst])).rows[0].n, 0)
    const trained = (await client.query('select person_name, note, cancel_reason from learn_enrolments where institution_id = $1 order by note nulls last', [inst])).rows
    assert.deepEqual(trained, [{ person_name: 'Person', note: 'removed', cancel_reason: null }, { person_name: 'Person', note: null, cancel_reason: 'removed for staging' }])
    assert.equal(invited.length, 1)
    assert.match(invited[0].email, /@staging.invalid$/)
  } finally {
    await client.query('ROLLBACK')
  }
})

// POS rows are seeded without their parents (replica role) and committed first: a foreign key is rechecked when the
// transaction that inserted a row updates it. The anonymiser rolls back; the seed is deleted afterwards.
test('anonymises the people the POS tables hold (NEW-1803)', async () => {
  const seeded = ['pos_guests', 'pos_orders', 'pos_table_orders', 'pos_receipt_emails', 'pos_offline_lost', 'pos_offline_leases']
  await client.query('BEGIN')
  try {
    await client.query('SET LOCAL session_replication_role = replica')
    await client.query(`insert into pos_guests (institution_id, phone_norm, name, email) values ($1, '9876543210', 'Meera Iyer', 'meera@p111.test')`, [inst])
    await client.query(
      `insert into pos_orders (institution_id, outlet_id, channel, business_date, order_no, guest_name, guest_phone, guest_address, promised_at, created_by)
       values ($1, gen_random_uuid(), 'delivery', current_date, 1, 'Meera Iyer', '98765 43210', '12 Lake Road', now(), $2)`,
      [inst, userId],
    )
    await client.query(
      `insert into pos_table_orders (institution_id, outlet_id, table_id, lines, guest_name, ref_hash) values ($1, gen_random_uuid(), gen_random_uuid(), '[{}]', 'Meera', repeat('a', 64))`,
      [inst],
    )
    await client.query(`insert into pos_receipt_emails (institution_id, bill_id, address, requested_by) values ($1, gen_random_uuid(), 'meera@p111.test', $2)`, [inst, userId])
    // Both release reasons of offline billing (NEW-2182).
    await client.query(
      `insert into pos_offline_leases (id, institution_id, outlet_id, register_id, session_id, holder_id, install_id, series_scope, first_seq, status, last_hash, closed_at, released_by, release_reason, released_through)
       values (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $2, gen_random_uuid(), 'E2627', 1, 'released', repeat('0', 64), now(), $2, 'Meera took the till home', 500)`,
      [inst, userId],
    )
    await client.query(`insert into pos_offline_lost (institution_id, lease_id, register_id, series_scope, seq, declared_by, reason) values ($1, gen_random_uuid(), gen_random_uuid(), 'E2627', 1, $2, 'Meera took the till home')`, [inst, userId])
    await client.query('COMMIT')
    await client.query('BEGIN')
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const one = async (table: string, cols: string) => (await client.query(`select ${cols} from ${table} where institution_id = $1`, [inst])).rows
    assert.deepEqual(await one('pos_guests', 'phone_norm'), [])
    assert.deepEqual(await one('pos_orders', 'guest_name, guest_phone, guest_address'), [{ guest_name: 'Guest', guest_phone: '9000000000', guest_address: 'Staging address' }])
    assert.deepEqual(await one('pos_table_orders', 'guest_name'), [{ guest_name: null }])
    assert.deepEqual(await one('pos_receipt_emails', 'address, status'), [{ address: null, status: 'failed' }])
    assert.deepEqual(await one('pos_offline_leases', 'release_reason'), [{ release_reason: 'redacted for staging' }])
    assert.deepEqual(await one('pos_offline_lost', 'reason'), [{ reason: 'redacted for staging' }])
  } finally {
    await client.query('ROLLBACK')
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica')
    for (const t of seeded) await client.query(`delete from ${t} where institution_id = $1`, [inst])
    await client.query('COMMIT')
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
test('replaces what a person typed about a payment: the closing note and the connection name', async () => {
  await client.query('BEGIN')
  try {
    const [{ id: connection }] = (await client.query(
      `insert into payments_connections (institution_id, gateway, mode, label) values ($1, 'stripe', 'test', 'Meera desk') returning id`, [inst],
    )).rows
    const invoice = randomUUID()
    const [{ id: attempt }] = (await client.query(
      `insert into payments_attempts (institution_id, connection_id, mode, kind, invoice_id, amount, currency, token, gateway_ref, state, expires_at)
       values ($1, $2, 'test', 'invoice', $3, 100, 'INR', $4, 'gw_2', 'paid', now()) returning id`, [inst, connection, invoice, randomUUID()],
    )).rows
    await client.query(
      `insert into payments_captures (institution_id, connection_id, attempt_id, gateway, mode, invoice_id, gateway_payment_id, amount, currency, paid_at, method, resolved_at, resolved_by, resolution)
       values ($1, $2, $3, 'stripe', 'test', $4, 'pay_note', 100, 'INR', now(), 'card', now(), $5, 'Refunded to Meera Iyer in cash')`,
      [inst, connection, attempt, invoice, userId],
    )
    await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
    await client.query(sql)
    const one = async (q: string) => (await client.query(q, [connection])).rows
    assert.deepEqual(await one('select label from payments_connections where id = $1'), [{ label: 'Staging connection' }])
    assert.deepEqual(await one('select resolution from payments_captures where connection_id = $1'), [{ resolution: 'redacted for staging' }])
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
