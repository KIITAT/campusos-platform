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
    // A host who is not a user, so that no erasure reaches the row.
    await seed('meetings', { institution_id: `'${inst}'`, host_id: `'nobody'`, url: `'https://zoom.us/j/987654321'` })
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
  const seeded = ['pos_guests', 'pos_orders', 'pos_table_orders', 'pos_receipt_emails', 'pos_offline_lost', 'pos_offline_leases', 'pos_series_skips']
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
    await client.query(`insert into pos_series_skips (institution_id, register_id, series, series_scope, from_seq, to_seq, declared_by, reason) values ($1, gen_random_uuid(), 'bill', '2627', 2, 9, $2, 'Meera restored the server')`, [inst, userId])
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
    assert.deepEqual(await one('pos_series_skips', 'reason'), [{ reason: 'redacted for staging' }])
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

// NEW-2102: every column of the database is judged. It is either listed by the script, with what replaces it, or it is
// in staging-kept-columns.json as holding nothing about a person. Not asked about: created_at, updated_at and the uuids
// of primary and foreign keys. A table outside the schema public is named with its schema.
const read = (name: string) => JSON.parse(readFileSync(join(resolve(import.meta.dirname), name), 'utf8'))
const kept: Record<string, string> = read('staging-kept-columns.json')
// The keys each kept document column holds at any depth; "*" where the keys are ids or names of columns and settings.
const documents: Record<string, string> = read('staging-kept-documents.json')
const catalogue = `
  select case when c.table_schema = 'public' then '' else c.table_schema || '.' end || c.table_name as t,
         c.column_name as c, c.data_type as type, c.udt_name as udt, c.is_generated as generated,
         c.is_nullable as nullable, c.column_default as def, c.is_identity as identity,
         exists (select 1 from pg_constraint o join pg_attribute a on a.attrelid = o.conrelid and a.attnum = any(o.conkey)
                  where o.conrelid = k.oid and o.contype in ('p', 'f') and a.attname = c.column_name) as keyed
    from information_schema.columns c
    join pg_namespace n on n.nspname = c.table_schema
    join pg_class k on k.relname = c.table_name and k.relnamespace = n.oid and k.relkind in ('r', 'p')
   where c.table_schema not in ('pg_catalog', 'information_schema') order by 1, c.ordinal_position`
const structural = (c: Column) => c.c === 'created_at' || c.c === 'updated_at' || (c.type === 'uuid' && c.keyed)
type Column = { t: string; c: string; type: string; udt: string; generated: string; nullable: string; def: string | null; identity: string; keyed: boolean }
type Listed = { t: string; col: string; kind: string }

async function anonymise(): Promise<Listed[]> {
  await client.query(`SET LOCAL campusos.anonymise = 'staging'`)
  await client.query(sql)
  return (await client.query(`select t, unnest(string_to_array(cols, ' ')) as col, kind from staging_columns`)).rows
}

async function rolledBack(run: () => Promise<void>) {
  await client.query('BEGIN')
  try {
    await run()
  } finally {
    await client.query('ROLLBACK')
  }
}

test('every column is judged', async () => {
  await rolledBack(async () => {
    const columns: Column[] = (await client.query(catalogue)).rows
    const listed = await anonymise()
    const isListed = new Set(listed.filter((l) => l.col !== '*').map((l) => `${l.t}.${l.col}`))
    const emptied = new Set(listed.filter((l) => l.col === '*').map((l) => l.t))
    const isKept = new Set(Object.entries(kept).flatMap(([t, cols]) => cols.split(' ').map((c) => `${t}.${c}`)))
    const exists = new Set(columns.map((c) => `${c.t}.${c.c}`))
    const unjudged = columns.filter((c) => !structural(c) && !emptied.has(c.t))
      .map((c) => `${c.t}.${c.c}`).filter((k) => !isListed.has(k) && !isKept.has(k))
    assert.deepEqual(unjudged, [], 'judge these: a line in staging-anonymise.sql, or staging-kept-columns.json')
    assert.deepEqual([...isKept].filter((k) => !exists.has(k)), [], 'kept columns that do not exist')
    assert.deepEqual([...isListed].filter((k) => !exists.has(k)), [], 'listed columns that do not exist')
    assert.deepEqual([...isKept].filter((k) => isListed.has(k)), [], 'both kept and replaced')
  })
})

async function values() {
  const enumFirst = new Map<string, string>((await client.query(`select t.typname, (array_agg(e.enumlabel order by e.enumsortorder))[1] as label from pg_enum e join pg_type t on t.oid = e.enumtypid group by 1`)).rows.map((r: { typname: string; label: string }) => [r.typname, r.label]))
  const value = (c: Column, n: number, mark: boolean): string => {
    // A filler is particular to its column, so that no seeded row points at another.
    const text = mark ? `SENTINEL${n}` : `${c.t}.${c.c}.${n}`
    if (c.t === 'care_requests' && c.c === 'topic') return `'health'`
    // Only an entry made by hand carries a typed reference.
    if (c.t === 'finance_journal_entries' && c.c === 'source_module' && !mark) return `'manual'`
    if (c.t === 'reports_reports' && c.c === 'spec') return `'{"filters":[{"column":"a","op":"eq","value":"${text}"}]}'`
    // Documents whose check asks for a shape.
    if (c.t === 'pos_table_orders' && c.c === 'lines') return `'[{"note":"${text}"}]'`
    if (c.t === 'exam_report_card_templates' && c.c === 'template') return `'{"version":1,"signatory":"${text}"}'`
    if (c.t === 'exam_report_card_versions' && c.c === 'payload') return `'{"format":1,"templateRevision":1,"template":{},"report":{"name":"${text}","attendance":{}}}'`
    if (c.t === 'hr_payslips' && c.c === 'lines') return `'[{"advanceId":"a","label":"${text}"}]'`
    if (c.t === 'charts_definitions' && c.c === 'definition') return `'{"v":1,"title":"${text}"}'`
    if (c.c === 'institution_id' && !mark) return `'${inst}'`
    switch (c.type) {
      case 'uuid': return 'gen_random_uuid()'
      case 'text': case 'character varying': return `'${text}'`
      case 'smallint': case 'integer': case 'bigint': case 'numeric': case 'double precision': return mark ? '7' : String(9000 + n)
      case 'boolean': return mark ? 'true' : 'false'
      case 'date': return `date '1987-06-0${n}'`
      case 'timestamp with time zone': case 'timestamp without time zone': return 'now()'
      case 'time without time zone': return `time '0${n}:00'`
      case 'jsonb': case 'json': return mark ? `'{"a":"${text}","b":[{"c":"${text}"}]}'` : `'{}'`
      case 'bytea': return `convert_to('${text}', 'UTF8')`
      case 'ARRAY': return c.udt === '_text' ? `array['${text}']` : c.udt.startsWith('_int') ? `array[${mark ? 7 : n}]` : `'{}'`
      case 'daterange': return `daterange(date '2026-01-0${n}', date '2026-01-0${n + 1}')`
      case 'xid8': return `'1'`
      case 'USER-DEFINED': return `'${enumFirst.get(c.udt)}'`
      default: throw new Error(`no seed value for ${c.t}.${c.c} (${c.type})`)
    }
  }

  return value
}

