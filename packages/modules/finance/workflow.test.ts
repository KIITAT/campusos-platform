import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import type { Role } from '@campusos/module-framework'
import {
  FinanceError,
  accountFor,
  createItem,
  createParty,
  decideApproval,
  deleteOrder,
  grantJob,
  listApprovalRules,
  loadIndiaPreset,
  pendingApprovals,
  saveJournal,
  saveOrder,
  setApprovalRule,
  submitJournal,
  type Actor,
} from './api'
import { approvalViewOfJournal } from './api/journals'
import { journalLines, journals } from './schema'

/**
 * Finance's approvals run on the workflow engine (P2-01, decision 543): the
 * same functions and messages as before, with several steps possible, and an
 * approval given before the upgrade still counts.
 */

let n = 0
const SLUG = 'fin-wf-'
const DAY = '2026-10-01'

interface Books {
  id: string
  admin: Actor
  clerk: Actor
  clerk2: Actor
}

async function books(): Promise<Books> {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Workflow College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `acc@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Acc' },
      { email: `acc2@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Acc Two' },
    ])
    .returning({ id: users.id })
  const who = (at: number, role: Role): Actor => ({ id: people[at]!.id, email: `${at}@${tag}.test`, role, institutionId: id })
  const b = { id, admin: who(0, 'institution_admin'), clerk: who(1, 'accounts_staff'), clerk2: who(2, 'accounts_staff') }
  await loadIndiaPreset(b.admin)
  return b
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function draftJournal(by: Actor, b: Books, extra: Record<string, unknown> = {}) {
  const [bank, charges] = await withTenant(b.id, async (tx) => [await accountFor(tx, b.id, 'bank'), await accountFor(tx, b.id, 'bank_charges')])
  return (await saveJournal(by, {
    memo: 'Bank charges',
    postingDate: DAY,
    lines: [{ accountId: charges, debit: '100' }, { accountId: bank, credit: '100' }],
    ...extra,
  })) as { id: string }
}

async function refused(p: Promise<unknown>, code: string, message?: string) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof FinanceError, `expected a FinanceError, got ${String(e)}`)
    assert.equal(e.code, code)
    if (message) assert.equal(e.message, message)
    return true
  })
}

const requestsOf = (b: Books, docId: string) =>
  authDb.execute<{ status: string; link: string }>(sql`select status, link from workflow_requests where institution_id = ${b.id} and doc_id = ${docId} order by created_at`)

test('finance’s rules are engine rules', async () => {
  const b = await books()
  await setApprovalRule(b.admin, { docType: 'journal', minAmount: '1', approver: 'approver' })
  const steps = await withTenant(b.id, (tx) => tx.execute<{ approver_kind: string; approver: string }>(sql`select approver_kind, approver from workflow_rule_steps`))
  assert.deepEqual(steps.rows, [{ approver_kind: 'set', approver: 'finance_approver' }])
  const rules = await listApprovalRules(b.admin)
  assert.equal(rules.length, 1)
  assert.equal(rules[0]!.approver, 'approver')
  assert.equal(rules[0]!.steps, 1)
  assert.equal(rules[0]!.docType, 'journal')
})

test('an old finance capability does not carry over to a non-staff role', async () => {
  const b = await books()
  await grantJob(b.admin, { userId: b.clerk.id, capability: 'approver' })
  const step: wf.StepDef = { seq: 1, kind: 'set', approver: 'finance_approver', slaHours: null, escalateToRole: null }
  assert.equal(await withTenant(b.id, (tx) => wf.matches(tx, b.clerk.id, b.clerk.role, step)), true)
  await authDb.update(users).set({ role: 'student' }).where(eq(users.id, b.clerk.id))
  assert.equal(await withTenant(b.id, (tx) => wf.matches(tx, b.clerk.id, 'student', step)), false)
})

test('a two-step journal needs two approvals, in order', async () => {
  const b = await books()
  await withTenant(b.id, (tx) =>
    wf.setRule(tx, b.id, b.admin, {
      docType: 'journal',
      minAmountPaise: 100,
      steps: [
        { kind: 'role', approver: 'accounts_staff', slaHours: null, escalateToRole: null },
        { kind: 'role', approver: 'institution_admin', slaHours: null, escalateToRole: null },
      ],
    }),
  )
  const j = await draftJournal(b.clerk, b)
  await decideApproval(b.clerk2, { docType: 'journal', docId: j.id, decision: 'approved' })
  await refused(submitJournal(b.clerk2, { journalId: j.id }), 'needs_approval', 'this needs approval by institution admin first')
  await decideApproval(b.admin, { docType: 'journal', docId: j.id, decision: 'approved' })
  await submitJournal(b.clerk2, { journalId: j.id })
  assert.deepEqual((await requestsOf(b, j.id)).rows.map((r) => r.status), ['done'])
})

