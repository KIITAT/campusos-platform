import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sql } from 'drizzle-orm'
import { AiError, closeAiPool, decideProposal, publishAiPool, setAgent, type ProposalKind } from './ai'
import { AGENT, aiUrl, fixtures, KIND, type Office } from './ai-fixtures.test'
import { authDb, withTenant } from './client'
import * as wf from './workflow'
import type { WfActor } from './workflow'

/** A proposal is approved and carried out as one act, or nothing happens (P2-31b, D2532 to D2537). */
const x = fixtures('aidec')
before(async () => {
  await x.setup()
  publishAiPool(aiUrl)
})
after(async () => {
  await closeAiPool()
  await x.teardown()
})

const code = (c: string, status?: number) => (e: unknown) => {
  const got = e as { code?: string; status?: number }
  return got.code === c && (status === undefined || got.status === status)
}
const approve = (f: Office, who: WfActor, proposalId: string, kind: ProposalKind = x.marking(f.id)) =>
  decideProposal(f.id, who, kind, { proposalId, decision: 'approved' })

/** What the database holds about one proposal: its state, its request's, the decisions and the audit actions. */
async function state(proposalId: string) {
  const [row] = (await authDb.execute(sql`
    select p.status, q.status as request,
           (select count(*)::int from workflow_decisions d where d.request_id = p.request_id) as decisions,
           (select coalesce(array_agg(a.action order by a.action), '{}') from audit_log a where a.entity_id = p.id::text and a.action <> ${KIND + '.proposed'}) as audits
      from ai_proposals p join workflow_requests q on q.id = p.request_id where p.id = ${proposalId}::uuid`)).rows as { status: string; request: string; decisions: number; audits: string[] }[]
  return row!
}
const untouched = async (p: { id: string; record: { id: string } }) => {
  const s = await state(p.id)
  assert.deepEqual([s.status, s.request, s.decisions, await x.isDone(p.record.id)], ['waiting', 'pending', 0, false])
}
/** A promise a test holds open, and one that says the holder got there. */
function gate() {
  let open!: () => void
  let arrive!: () => void
  const opened = new Promise<void>((r) => { open = r })
  const reached = new Promise<void>((r) => { arrive = r })
  return { open, reached, wait: async () => { arrive(); await opened } }
}
async function someoneWaitsForALock() {
  for (let i = 0; i < 200; i++) {
    const [r] = (await authDb.execute(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows
    if ((r!.n as number) > 0) return
    await new Promise((done) => setTimeout(done, 25))
  }
  assert.fail('nobody is waiting for a lock')
}

test('approval carries it out as the approver, once', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  let as: string | undefined
  const kind = x.marking(f.id)
  const out = await approve(f, f.admin, p.id, { ...kind, carryOut: async (actor, command) => { as = actor.id; await kind.carryOut(actor, command) } })
  assert.equal(out.notice, 'Approved and carried out.')
  assert.equal(as, f.admin.id)
  assert.equal(await x.isDone(p.record.id), true)
  const s = await state(p.id)
  assert.deepEqual([s.status, s.request, s.decisions], ['carried_out', 'done', 1])
  assert.deepEqual(s.audits, [`${KIND}.approved`, `${KIND}.carried_out`])
  const by = (await authDb.execute(sql`select actor_id from audit_log where entity_id = ${p.id} and action in (${KIND + '.approved'}, ${KIND + '.carried_out'})`)).rows
  assert.deepEqual(by.map((r) => r.actor_id), [f.admin.id, f.admin.id])
  await assert.rejects(approve(f, f.admin2, p.id), code('already_decided', 409))
})

test('whoever started it cannot approve, and neither can one they delegate to or one without an approver\'s role', async () => {
  const f = await x.office()
  const record = await x.record(5)
  const run = await x.start(f, f.admin)
  await x.say(f, run, [record])
  await x.take(f)
  await x.end(f, run)
  const id = (await x.proposals(f))[0]!.id
  await assert.rejects(approve(f, f.admin, id), code('separation_of_duties', 403))
  // Finance's single-officer mode never lifts it for a proposal: the type has no self check (D2529).
  const [finance] = (await authDb.execute(sql`select to_regclass('public.finance_sod_settings') is not null as there`)).rows
  if (finance!.there) {
    await authDb.execute(sql`insert into finance_sod_settings (institution_id, single_officer) values (${f.id}::uuid, true)`)
    await assert.rejects(approve(f, f.admin, id), code('separation_of_duties', 403))
  }
  await assert.rejects(approve(f, f.clerk, id), (e) => (e as { status?: number }).status === 403)
  await withTenant(f.id, (tx) => tx.execute(sql`
    insert into workflow_delegations (institution_id, delegator_id, delegate_id, starts_on, ends_on, reason, created_by)
    values (${f.id}::uuid, ${f.admin.id}, ${f.clerk.id}, current_date - 1, current_date + 1, 'away for a few days', ${f.admin.id})`))
  await assert.rejects(approve(f, f.clerk, id), (e) => (e as { status?: number }).status === 403)
  await untouched({ id, record })
})

test('a changed record closes it as stale', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  await x.change(p.record.id, 101)
  await assert.rejects(approve(f, f.admin, p.id), code('ai_stale', 409))
  const s = await state(p.id)
  assert.deepEqual([s.status, s.request, s.decisions, await x.isDone(p.record.id)], ['stale', 'withdrawn', 0, false])
  assert.deepEqual(s.audits, [`${KIND}.stale`])
})