// One row per institution, so the seed has one.
const ONE_ROW = ['care_settings', 'fee_letter_settings', 'finance_tds_deductor']

// Two rows in every listed table carry a marker in every listed column. The checks and not-null rules of the seeded
// columns are lifted for the transaction; a check over replaced columns alone is asked again of the result.
test('nothing listed survives', async () => {
  await rolledBack(async () => {
    const columns: Column[] = (await client.query(catalogue)).rows
    await client.query('SAVEPOINT list')
    const listed = await anonymise()
    await client.query('ROLLBACK TO SAVEPOINT list')
    const marked = new Map<string, Set<string>>()
    for (const l of listed) {
      if (!marked.has(l.t)) marked.set(l.t, new Set())
      marked.get(l.t)!.add(l.col)
    }
    const tables = [...marked.keys()].filter((t) => columns.some((c) => c.t === t))
    const checks: { t: string; expr: string; cols: string[] }[] = (await client.query(`
      select k.relname as t, pg_get_expr(o.conbin, o.conrelid) as expr, o.conname as name,
             array(select a.attname::text from pg_attribute a where a.attrelid = o.conrelid and a.attnum = any(o.conkey)) as cols
        from pg_constraint o join pg_class k on k.oid = o.conrelid
       where o.contype = 'c' and o.connamespace = 'public'::regnamespace and k.relname = any($1)`, [tables])).rows
    for (const t of tables) {
      for (const c of (await client.query(`select conname from pg_constraint where contype in ('c', 'f') and conrelid = format('public.%I', $1::text)::regclass`, [t])).rows) {
        await client.query(`alter table "${t}" drop constraint "${c.conname}"`)
      }
    }

    const value = await values()
    await client.query('SET LOCAL session_replication_role = replica')
    for (const t of tables) {
      const own = columns.filter((c) => c.t === t && c.generated === 'NEVER')
      const marks = marked.get(t)!
      for (const c of own.filter((c) => marks.has(c.c) && c.nullable === 'NO')) {
        const pk = (await client.query(`select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indisprimary and i.indrelid = format('public.%I', $1::text)::regclass and a.attname = $2`, [t, c.c])).rowCount
        if (!pk) await client.query(`alter table "${t}" alter column "${c.c}" drop not null`)
      }
      const filled = own.filter((c) => marks.has(c.c) || marks.has('*') || (c.nullable === 'NO' && c.def === null && c.identity === 'NO'))
      for (const n of [1, 2]) {
        await client.query(`insert into "${t}" (${filled.map((c) => `"${c.c}"`).join(', ')}) values (${filled.map((c) => value(c, n, marks.has(c.c))).join(', ')}) on conflict do nothing`)
      }
    }
    await client.query('SET LOCAL session_replication_role = origin')
    // Two rows, so that a replacement which must differ from row to row is seen to.
    const single: string[] = []
    for (const t of tables) if ((await client.query(`select count(*)::int as n from "${t}"`)).rows[0].n < 2) single.push(t)
    assert.deepEqual(single, ONE_ROW, 'tables seeded with fewer than two rows')
    await anonymise()

    const left: string[] = []
    for (const l of listed) {
      const c = columns.find((c) => c.t === l.t && c.c === l.col)
      if (l.col === '*') {
        const all = (await client.query(`select count(*)::int as n from "${l.t}"`)).rows[0].n
        if (all > 0) left.push(`${l.t}: ${all} rows`)
        continue
      }
      if (!c) continue
      const col = `"${l.col}"`
      if (c.nullable === 'NO' && (await client.query(`select 1 from "${l.t}" where ${col} is null`)).rowCount) left.push(`${l.t}.${l.col} is emptied but may not be`)
      const still =
        c.type === 'boolean' ? `${col} is true`
        : ['smallint', 'integer', 'bigint', 'numeric', 'double precision'].includes(c.type) ? `${col} = 7`
        : c.type === 'date' ? `${col} between date '1987-06-01' and date '1987-06-02'`
        : c.type === 'bytea' ? `position(convert_to('SENTINEL', 'UTF8') in ${col}) > 0`
        : c.t === 'care_requests' && c.c === 'topic' ? `${col} = 'health'`
        : c.t === 'attendance_excuses' && c.c === 'kind' ? `${col} = 'medical'`
        : c.type === 'USER-DEFINED' ? 'false'
        : c.udt.startsWith('_int') ? `7 = any(${col})`
        : `lower(${col}::text) like '%sentinel%'`
      const n = (await client.query(`select count(*)::int as n from "${l.t}" where ${still}`)).rows[0].n
      if (n > 0) left.push(`${l.t}.${l.col}`)
    }
    assert.deepEqual(left, [])

    const broken: string[] = []
    for (const k of checks.filter((k) => k.cols.every((c) => marked.get(k.t)!.has(c)))) {
      const n = (await client.query(`select count(*)::int as n from "${k.t}" where not (${k.expr})`)).rows[0].n
      if (n > 0) broken.push(`${k.t}: ${k.expr}`)
    }
    assert.deepEqual(broken, [], 'a replacement value breaks a check')
  })
})

