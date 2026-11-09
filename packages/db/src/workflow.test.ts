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
    const made = await wf.delegate(tx, f.id, f.admin, { ...base, delegatorId: f.hod.id })
    let list = await wf.listDelegations(tx, f.admin)
    assert.equal(list.find((d) => d.id === made.id)!.active, true)
    await wf.revokeDelegation(tx, f.id, f.teacher, made.id)
    list = await wf.listDelegations(tx, f.admin)
    assert.equal(list.find((d) => d.id === made.id)!.active, false)
  })
})