test('two people approving at once: one succeeds', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  const held = gate()
  const kind = x.marking(f.id)
  let carried = 0
  const first = approve(f, f.admin, p.id, { ...kind, carryOut: async (a, c) => { carried++; await held.wait(); await kind.carryOut(a, c) } })
  await held.reached
  const second = approve(f, f.admin2, p.id, { ...kind, carryOut: async () => { carried++ } })
  const refused = assert.rejects(second, code('already_decided', 409))
  await someoneWaitsForALock()
  held.open()
  await first
  await refused
  assert.equal(carried, 1)
})

test('a refusing command leaves the proposal open, also when the approver lacks its right', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  for (const refusal of [{ status: 409, code: 'period_closed' }, { status: 403, code: 'forbidden' }]) {
    const error = Object.assign(new Error('the module refused'), refusal)
    const kind = x.marking(f.id)
    // It writes first, so that the test sees the write undone too.
    await assert.rejects(approve(f, f.admin, p.id, { ...kind, carryOut: async (a, c) => { await kind.carryOut(a, c); throw error } }), (e) => e === error)
    await untouched(p)
  }
  const [a] = (await authDb.execute(sql`select array_agg(detail->>'code' order by detail->>'code') as codes from audit_log where entity_id = ${p.id} and action = ${KIND + '.command_refused'}`)).rows
  assert.deepEqual(a!.codes, ['forbidden', 'period_closed'])
})

test('a rule with two steps carries out after the second', async () => {
  const f = await x.office()
  const step = (approver: string) => ({ kind: 'user' as const, approver, slaHours: null, escalateToRole: null })
  await withTenant(f.id, (tx) => wf.setRule(tx, f.id, f.admin, { docType: KIND, minAmountPaise: 0, steps: [step(f.admin.id), step(f.admin2.id)] }))
  const p = await x.waiting(f)
  assert.equal((await approve(f, f.admin, p.id)).notice, 'Approved. The next person can now decide.')
  assert.equal(await x.isDone(p.record.id), false)
  assert.equal((await state(p.id)).status, 'waiting')
  assert.equal((await approve(f, f.admin2, p.id)).notice, 'Approved and carried out.')
  assert.equal(await x.isDone(p.record.id), true)
})

test('refusing needs a reason and runs nothing', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  const refuse = (note?: string) => decideProposal(f.id, f.admin, x.marking(f.id), { proposalId: p.id, decision: 'rejected', note })
  await assert.rejects(refuse(), code('reason_required', 400))
  await untouched(p)
  assert.equal((await refuse('not the right pair')).notice, 'Refused.')
  assert.deepEqual([(await state(p.id)).status, await x.isDone(p.record.id)], ['refused', false])
})

test('another institution\'s proposal does not exist', async () => {
  const [a, b] = [await x.office(), await x.office()]
  const p = await x.waiting(a)
  await assert.rejects(approve(b, b.admin, p.id), (e) => e instanceof AiError && e.status === 404 && e.code === 'no_such_proposal')
  await untouched(p)
})

