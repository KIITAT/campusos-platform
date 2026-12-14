import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, withTenant } from './client'
import { institutions, users } from './schema'
import * as wf from './workflow'

/**
 * The workflow engine (P2-01, decisions 526 to 555): rules, approvers,
 * delegation, requests, decisions, the gated one-shot acts and the inbox.
 */

const PREFIX = 'wfl'
let n = 0

const codeIs = (code: string, status?: number) => (e: unknown) =>
  e instanceof wf.WorkflowError && e.code === code && (status === undefined || e.status === status)

type Who = { id: string; email: string; role: string }
interface Fixture {
  id: string
  admin: Who
  admin2: Who
  hod: Who
  clerk: Who
  teacher: Who
  student: Who
}

async function fixture(): Promise<Fixture> {
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: `${PREFIX}-${++n}`, name: `wf ${n}`, allowedEmailDomains: [] })
    .returning({ id: institutions.id })
  const make = async (name: string, role: 'institution_admin' | 'hod' | 'accounts_staff' | 'faculty' | 'student'): Promise<Who> => {
    const email = `${name}@${PREFIX}${n}.test`
    const [u] = await authDb.insert(users).values({ email, institutionId: i!.id, role, name }).returning({ id: users.id })
    return { id: u!.id, email, role }
  }
  return {
    id: i!.id,
    admin: await make('admin', 'institution_admin'),
    admin2: await make('admin2', 'institution_admin'),
    hod: await make('hod', 'hod'),
    clerk: await make('clerk', 'accounts_staff'),
    teacher: await make('teacher', 'faculty'),
    student: await make('student', 'student'),
  }
}

