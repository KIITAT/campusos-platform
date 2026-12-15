import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, like, sql } from 'drizzle-orm'
import { authDb, withTenant } from './client'
import { institutions, users } from './schema'

/**
 * The workflow engine's tables (core 0023, P2-01): isolation between
 * institutions, and the two guards the database keeps against a person
 * approving their own request or two steps of one request.
 */

const PREFIX = 'wfs'
let n = 0
let A: string
let B: string
let a1: string
let a2: string
let b1: string

function constraintOf(e: unknown): string {
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) {
    const c = (x as { constraint?: string }).constraint
    if (c) return c
  }
  return ''
}
const refusedBy = (name: string) => (e: unknown) => constraintOf(e) === name
const says = (re: RegExp) => (e: unknown) => {
  let text = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) text += x.message + '\n'
  return re.test(text)
}

async function institution(slug: string, people: string[]) {
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: `${PREFIX}-${slug}-${++n}`, name: slug, allowedEmailDomains: [] })
    .returning({ id: institutions.id })
  const made = await authDb
    .insert(users)
    .values(people.map((p) => ({ email: `${p}@${PREFIX}${n}.test`, institutionId: i!.id, role: 'institution_admin' as const, name: p })))
    .returning({ id: users.id })
  return { id: i!.id, people: made.map((m) => m.id) }
}

async function request(inst: string, creator: string, docId = 'doc-1', status = 'pending') {
  const r = await authDb.execute<{ id: string }>(sql`
    insert into workflow_requests (institution_id, doc_type, doc_id, fingerprint, amount_paise, steps, creator_id, title, link, status, closed_at)
    values (${inst}, 'test_doc', ${docId}, 'f1', 100,
            ${JSON.stringify([{ seq: 1, kind: 'role', approver: 'institution_admin' }, { seq: 2, kind: 'role', approver: 'institution_admin' }])}::jsonb,
            ${creator}, 'A test document', '/m/finance/x', ${status}, ${status === 'pending' ? null : sql`now()`})
    returning id::text as id`)
  return r.rows[0]!.id
}

before(async () => {
  await authDb.execute(sql`
    insert into workflow_doc_types (doc_type, module_id, label, mandatory)
    values ('test_doc', 'finance', 'Test document', false) on conflict (doc_type) do nothing`)
  const a = await institution('a', ['a1', 'a2'])
  const b = await institution('b', ['b1'])
  A = a.id; B = b.id; [a1, a2] = a.people as [string, string]; b1 = b.people[0]!
})

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${PREFIX}-%`))
  await authDb.execute(sql`delete from workflow_doc_types where doc_type = 'test_doc'`)
})

test('the app role can only read the workflow document catalogue', async () => {
  const { rows } = await withTenant(A, (tx) => tx.execute(sql`
    select has_table_privilege('workflow_doc_types', 'SELECT') as readable,
           has_table_privilege('workflow_doc_types', 'INSERT, UPDATE, DELETE, TRUNCATE') as writable
  `))
  assert.deepEqual(rows, [{ readable: true, writable: false }])
})

test('workflow tables isolate institutions', async () => {
  const req = await request(A, a1)
  const [rule] = (await authDb.execute<{ id: string }>(sql`
    insert into workflow_rules (institution_id, doc_type, min_amount_paise) values (${A}, 'test_doc', 0) returning id::text as id`)).rows
  await authDb.execute(sql`insert into workflow_rule_steps (rule_id, institution_id, seq, approver_kind, approver) values (${rule!.id}, ${A}, 1, 'role', 'hod')`)
  await authDb.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by) values (${A}, ${req}, 1, 'approved', ${a2})`)
  await authDb.execute(sql`insert into workflow_delegations (institution_id, delegator_id, delegate_id, starts_on, ends_on, reason, created_by)
    values (${A}, ${a1}, ${a2}, current_date, current_date + 3, 'away on a trip for a few days', ${a1})`)

  for (const t of ['workflow_rules', 'workflow_rule_steps', 'workflow_requests', 'workflow_decisions', 'workflow_delegations']) {
    const seenByB = await withTenant(B, (tx) => tx.execute(sql.raw(`select 1 from ${t}`)))
    assert.deepEqual(seenByB.rows, [], `${t} leaked to another institution`)
    const seenByA = await withTenant(A, (tx) => tx.execute(sql.raw(`select 1 from ${t}`)))
    assert.ok(seenByA.rows.length >= 1, `${t} not visible to its own institution`)
  }
  await assert.rejects(
    withTenant(B, (tx) =>
      tx.execute(sql`insert into workflow_requests (institution_id, doc_type, doc_id, fingerprint, amount_paise, steps, creator_id, title, link)
        values (${A}, 'test_doc', 'x', 'f', 0, '[{"seq":1}]'::jsonb, ${b1}, 'Crossing over', '/m/finance/x')`),
    ),
    says(/row-level security/),
  )
})

test('a decision by the creator is refused by the database', async () => {
  const req = await request(A, a1, 'doc-creator')
  await assert.rejects(
    withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by) values (${A}, ${req}, 1, 'approved', ${a1})`)),
    refusedBy('workflow_decider_is_creator'),
  )
  await assert.rejects(
    withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by, on_behalf_of) values (${A}, ${req}, 1, 'approved', ${a2}, ${a1})`)),
    refusedBy('workflow_decider_is_creator'),
  )
  await assert.rejects(
    withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by, on_behalf_of, self_ok) values (${A}, ${req}, 1, 'approved', ${a2}, ${a1}, true)`)),
    refusedBy('workflow_decider_is_creator'),
  )
  await withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by, self_ok) values (${A}, ${req}, 1, 'approved', ${a1}, true)`))
})