// NEW-2132: a module that is not installed is passed over.
test('runs where modules are not installed', async () => {
  await rolledBack(async () => {
    for (const t of ['documents_signatures', 'documents_sign_requests', 'documents_files', 'hr_staff', 'mentor_leave_applications', 'regulator_student_facts']) {
      await client.query(`drop table ${t} cascade`)
    }
    // Their erasure functions arrive with the modules, so without them there are none.
    for (const m of ['documents', 'hr', 'mentoring', 'regulator']) await client.query(`drop function if exists dpdp_subject.erase_${m.replace('-', '_')}(text)`)
    await anonymise()
  })
})

// A replaced column under a unique index must get values that differ from row to row, or a second row stops the script.
test('a unique index keeps its rows apart', async () => {
  await rolledBack(async () => {
    const listed = await anonymise()
    const differs = (kind: string) => ['unique', 'email', 'acct', 'hex', 'handled', 'null'].includes(kind) || kind.includes('nextval')
    const indexes: { name: string; t: string; cols: string[] }[] = (await client.query(`
      select i.indexrelid::regclass::text as name, k.relname as t,
             array(select a.attname::text from pg_attribute a where a.attrelid = i.indrelid and a.attnum = any(i.indkey)
                   union select a.attname::text from pg_depend d join pg_attribute a on a.attrelid = d.refobjid and a.attnum = d.refobjsubid
                    where d.classid = 'pg_class'::regclass and d.objid = i.indexrelid and d.refobjid = i.indrelid) as cols
        from pg_index i join pg_class k on k.oid = i.indrelid
       where i.indisunique and k.relnamespace = 'public'::regnamespace`)).rows
    const clash = indexes.filter((i) => {
      const replaced = listed.filter((l) => l.t === i.t && i.cols.includes(l.col))
      return replaced.length > 0 && !replaced.some((l) => differs(l.kind))
    })
    assert.deepEqual(clash.map((i) => i.name), [])
  })
})

// A row written past triggers, checks and foreign keys: the given values, and a filler wherever a value is required.
async function seed(t: string, set: Record<string, string>) {
  const columns: Column[] = (await client.query(catalogue)).rows.filter((c: Column) => c.t === t && c.generated === 'NEVER')
  const value = await values()
  const filled = columns.filter((c) => c.c in set || (c.nullable === 'NO' && c.def === null && c.identity === 'NO'))
  for (const c of (await client.query(`select conname from pg_constraint where contype = 'c' and conrelid = $1::regclass`, [t])).rows) {
    await client.query(`alter table "${t}" drop constraint "${c.conname}"`)
  }
  await client.query('SET LOCAL session_replication_role = replica')
  await client.query(`insert into "${t}" (${filled.map((c) => `"${c.c}"`).join(', ')}) values (${filled.map((c) => set[c.c] ?? value(c, 1, false)).join(', ')})`)
  await client.query('SET LOCAL session_replication_role = origin')
}
const only = async (table: string, cols: string) => (await client.query(`select ${cols} from ${table} where institution_id = $1`, [inst])).rows

/** A teacher's file on a diary entry (P2-39 d), written past the guards like the other rows here. */
async function learningFile() {
  await client.query('SET LOCAL session_replication_role = replica')
  const sha = 'b'.repeat(64)
  const doc = (await client.query(`insert into documents_files (institution_id, subject_user_id, kind, scope, title, media_type, body, sha256)
    values ($1, $2, 'attachment', 'learning', 'Asha Verma.pdf', 'application/pdf', 'Asha Verma', $3) returning id`, [inst, userId, sha])).rows[0]!.id
  await client.query(`insert into learn_files (institution_id, post_id, document_id, name, media_type, size_bytes, sha256)
    values ($1, gen_random_uuid(), $2, 'Asha Verma.pdf', 'application/pdf', 10, $3)`, [inst, doc, sha])
  await client.query('SET LOCAL session_replication_role = origin')
}

test('a staging copy holds no learning file and no file name (P2-39 d)', async () => {
  await rolledBack(async () => {
    await learningFile()
    await anonymise()
    assert.equal((await client.query(`select count(*)::int as n from documents_files where scope = 'learning'`)).rows[0].n, 0)
    const [row] = await only('learn_files', 'name, document_id, freed_at, sha256')
    assert.deepEqual([row.name, row.document_id, row.freed_at !== null], ['file', null, true])
    assert.notEqual(row.sha256, 'b'.repeat(64))
  })
})

test('the script also runs where documents is not installed (P2-39 d, NEW-2132)', async () => {
  await rolledBack(async () => {
    await learningFile()
    await client.query('alter table documents_files rename to documents_files_gone')
    await client.query('drop function dpdp_subject.erase_documents(text)')
    await anonymise()
    assert.equal((await only('learn_files', 'name'))[0].name, 'file')
  })
})

