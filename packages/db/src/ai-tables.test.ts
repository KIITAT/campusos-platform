import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import type { Client } from 'pg'
import './env'

const pg = createRequire(import.meta.url)('pg') as typeof import('pg')

/**
 * The assistant's three tables and the rules the database itself keeps on them (P2-31b, D2525 to D2531, D2538, D2539).
 * Everything the assistant does here is done signed in as campusos_ai.
 */
const AGENT = 'test_agent'
const KIND = `ai_${AGENT}`
const DIGEST = 'a'.repeat(64)
const aiUrl = process.env.AI_DATABASE_URL ?? (() => {
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'campusos_ai'
  u.password = 'campusos_ai'
  return u.href
})()

let owner: Client
let app: Client
let ai: Client
interface Side { id: string; admin: string; run: string }
let a: Side
let b: Side
let n = 0

async function side(slug: string): Promise<Side> {
  const id = (await owner.query<{ id: string }>(`insert into institutions (slug, name) values ($1, $1) returning id::text as id`, [slug])).rows[0]!.id
  const admin = (await owner.query<{ id: string }>(`insert into users (id, email, institution_id, role, name) values (gen_random_uuid()::text, $1, $2, 'institution_admin', 'Admin') returning id`, [`admin@${slug}.test`, id])).rows[0]!.id
  const run = (await owner.query<{ id: string }>(`insert into ai_runs (institution_id, agent, trigger_kind, started_by, code_version) values ($1, $2, 'person', $3, 'test/1') returning id::text as id`, [id, AGENT, admin])).rows[0]!.id
  return { id, admin, run }
}

before(async () => {
  owner = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  app = new pg.Client({ connectionString: process.env.DATABASE_URL })
  ai = new pg.Client({ connectionString: aiUrl })
  for (const c of [owner, app, ai]) await c.connect()
  await owner.query(`insert into workflow_doc_types (doc_type, module_id, label, mandatory, decide_in_module) values ($1, 'core', 'Test proposals', true, true) on conflict do nothing`, [KIND])
  await owner.query(`delete from institutions where slug in ('aitab-a', 'aitab-b', 'aitab-c')`)
  a = await side('aitab-a')
  b = await side('aitab-b')
})
after(async () => {
  await owner?.query(`delete from institutions where slug in ('aitab-a', 'aitab-b', 'aitab-c')`)
  await owner?.query(`delete from workflow_doc_types where doc_type = $1`, [KIND])
  for (const c of [ai, app, owner]) await c?.end()
})

/** One statement in a transaction of one institution; the error, or the result. Commits unless told not to. */
async function inTenant(c: Client, institutionId: string, q: string, values: unknown[] = [], keep = true): Promise<{ code?: string; constraint?: string; rows: Record<string, unknown>[]; rowCount: number }> {
  await c.query('begin')
  try {
    await c.query(`select set_config('app.institution_id', $1, true)`, [institutionId])
    const r = await c.query(q, values)
    await c.query(keep ? 'commit' : 'rollback')
    return { rows: r.rows, rowCount: r.rowCount ?? 0 }
  } catch (e) {
    await c.query('rollback')
    const x = e as { code?: string; constraint?: string }
    return { code: x.code, constraint: x.constraint, rows: [], rowCount: 0 }
  }
}

const INSERT = `insert into ai_proposals (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version)
                values ($1, $2, $3, $4, '[{"x":1}]', $5, '{"x":1}', 'because', 'test/1') on conflict do nothing`
const proposal = (s: Side, over: Partial<{ institution: string; run: string; kind: string; subject: string; digest: string }> = {}) =>
  [over.institution ?? s.id, over.run ?? s.run, over.kind ?? KIND, over.subject ?? 's', over.digest ?? DIGEST]
const nextDigest = () => (++n).toString(16).padStart(64, '0')
const switchOn = (s: Side, on: boolean) => owner.query(
  `insert into ai_settings (institution_id, agent, enabled, updated_by) values ($1, $2, $3, $4)
   on conflict (institution_id, agent) do update set enabled = excluded.enabled`, [s.id, AGENT, on, s.admin])
const count = async (q: string, values: unknown[]) => (await owner.query<{ n: number }>(q, values)).rows[0]!.n

