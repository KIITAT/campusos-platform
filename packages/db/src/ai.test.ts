import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { like, sql } from 'drizzle-orm'
import { agentState, AiError, closeAiPool, digestOf, endRun, intake, publishAiPool, setAgent, withAi, type ProposalKind } from './ai'
import { authDb, withTenant } from './client'
import { auditLog } from './audit'
import { fixtures } from './ai-fixtures.test'
import * as wf from './workflow'
import { institutions, users } from './schema'
import type { WfActor } from './workflow'

const PREFIX = 'aipool'
const AGENT = 'test_agent'
const aiUrl = process.env.AI_DATABASE_URL ?? (() => {
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'campusos_ai'
  u.password = 'campusos_ai'
  return u.href
})()

let n = 0
interface Fixture { id: string; admin: WfActor; clerk: WfActor }
async function fixture(): Promise<Fixture> {
  const [i] = await authDb.insert(institutions).values({ slug: `${PREFIX}-${++n}`, name: `ai ${n}`, allowedEmailDomains: [] }).returning({ id: institutions.id })
  const make = async (name: string, role: 'institution_admin' | 'accounts_staff'): Promise<WfActor> => {
    const email = `${name}@${PREFIX}${n}.test`
    const [u] = await authDb.insert(users).values({ email, institutionId: i!.id, role, name }).returning({ id: users.id })
    return { id: u!.id, email, role }
  }
  return { id: i!.id, admin: await make('admin', 'institution_admin'), clerk: await make('clerk', 'accounts_staff') }
}
const codeIs = (code: string) => (e: unknown) => e instanceof AiError && e.code === code