test('a staging copy holds no words of material, also of removed material (P2-39 e)', async () => {
  await rolledBack(async () => {
    await client.query('SET LOCAL session_replication_role = replica')
    const space = (await client.query(`insert into learn_spaces (institution_id, kind, title) values ($1, 'training', 'x') returning id`, [inst])).rows[0]!.id
    for (const removed of [null, new Date()]) {
      const unit = (await client.query(`insert into learn_units (institution_id, space_id, title, position, removed_at) values ($1, $2, 'Asha Verma', 1, $3) returning id`, [inst, space, removed])).rows[0]!.id
      await client.query(`insert into learn_items (institution_id, unit_id, kind, title, body, position, removed_at) values ($1, $2, 'page', 'Asha Verma', 'Ask Asha Verma', 1, $3)`, [inst, unit, removed])
      await client.query(`insert into learn_items (institution_id, unit_id, kind, title, body, link_url, position, removed_at) values ($1, $2, 'link', 'Asha Verma', 'By Asha', 'https://a.example/asha', 2, $3)`, [inst, unit, removed])
    }
    await client.query('SET LOCAL session_replication_role = origin')
    await anonymise()
    assert.deepEqual([...new Set((await only('learn_units', 'title')).map((r: { title: string }) => r.title))], ['Unit'])
    const items = await only('learn_items', 'kind, title, body, link_url')
    assert.deepEqual([...new Set(items.map((r: Record<string, string | null>) => [r.kind, r.title, r.body, r.link_url].join('|')))].sort(),
      ['link|Removed for staging||https://example.com/', 'page|Removed for staging|Removed for staging|'])
  })
})

test('the staging copy clears the salt with the content (NEW-2156)', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    await seed('platform_audit_log', { institution_id: i })
    await seed('sensitive_reads', { institution_id: i })
    await anonymise()
    for (const t of ['audit_log', 'platform_audit_log', 'sensitive_reads']) {
      const rows = await only(t, 'salt')
      assert.ok(rows.length > 0, t)
      assert.deepEqual(rows.filter((r: { salt: unknown }) => r.salt !== null), [], t)
    }
  })
})

test('a recorded stock check passes, and typed names are replaced everywhere (NEW-2155, NEW-2157)', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    await seed('finance_asset_events', { institution_id: i, kind: `'verification'`, finding: `'found'`, note: `'R. Sharma'` })
    await seed('fee_payments', { institution_id: i, breakup: `'{"heads":[{"label":"Damage by R. Sharma","chargedPaise":5,"waivedPaise":0}]}'` })
    await seed('finance_accounts', { institution_id: i, code: `'ADV-1'`, name: `'Advance R. Sharma'`, description: `'R. Sharma'`, type: `'asset'` })
    await seed('finance_cost_centers', { institution_id: i, code: `'CC-1'`, name: `'R. Sharma'` })
    await seed('finance_funds', { institution_id: i, code: `'F-1'`, name: `'R. Sharma'` })
    await seed('finance_assets', { institution_id: i, number: `'AST-1'`, name: `'Laptop Asha'` })
    await seed('fee_scholarships', { institution_id: i, code: `'S-1'`, name: `'R. Sharma'` })
    await seed('reports_reports', { institution_id: i, name: `'R. Sharma'`, spec: `'{"filters":[]}'` })
    await anonymise()
    assert.deepEqual(await only('finance_asset_events', 'kind, finding, note'), [{ kind: 'verification', finding: 'found', note: 'redacted for staging' }])
    assert.deepEqual((await only('fee_payments', 'breakup'))[0].breakup, { heads: [{ label: 'redacted', chargedPaise: 5, waivedPaise: 0 }] })
    assert.deepEqual(await only('finance_accounts', 'code, type::text, name, description'), [{ code: 'ADV-1', type: 'asset', name: 'Account ADV-1', description: 'redacted for staging' }])
    assert.deepEqual(await only('finance_cost_centers', 'name'), [{ name: 'Cost centre CC-1' }])
    assert.deepEqual(await only('finance_funds', 'name'), [{ name: 'Fund F-1' }])
    assert.deepEqual(await only('finance_assets', 'name'), [{ name: 'Asset AST-1' }])
    assert.deepEqual(await only('fee_scholarships', 'name'), [{ name: 'Scholarship S-1' }])
    assert.match((await only('reports_reports', 'name'))[0].name, /^Report [0-9a-f]{8}$/)
  })
})

test('titles are replaced and the care records are not copied (NEW-2158)', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const u = `'${userId}'`
    await seed('hr_staff', { institution_id: i, designation: `'Principal'` })
    await seed('hr_employment_changes', { institution_id: i, from_designation: `'Bursar'`, to_designation: `'Principal'` })
    await seed('hr_job_offers', { institution_id: i, designation: `'Principal'` })
    await seed('hr_job_requisitions', { institution_id: i, designation: `'Principal'` })
    await seed('care_counsellors', { institution_id: i, title: `'Head counsellor'` })
    await seed('finance_tds_deductor', { institution_id: i, responsible_designation: `'Bursar'` })
    await seed('fee_letter_settings', { institution_id: i, signatory_title: `'Principal'` })
    const care = ['care_requests', 'care_results', 'care_appointments', 'care_notes', 'care_shared_results']
    for (const t of care) await seed(t, { institution_id: i, ...(t === 'care_requests' && { student_id: u }) })
    for (const t of ['notifications', 'sensitive_reads']) await seed(t, { institution_id: i, module_id: `'care'` })
    await seed('audit_log', { institution_id: i, module_id: `'care'`, actor_id: u })
    await anonymise()
    const titles = [['hr_staff', 'designation'], ['hr_employment_changes', 'from_designation'], ['hr_employment_changes', 'to_designation'], ['hr_job_offers', 'designation'], ['hr_job_requisitions', 'designation'], ['care_counsellors', 'title'], ['finance_tds_deductor', 'responsible_designation'], ['fee_letter_settings', 'signatory_title']]
    for (const [t, c] of titles) assert.deepEqual(await only(t!, `${c} as v`), [{ v: 'redacted for staging' }], `${t}.${c}`)
    for (const t of care) assert.deepEqual(await only(t, '1'), [], t)
    for (const t of ['notifications', 'sensitive_reads', 'audit_log']) assert.deepEqual(await only(t, `module_id`).then((r) => r.filter((x: { module_id: string }) => x.module_id === 'care')), [], t)
  })
})