async function approveBeforeUpgrade(b: Books, journalId: string) {
  const view = await withTenant(b.id, async (tx) => {
    const [row] = await tx.select().from(journals).where(eq(journals.id, journalId))
    const ls = await tx.select().from(journalLines).where(eq(journalLines.journalId, journalId))
    return approvalViewOfJournal(row!, ls.sort((x, y) => x.seq - y.seq))
  })
  await authDb.execute(sql`
    insert into finance_approvals (institution_id, doc_type, doc_id, fingerprint, decision, decided_by, created_at)
    values (${b.id}, 'journal', ${journalId}, ${wf.fingerprint(view)}, 'approved', ${b.admin.id}, now() - interval '1 day')`)
}

test('an approval given before the upgrade still counts', async () => {
  const b = await books()
  await setApprovalRule(b.admin, { docType: 'journal', minAmount: '1', approver: 'institution_admin' })
  const j = await draftJournal(b.clerk, b)
  await refused(submitJournal(b.clerk2, { journalId: j.id }), 'needs_approval')
  await approveBeforeUpgrade(b, j.id)
  await submitJournal(b.clerk2, { journalId: j.id })
  // The request the save opened is withdrawn, not left waiting in the inbox.
  assert.deepEqual((await requestsOf(b, j.id)).rows.map((r) => r.status), ['withdrawn'])
})

test('a workflow refusal overrides a pre-upgrade approval at the same fingerprint', async () => {
  const b = await books()
  await setApprovalRule(b.admin, { docType: 'journal', minAmount: '1', approver: 'institution_admin' })
  const j = await draftJournal(b.clerk, b)
  await approveBeforeUpgrade(b, j.id)
  await decideApproval(b.admin, { docType: 'journal', docId: j.id, decision: 'rejected', note: 'Wrong account' })

  await refused(submitJournal(b.clerk2, { journalId: j.id }), 'needs_approval')
  assert.equal((await pendingApprovals(b.admin)).find((r) => r.docId === j.id)?.refused, true)
  await decideApproval(b.admin, { docType: 'journal', docId: j.id, decision: 'approved' })
  await submitJournal(b.clerk2, { journalId: j.id })
})

test('editing an approved draft needs approving again', async () => {
  const b = await books()
  await setApprovalRule(b.admin, { docType: 'journal', minAmount: '1', approver: 'institution_admin' })
  const j = await draftJournal(b.clerk, b)
  await decideApproval(b.admin, { docType: 'journal', docId: j.id, decision: 'approved' })
  await draftJournal(b.clerk, b, { journalId: j.id, memo: 'A different memo' })
  await refused(submitJournal(b.clerk2, { journalId: j.id }), 'needs_approval')
})

test('saving a draft opens a request; deleting withdraws it', async () => {
  const b = await books()
  const supplier = (await createParty(b.clerk, { code: 'S1', name: 'Supplier One', isSupplier: true })).id
  const toner = (await createItem(b.clerk, { code: 'TONER', name: 'Toner' })).id
  await setApprovalRule(b.admin, { docType: 'purchase_order', minAmount: '0', approver: 'institution_admin' })
  const po = (await saveOrder(b.clerk, {
    kind: 'purchase_order', partyId: supplier, postingDate: DAY, lines: [{ itemId: toner, qty: '10', rate: '2000' }],
  })) as { id: string }
  const made = await requestsOf(b, po.id)
  assert.deepEqual(made.rows, [{ status: 'pending', link: `/m/finance/order?id=${po.id}` }])
  // Saved again unchanged: still one request.
  await saveOrder(b.clerk, { orderId: po.id, kind: 'purchase_order', partyId: supplier, postingDate: DAY, lines: [{ itemId: toner, qty: '10', rate: '2000' }] })
  assert.equal((await requestsOf(b, po.id)).rows.length, 1)
  await deleteOrder(b.clerk, { orderId: po.id })
  assert.deepEqual((await requestsOf(b, po.id)).rows.map((r) => r.status), ['withdrawn'])
})

test('a draft below every threshold opens nothing', async () => {
  const b = await books()
  await setApprovalRule(b.admin, { docType: 'journal', minAmount: '100000', approver: 'institution_admin' })
  const j = await draftJournal(b.clerk, b)
  assert.equal((await requestsOf(b, j.id)).rows.length, 0)
})