/** A proposal that waits for approval, as intake leaves it: a request of its own, then the proposal points to it. */
async function waiting(s: Side): Promise<{ id: string; request: string }> {
  await switchOn(s, true)
  const digest = nextDigest()
  assert.equal((await inTenant(ai, s.id, INSERT, proposal(s, { digest }))).code, undefined)
  const id = (await owner.query<{ id: string }>(`select id::text as id from ai_proposals where institution_id = $1 and inputs_digest = $2`, [s.id, digest])).rows[0]!.id
  const request = (await owner.query<{ id: string }>(
    `insert into workflow_requests (institution_id, doc_type, doc_id, fingerprint, amount_paise, steps, creator_id, title, link)
     values ($1, $2, $3, $4, 0, '[{"kind":"role","approver":"institution_admin"}]', $5, 'Test proposal', '/m/core') returning id::text as id`,
    [s.id, KIND, id, digest, s.admin])).rows[0]!.id
  assert.equal((await inTenant(app, s.id, `update ai_proposals set status = 'waiting', request_id = $1 where id = $2`, [request, id])).rowCount, 1)
  return { id, request }
}

test('a proposal needs the switch on and a running run', async () => {
  const refused = async (values: unknown[], as = a.id) => assert.equal((await inTenant(ai, as, INSERT, values)).code, '42501', JSON.stringify(values))
  await refused(proposal(a, { digest: nextDigest() })) // no setting at all
  await switchOn(a, false)
  await refused(proposal(a, { digest: nextDigest() }))
  await switchOn(a, true)
  await refused(proposal(a, { kind: 'ai_other_agent', digest: nextDigest() }))
  await refused(proposal(a, { digest: nextDigest() }), b.id) // A's run while the session is B
  await refused(proposal(a, { institution: b.id, digest: nextDigest() })) // a row of B with A's run
  await owner.query(`update ai_runs set status = 'finished', finished_at = now() where id = $1`, [a.run])
  await refused(proposal(a, { digest: nextDigest() }))
  await owner.query(`update ai_runs set status = 'running', finished_at = null where id = $1`, [a.run])
  assert.equal((await inTenant(ai, a.id, INSERT, proposal(a, { digest: nextDigest() }))).code, undefined)
})

test('the same proposal twice is one row, and one that was thrown out may be made again', async () => {
  await switchOn(a, true)
  const digest = nextDigest()
  const rows = `select count(*)::int as n from ai_proposals where institution_id = $1 and inputs_digest = $2`
  const audits = `select count(*)::int as n from audit_log where institution_id = $1 and detail->>'inputsDigest' = $2`
  for (let i = 0; i < 2; i++) assert.equal((await inTenant(ai, a.id, INSERT, proposal(a, { digest }))).code, undefined)
  assert.equal(await count(rows, [a.id, digest]), 1)
  assert.equal(await count(audits, [a.id, digest]), 1)
  await owner.query(`update ai_proposals set status = 'invalid', closed_at = now() where institution_id = $1 and inputs_digest = $2`, [a.id, digest])
  assert.equal((await inTenant(ai, a.id, INSERT, proposal(a, { digest }))).code, undefined)
  assert.equal(await count(rows, [a.id, digest]), 2)
})

test('a proposal always brings its audit row', async () => {
  await switchOn(a, true)
  const digest = nextDigest()
  const found = `select a.actor_id, a.actor_email, a.action, a.reason, a.detail, (select count(*)::int from audit_chain c where c.audit_id = a.id) as sealed
                   from audit_log a where a.institution_id = $1 and a.detail->>'inputsDigest' = $2`
  assert.equal((await inTenant(ai, a.id, INSERT, proposal(a, { digest }))).code, undefined)
  const [row] = (await owner.query(found, [a.id, digest])).rows
  assert.deepEqual([row.actor_id, row.actor_email, row.action, row.reason, row.detail.startedBy, row.sealed], [null, `ai:${AGENT}`, `${KIND}.proposed`, 'because', a.admin, 1])

  const lost = nextDigest()
  assert.equal((await inTenant(ai, a.id, INSERT, proposal(a, { digest: lost }), false)).code, undefined)
  assert.equal((await owner.query(found, [a.id, lost])).rowCount, 0)
  assert.equal(await count(`select count(*)::int as n from ai_proposals where institution_id = $1 and inputs_digest = $2`, [a.id, lost]), 0)
})