// NEW-2161: a CHECK over a replaced column still holds for every row it accepted before.
// A value of the form a CHECK asks for, by the name of the column.
const EXAMPLES: [RegExp, string][] = [
  [/_country$/, `'91'`], [/pincode/, `'560001'`], [/nationality|domicile_state/, `'IN'`], [/uan/, `'123456789012'`], [/^pen$|esi_number/, `'1234567890'`], [/upi_vpa/, `'ab@okbank'`],
  [/hash/, `repeat('a', 64)`], [/employee_code|purpose/, `'a reason long enough'`], [/gstin/, `'27AAPFU0939F1ZV'`], [/ifsc/, `'SBIN0001234'`], [/phone/, `'9876543210'`], [/(^|_)pan$/, `'ABCDE1234F'`],
  [/account|apaar_id/, `'123456789012'`], [/sha256|token_hash/, `repeat('a', 64)`], [/email|^address$/, `'a@b.test'`],
  [/^url$/, `'https://meet.google.com/abc-defg-hij'`],
  [/^definition$/, `'{"v":1,"title":"x"}'`], [/^snapshot$/, `'{"format":"cbse_annexure_i_v1"}'`], [/^blocked$/, `'[]'`], [/^(size|size_bytes)$/, '9'],
  [/reason|description|body|memo|challan_ref/, `'a reason long enough'`],
]
test('every check over a replaced column holds after the script', async () => {
  let listed: Listed[] = []
  await rolledBack(async () => { listed = await anonymise() })
  const columns: Column[] = (await client.query(catalogue)).rows
  const replaced = new Set(listed.map((l) => `${l.t}.${l.col}`))
  const emptied = new Set(listed.filter((l) => l.col === '*').map((l) => l.t))
  const checks: { t: string; name: string; expr: string; cols: string[] }[] = (await client.query(`
    select k.relname as t, o.conname as name, pg_get_expr(o.conbin, o.conrelid) as expr,
           array(select a.attname::text from pg_attribute a where a.attrelid = o.conrelid and a.attnum = any(o.conkey)) as cols
      from pg_constraint o join pg_class k on k.oid = o.conrelid
     where o.contype = 'c' and o.connamespace = 'public'::regnamespace order by 1, 2`)).rows
    .filter((k: { t: string; cols: string[] }) => !emptied.has(k.t) && k.cols.some((c) => replaced.has(`${k.t}.${c}`)))
  const value = await values()
  const labels = new Map<string, string[]>((await client.query(`select t.typname, array_agg(e.enumlabel::text order by e.enumsortorder) as l from pg_enum e join pg_type t on t.oid = e.enumtypid group by 1`)).rows.map((r: { typname: string; l: string[] }) => [r.typname, r.l]))
  const candidates = (c: Column, expr: string): string[] => {
    const literals = [...expr.matchAll(/'((?:[^']|'')*)'::(?:text|character varying|bpchar)/g)].map((m) => `'${m[1]}'`)
    const example = c.type === 'uuid' ? undefined : EXAMPLES.find(([name]) => name.test(c.c))?.[1]
    const own =
      c.type === 'boolean' ? ['true', 'false']
      : c.type === 'USER-DEFINED' ? labels.get(c.udt)!.map((l) => `'${l}'`)
      : replaced.has(`${c.t}.${c.c}`) || example ? [...literals, example ?? value(c, 1, true)]
      : ['smallint', 'integer', 'bigint', 'numeric', 'double precision'].includes(c.type) ? ['0', '1', '7', ...[...expr.matchAll(/(?<![\w'])(\d+)(?![\w'])/g)].map((m) => m[1]!)]
      : c.type === 'text' || c.type === 'character varying' ? [...literals, value(c, 1, true)]
      : [value(c, 1, true)]
    return [...new Set([...(c.nullable === 'YES' ? ['NULL'] : []), ...own])]
  }
  // One check of each table at a time, so that the rows made for one are not asked about another.
  const rounds: (typeof checks)[] = []
  for (const k of checks) {
    const round = rounds.find((r) => !r.some((o) => o.t === k.t))
    if (round) round.push(k)
    else rounds.push([k])
  }
  const unseeded: string[] = []
  const broken: string[] = []
  for (const round of rounds) {
    await rolledBack(async () => {
      for (const k of round) {
        for (const c of (await client.query(`select conname from pg_constraint where conrelid = format('public.%I', $1::text)::regclass and contype in ('c', 'f', 'u', 'p', 'x') order by contype = 'p'`, [k.t])).rows) {
          await client.query(`alter table "${k.t}" drop constraint if exists "${c.conname}" cascade`)
        }
        for (const x of (await client.query(`select i.indexrelid::regclass::text as name from pg_index i where i.indisunique and i.indrelid = format('public.%I', $1::text)::regclass`, [k.t])).rows) {
          await client.query(`drop index if exists ${x.name} cascade`)
        }
        const own = columns.filter((c) => c.t === k.t && c.generated === 'NEVER')
        let rows: string[][] = [[]]
        const asked = own.filter((c) => k.cols.includes(c.c))
        for (const c of asked) rows = rows.flatMap((r) => candidates(c, k.expr).map((v) => [...r, v]))
        const filled = own.filter((c) => !k.cols.includes(c.c) && c.nullable === 'NO' && c.def === null && c.identity === 'NO')
        const names = [...asked, ...filled].map((c) => `"${c.c}"`).join(', ')
        await client.query('SET LOCAL session_replication_role = replica')
        let held = 0
        for (const [n, row] of rows.entries()) {
          await client.query('SAVEPOINT row')
          try {
            const at = (await client.query(`insert into "${k.t}" (${names}) values (${[...row, ...filled.map((c) => value(c, (n % 8) + 1, false))].join(', ')}) returning ctid::text as at`)).rows[0].at
            const holds = (await client.query(`select (${k.expr}) is not false as ok from "${k.t}" where ctid = $1::tid`, [at])).rows[0].ok
            if (holds) held++
            else await client.query(`delete from "${k.t}" where ctid = $1::tid`, [at])
          } catch {
            await client.query('ROLLBACK TO SAVEPOINT row')
          }
        }
        await client.query('SET LOCAL session_replication_role = origin')
        const marked = (await client.query(`select count(*)::int as n from "${k.t}" where ${asked.map((c) => `"${c.c}" is not null`).join(' or ')}`)).rows[0].n
        if (held === 0 || marked === 0) unseeded.push(`${k.t}.${k.name}: ${k.expr}`)
      }
      await anonymise()
      for (const k of round) {
        const n = (await client.query(`select count(*)::int as n from "${k.t}" where not (${k.expr})`)).rows[0].n
        if (n > 0) broken.push(`${k.t}.${k.name}: ${k.expr}`)
      }
    })
  }
  assert.deepEqual(unseeded, [], 'give an example value for these in EXAMPLES')
  assert.deepEqual(broken, [], 'a replacement value breaks a check')
})

