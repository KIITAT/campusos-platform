import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { and, eq, like, sql } from 'drizzle-orm'
import { auditLog, authDb, institutions, users, verifyChains, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { closePeriod, createAccount, setSingleOfficer, trialBalance } from '@campusos/module-finance/api'
import { feePayments, feeRefunds } from './schema'
import {
  chargeStudent,
  createFeeItem,
  issueChargeCredit,
  dueWithin,
  feeLedgerStatement,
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
  assert.equal((row!.detail as { clearingAccountId?: string }).clearingAccountId, c.clearing)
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
  const [log] = await withTenant(c.id, (tx) => tx.select().from(auditLog).where(and(eq(auditLog.entityId, p.id), eq(auditLog.action, 'fee.payment_recorded'))))
  assert.equal((log!.detail as { postingDay?: string }).postingDay, '2026-04-02')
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

/** As `audit()` leaves a transaction: the app role, with a reason set. */
const amend = (c: Campus, id: string, set: Partial<typeof feePayments.$inferInsert>) =>
  withTenant(c.id, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'an audited reason', true)`)
    await tx.update(feePayments).set(set).where(eq(feePayments.id, id))
  })
const secondTerm = async (c: Campus) => (await academic.createTerm(c.admin, { code: 't2', name: 'Sem 2', startsOn: '2026-07-01', endsOn: '2026-11-30' })).id

test('NEW-1870: the database freezes what a gateway receipt says, even for an audited change', async () => {
  const c = await campus()
  const p = await gateway(c)
  const [other] = await authDb.insert(users).values({ email: `s2@${SLUG}${n}.test`, institutionId: c.id, role: 'student', name: 'Two Student' }).returning({ id: users.id })
  const changes: Partial<typeof feePayments.$inferInsert>[] = [
    { status: 'voided', voidedAt: new Date(), voidReason: 'voided by hand' },
    { reference: 'pay_B2' },
    { amountPaise: 1 },
    { method: 'card' },
    { receivedAt: new Date('2026-02-01T06:00:00Z') },
    { studentId: other!.id },
    { termId: await secondTerm(c) },
    { id: '00000000-0000-4000-8000-000000001878' }, // NEW-1878
  ]
  for (const set of changes) {
    await assert.rejects(amend(c, p.id, set), (e) => /fee_payment_gateway_fixed/.test(chain(e)), Object.keys(set).join())
  }
  // Reconciling and clearing a person still work.
  await amend(c, p.id, { reconciledAt: new Date(), reconciledBy: c.admin.id })
  await amend(c, p.id, { recordedBy: null, reconciledBy: null })
})

test('NEW-1871: a gateway refund id is recorded once in its clearing account, however it is typed', async () => {
  const c = await campus()
  const first = await gateway(c)
  const second = await gateway(c, { reference: 'pay_A2' })
  const refund = (paymentId: string, reference: string) => refundPayment(c.admin, { paymentId, amount: '1000', reason: 'refunded at the gateway', reference })
  await refund(first.id, 'rfnd_1')
  await assert.rejects(refund(first.id, 'RFND_1'), code('duplicate_refund_reference'))
  await assert.rejects(refund(second.id, 'rfnd_1'), code('duplicate_refund_reference'))
  await assert.rejects(refund(second.id, '  Rfnd_1  '), code('duplicate_refund_reference'))
  // The index holds without the check, and whatever the writer says about the account.
  await assert.rejects(
    withTenant(c.id, (tx) => tx.insert(feeRefunds).values({ institutionId: c.id, paymentId: second.id, amountPaise: 100, method: 'upi', reference: 'RFND_1', reason: 'written directly' })),
    (e) => /fee_refunds_clearing_reference/.test(chain(e)),
  )
  assert.equal(await balance(c, '1095'), 1_900_000)

  // Another gateway account has its own ids; ordinary refunds may share a reference.
  const spare = (await createAccount(c.admin as never, { code: '1096', name: 'Second gateway', type: 'asset', subtype: 'bank' })).id
  const third = await gateway(c, { reference: 'pay_A3', clearingAccountId: spare })
  await refund(third.id, 'rfnd_1')
  for (const n of [1, 2]) {
    const p = await recordPayment(c.clerk, { studentId: c.studentId, termId: c.termId, amount: '1000', method: 'upi', reference: `utr-${n}`, allowAdvance: true })
    await refund(p.id, 'same-text')
  }
})

// Two terms, so no term lock makes them take turns.
test('NEW-1871: two refunds with one id at the same moment record one', async () => {
  const c = await campus()
  const first = await gateway(c)
  const second = await gateway(c, { reference: 'pay_A2', termId: await secondTerm(c) })
  for (const reference of ['rfnd_1', 'rfnd_2', 'rfnd_3']) {
    const both = await Promise.allSettled(
      [first, second].map((p) => refundPayment(c.admin, { paymentId: p.id, amount: '1000', reason: 'refunded at the gateway', reference })),
    )
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1)
    code('duplicate_refund_reference')((both.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)
  }
})

/** A refund row changed by hand, as `audit()` leaves a transaction. */
const byHand = (c: Campus, run: (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<unknown>) =>
  withTenant(c.id, async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'an audited reason', true)`)
    await run(tx)
  })