test('what was proposed cannot be changed, added or deleted by the application', async () => {
  const p = await waiting(a)
  const change = () => inTenant(app, a.id, `update ai_proposals set reason = 'x' where id = $1`, [p.id])
  const add = () => inTenant(app, a.id, INSERT, proposal(a, { digest: nextDigest() }))
  const remove = () => inTenant(app, a.id, `delete from ai_proposals where id = $1`, [p.id])
  assert.equal((await change()).constraint, 'ai_proposal_fixed')
  assert.equal((await add()).code, '42501')
  assert.equal((await remove()).code, '42501')
  // As the web's migrate leaves it until part d: the application holds every right on the table. Only this table, so
  // that the rights other migrations took back stay taken.
  await owner.query('grant select, insert, update, delete on ai_proposals to campusos_app')
  try {
    assert.equal((await change()).constraint, 'ai_proposal_fixed')
    assert.equal((await add()).code, '42501') // no policy adds a row
    assert.equal((await remove()).rowCount, 0) // and none deletes one
  } finally {
    await owner.query('revoke insert, delete on ai_proposals from campusos_app')
  }
})

test('carried out needs a finished approval, and a closed proposal stays closed', async () => {
  const p = await waiting(a)
  const move = (status: string) => inTenant(app, a.id, `update ai_proposals set status = $1, closed_at = now() where id = $2`, [status, p.id])
  assert.equal((await move('carried_out')).constraint, 'ai_proposal_unapproved')
  assert.equal((await move('refused')).rowCount, 1)
  assert.equal((await move('waiting')).constraint, 'ai_proposal_state')
})

test('a proposal cannot point to the request of another institution', async () => {
  const theirs = await waiting(b)
  await switchOn(a, true)
  const digest = nextDigest()
  await inTenant(ai, a.id, INSERT, proposal(a, { digest }))
  const got = await inTenant(app, a.id, `update ai_proposals set status = 'waiting', request_id = $1 where inputs_digest = $2`, [theirs.request, digest])
  assert.equal(got.code, '23503')
})

test('the assistant login reads no proposal, no user and nobody\'s name, and changes nothing it proposed', async () => {
  const p = await waiting(a)
  for (const q of [
    'select * from users', 'select * from ai_proposals', 'select id from ai_proposals', 'select updated_by from ai_settings', 'select started_by from ai_runs',
    `update ai_proposals set status = 'refused'`, 'delete from ai_proposals', 'truncate ai_proposals',
    `update ai_settings set enabled = true`, `update ai_runs set status = 'running'`,
    'select * from workflow_requests', `update workflow_requests set status = 'approved'`,
    `insert into workflow_decisions (institution_id, request_id, step, decision, decided_by) values ('${a.id}', '${p.request}', 1, 'approved', '${a.admin}')`,
    'select * from audit_log', `insert into audit_log (institution_id, actor_email, module_id, action, entity, entity_id, reason) values ('${a.id}', 'x', 'core', 'x', 'x', 'x', 'x')`,
  ]) assert.equal((await inTenant(ai, a.id, q)).code, '42501', q)
  // The one thing it may not choose: the state, the request or the id of what it adds.
  for (const column of ['status', 'request_id', 'id', 'closed_at', 'created_at']) {
    const q = `insert into ai_proposals (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version, ${column})
               values ('${a.id}', '${a.run}', '${KIND}', 's', '[]', '${nextDigest()}', '{}', 'because', 'test/1', default)`
    assert.equal((await inTenant(ai, a.id, q)).code, '42501', column)
  }
  // It sees the switch and the runs of its own institution only.
  assert.deepEqual((await inTenant(ai, a.id, 'select distinct institution_id::text as i from ai_runs')).rows, [{ i: a.id }])
})

test('one run can add at most 1000 proposals', async () => {
  const c = await side('aitab-c')
  await switchOn(c, true)
  const many = (from: number, to: number) => inTenant(ai, c.id, `
    insert into ai_proposals (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version)
    select $1::uuid, $2::uuid, $3, 's', '[]', lpad(to_hex(g), 64, '0'), '{}', 'because', 'test/1' from generate_series($4::int, $5::int) g`, [c.id, c.run, KIND, from, to])
  assert.equal((await many(1, 1001)).constraint, 'ai_proposal_limit')
  assert.equal((await many(1, 1000)).code, undefined)
  assert.equal((await many(1001, 1001)).constraint, 'ai_proposal_limit')
  assert.equal(await count('select count(*)::int as n from ai_proposals where institution_id = $1', [c.id]), 1000)
})