test('a kept document column names its known keys (NEW-2161)', async () => {
  const columns: Column[] = (await client.query(catalogue)).rows
  const docs = columns.filter((c) => (c.type === 'jsonb' || c.type === 'json') && (kept[c.t] ?? '').split(' ').includes(c.c)).map((c) => `${c.t}.${c.c}`)
  assert.deepEqual(docs.sort(), Object.keys(documents).sort(), 'name the keys in staging-kept-documents.json')
  const unknown: string[] = []
  for (const [name, keys] of Object.entries(documents)) {
    if (keys === '*') continue
    const [t, c] = name.split('.')
    const found = (await client.query(`
      with recursive v(j) as (
        select "${c}"::jsonb from "${t}"
        union all
        select x.value from v, lateral (
          select value from jsonb_each(case when jsonb_typeof(v.j) = 'object' then v.j else '{}' end)
          union all select value from jsonb_array_elements(case when jsonb_typeof(v.j) = 'array' then v.j else '[]' end)) x)
      select distinct k from v, lateral jsonb_object_keys(case when jsonb_typeof(v.j) = 'object' then v.j else '{}' end) k`)).rows
    unknown.push(...found.filter((r: { k: string }) => !keys.split(' ').includes(r.k)).map((r: { k: string }) => `${name}: ${r.k}`))
  }
  assert.deepEqual(unknown, [])
})

test('typed words inside payslip lines, job openings and saved charts are replaced', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    await seed('hr_payslips', { institution_id: i, lines: `'[{"code":"basic","label":"Basic pay","kind":"earning","amountPaise":9},{"advanceId":"a","code":"advance_recovery:a","label":"Advance recovery: for R. Sharma","kind":"deduction","amountPaise":1}]'` })
    await seed('hr_job_openings', { institution_id: i, title: `'Principal'`, description: `'The next Principal'` })
    await seed('charts_definitions', { institution_id: i, definition: `'{"v":1,"title":"Dues of R. Sharma"}'` })
    await anonymise()
    assert.deepEqual((await only('hr_payslips', 'lines'))[0].lines, [
      { code: 'basic', label: 'Component basic', kind: 'earning', amountPaise: 9 },
      { advanceId: 'a', code: 'advance_recovery:a', label: 'Advance recovery', kind: 'deduction', amountPaise: 1 },
    ])
    assert.deepEqual(await only('hr_job_openings', 'title, description'), [{ title: 'redacted for staging', description: 'redacted for staging' }])
    assert.deepEqual(await only('charts_definitions', 'definition'), [{ definition: { v: 1, title: 'redacted' } }])
  })
})

test('a removed audit row takes its link in the chain with it', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    await seed('audit_log', { id: `'00000000-0000-4000-8000-000000000001'`, institution_id: i, module_id: `'care'` })
    await seed('audit_chain', { audit_id: `'00000000-0000-4000-8000-000000000001'`, institution_id: i })
    await anonymise()
    assert.deepEqual((await client.query('select 1 from audit_chain c where c.institution_id = $1 and not exists (select 1 from audit_log a where a.id = c.audit_id)', [inst])).rows, [])
    // The trail still takes new entries.
    await client.query(`insert into audit_log (institution_id, module_id, action, entity, entity_id, reason) values ($1, 'care', 'test', 'x', '1', 'after')`, [inst])
    await client.query(`insert into sensitive_reads (institution_id, module_id, kind, entity, entity_id, purpose) select $1, module_id, kind, entity, entity_id, purpose from sensitive_reads limit 1`, [inst])
    await client.query('set constraints all immediate')
  })
})

