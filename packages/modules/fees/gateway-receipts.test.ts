import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { and, eq, like, sql } from 'drizzle-orm'
import { auditLog, authDb, institutions, users, verifyChains, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { closePeriod, createAccount, setSingleOfficer, trialBalance } from '@campusos/module-finance/api'
import { feePayments } from './schema'
import {
  chargeStudent,
  createFeeItem,
  issueChargeCredit,
  dueWithin,
  issueInvoices,
  paymentForReceipt,
  reconciliation,
  recordPayment,
  recordPaymentWithin,
  refundPayment,
  statementView,
  voidPayment,
  type Actor,
  type PaymentInput,
} from './api'
import { pages } from './pages'

/** P2-20 cut a: a receipt for money that is at a payment gateway, not yet in the bank. */

let n = 0
const SLUG = 'fees-gateway-'

async function campus() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Gateway College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `clerk@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One Student' },
    ])
    .returning({ id: users.id })
  const admin: Actor = { id: people[0]!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  const clerk: Actor = { id: people[1]!.id, email: `clerk@${tag}.test`, role: 'accounts_staff', institutionId: id }
  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  const program = await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(admin, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })
  const section = await academic.createSection(admin, { programId: program.id, label: 'a', admissionYear: 2026 })
  const studentId = people[2]!.id
  await academic.addSectionMember(admin, { sectionId: section.id, userId: studentId })
  await academic.declareProgram(admin, { studentId, programId: program.id, declaredOn: '2025-07-01' })
  await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
  await createFeeItem(admin, { programId: program.id, termId: term.id, label: 'Tuition', amount: '10000' })
  await issueInvoices(admin, { termId: term.id })
  const clearing = await createAccount(admin as never, { code: '1095', name: 'Gateway, money on its way', type: 'asset', subtype: 'bank' })
  return { id, admin, clerk, studentId, termId: term.id, programId: program.id, clearing: clearing.id }
}
type Campus = Awaited<ReturnType<typeof campus>>

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** As the payments module will: no signed-in person, its own transaction. */
const gateway = (c: Campus, more: Partial<PaymentInput> = {}) =>
  withTenant(c.id, (tx) =>
    recordPaymentWithin(tx, c.id, { id: null, role: 'institution_admin', institutionId: c.id } as never, {
      studentId: c.studentId,
      termId: c.termId,
      amountPaise: 1_000_000,
      method: 'upi',
      reference: 'pay_A1',
      receivedAt: new Date(),
      notes: null,
      clearingAccountId: c.clearing,
      ...more,
    }),
  )

const balance = async (c: Campus, code: string) => (await trialBalance(c.admin as never)).rows.find((r) => r.code === code)?.balancePaise ?? 0
const agrees = async (c: Campus) => assert.equal((await reconciliation(c.admin)).differencePaise, 0)
const chain = (e: unknown): string => {
  let text = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) text += `${x.message} ${(x as { constraint?: string }).constraint ?? ''}\n`
  return text
}
const code = (want: string) => (e: unknown) => (assert.equal((e as { code?: string }).code, want, chain(e)), true)

test('a receipt with a clearing account debits it, not the bank, and the receivable check agrees', async () => {
  const c = await campus()
  const p = await gateway(c)
  assert.equal(p.recordedBy, null)
  assert.equal(await balance(c, '1095'), 1_000_000)
  assert.equal(await balance(c, '1010'), 0)
  assert.equal(await balance(c, '1100'), 0)
  await agrees(c)
  const [row] = await withTenant(c.id, (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityId, p.id), eq(auditLog.action, 'fee.payment_recorded'))))
  assert.equal(row!.actorId, null)
  assert.equal(row!.actorEmail, null)
  assert.deepEqual((await verifyChains({ institutionId: c.id })).problems, [])
})

test('an ordinary receipt behaves as before', async () => {
  const c = await campus()
  const p = await recordPayment(c.clerk, { studentId: c.studentId, termId: c.termId, amount: '10000', method: 'upi' })
  assert.equal(p.clearingAccountId, null)
  assert.equal(await balance(c, '1010'), 1_000_000)
  assert.equal(await balance(c, '1095'), 0)
  assert.equal((await withTenant(c.id, (tx) => dueWithin(tx, c.studentId, c.termId))), 0)
  await voidPayment(c.admin, { paymentId: p.id, reason: 'entered twice' })
  assert.equal((await withTenant(c.id, (tx) => dueWithin(tx, c.studentId, c.termId))), 1_000_000)
})

test('a gateway receipt cannot be voided', async () => {
  const c = await campus()
  const p = await gateway(c)
  await assert.rejects(voidPayment(c.admin, { paymentId: p.id, reason: 'mistake made' }), code('gateway_receipt'))
  assert.equal(await balance(c, '1095'), 1_000_000)
})

test('its refund goes back by the same method, with a reference used once, from the clearing account', async () => {
  const c = await campus()
  const p = await gateway(c)
  const refund = (more: Record<string, unknown>) => refundPayment(c.admin, { paymentId: p.id, amount: '1000', reason: 'refunded at the gateway', reference: 'rfnd_1', ...more })
  await assert.rejects(refund({ method: 'cash' }), code('refund_method'))
  await assert.rejects(refund({ reference: '  ' }), code('refund_reference_required'))
  await refund({})
  await assert.rejects(refund({}), code('duplicate_refund_reference'))
  assert.equal(await balance(c, '1095'), 900_000)
  assert.equal(await balance(c, '1010'), 0)
  await agrees(c)
})

test('in a term with a credit note the whole refund of a gateway receipt is still recorded', async () => {
  const c = await campus()
  const charge = await chargeStudent(c.clerk, { studentId: c.studentId, termId: c.termId, label: 'Lab fine', amount: '500' })
  await issueInvoices(c.admin, { termId: c.termId })
  const p = await gateway(c, { amountPaise: 1_050_000 })
  await issueChargeCredit({ ...c.admin, idempotencyKey: 'credit-gateway-1' }, { chargeId: charge.id, amount: '500', reason: 'raised in error' })
  await refundPayment(c.admin, { paymentId: p.id, amount: '10500', reason: 'refunded at the gateway', reference: 'rfnd_9' })
  assert.equal(await balance(c, '1095'), 0)
  await agrees(c)
})

test('postingDay moves the journal and the number, not the printed day', async () => {
  const c = await campus()
  const received = new Date('2026-03-20T06:00:00Z')
  await closePeriod(c.admin as never, { year: 2026, month: 3, override: true, overrideReason: 'closed for the gateway test' })
  await assert.rejects(gateway(c, { receivedAt: received }), code('period_closed'))
  const p = await gateway(c, { receivedAt: received, postingDay: '2026-04-02' })
  assert.match(p.receiptNo, /\/2627\//)
  assert.equal(p.receivedAt.toISOString(), received.toISOString())
  const [e] = (await withTenant(c.id, (tx) => tx.execute(sql`select posting_date::text as day from finance_journal_entries where source_ref = ${'payment:' + p.id}`))).rows
  assert.equal((e as { day: string }).day, '2026-04-02')
  assert.equal((await paymentForReceipt(c.admin, p.id)).receivedOn, '2026-03-20')
})

// Card, and no term lock: only the new index can stop these (the UTR rule covers upi and bank transfer alone).
test('one gateway reference is receipted once, also at the same moment', async () => {
  const c = await campus()
  const both = await Promise.allSettled([gateway(c, { method: 'card' }), gateway(c, { method: 'card' })])
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1)
  code('duplicate_reference')((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)
  await assert.rejects(gateway(c, { method: 'card' }), code('duplicate_reference'))
  assert.equal(await balance(c, '1095'), 1_000_000)
})

test('the database refuses cash, a missing reference, a later change and another institution account', async () => {
  const c = await campus()
  const other = await campus()
  await assert.rejects(gateway(c, { method: 'cash' }), (e) => /fee_payments_clearing/.test(chain(e)))
  await assert.rejects(gateway(c, { method: 'card', reference: ' ' }), (e) => /fee_payments_clearing/.test(chain(e)))
  await assert.rejects(gateway(c, { clearingAccountId: other.clearing }), code('no_such_account'))
  const p = await gateway(c)
  for (const reason of [null, 'an audited reason']) {
    await assert.rejects(
      withTenant(c.id, async (tx) => {
        if (reason) await tx.execute(sql`select set_config('app.audit_reason', ${reason}, true)`)
        await tx.update(feePayments).set({ clearingAccountId: null }).where(eq(feePayments.id, p.id))
      }),
      (e) => /fee_payment_clearing_fixed/.test(chain(e)),
    )
  }
})

test('the Void form leaves a gateway receipt out, and the statement page warns', async () => {
  const c = await campus()
  const fb = await import('@campusos/module-finance/api')
  await fb.createBankAccount(c.admin as never, { accountId: await withTenant(c.id, (tx) => fb.accountFor(tx, c.id, 'bank')), bankName: 'SBI', accountNumber: '123456789' } as never)
  const page = pages.find((p) => p.path === '/student')!
  const warned = async () => Boolean((await statementView(c.clerk) as { gateway?: boolean }).gateway)
  assert.equal(await warned(), false)
  const p = await gateway(c)
  assert.equal(await warned(), true)
  const data = (await page.load!(c.admin as never, new Request(`https://x/m/fees/student?studentId=${c.studentId}&termId=${c.termId}`))) as { voidable: unknown[]; receipts: { value: string }[] }
  assert.deepEqual(data.voidable, [])
  assert.equal(data.receipts[0]!.value, p.id)
})