test('an approval and an intake at the same time both end', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  const run = await x.start(f)
  await x.say(f, run, [p.record, await x.record(2)], 'a newer subject')
  const held = gate()
  const kind = x.marking(f.id)
  // Held between the lock on the proposal and the locks on its records.
  const approval = approve(f, f.admin, p.id, { ...kind, rebuild: async (tx, command) => { await held.wait(); return kind.rebuild(tx, command) } })
  await held.reached
  const intake = x.take(f)
  await someoneWaitsForALock()
  held.open()
  const [a, b] = await Promise.allSettled([approval, intake])
  assert.equal(a.status, 'fulfilled', String((a as PromiseRejectedResult).reason))
  assert.equal(b.status, 'fulfilled', String((b as PromiseRejectedResult).reason))
})

const turn = (f: Office, enabled: boolean) => setAgent(f.id, f.admin, { agent: AGENT, enabled })

test('an agent switched off takes nothing in and nothing can be approved; refusing stays possible', async () => {
  const f = await x.office()
  const [p, q] = [await x.waiting(f), await x.waiting(f)]
  const run = await x.start(f)
  const late = await x.record(3)
  await x.say(f, run, [late])
  await turn(f, false)
  assert.equal(await x.take(f), 0)
  assert.equal((await x.proposals(f)).find((r) => r.subject === late.id)!.status, 'new')
  await assert.rejects(approve(f, f.admin, p.id), code('ai_off', 409))
  await untouched(p)
  const out = await decideProposal(f.id, f.admin, x.marking(f.id), { proposalId: q.id, decision: 'rejected', note: 'the agent was wrong' })
  assert.equal(out.notice, 'Refused.')
  await turn(f, true)
  assert.equal(await x.take(f), 1)
  assert.equal((await approve(f, f.admin, p.id)).notice, 'Approved and carried out.')
})

test('a switch-off at the same moment waits for an approval already under way', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  const held = gate()
  const kind = x.marking(f.id)
  const approval = approve(f, f.admin, p.id, { ...kind, rebuild: async (tx, command) => { await held.wait(); return kind.rebuild(tx, command) } })
  await held.reached
  const off = turn(f, false)
  try {
    await someoneWaitsForALock()
  } finally {
    held.open()
  }
  assert.equal((await approval).notice, 'Approved and carried out.')
  await off
})

test('an approval that starts during a switch-off waits and is refused', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  const held = gate()
  const off = authDb.transaction(async (tx) => {
    await tx.execute(sql`update ai_settings set enabled = false where institution_id = ${f.id}::uuid`)
    await held.wait()
  })
  await held.reached
  const approval = approve(f, f.admin, p.id)
  const refused = assert.rejects(approval, code('ai_off', 409))
  try {
    await someoneWaitsForALock()
  } finally {
    held.open()
  }
  await off
  await refused
  await untouched(p)
})

test('the engine itself refuses to decide a proposal outside its module', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  for (const decision of ['approved', 'rejected'] as const) {
    await assert.rejects(
      withTenant(f.id, (tx) => wf.decide(tx, f.id, f.admin, { requestId: p.requestId, decision, note: 'no, thank you' })),
      code('decide_in_module', 409),
    )
  }
  await untouched(p)
})

test('a command that fails for an unforeseen reason leaves its trace', async () => {
  const f = await x.office()
  const p = await x.waiting(f)
  const boom = new Error('boom')
  const kind = x.marking(f.id)
  await assert.rejects(approve(f, f.admin, p.id, { ...kind, carryOut: async (a, c) => { await kind.carryOut(a, c); throw boom } }), (e) => e === boom)
  // A database error inside the command, which aborts its transaction.
  await assert.rejects(approve(f, f.admin, p.id, { ...kind, carryOut: async () => { await withTenant(f.id, (tx) => tx.execute(sql`select 1/0`)) } }))
  await untouched(p)
  const rows = (await authDb.execute(sql`select actor_id, detail->>'code' as code from audit_log where entity_id = ${p.id} and action = ${KIND + '.command_refused'}`)).rows
  assert.deepEqual(rows, [{ actor_id: f.admin.id, code: 'unexpected' }, { actor_id: f.admin.id, code: 'unexpected' }])
})