before(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${PREFIX}-%`))
  publishAiPool(aiUrl)
})
after(async () => {
  await closeAiPool()
  await authDb.delete(institutions).where(like(institutions.slug, `${PREFIX}-%`))
})

test('without a pool the feature says it is not set up', async () => {
  const f = await fixture()
  await closeAiPool()
  try {
    await assert.rejects(withAi(f.id, async () => 1), codeIs('ai_not_set_up'))
  } finally {
    publishAiPool(aiUrl)
  }
})

test('withAi runs as the assistant\'s login in one institution', async () => {
  const [a, b] = [await fixture(), await fixture()]
  for (const f of [a, b]) {
    const [r] = (await withAi(f.id, (ai) => ai.execute(sql`select current_user as who, current_setting('app.institution_id') as i`))).rows
    assert.deepEqual(r, { who: 'campusos_ai', i: f.id })
  }
})

test('the switch is off until an administrator turns it on', async () => {
  const f = await fixture()
  const state = () => withTenant(f.id, (tx) => agentState(tx, AGENT))
  assert.deepEqual(await state(), { ready: true, enabled: false, updatedBy: null })
  await assert.rejects(setAgent(f.id, f.clerk, { agent: AGENT, enabled: true }), codeIs('forbidden'))
  await setAgent(f.id, f.admin, { agent: AGENT, enabled: true })
  assert.deepEqual(await state(), { ready: true, enabled: true, updatedBy: f.admin.id })
  const rows = await authDb.select({ action: auditLog.action, by: auditLog.actorId }).from(auditLog).where(sql`${auditLog.institutionId} = ${f.id}::uuid`)
  assert.deepEqual(rows, [{ action: 'ai.switched_on', by: f.admin.id }])
})

test('a login that lost its rights reads as not set up', async () => {
  const undo = new Error('undo')
  await assert.rejects(authDb.transaction(async (tx) => {
    await tx.execute(sql`revoke insert on ai_proposals from campusos_ai`)
    assert.equal((await agentState(tx, AGENT)).ready, false)
    throw undo
  }), (e) => e === undo)
})

test('the digest ignores key order and nothing else', () => {
  assert.equal(digestOf({ a: 1, b: [2, 3] }), digestOf({ b: [2, 3], a: 1 }))
  assert.notEqual(digestOf([2, 3]), digestOf([3, 2]))
  assert.match(digestOf(null), /^[0-9a-f]{64}$/)
})

const x = fixtures('airun')
before(x.setup)
after(x.teardown)
const request = async (institutionId: string, id: string) =>
  (await authDb.execute(sql`select creator_id, doc_id, status, amount_paise::int as amount from workflow_requests where institution_id = ${institutionId}::uuid and id = ${id}::uuid`)).rows[0]

test('a run needs the switch, and only one runs at a time', async () => {
  const f = await x.office(false)
  await assert.rejects(x.start(f), codeIs('ai_off'))
  await setAgent(f.id, f.admin, { agent: 'test_agent', enabled: true })
  const first = await x.start(f)
  await assert.rejects(x.start(f), codeIs('ai_running'))
  await authDb.execute(sql`update ai_runs set created_at = now() - interval '2 hours' where id = ${first}::uuid`)
  const second = await x.start(f)
  assert.notEqual(second, first)
  const [old] = (await authDb.execute(sql`select status, outcome from ai_runs where id = ${first}::uuid`)).rows
  assert.deepEqual(old, { status: 'failed', outcome: 'stopped' })
})

test('the starter is the creator of the request', async () => {
  const f = await x.office()
  const r = await x.record(500)
  const run = await x.start(f, f.admin)
  await x.say(f, run, [r])
  assert.equal(await x.take(f), 1)
  const [p] = await x.proposals(f)
  assert.equal(p!.status, 'waiting')
  assert.deepEqual(await request(f.id, p!.requestId!), { creator_id: f.admin.id, doc_id: p!.id, status: 'pending', amount: 500 })
  const inbox = (who: WfActor) => withTenant(f.id, async (tx) => (await wf.inbox(tx, f.id, who)).map((row) => row.requestId))
  assert.deepEqual(await inbox(f.admin), [])
  assert.deepEqual(await inbox(f.admin2), [p!.requestId])
})

test('a proposal that disagrees with the records is not sent for approval', async () => {
  const f = await x.office()
  const run = await x.start(f)
  const r = await x.record(500)
  await x.say(f, run, [r], 'lied', [{ ...r, amount: 5 }])
  // A digest of the true rows over a lowered amount, written by hand with the assistant's login.
  const true_ = await x.record(700)
  const command = { ids: [true_.id] }
  await withAi(f.id, (ai) => ai.execute(sql`
    insert into ai_proposals (institution_id, run_id, kind, subject, inputs, inputs_digest, command, reason, code_version)
    values (${f.id}::uuid, ${run}::uuid, 'ai_test_agent', 'forged', ${JSON.stringify([{ ...true_, amount: 1 }])}::jsonb,
            ${digestOf({ inputs: [true_], command })}, ${JSON.stringify(command)}::jsonb, 'because', 'test/1')`))
  assert.equal(await x.take(f), 0)
  const all = await x.proposals(f)
  assert.deepEqual(all.map((p) => [p.status, p.requestId]), [['invalid', null], ['invalid', null]])
  const audits = await authDb.select({ action: auditLog.action }).from(auditLog).where(sql`${auditLog.institutionId} = ${f.id}::uuid and ${auditLog.action} = 'ai_test_agent.invalid'`)
  assert.equal(audits.length, 2)
})

test('a newer proposal replaces the older one, for the same subject or a shared record', async () => {
  const f = await x.office()
  const [one, two, three] = [await x.record(1), await x.record(2), await x.record(3)]
  let run = await x.start(f)
  await x.say(f, run, [one, two], 'first')
  await x.say(f, run, [three], 'other')
  assert.equal(await x.take(f), 2)
  await x.end(f, run)
  run = await x.start(f)
  await x.say(f, run, [two], 'second') // another subject, the same record
  await x.change(three.id, 30)
  await x.say(f, run, [{ ...three, amount: 30 }], 'other')
  assert.equal(await x.take(f), 2)
  const all = await x.proposals(f)
  assert.deepEqual(all.map((p) => [p.subject, p.status]).sort(), [['first', 'withdrawn'], ['other', 'waiting'], ['other', 'withdrawn'], ['second', 'waiting']])
  for (const p of all) assert.equal((await request(f.id, p.requestId!))!.status, p.status === 'withdrawn' ? 'withdrawn' : 'pending')
})

test('a proposal left by a crashed run is taken in by the next, in the first starter\'s name', async () => {
  const f = await x.office()
  const run = await x.start(f, f.clerk)
  await x.say(f, run, [await x.record(9)])
  await withTenant(f.id, (tx) => endRun(tx, run, 'failed', 'crashed'))
  await x.start(f, f.admin)
  assert.equal(await x.take(f), 1)
  const [p] = await x.proposals(f)
  assert.equal((await request(f.id, p!.requestId!))!.creator_id, f.clerk.id)
})

test('the 101st proposal waits for the next intake', async () => {
  const f = await x.office()
  const run = await x.start(f)
  for (let i = 0; i < 101; i++) await x.say(f, run, [await x.record(1)])
  assert.equal(await x.take(f), 100)
  assert.equal((await x.proposals(f)).filter((p) => p.status === 'new').length, 1)
  assert.equal(await x.take(f), 1)
  assert.equal((await x.proposals(f)).filter((p) => p.status === 'waiting').length, 101)
})

test('one proposal that cannot be read does not stop the others', async () => {
  const f = await x.office()
  let run = await x.start(f)
  const old = await x.record(11)
  await x.say(f, run, [old])
  assert.equal(await x.take(f), 1)
  await x.end(f, run)
  run = await x.start(f)
  const [bad, broken, good] = [await x.record(13), await x.record(14), await x.record(15)]
  for (const r of [bad, broken, good]) await x.say(f, run, [r])
  const amounts = (p: { inputs: unknown[] }) => (p.inputs as { amount: number }[])[0]!.amount
  const kind: ProposalKind = {
    ...x.kind,
    title: (p) => { if (amounts(p) === 13) throw new TypeError('no title'); return 'Mark' },
    rebuild: async (tx, command) => {
      if ((command.ids as string[])[0] === broken.id) await tx.execute(sql`select 1/0`)
      return x.kind.rebuild(tx, command)
    },
    // The waiting proposal no longer fits this version of its agent.
    touches: (command) => { if ((command.ids as string[])[0] === old.id) throw new TypeError('old shape'); return x.kind.touches(command) },
  }
  assert.equal(await withTenant(f.id, (tx) => intake(tx, f.id, kind)), 1)
  const status = Object.fromEntries((await x.proposals(f)).map((p) => [p.subject, p.status]))
  assert.deepEqual(status, { [old.id]: 'waiting', [bad.id]: 'invalid', [broken.id]: 'invalid', [good.id]: 'waiting' })
  const audits = (await authDb.execute(sql`select count(*)::int as n from audit_log where institution_id = ${f.id}::uuid and action = 'ai_test_agent.invalid'`)).rows
  assert.equal(audits[0]!.n, 2)
})

test('trouble in the database is not taken for a bad proposal', async () => {
  const f = await x.office()
  const run = await x.start(f)
  await x.say(f, run, [await x.record(1)])
  const busy = Object.assign(new Error('deadlock detected'), { code: '40P01' })
  const kind: ProposalKind = { ...x.kind, rebuild: async () => { throw busy } }
  await assert.rejects(withTenant(f.id, (tx) => intake(tx, f.id, kind)), (e) => e === busy)
  assert.equal((await x.proposals(f))[0]!.status, 'new')
})

test('a lost idle connection of the assistant does not end the process (NEW-2053)', async () => {
  const f = await fixture()
  await withAi(f.id, (ai) => ai.execute(sql`select 1`))
  const lost = new Promise<unknown>((done) => {
    const watch = (e: unknown) => done(e)
    process.once('uncaughtException', watch)
    setTimeout(() => { process.removeListener('uncaughtException', watch); done(null) }, 500)
  })
  await authDb.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'campusos-ai' and datname = current_database()`)
  assert.equal(await lost, null)
  await withAi(f.id, (ai) => ai.execute(sql`select 1`))
})