test('the chain values are renewed and new rows are still sealed', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const id = '00000000-0000-4000-8000-000000000002'
    // A row without a salt, sealed as the first link of its chain.
    await client.query('SET LOCAL session_replication_role = replica')
    await client.query('delete from audit_chain where institution_id = $1', [inst])
    await client.query(`insert into audit_log (id, institution_id, actor_email, module_id, action, entity, entity_id, reason) values ($1, $2, 'asha@p111.test', 'core', 'old', 'user', '1', 'because')`, [id, inst])
    const sealed = `campusos_audit_hash($2::bytea, a.institution_id::text, 1, a.id, a.at, a.institution_id, a.actor_id, a.module_id, a.action, a.entity, a.entity_id, 'asha@p111.test', 'because', null, null)`
    const genesis = (await client.query('select campusos_audit_genesis($1) as g', [inst])).rows[0].g
    await client.query(`insert into audit_chain (audit_id, institution_id, seq, prev_hash, hash) select a.id, a.institution_id, 1, $2, ${sealed} from audit_log a where a.id = $1`, [id, genesis])
    await seed('platform_audit_log', { institution_id: i, seq: '1000000', prev_hash: `'\\x01'`, hash: `'\\x02'` })
    await seed('sensitive_reads', { institution_id: i, seq: '1000000', prev_hash: `'\\x01'`, hash: `'\\x02'` })
    await anonymise()
    for (const prev of ['c.prev_hash', 'campusos_audit_genesis(c.institution_id::text)']) {
      const same = await client.query(`select 1 from audit_chain c join audit_log a on a.id = c.audit_id where a.id = $1 and c.hash = ${sealed.replace('$2::bytea', prev)}`, [id])
      assert.equal(same.rowCount, 0, prev)
    }
    for (const t of ['platform_audit_log', 'sensitive_reads']) {
      const rows = (await client.query(`select 1 from ${t} where institution_id = $1 and (hash = '\\x02' or prev_hash = '\\x01')`, [inst])).rows
      assert.deepEqual(rows, [], t)
    }
    await client.query(`insert into audit_log (institution_id, module_id, action, entity, entity_id, reason) values ($1, 'core', 'new', 'user', '1', 'after')`, [inst])
    await client.query('set constraints all immediate')
    const last = (await client.query(`
      select c.prev_hash = p.hash as linked,
             c.hash = campusos_audit_hash(c.prev_hash, a.institution_id::text, c.seq, a.id, a.at, a.institution_id, a.actor_id, a.module_id, a.action, a.entity, a.entity_id, a.actor_email, a.reason, a.detail, a.salt) as verifies
        from audit_chain c join audit_log a on a.id = c.audit_id join audit_chain p on p.institution_id = c.institution_id and p.seq = c.seq - 1
       where a.institution_id = $1 and a.action = 'new'`, [inst])).rows
    assert.deepEqual(last, [{ linked: true, verifies: true }])
  })
})

test('further typed words are replaced', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const words = `'Uncle R. Sharma'`
    await seed('hr_job_applicants', { institution_id: i, source: words })
    await seed('hr_pay_components', { institution_id: i, code: `'loan'`, label: words })
    await seed('hr_payslips', { institution_id: i, lines: `'[{"code":"loan","label":"Loan to R. Sharma","kind":"earning","amountPaise":9}]'` })
    await seed('parent_links', { institution_id: i, relation: words })
    await seed('parent_guardian_invites', { institution_id: i, relation: words })
    await seed('projects_projects', { institution_id: i, code: `'PR-1'`, name: words })
    await seed('projects_milestones', { institution_id: i, name: words })
    await seed('crm_teams', { institution_id: i, name: words })
    await seed('fee_bank_accounts', { institution_id: i, label: words })
    await seed('academic_course_equivalences', { institution_id: i, note: words })
    await seed('hr_gratuity_valuations', { institution_id: i, reference: words })
    await seed('finance_journal_entries', { institution_id: i, source_module: `'manual'`, source_ref: words })
    await seed('finance_journal_entries', { institution_id: i, source_module: `'fees'`, source_ref: `'payment:1'` })
    await seed('finance_journal_entries', { institution_id: i, source_module: `'manual'`, source_ref: `'reversal:00000000-0000-4000-8000-000000000001'` })
    await seed('hr_onboarding_templates', { institution_id: i, code: `'T-1'`, name: words, note: words })
    await seed('hr_onboarding_template_activities', { institution_id: i, title: words, owner: words })
    await seed('hr_onboardings', { institution_id: i, template_name: words })
    await seed('hr_onboarding_activities', { institution_id: i, title: words, owner: words })
    await seed('hr_salary_structure_lines', { institution_id: i, code: `'loan'`, label: words })
    await seed('mentor_leave_types', { institution_id: i, name: words })
    await anonymise()
    const columns = [
      ['hr_job_applicants', 'source'], ['hr_pay_components', 'label'], ['parent_links', 'relation'], ['parent_guardian_invites', 'relation'], ['projects_projects', 'name'], ['projects_milestones', 'name'],
      ['crm_teams', 'name'], ['fee_bank_accounts', 'label'], ['academic_course_equivalences', 'note'], ['hr_gratuity_valuations', 'reference'], ['finance_journal_entries', 'source_ref'], ['hr_onboarding_templates', 'name'],
      ['hr_onboarding_templates', 'note'], ['hr_onboarding_template_activities', 'title'], ['hr_onboarding_template_activities', 'owner'], ['hr_onboardings', 'template_name'], ['hr_onboarding_activities', 'title'], ['hr_onboarding_activities', 'owner'],
      ['hr_salary_structure_lines', 'label'], ['mentor_leave_types', 'name'],
    ]
    for (const [t, c] of columns) assert.deepEqual(await only(t!, `${c}`).then((r) => r.filter((x: Record<string, string>) => /Sharma/.test(x[c!]!))), [], `${t}.${c}`)
    assert.deepEqual(await only('hr_pay_components', 'label'), [{ label: 'Component loan' }])
    assert.deepEqual((await only('hr_payslips', 'lines'))[0].lines, [{ code: 'loan', label: 'Component loan', kind: 'earning', amountPaise: 9 }])
    assert.deepEqual(await only('projects_projects', 'name'), [{ name: 'Project PR-1' }])
    const refs = (await only('finance_journal_entries', 'source_ref')).map((r: { source_ref: string }) => r.source_ref)
    assert.ok(refs.includes('payment:1') && refs.includes('reversal:00000000-0000-4000-8000-000000000001'), refs.join())
  })
})

