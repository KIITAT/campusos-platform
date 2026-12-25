import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import { decide, delegate, delegations, inbox, removeRule, revokeDelegation, rules, setRule, staffChoices } from './api'
import { draftJournal, institution } from './test-support.test'

/**
 * The approvals module (P2-01, MG-42): one inbox for every approval, rules
 * with steps, and delegation, over the workflow engine.
 */

async function refused(p: Promise<unknown>, status: number, code: string) {
  await assert.rejects(p, (e: unknown) => {
    const err = e as { status?: number; code?: string }
    assert.equal(err.status, status, String(e))
    assert.equal(err.code, code, String(e))
    return true
  })
}

const oneStep = (docType: string, approver: string, extra: Record<string, string> = {}) => ({
  docType, minAmount: '0', step1Kind: 'role', step1Approver: approver, ...extra,
})
const day = (d: number) => new Date(Date.now() + d * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10)

test('staff choices require an admin and other staff can delegate by work email', async () => {
  const c = await institution()
  await refused(staffChoices(c.hod), 403, 'forbidden')
  assert.ok((await staffChoices(c.admin)).some((s) => s.id === c.teacher.id))
  await delegate(c.hod, { delegateId: c.teacher.email!, startsOn: day(0), endsOn: day(1), reason: 'away at a conference' })
  assert.equal((await delegations(c.hod))[0]?.delegateId, c.teacher.id)
})

test('the inbox and a decision through the module', async () => {
  const c = await institution()
  await setRule(c.admin, oneStep('journal', 'hod'))
  const j = await draftJournal(c, c.clerk)
  const waiting = await inbox(c.hod)
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0]!.href, `/m/finance/voucher?id=${j.id}`)
  assert.equal(waiting[0]!.label, 'Journal voucher')
  assert.deepEqual(await decide(c.hod, { requestId: waiting[0]!.requestId, step: '1', decision: 'approved' }), { notice: 'Approved.' })
  assert.equal((await inbox(c.hod)).length, 0)
})

test('negatives', async () => {
  const c = await institution()
  await setRule(c.admin, oneStep('journal', 'hod'))
  await draftJournal(c, c.clerk)
  const requestId = (await inbox(c.admin))[0]!.requestId
  await refused(rules(c.clerk), 403, 'forbidden')
  await refused(setRule(c.hod, oneStep('journal', 'hod')), 403, 'forbidden')
  await refused(decide(c.student, { requestId, step: '1', decision: 'approved' }), 403, 'forbidden')
  await refused(decide(c.teacher, { requestId, step: '1', decision: 'approved' }), 403, 'forbidden')
  await refused(decide(c.hod, { requestId, step: '2', decision: 'approved' }), 409, 'workflow_moved')
  await refused(decide(c.hod, { requestId, step: '1', decision: 'rejected' }), 400, 'reason_required')
})

test('the rule form', async () => {
  const c = await institution()
  await refused(setRule(c.admin, { docType: 'journal', minAmount: '0', step2Kind: 'role', step2Approver: 'hod' }), 400, 'bad_steps')
  await refused(setRule(c.admin, { docType: 'journal', minAmount: '-1', step1Kind: 'role', step1Approver: 'hod' }), 400, 'bad_amount')
  await setRule(c.admin, {
    docType: 'journal', minAmount: '500',
    step1Kind: 'role', step1Approver: 'accounts_staff', step1SlaHours: '24', step1EscalateTo: 'hod',
    step2Kind: 'role', step2Approver: 'institution_admin', step2SlaHours: '48',
    step3Kind: 'set', step3Approver: 'finance_approver',
  })
  const listed = (await rules(c.admin)).rules.filter((r) => r.docType === 'journal')
  assert.equal(listed.length, 1)
  assert.equal(listed[0]!.minAmountPaise, 50000)
  assert.deepEqual(listed[0]!.steps.map((s) => [s.kind, s.approver, s.slaHours, s.escalateToRole]), [
    ['role', 'accounts_staff', 24, 'hod'],
    ['role', 'institution_admin', 48, null],
    ['set', 'finance_approver', null, null],
  ])
  await removeRule(c.admin, { id: listed[0]!.id! })
  assert.equal((await rules(c.admin)).rules.filter((r) => r.docType === 'journal').length, 0)
})

test('delegation through the module', async () => {
  const c = await institution()
  await setRule(c.admin, oneStep('journal', 'hod'))
  await draftJournal(c, c.clerk)
  assert.equal((await inbox(c.teacher)).length, 0)
  await delegate(c.hod, { delegateId: c.teacher.id, startsOn: day(0), endsOn: day(3), reason: 'away at a conference' })
  const seen = await inbox(c.teacher)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.onBehalfOf, c.hod.id)
  const mine = await delegations(c.teacher)
  assert.equal(mine.length, 1)
  await revokeDelegation(c.teacher, { id: mine[0]!.id })
  assert.equal((await inbox(c.teacher)).length, 0)
  await refused(delegate(c.student, { delegateId: c.teacher.id, startsOn: day(0), endsOn: day(1), reason: 'not staff at all' }), 403, 'forbidden')
})

/** A request of a type that only its own module's page may decide, as the assistant's proposals are (P2-31). */
async function proposed(c: Awaited<ReturnType<typeof institution>>) {
  await authDb.execute(sql`
    insert into workflow_doc_types (doc_type, module_id, label, mandatory, decide_in_module)
    values ('ai_test_inbox', 'approvals', 'Test proposal', true, true) on conflict (doc_type) do nothing`)
  return (await withTenant(c.admin.institutionId!, (tx) => wf.openRequest(tx, c.admin.institutionId!, {
    docType: 'ai_test_inbox', docId: crypto.randomUUID(), fingerprint: 'x', amountPaise: 0, creatorId: c.clerk.id, title: 'A proposal', link: '/m/approvals',
  })))!
}

test('a proposal of the assistant is not decided from the inbox', async () => {
  const c = await institution()
  const request = await proposed(c)
  assert.ok((await inbox(c.admin)).some((r) => r.requestId === request.id), 'it is still listed')
  for (const decision of ['approved', 'rejected']) {
    await refused(decide(c.admin, { requestId: request.id, step: '1', decision, note: 'no, thank you' }), 409, 'decide_in_module')
  }
  const [row] = (await authDb.execute(sql`select count(*)::int as n from workflow_decisions where request_id = ${request.id}::uuid`)).rows
  assert.equal(row!.n, 0)
})