const refused = (constraint: string) => (e: unknown) => new RegExp(`${constraint}\\b`).test(chain(e))

test('NEW-1876: the database never changes or deletes a gateway refund; ordinary refunds stay as they were', async () => {
  const c = await campus()
  const p = await gateway(c)
  const second = await gateway(c, { reference: 'pay_A2' })
  const back = (paymentId: string, reference: string) => refundPayment(c.admin, { paymentId, amount: '1000', reason: 'refunded at the gateway', reference })
  const held = await back(p.id, 'rfnd_1')
  const plain = await recordPayment(c.clerk, { studentId: c.studentId, termId: c.termId, amount: '1000', method: 'upi', reference: 'utr-1', allowAdvance: true })
  const ordinary = await back(plain.id, 'rf-plain')
  const one = (id: string) => eq(feeRefunds.id, id)
  for (const set of [{ reference: null }, { reference: 'rfnd_2' }, { amountPaise: 1 }, { paymentId: second.id }, { refundedAt: new Date('2026-02-01T06:00:00Z') }]) {
    await assert.rejects(byHand(c, (tx) => tx.update(feeRefunds).set(set).where(one(held.id))), refused('fee_refund_gateway_fixed'), Object.keys(set).join())
  }
  await assert.rejects(byHand(c, (tx) => tx.delete(feeRefunds).where(one(held.id))), refused('fee_refund_gateway_fixed'))
  // Nor does an ordinary refund become one by being moved.
  await assert.rejects(byHand(c, (tx) => tx.update(feeRefunds).set({ paymentId: second.id }).where(one(ordinary.id))), refused('fee_refund_gateway_fixed'))
  // The person is cleared, ordinary refunds are cleaned up, and an institution leaves with everything.
  await byHand(c, (tx) => tx.update(feeRefunds).set({ refundedBy: null }).where(one(held.id)))
  await byHand(c, (tx) => tx.update(feeRefunds).set({ reference: 'rf-other' }).where(one(ordinary.id)))
  await byHand(c, (tx) => tx.delete(feeRefunds).where(one(ordinary.id)))
  await authDb.delete(institutions).where(eq(institutions.id, c.id))
})

test('NEW-1877: a gateway refund id is plain printable text, without spaces', async () => {
  const c = await campus()
  const p = await gateway(c)
  for (const reference of ['rfnd\u200B_1', '\u200B', 'rfnd\u00AD_1', '\uFF52fnd_1', 'rfnd _1', 'Refund rfnd_1']) {
    await assert.rejects(
      refundPayment(c.admin, { paymentId: p.id, amount: '1000', reason: 'refunded at the gateway', reference }),
      (e) => (assert.equal((e as { status?: number }).status, 400), code('refund_reference_characters')(e)),
      JSON.stringify(reference),
    )
  }
  for (const reference of [null, 'rfnd_1\t', 'rfnd _1']) {
    await assert.rejects(
      byHand(c, (tx) => tx.insert(feeRefunds).values({ institutionId: c.id, paymentId: p.id, amountPaise: 100, method: 'upi', reference, reason: 'written directly' })),
      refused('fee_refunds_clearing'),
      JSON.stringify(reference),
    )
  }
})

test('the student statement holds a gateway receipt and its refund, and closes at the books balance', async () => {
  const c = await campus()
  const p = await gateway(c, { amountPaise: 1_050_000, allowAdvance: true })
  await refundPayment(c.admin, { paymentId: p.id, amount: '500', reason: 'refunded at the gateway', reference: 'rfnd_s1' })
  const st = await feeLedgerStatement(c.admin, c.studentId, c.termId)
  assert.equal(st.reconciled, true)
  assert.equal(st.closingPaise, 0)
  assert.deepEqual(st.rows.map((r) => [r.drPaise, r.crPaise]), [[1_000_000, null], [null, 1_050_000], [50_000, null]])
})