test('grievances, self-check consents and leave type names are not copied', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const id = (n: number) => `00000000-0000-4000-8000-0000000001${n}`
    await seed('helpdesk_cases', { id: `'${id(10)}'`, institution_id: i, kind: `'grievance'`, confidential: 'true' })
    await seed('helpdesk_cases', { id: `'${id(11)}'`, institution_id: i, kind: `'helpdesk'` })
    for (const n of [10, 11]) await seed('helpdesk_messages', { institution_id: i, case_id: `'${id(n)}'` })
    await seed('guardian_consents', { id: `'${id(20)}'`, institution_id: i, purpose: `'care_self_checks'` })
    await seed('guardian_consents', { id: `'${id(21)}'`, institution_id: i, purpose: `'apaar'` })
    const trail = [['helpdesk', 'helpdesk', 10], ['helpdesk', 'helpdesk', 11], ['core', 'guardian_consents', 20], ['core', 'guardian_consents', 21]] as const
    for (const [n, [m, entity, at]] of trail.entries()) {
      await seed('audit_log', { id: `'${id(30 + n)}'`, institution_id: i, module_id: `'${m}'`, entity: `'${entity}'`, entity_id: `'${id(at)}'` })
      await seed('audit_chain', { audit_id: `'${id(30 + n)}'`, institution_id: i, seq: String(1000 + n) })
    }
    await seed('hr_leave_types', { institution_id: i, code: `'MAT'`, name: `'Maternity leave'` })
    await anonymise()
    assert.deepEqual(await only('helpdesk_cases', 'id'), [{ id: id(11) }])
    assert.deepEqual(await only('helpdesk_messages', 'case_id'), [{ case_id: id(11) }])
    assert.deepEqual(await only('guardian_consents', 'purpose'), [{ purpose: 'apaar' }])
    for (const t of ['audit_log', 'audit_chain']) {
      const key = t === 'audit_log' ? 'id' : 'audit_id'
      const left = (await client.query(`select ${key} as id from ${t} where ${key} = any($1) order by 1`, [[30, 31, 32, 33].map(id)])).rows.map((r: { id: string }) => r.id)
      assert.deepEqual(left, [id(31), id(33)], t)
    }
    const [type] = await only('hr_leave_types', 'code, name')
    assert.doesNotMatch(`${type.code} ${type.name}`, /MAT|Maternity/i)
  })
})

// NEW-2330: two gateway refunds on one clearing account keep the rules of their table.
test('two refunds on one clearing account pass the script', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const account = `'00000000-0000-4000-8000-000000000041'`
    for (const reference of ['rf_one', 'rf_two']) {
      await seed('fee_refunds', { institution_id: i, clearing_account_id: account, reference: `'${reference}'`, method: `'upi'` })
    }
    await client.query(`alter table fee_refunds add constraint staging_clearing check (clearing_account_id is null or coalesce(reference, '') ~ '^[!-~]+$') not valid`)
    await anonymise()
    const rows = await only('fee_refunds', 'reference')
    assert.equal(new Set(rows.map((r: { reference: string }) => r.reference)).size, 2)
    for (const r of rows) assert.match(r.reference, /^x-\d+$/)
  })
})

test('payment references at the gateway and connection settings are replaced', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const connection = `'00000000-0000-4000-8000-000000000042'`
    const own = { institution_id: i, connection_id: connection, mode: `'test'`, gateway: `'stripe'` }
    await seed('payments_connections', { institution_id: i, id: connection, mode: `'test'`, gateway: `'stripe'`, settings: `'{"keyId":"rzp_one"}'` })
    await seed('payments_attempts', { institution_id: i, connection_id: connection, mode: `'test'`, gateway_ref: `'order_one'` })
    await seed('payments_captures', { ...own, attempt_id: 'NULL', gateway_payment_id: `'pay_one'` })
    await anonymise()
    for (const [t, c] of [['payments_attempts', 'gateway_ref'], ['payments_captures', 'gateway_payment_id'], ['payments_connections', 'settings::text']]) {
      const [r] = await only(t!, `${c} as v`)
      assert.doesNotMatch(r.v, /order_one|pay_one|rzp_one/, `${t}.${c}`)
    }
  })
})

test('more typed names in staff pay, leave and hostel records are replaced', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    await seed('hr_leave_policies', { institution_id: i, code: `'MAT-KAVYA'`, name: `'Maternity policy, Kavya Rao'` })
    await seed('hr_expense_claim_lines', { institution_id: i, category: `'Surgery of Kavya Rao'` })
    await seed('hr_salary_structures', { institution_id: i, code: `'ST-1'`, name: `'Salary of Kavya Rao'` })
    await seed('hostel_condition_checks', { institution_id: i, item: `'Chair of Kavya Rao'` })
    await anonymise()
    for (const [t, c] of [['hr_leave_policies', 'code'], ['hr_leave_policies', 'name'], ['hr_expense_claim_lines', 'category'], ['hr_salary_structures', 'name'], ['hostel_condition_checks', 'item']]) {
      const [r] = await only(t!, `${c} as v`)
      assert.doesNotMatch(r.v, /kavya|maternity/i, `${t}.${c}`)
    }
    assert.equal((await only('hr_salary_structures', 'name'))[0].name, 'Structure ST-1')
  })
})

test('stored requests are not copied, and bill snapshot values are new', async () => {
  await rolledBack(async () => {
    const i = `'${inst}'`
    const tables = ['attendance', 'fee', 'learn', 'pos', 'projects'].map((p) => `${p}_idempotency_keys`)
    for (const t of tables) await seed(t, { institution_id: i })
    await seed('pos_bills', { institution_id: i, snapshot_hash: `repeat('a', 64)` })
    await anonymise()
    for (const t of tables) assert.deepEqual(await only(t, '1'), [], t)
    assert.notEqual((await only('pos_bills', 'snapshot_hash'))[0].snapshot_hash, 'a'.repeat(64))
  })
})