test('a rule referenced by a step or request belongs to the same institution', async () => {
  const { rows: [rule] } = await authDb.execute<{ id: string }>(sql`
    insert into workflow_rules (institution_id, doc_type, min_amount_paise) values (${B}, 'test_doc', 1234) returning id`)
  await assert.rejects(withTenant(A, (tx) => tx.execute(sql`
    insert into workflow_rule_steps (institution_id, rule_id, seq, approver_kind, approver)
    values (${A}, ${rule!.id}, 1, 'role', 'hod')`)), refusedBy('workflow_rule_steps_tenant_rule'))
  const req = await request(A, a1, 'doc-other-tenant-rule')
  await assert.rejects(withTenant(A, (tx) => tx.execute(sql`
    update workflow_requests set rule_id = ${rule!.id} where id = ${req}`)), refusedBy('workflow_requests_tenant_rule'))
})

test('one person approves one step', async () => {
  const [a3] = (await authDb.insert(users).values({ email: `a3@${PREFIX}x.test`, institutionId: A, role: 'institution_admin', name: 'a3' }).returning({ id: users.id }))
  const req = await request(A, a3!.id, 'doc-twice')
  await withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by) values (${A}, ${req}, 1, 'approved', ${a2})`))
  await assert.rejects(
    withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by) values (${A}, ${req}, 2, 'approved', ${a2})`)),
    refusedBy('workflow_same_person'),
  )
  await assert.rejects(
    withTenant(A, (tx) => tx.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by, on_behalf_of) values (${A}, ${req}, 2, 'approved', ${a1}, ${a2})`)),
    refusedBy('workflow_same_person'),
  )
})

test('the database counts the delegate and delegator across approval steps', async () => {
  const f = await institution('delegate', ['creator', 'delegate', 'delegator', 'other'])
  const [creator, delegate, delegator, other] = f.people
  const req = await request(f.id, creator!)
  const approve = (step: number, by: string, behalf: string | null, self = false) => withTenant(f.id, (tx) => tx.execute(sql`
    insert into workflow_decisions (institution_id, request_id, step, decision, decided_by, on_behalf_of, self_ok)
    values (${f.id}, ${req}, ${step}, 'approved', ${by}, ${behalf}, ${self})`))
  await approve(1, delegate!, delegator!)
  await assert.rejects(approve(2, delegate!, null), refusedBy('workflow_same_person'))
  await assert.rejects(approve(2, delegate!, other!), refusedBy('workflow_same_person'))
  await assert.rejects(approve(2, delegator!, null), refusedBy('workflow_same_person'))
  await assert.rejects(approve(2, other!, delegate!), refusedBy('workflow_same_person'))
  await assert.rejects(approve(2, other!, delegator!), refusedBy('workflow_same_person'))
  await assert.rejects(approve(2, delegate!, null, true), refusedBy('workflow_same_person'))
  await approve(2, other!, null)
})

// On a database the host's migrate built, the application role also lacks the privilege (NEW-1102), so either refusal is right.
const keptOrDenied = (e: unknown) => refusedBy('workflow_decisions_kept')(e) || says(/permission denied/)(e)
test('decisions are kept', async () => {
  const gone = await institution('gone', ['g1', 'g2'])
  const req = await request(gone.id, gone.people[0]!, 'doc-kept')
  await authDb.execute(sql`insert into workflow_decisions (institution_id, request_id, step, decision, decided_by) values (${gone.id}, ${req}, 1, 'approved', ${gone.people[1]!})`)
  await assert.rejects(withTenant(gone.id, (tx) => tx.execute(sql`update workflow_decisions set note = 'changed' where request_id = ${req}`)), keptOrDenied)
  await assert.rejects(withTenant(gone.id, (tx) => tx.execute(sql`delete from workflow_decisions where request_id = ${req}`)), keptOrDenied)
  await authDb.delete(institutions).where(eq(institutions.id, gone.id))
  const left = await authDb.execute(sql`select 1 from workflow_decisions where request_id = ${req}`)
  assert.equal(left.rows.length, 0)
})

test('one live request per document', async () => {
  const first = await request(A, a1, 'doc-live')
  await assert.rejects(request(A, a1, 'doc-live'), refusedBy('workflow_requests_live'))
  await authDb.execute(sql`update workflow_requests set status = 'withdrawn', closed_at = now() where id = ${first}`)
  await request(A, a1, 'doc-live')
})

test('an approver set is read through a view', async () => {
  const member = (await authDb.insert(users).values({ email: `wf-set-1@${PREFIX}.test`, institutionId: A, role: 'faculty', name: 'In set' }).returning({ id: users.id }))[0]!.id
  await authDb.execute(sql`create view workflow_approver_sets.test_set with (security_invoker = true) as select id as user_id from users where email like 'wf-set-%'`)
  try {
    await authDb.execute(sql`grant select on workflow_approver_sets.test_set to campusos_app`)
    const inSet = (who: string, set: string) =>
      withTenant(A, async (tx) => (await tx.execute<{ r: boolean }>(sql`select campusos_workflow_in_set(${who}, ${set}) as r`)).rows[0]!.r)
    assert.equal(await inSet(member, 'test_set'), true)
    assert.equal(await inSet(a2, 'test_set'), false)
    assert.equal(await inSet(member, 'no_such_set'), false)
    assert.equal(await inSet(member, 'x; drop'), false)
  } finally {
    await authDb.execute(sql`drop view if exists workflow_approver_sets.test_set`)
  }
})