const inst = <T>(f: Fixture, fn: (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<T>) => withTenant(f.id, fn)
const step = (kind: wf.ApproverKind, approver: string, extra: Partial<wf.StepDef> = {}) => ({ kind, approver, slaHours: null, escalateToRole: null, ...extra })

before(async () => {
  await authDb.execute(sql`
    insert into workflow_doc_types (doc_type, module_id, label, mandatory, self_check) values
      ('test_doc', 'finance', 'Test document', false, null),
      ('test_must', 'finance', 'Mandatory test document', true, null)
    on conflict (doc_type) do update set mandatory = excluded.mandatory, self_check = excluded.self_check, label = excluded.label`)
})

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${PREFIX}-%`))
  await authDb.execute(sql`delete from workflow_doc_types where doc_type in ('test_doc', 'test_must')`)
})

test('the rule is the greatest threshold not above the amount', async () => {
  const f = await fixture()
  await inst(f, async (tx) => {
    await wf.setRule(tx, f.id, f.admin, { docType: 'test_doc', minAmountPaise: 0, steps: [step('role', 'hod')] })
    await wf.setRule(tx, f.id, f.admin, { docType: 'test_doc', minAmountPaise: 10000, steps: [step('role', 'institution_admin')] })
    assert.equal((await wf.ruleFor(tx, 'test_doc', 9999))!.steps[0]!.approver, 'hod')
    assert.equal((await wf.ruleFor(tx, 'test_doc', 10000))!.steps[0]!.approver, 'institution_admin')
  })
})

test('a mandatory type without a rule falls back to one administrator step', async () => {
  const f = await fixture()
  await inst(f, async (tx) => {
    assert.deepEqual(await wf.ruleFor(tx, 'test_must', 0), {
      id: null,
      docType: 'test_must',
      minAmountPaise: 0,
      steps: [{ seq: 1, kind: 'role', approver: 'institution_admin', slaHours: null, escalateToRole: null }],
    })
    assert.equal(await wf.ruleFor(tx, 'test_doc', 0), null)
  })
})

test('setRule refuses bad steps', async () => {
  const f = await fixture()
  await inst(f, async (tx) => {
    const set = (docType: string, steps: ReturnType<typeof step>[]) => wf.setRule(tx, f.id, f.admin, { docType, minAmountPaise: 0, steps })
    await assert.rejects(set('test_doc', []), codeIs('bad_steps', 400))
    await assert.rejects(set('test_doc', Array.from({ length: 6 }, () => step('role', 'hod'))), codeIs('bad_steps'))
    await assert.rejects(set('test_doc', [step('role', 'student')]), codeIs('bad_approver', 400))
    await assert.rejects(set('test_doc', [step('user', f.student.id)]), codeIs('bad_approver'))
    await assert.rejects(set('test_doc', [step('set', 'nope')]), codeIs('bad_approver'))
    await assert.rejects(set('test_doc', [step('role', 'hod', { escalateToRole: 'student' })]), codeIs('bad_approver'))
    await assert.rejects(set('no_such_type', [step('role', 'hod')]), codeIs('unknown_doc_type', 400))
  })
})

test('setRule replaces steps and is audited', async () => {
  const f = await fixture()
  await inst(f, async (tx) => {
    await wf.setRule(tx, f.id, f.admin, { docType: 'test_doc', minAmountPaise: 500, steps: [step('role', 'hod'), step('role', 'institution_admin')] })
    await wf.setRule(tx, f.id, f.admin, { docType: 'test_doc', minAmountPaise: 500, steps: [step('user', f.clerk.id, { slaHours: 4, escalateToRole: 'institution_admin' })] })
    const rules = (await wf.listRules(tx)).filter((r) => r.docType === 'test_doc')
    assert.equal(rules.length, 1)
    assert.deepEqual(rules[0]!.steps.map((s) => [s.kind, s.approver, s.slaHours]), [['user', f.clerk.id, 4]])
    const logged = await tx.execute<{ n: string }>(sql`select count(*)::text as n from audit_log where action = 'workflow.rule_set' and institution_id = ${f.id}`)
    assert.equal(logged.rows[0]!.n, '2')
    await wf.removeRule(tx, f.id, f.admin, rules[0]!.id!)
    assert.equal((await wf.listRules(tx)).length, 0)
    await assert.rejects(wf.removeRule(tx, f.id, f.admin, rules[0]!.id!), codeIs('no_such_rule', 404))
  })
})

test('delegation limits', async () => {
  const f = await fixture()
  const day = (d: number) => new Date(Date.now() + d * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10)
  await inst(f, async (tx) => {
    const base = { delegateId: f.teacher.id, startsOn: day(0), endsOn: day(3), reason: 'away on a trip for some days' }
    await assert.rejects(wf.delegate(tx, f.id, f.hod, { ...base, endsOn: day(91) }), codeIs('delegation_too_long', 400))
    await assert.rejects(wf.delegate(tx, f.id, f.hod, { ...base, startsOn: day(3), endsOn: day(0) }), codeIs('bad_dates', 400))
    await assert.rejects(wf.delegate(tx, f.id, f.hod, { ...base, delegateId: f.student.id }), codeIs('not_staff', 400))
    await assert.rejects(wf.delegate(tx, f.id, f.clerk, { ...base, delegatorId: f.hod.id }), codeIs('forbidden', 403))
    const made = await wf.delegate(tx, f.id, f.hod, base)
    let list = await wf.listDelegations(tx, f.admin)
    assert.equal(list.find((d) => d.id === made.id)!.active, true)
    await wf.revokeDelegation(tx, f.id, f.teacher, made.id)
    list = await wf.listDelegations(tx, f.admin)
    assert.equal(list.find((d) => d.id === made.id)!.active, false)
  })
})

// --- requests, decisions, state, gate ---------------------------------------------------

let docN = 0
const docId = () => `doc-${++docN}`
const FP = 'fp-1'

async function open(f: Fixture, creator: Who, over: { docType?: string; docId?: string; fingerprint?: string; amountPaise?: number } = {}) {
  return inst(f, (tx) =>
    wf.openRequest(tx, f.id, {
      docType: over.docType ?? 'test_doc',
      docId: over.docId ?? docId(),
      fingerprint: over.fingerprint ?? FP,
      amountPaise: over.amountPaise ?? 10000,
      creatorId: creator.id,
      title: 'A test document',
      link: '/m/finance/test',
    }),
  )
}

const rule = (f: Fixture, steps: ReturnType<typeof step>[], docType = 'test_doc', minAmountPaise = 0) =>
  inst(f, (tx) => wf.setRule(tx, f.id, f.admin, { docType, minAmountPaise, steps }))

const decide = (f: Fixture, who: Who, requestId: string, decision: 'approved' | 'rejected', note?: string, stepNo?: number) =>
  inst(f, (tx) => wf.decide(tx, f.id, who, { requestId, decision, note, step: stepNo }))

const auditRows = (f: Fixture, action: string) =>
  authDb.execute<{ detail: Record<string, unknown> | null; entity_id: string }>(sql`
    select detail, entity_id from audit_log where institution_id = ${f.id} and action = ${action} order by at`)

async function withSelfCheck<T>(docType: string, answer: boolean, body: () => Promise<T>) {
  await authDb.execute(sql.raw(`create or replace function wf_test_self(uuid) returns boolean language sql as $$ select ${answer} $$`))
  await authDb.execute(sql`update workflow_doc_types set self_check = 'wf_test_self' where doc_type = ${docType}`)
  try {
    return await body()
  } finally {
    await authDb.execute(sql`update workflow_doc_types set self_check = null where doc_type = ${docType}`)
    await authDb.execute(sql`drop function if exists wf_test_self(uuid)`)
  }
}

test('two steps need two different people, in order', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod'), step('role', 'institution_admin')])
  const req = (await open(f, f.clerk))!
  assert.deepEqual(await decide(f, f.admin, req.id, 'approved', undefined, 1), { status: 'pending', step: 2 })
  await assert.rejects(decide(f, f.admin, req.id, 'approved'), codeIs('workflow_same_person', 403))
  await assert.rejects(decide(f, f.hod, req.id, 'approved'), (e) => codeIs('forbidden', 403)(e) && /approval is for institution admin/.test((e as Error).message))
  assert.equal((await decide(f, f.admin2, req.id, 'approved')).status, 'approved')
  const logged = await auditRows(f, 'test_doc.approved')
  assert.deepEqual(logged.rows.map((r) => r.detail?.step), [1, 2])
})

test('the creator cannot decide unless the self check says so', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'accounts_staff')])
  const req = (await open(f, f.clerk))!
  await assert.rejects(decide(f, f.clerk, req.id, 'approved'), codeIs('separation_of_duties', 403))
  await withSelfCheck('test_doc', true, async () => {
    assert.equal((await decide(f, f.clerk, req.id, 'approved')).status, 'approved')
    const d = await authDb.execute<{ self_ok: boolean }>(sql`select self_ok from workflow_decisions where request_id = ${req.id}::uuid`)
    assert.equal(d.rows[0]!.self_ok, true)
    const used = await auditRows(f, 'sod.single_officer_used')
    assert.equal(used.rows.length, 1)
    assert.equal(used.rows[0]!.detail?.act, 'approve')
  })
  await withSelfCheck('test_doc', false, async () => {
    const live = (await inst(f, (tx) => wf.liveRequest(tx, 'test_doc', req.docId)))!
    assert.deepEqual(await inst(f, (tx) => wf.stateOf(tx, f.id, live)), { status: 'pending', step: 1 })
  })
})

test('a changed document needs approving again', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'institution_admin')])
  const id = docId()
  const first = (await open(f, f.clerk, { docId: id, fingerprint: 'f1' }))!
  await decide(f, f.admin, first.id, 'approved')
  const second = (await open(f, f.clerk, { docId: id, fingerprint: 'f2' }))!
  assert.notEqual(second.id, first.id)
  assert.equal(second.status, 'pending')
  const old = await authDb.execute<{ status: string }>(sql`select status from workflow_requests where id = ${first.id}::uuid`)
  assert.equal(old.rows[0]!.status, 'withdrawn')
  // The same fingerprint again returns the live request unchanged.
  assert.equal((await open(f, f.clerk, { docId: id, fingerprint: 'f2' }))!.id, second.id)
})

test('approved, then rejected, then approved again', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'institution_admin')])
  const id = docId()
  const first = (await open(f, f.clerk, { docId: id }))!
  assert.equal((await decide(f, f.admin, first.id, 'approved')).status, 'approved')
  await assert.rejects(decide(f, f.admin2, first.id, 'approved'), codeIs('already_approved', 409))
  assert.equal((await decide(f, f.admin2, first.id, 'rejected', 'wrong account')).status, 'rejected')
  await assert.rejects(decide(f, f.admin, first.id, 'approved'), codeIs('not_pending', 409))
  const again = (await open(f, f.clerk, { docId: id }))!
  assert.notEqual(again.id, first.id)
  assert.equal((await decide(f, f.admin2, again.id, 'approved')).status, 'approved')
  assert.equal((await auditRows(f, 'test_doc.rejected')).rows.length, 1)
})

test('a refusal needs a reason', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'institution_admin')])
  const req = (await open(f, f.clerk))!
  await assert.rejects(decide(f, f.admin, req.id, 'rejected'), codeIs('reason_required', 400))
  await assert.rejects(decide(f, f.admin, req.id, 'rejected', 'no'), codeIs('reason_required', 400))
})

test('a stale step number is refused', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'institution_admin'), step('role', 'institution_admin')])
  const req = (await open(f, f.clerk))!
  await decide(f, f.admin, req.id, 'approved', undefined, 1)
  await assert.rejects(decide(f, f.admin2, req.id, 'approved', undefined, 1), codeIs('workflow_moved', 409))
})

test('a delegate decides on behalf, within the dates only', async () => {
  const f = await fixture()
  const day = (d: number) => new Date(Date.now() + d * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10)
  await rule(f, [step('role', 'hod')])
  const d = await inst(f, (tx) => wf.delegate(tx, f.id, f.hod, { delegateId: f.teacher.id, startsOn: day(0), endsOn: day(3), reason: 'away on a trip for some days' }))
  const req = (await open(f, f.clerk))!
  assert.equal((await decide(f, f.teacher, req.id, 'approved')).status, 'approved')
  const row = await authDb.execute<{ on_behalf_of: string }>(sql`select on_behalf_of from workflow_decisions where request_id = ${req.id}::uuid`)
  assert.equal(row.rows[0]!.on_behalf_of, f.hod.id)
  await inst(f, (tx) => wf.revokeDelegation(tx, f.id, f.hod, d.id))
  const next = (await open(f, f.clerk))!
  await assert.rejects(decide(f, f.teacher, next.id, 'approved'), codeIs('forbidden', 403))
  await inst(f, (tx) => wf.delegate(tx, f.id, f.hod, { delegateId: f.teacher.id, startsOn: day(1), endsOn: day(4), reason: 'starts tomorrow, not yet' }))
  await assert.rejects(decide(f, f.teacher, next.id, 'approved'), codeIs('forbidden', 403))
})

test('a delegate who approves as the HOD cannot approve the next step as an accounts clerk', async () => {
  const f = await fixture()
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10)
  await rule(f, [step('role', 'hod'), step('role', 'accounts_staff')])
  await inst(f, (tx) => wf.delegate(tx, f.id, f.hod, {
    delegateId: f.clerk.id, startsOn: today, endsOn: today, reason: 'HOD away today',
  }))
  const req = (await open(f, f.teacher))!
  assert.deepEqual(await decide(f, f.clerk, req.id, 'approved', undefined, 1), { status: 'pending', step: 2 })
  await assert.rejects(decide(f, f.clerk, req.id, 'approved', undefined, 2), codeIs('workflow_same_person', 403))
  assert.equal((await decide(f, f.admin, req.id, 'approved', undefined, 2)).status, 'approved')
})

test('only a super admin can set up an audited delegation for someone else', async () => {
  const f = await fixture()
  const [superAdmin] = await authDb.insert(users).values({
    email: `superadmin@${PREFIX}${n}.test`, institutionId: f.id, role: 'super_admin', name: 'Super Admin',
  }).returning({ id: users.id, email: users.email, role: users.role })
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10)
  const input = { delegatorId: f.admin2.id, delegateId: f.teacher.id, startsOn: today, endsOn: today, reason: 'Cover for admin today' }
  await assert.rejects(inst(f, (tx) => wf.delegate(tx, f.id, f.admin, input)), codeIs('forbidden', 403))
  const { id } = await inst(f, (tx) => wf.delegate(tx, f.id, superAdmin!, input))
  assert.deepEqual((await auditRows(f, 'workflow.delegated')).rows.map((r) => r.entity_id), [id])

  const own = (await open(f, superAdmin!, { docType: 'test_must' }))!
  assert.ok(!(await inst(f, (tx) => wf.eligiblePeople(tx, own, 1))).includes(f.teacher.id))
  await assert.rejects(decide(f, f.teacher, own.id, 'approved'), codeIs('forbidden', 403))
  const unrelated = (await open(f, f.clerk, { docType: 'test_must' }))!
  assert.ok((await inst(f, (tx) => wf.eligiblePeople(tx, unrelated, 1))).includes(f.teacher.id))
  assert.equal((await decide(f, f.teacher, unrelated.id, 'approved')).status, 'approved')
})

test('a delegate only inherits step matches and cannot decide for the requester', async () => {
  const f = await fixture()
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10)
  await inst(f, (tx) => wf.delegate(tx, f.id, f.admin, {
    delegateId: f.teacher.id, startsOn: today, endsOn: today, reason: 'Admin away today',
  }))
  await rule(f, [step('role', 'hod')])
  const hodStep = (await open(f, f.clerk))!
  assert.ok(!(await inst(f, (tx) => wf.eligiblePeople(tx, hodStep, 1))).includes(f.teacher.id))
  await assert.rejects(decide(f, f.teacher, hodStep.id, 'approved'), codeIs('forbidden', 403))
  const own = (await open(f, f.admin, { docType: 'test_must' }))!
  await withSelfCheck('test_must', true, async () => {
    await assert.rejects(decide(f, f.teacher, own.id, 'approved'), codeIs('forbidden', 403))
  })
})

test('an escalated step can be decided by the escalation role', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod', { slaHours: 1, escalateToRole: 'accounts_staff' })])
  const req = (await open(f, f.teacher))!
  await assert.rejects(decide(f, f.clerk, req.id, 'approved'), codeIs('forbidden', 403))
  await authDb.execute(sql`update workflow_requests set escalated_step = 1 where id = ${req.id}::uuid`)
  assert.equal((await decide(f, f.clerk, req.id, 'approved')).status, 'approved')
})

const gate = (f: Fixture, who: Who, over: { docType?: string; docId?: string; payload?: Record<string, unknown> } = {}) =>
  inst(f, (tx) =>
    wf.gate(tx, f.id, who, {
      docType: over.docType ?? 'test_doc', docId: over.docId ?? 'gated-1', amountPaise: 5000,
      payload: over.payload ?? { reason: 'first' }, title: 'A gated act', link: '/m/fees/waivers',
    }),
  )

test('gate: no rule goes; a rule asks first, then goes once', async () => {
  const f = await fixture()
  assert.deepEqual(await gate(f, f.clerk), { go: true, requestId: null })
  await rule(f, [step('role', 'institution_admin')])
  const ask = await gate(f, f.clerk)
  assert.equal(ask.go, false)
  const again = await gate(f, f.clerk)
  assert.equal(again.requestId, ask.requestId)
  const count = await authDb.execute<{ n: string }>(sql`select count(*)::text as n from workflow_requests where institution_id = ${f.id}`)
  assert.equal(count.rows[0]!.n, '1')
  const other = await gate(f, f.clerk, { payload: { reason: 'second' } })
  assert.notEqual(other.requestId, ask.requestId)
  const old = await authDb.execute<{ status: string }>(sql`select status from workflow_requests where id = ${ask.requestId}::uuid`)
  assert.equal(old.rows[0]!.status, 'withdrawn')
  await decide(f, f.admin, other.requestId!, 'approved')
  const go = await gate(f, f.clerk, { payload: { reason: 'second' } })
  assert.deepEqual(go, { go: true, requestId: other.requestId })
  await inst(f, (tx) => wf.markDone(tx, go.requestId!))
  const next = await gate(f, f.clerk, { payload: { reason: 'second' } })
  assert.equal(next.go, false)
  assert.notEqual(next.requestId, other.requestId)
})

test('gate: the mandatory default goes at once in single-officer mode, on the trail', async () => {
  const f = await fixture()
  await withSelfCheck('test_must', true, async () => {
    assert.deepEqual(await gate(f, f.admin, { docType: 'test_must', docId: 'must-1' }), { go: true, requestId: null })
    assert.equal((await auditRows(f, 'sod.single_officer_used')).rows.length, 1)
  })
  await withSelfCheck('test_must', false, async () => {
    assert.equal((await gate(f, f.admin, { docType: 'test_must', docId: 'must-2' })).go, false)
  })
})

test('concurrent first calls to gate return the same approval request', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod')])
  const input = { docType: 'test_doc', docId: 'first-gate', amountPaise: 100, payload: { amount: 100 }, title: 'A gated act', link: '/m/fees' }
  let markOpened!: () => void
  const opened = new Promise<void>((resolve) => { markOpened = resolve })
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const first = inst(f, async (tx) => {
    const result = await wf.gate(tx, f.id, f.clerk, input)
    markOpened()
    await held
    return result
  })
  await Promise.race([opened, first])
  const both = Promise.allSettled([first, inst(f, (tx) => wf.gate(tx, f.id, f.hod, input))])
  try {
    let blocked = false
    for (let i = 0; i < 150 && !blocked; i++) {
      const waiting = await authDb.execute<{ blocked: boolean }>(sql`
        select exists (select from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'
           and (query like '%insert into workflow_requests%' or query like '%pg_advisory_xact_lock%')) as blocked`)
      blocked = waiting.rows[0]!.blocked
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(blocked, 'the second caller must wait for the first transaction')
  } finally {
    release()
  }
  const result = await first
  assert.equal(result.go, false)
  assert.deepEqual(await both, [{ status: 'fulfilled', value: result }, { status: 'fulfilled', value: result }])
})

test('two approvers at once give one approval', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'institution_admin')])
  const req = (await open(f, f.clerk))!
  const { default: pg } = await import('pg')
  const holder = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
  await holder.connect()
  try {
    await holder.query('begin')
    await holder.query('select 1 from workflow_requests where id = $1 for update', [req.id])
    const results = [decide(f, f.admin, req.id, 'approved'), decide(f, f.admin2, req.id, 'approved')].map((p) =>
      p.then((v) => ({ ok: v }), (e) => ({ err: e })),
    )
    for (let i = 0; i < 200; i++) {
      const w = await authDb.execute<{ n: string }>(sql`
        select count(*)::text as n from pg_stat_activity
         where wait_event_type = 'Lock' and query ilike '%workflow_requests%for update%' and pid <> pg_backend_pid()`)
      if (Number(w.rows[0]!.n) >= 2) break
      await new Promise((r) => setTimeout(r, 25))
    }
    await holder.query('commit')
    const out = await Promise.all(results)
    assert.equal(out.filter((o) => 'ok' in o).length, 1)
    const lost = out.find((o): o is { err: unknown } => 'err' in o)!
    assert.ok(codeIs('already_approved', 409)(lost.err), String(lost.err))
    const approved = await authDb.execute<{ n: string }>(sql`select count(*)::text as n from workflow_decisions where request_id = ${req.id}::uuid and decision = 'approved'`)
    assert.equal(approved.rows[0]!.n, '1')
  } finally {
    await holder.end()
  }
})

test('isolation through the library', async () => {
  const a = await fixture()
  const b = await fixture()
  await rule(a, [step('role', 'institution_admin')])
  const req = (await open(a, a.clerk))!
  await assert.rejects(inst(b, (tx) => wf.decide(tx, b.id, b.admin, { requestId: req.id, decision: 'approved' })), codeIs('no_such_request', 404))
})

// --- the inbox and the job queries ------------------------------------------------------

const sorted = (xs: string[]) => [...xs].sort()
const inboxOf = (f: Fixture, who: Who) => inst(f, (tx) => wf.inbox(tx, f.id, who))

test('the inbox shows what this person may decide now', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod')], 'test_doc')
  await rule(f, [step('role', 'institution_admin'), step('role', 'hod')], 'test_must')
  const r1 = (await open(f, f.clerk, { docType: 'test_doc' }))!
  const r2 = (await open(f, f.clerk, { docType: 'test_must' }))!
  const ids = async (who: Who) => sorted((await inboxOf(f, who)).map((r) => r.requestId))
  assert.deepEqual(await ids(f.hod), [r1.id])
  assert.deepEqual(await ids(f.admin), sorted([r1.id, r2.id]))
  assert.deepEqual(await ids(f.clerk), [])
  await decide(f, f.admin, r2.id, 'approved')
  assert.deepEqual(await ids(f.hod), sorted([r1.id, r2.id]))
  assert.deepEqual(await ids(f.admin), [r1.id])
  const row = (await inboxOf(f, f.hod)).find((r) => r.requestId === r2.id)!
  assert.deepEqual(
    [row.docType, row.label, row.title, row.step, row.steps, row.href, row.overdue, row.dueAt],
    ['test_must', 'Mandatory test document', 'A test document', 2, 2, '/m/finance/test', false, null],
  )
})

test('the inbox queries once and applies its cap to the viewer’s own rows', async () => {
  const f = await fixture()
  const excluded = await rule(f, [step('role', 'hod')])
  const visible = await rule(f, [step('role', 'accounts_staff')], 'test_must')
  await authDb.execute(sql`
    insert into workflow_requests (institution_id, doc_type, doc_id, fingerprint, amount_paise, steps, creator_id, title, link, step_since)
    select ${f.id}, r.doc_type, r.doc_type || n, 'fp', 100,
           jsonb_build_array(jsonb_build_object('seq', 1, 'kind', s.approver_kind, 'approver', s.approver)),
           ${f.teacher.id}, 'Inbox backlog', '/m/fees',
           case when r.id = ${excluded.id} then '2026-01-01'::timestamptz else '2026-01-02'::timestamptz end
      from workflow_rules r join workflow_rule_steps s on s.rule_id = r.id cross join generate_series(1, 501) n
     where r.id in (${excluded.id}, ${visible.id})`)
  const list = await inst(f, async (tx) => {
    let queries = 0
    const executor = new Proxy(tx, { get: (target, key) => key === 'execute'
      ? (...args: Parameters<typeof tx.execute>) => { queries++; return target.execute(...args) }
      : Reflect.get(target, key) })
    const inbox = await wf.inbox(executor, f.id, f.clerk)
    return { queries, inbox }
  })
  assert.equal(list.inbox.length, 500)
  assert.ok(list.inbox.every((r) => r.docType === 'test_must'))
  assert.equal(list.queries, 1)
  const { rows: [afterCap] } = await authDb.execute<{ id: string }>(sql`
    select id from workflow_requests where institution_id = ${f.id} and doc_type = 'test_must'
     order by step_since, id offset 500 limit 1`)
  assert.equal((await inst(f, (tx) => wf.inbox(tx, f.id, f.clerk, afterCap!.id)))[0]?.requestId, afterCap!.id)
  assert.deepEqual(await inst(f, (tx) => wf.inbox(tx, f.id, f.hod, afterCap!.id)), [])
})

test('a self-approved request returns to the queue when the mode is off and can be spent when it is back on', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod')])
  const ask = await gate(f, f.admin)
  await inst(f, (tx) => wf.markNotified(tx, ask.requestId!, 'notified_step', 1))
  await withSelfCheck('test_doc', true, async () => {
    assert.equal((await decide(f, f.admin, ask.requestId!, 'approved')).status, 'approved')
  })
  await withSelfCheck('test_doc', false, async () => {
    assert.deepEqual((await inboxOf(f, f.hod)).map((r) => r.requestId), [ask.requestId])
    assert.deepEqual((await inst(f, wf.dueForNotice)).map((r) => r.id), [ask.requestId])
    assert.deepEqual(await inst(f, wf.closedUnnoticed), [])
  })
  await withSelfCheck('test_doc', true, async () => {
    const go = await gate(f, f.admin)
    assert.deepEqual(go, { go: true, requestId: ask.requestId })
    await inst(f, (tx) => wf.markDone(tx, go.requestId!))
  })
})

test('eligible people', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod')])
  const r1 = (await open(f, f.clerk))!
  const who = (xs: Who[]) => sorted(xs.map((x) => x.id))
  assert.deepEqual(await inst(f, (tx) => wf.eligiblePeople(tx, r1, 1)), who([f.admin, f.admin2, f.hod]))
  const day = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10)
  await inst(f, (tx) => wf.delegate(tx, f.id, f.hod, { delegateId: f.teacher.id, startsOn: day, endsOn: day, reason: 'away for the day today' }))
  assert.deepEqual(await inst(f, (tx) => wf.eligiblePeople(tx, r1, 1)), who([f.admin, f.admin2, f.hod, f.teacher]))
  await authDb.execute(sql`update users set erased_at = now() where id = ${f.admin2.id}`)
  assert.deepEqual(await inst(f, (tx) => wf.eligiblePeople(tx, r1, 1)), who([f.admin, f.hod, f.teacher]))
})

test('due queries', async () => {
  const f = await fixture()
  await rule(f, [step('role', 'hod', { slaHours: 1, escalateToRole: 'accounts_staff' })])
  const r1 = (await open(f, f.teacher))!
  const idsOf = async (fn: (tx: Parameters<typeof wf.dueForNotice>[0]) => Promise<wf.Request[]>) => (await inst(f, fn)).map((r) => r.id)
  assert.deepEqual(await idsOf(wf.dueForNotice), [r1.id])
  assert.deepEqual(await idsOf(wf.dueForEscalation), [])
  await inst(f, (tx) => wf.markNotified(tx, r1.id, 'notified_step', 1))
  assert.deepEqual(await idsOf(wf.dueForNotice), [])
  await authDb.execute(sql`update workflow_requests set step_since = now() - interval '2 hours' where id = ${r1.id}::uuid`)
  assert.deepEqual(await idsOf(wf.dueForEscalation), [r1.id])
  await inst(f, (tx) => wf.markNotified(tx, r1.id, 'escalated_step', 1))
  assert.deepEqual(await idsOf(wf.dueForEscalation), [])
  assert.deepEqual(await idsOf(wf.closedUnnoticed), [])
  await decide(f, f.hod, r1.id, 'approved')
  assert.deepEqual(await idsOf(wf.closedUnnoticed), [r1.id])
  await inst(f, (tx) => wf.markClosedNotified(tx, r1.id))
  assert.deepEqual(await idsOf(wf.closedUnnoticed), [])
})
