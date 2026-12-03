import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer, trialBalance, type Actor as Books } from '@campusos/module-finance/api'
import { chargeStudent, issueInvoices, receivableReport, recordPayment, studentLedger, type Actor } from './api'

// Loaded as a record so that, before the functions exist, the tests fail on
// their assertions rather than the whole file failing to load.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (await import('./api')) as Record<string, any>

/**
 * Repairing a legacy free-hand reversed receipt (NEW-92, P1-03f): two administrators, the proved reversal, no new journal.
 */

let n = 0
const SLUG = 'fees-receiptrepair-'

interface Campus {
  id: string
  admin: Actor
  admin2: Actor
  admin3: Actor
  clerk: Actor
  s1: string
  s2: string
  termId: string
  programId: string
}

async function campus(solo = true): Promise<Campus> {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Repair College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `adm2@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm Two' },
      { email: `clerk@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
      { email: `s1@${tag}.test`, institutionId: id, role: 'student', name: 'One Student' },
      { email: `s2@${tag}.test`, institutionId: id, role: 'student', name: 'Two Student' },
      { email: `adm3@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm Three' },
    ])
    .returning({ id: users.id })
  const actor = (k: number, email: string, role: Actor['role']): Actor => ({ id: people[k]!.id, email, role, institutionId: id })
  const admin = actor(0, `adm@${tag}.test`, 'institution_admin')
  const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
  const program = await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
  const term = await academic.createTerm(admin, { code: 't1', name: 'Sem 1', startsOn: '2026-01-05', endsOn: '2026-05-30' })
  const section = await academic.createSection(admin, { programId: program.id, label: 'a', admissionYear: 2026 })
  for (const p of [people[3]!, people[4]!]) {
    await academic.addSectionMember(admin, { sectionId: section.id, userId: p.id })
    await academic.declareProgram(admin, { studentId: p.id, programId: program.id, declaredOn: '2025-07-01' })
  }
  if (solo) await setSingleOfficer(admin, { enabled: true, reason: 'test fixture: one officer' })
  return {
    id,
    admin,
    admin2: actor(1, `adm2@${tag}.test`, 'institution_admin'),
    admin3: actor(5, `adm3@${tag}.test`, 'institution_admin'),
    clerk: actor(2, `clerk@${tag}.test`, 'accounts_staff'),
    s1: people[3]!.id,
    s2: people[4]!.id,
    termId: term.id,
    programId: program.id,
  }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const keyed = (a: Actor, key: string): Actor => ({ ...a, idempotencyKey: key })
const books = (c: Campus): Books => c.admin as unknown as Books
const code = (want: string) => (e: unknown) => (e as { code?: string }).code === want

async function balance(c: Campus, accountCode: string): Promise<number> {
  const tb = await trialBalance(books(c))
  return tb.rows.find((r) => r.code === accountCode)?.balancePaise ?? 0
}
const RECEIVABLE = '1100'

async function reconciled(c: Campus) {
  const r = await withTenant(c.id, (tx) => receivableReport(tx))
  assert.equal(r.differencePaise, 0)
  assert.equal(r.unattributedPaise, 0)
  assert.equal(r.mismatchCount, 0)
}

async function invoiced(c: Campus) {
  await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Hostel, Sem 1', amount: '100' })
  await issueInvoices(c.admin, { termId: c.termId })
}

/** The journal entry of a receipt reversed in Finance by `reverser`, as before P1-03b; the audit row names `audited` (the reverser by default), or none. */
async function reverseFreeHand(c: Campus, paymentId: string, reverser: Actor, audited: boolean | Actor = true) {
  await withTenant(c.id, async (tx) => {
    const { reverseWithin } = await import('@campusos/module-finance/api')
    const { audit } = await import('@campusos/db')
    const [e] = (await tx.execute(sql`select id from finance_journal_entries where source_ref = ${'payment:' + paymentId}`)).rows as { id: string }[]
    await reverseWithin(tx, c.id, reverser.id, e!.id, 'free hand', '2026-03-01')
    if (audited === false) return
    const by = audited === true ? reverser : audited
    await audit(tx, {
      institutionId: c.id,
      actorId: by.id,
      actorEmail: by.email ?? null,
      moduleId: 'finance',
      action: 'journal.reverse',
      entity: 'finance_journal_entries',
      entityId: e!.id,
      reason: 'free hand',
    })
  })
}

/** A receipt recorded (by the clerk unless said), then reversed free-hand in finance by admin two. */
async function legacyReversed(c: Campus, opts: { recorder?: Actor; audited?: boolean | Actor } = {}) {
  const p = await recordPayment(opts.recorder ?? c.clerk, { studentId: c.s1, termId: c.termId, amount: '100', method: 'cash', allowAdvance: true })
  await reverseFreeHand(c, p.id, c.admin2, opts.audited ?? true)
  return p
}

test('the receipt repair workflow exists', () => {
  assert.equal(typeof api.requestReceiptRepair, 'function', 'requestReceiptRepair is missing')
})

test('an ordinary void of a free-hand reversed receipt is refused; a two-admin repair voids it with no new journal (NEW-92)', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  await assert.rejects(() => api.voidPayment(c.admin, { paymentId: p.id, reason: 'entered against the wrong student' }), code('already_reversed'))
  const journal = async () =>
    Number((await withTenant(c.id, async (tx) => (await tx.execute(sql`select count(*)::int as n from finance_journal_entries`)).rows[0] as { n: number })).n)
  const entries = await journal()

  assert.equal(typeof api.requestReceiptRepair, 'function', 'requestReceiptRepair is missing')
  const req = await api.requestReceiptRepair(keyed(c.admin, 'repair-req-0001'), { paymentId: p.id, reason: 'reversed free-hand before the void existed' })
  const done = await api.decideReceiptRepair(keyed(c.admin2, 'repair-dec-0001'), { repairId: req.id, decision: 'applied', reason: 'checked the journal and the audit trail' })
  assert.equal(done.decision, 'applied')

  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.outstandingPaise, 10_000)
  assert.equal((l.payments[0] as { status?: string }).status, 'voided')
  assert.equal(await journal(), entries, 'no journal entry was added')
  assert.equal(await balance(c, RECEIVABLE), 10_000)
  await reconciled(c)
})

/** The database's own message, which drizzle keeps on the cause. */
const cause = (re: RegExp) => (e: unknown) => re.test(String((e as { cause?: { message?: string } }).cause?.message))

const sqlRows = (c: Campus, q: ReturnType<typeof sql>) => withTenant(c.id, async (tx) => (await tx.execute(q)).rows as Record<string, unknown>[])

test('the repair table needs a proved reversal, two different people and a final decision (fees 0014)', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  const [rev] = await sqlRows(c, sql`select r.id from finance_journal_entries r join finance_journal_entries o on o.id = r.reversal_of where o.source_ref = ${'payment:' + p.id}`)
  const reversalId = String(rev!.id)
  // A reversal that is not this payment's is refused.
  const [other] = await sqlRows(c, sql`select id from finance_journal_entries where reversal_of is null and source_ref <> ${'payment:' + p.id} limit 1`)
  await assert.rejects(() =>
    sqlRows(c, sql`insert into fee_receipt_repairs (institution_id, payment_id, reversal_id, requested_by, request_reason)
        values (${c.id}::uuid, ${p.id}::uuid, ${String(other!.id)}::uuid, ${c.admin.id}, 'not its reversal')`),
  )
  const [row] = await sqlRows(c, sql`insert into fee_receipt_repairs (institution_id, payment_id, reversal_id, requested_by, request_reason)
        values (${c.id}::uuid, ${p.id}::uuid, ${reversalId}::uuid, ${c.admin.id}, 'reversed free-hand') returning id`)
  const id = String(row!.id)
  // Self-decision is refused by the table; a second open request for the payment is too.
  await assert.rejects(() => sqlRows(c, sql`update fee_receipt_repairs set decision = 'applied', decided_by = ${c.admin.id}, decided_at = now(), decision_reason = 'myself' || 'ok' where id = ${id}::uuid`))
  await assert.rejects(() =>
    sqlRows(c, sql`insert into fee_receipt_repairs (institution_id, payment_id, reversal_id, requested_by, request_reason)
        values (${c.id}::uuid, ${p.id}::uuid, ${reversalId}::uuid, ${c.admin2.id}, 'again please')`),
  )
  await sqlRows(c, sql`update fee_receipt_repairs set decision = 'rejected', decided_by = ${c.admin2.id}, decided_at = now(), decision_reason = 'not convinced' where id = ${id}::uuid`)
  // Final, and retained.
  await assert.rejects(() => sqlRows(c, sql`update fee_receipt_repairs set decision = 'applied', decision_reason = 'changed my mind' where id = ${id}::uuid`), cause(/final/))
  await assert.rejects(() => sqlRows(c, sql`delete from fee_receipt_repairs where id = ${id}::uuid`), cause(/retained/))
  // Another tenant sees none.
  const o = await campus(false)
  assert.equal((await sqlRows(o, sql`select 1 from fee_receipt_repairs`)).length, 0)
})

// --- who may repair, what must be proved, how it races (P1-03f step 7) -----------------

const request = (c: Campus, paymentId: string, by: Actor = c.admin, reason = 'reversed free-hand before the void existed') =>
  api.requestReceiptRepair(keyed(by, `rr-req-${Math.random().toString(36).slice(2, 10)}`), { paymentId, reason })
const decide = (c: Campus, repairId: string, decision: 'applied' | 'rejected', by: Actor, reason = 'checked the journal and the audit trail') =>
  api.decideReceiptRepair(keyed(by, `rr-dec-${Math.random().toString(36).slice(2, 10)}`), { repairId, decision, reason })

const journalCount = async (c: Campus) =>
  Number((await sqlRows(c, sql`select count(*)::int as n from finance_journal_entries`))[0]!.n)
const auditCount = async (c: Campus, action: string) =>
  Number((await sqlRows(c, sql`select count(*)::int as n from audit_log where action = ${action}`))[0]!.n)
const titles = async (c: Campus, userId: string) =>
  (await sqlRows(c, sql`select title from notifications where user_id = ${userId}`)).map((r) => String(r.title))
const receiptNotes = async (c: Campus, userId: string) => (await titles(c, userId)).filter((t) => t === 'Receipt cancelled').length

test('only an administrator of the institution asks for or decides a repair; a foreign receipt or request looks like none', async () => {
  const c = await campus(false)
  const other = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  await assert.rejects(() => request(c, p.id, c.clerk), code('forbidden'))
  await assert.rejects(() => request(c, p.id, { id: c.s1, role: 'student', institutionId: c.id }), code('forbidden'))
  await assert.rejects(() => request(c, p.id, other.admin), code('receipt_repair_ineligible'))
  await assert.rejects(() => api.receiptRepairView(c.clerk), code('forbidden'))
  const req = await request(c, p.id)
  await assert.rejects(() => decide(c, req.id, 'applied', c.clerk), code('forbidden'))
  await assert.rejects(() => decide(c, req.id, 'applied', other.admin), code('no_such_receipt_repair'))
  await assert.rejects(() => decide(c, '00000000-0000-4000-8000-000000000000', 'applied', c.admin2), code('no_such_receipt_repair'))
  assert.equal(await auditCount(c, 'fee.receipt_repair_applied'), 0)
})

test('one administrator never decides their own request, nor one on a receipt they recorded, single-officer mode or not', async () => {
  const c = await campus(true)
  await invoiced(c)
  // The administrator recorded the receipt; admin two reversed it free-hand.
  const p = await legacyReversed(c, { recorder: c.admin })
  const req = await request(c, p.id, c.admin2)
  await assert.rejects(() => decide(c, req.id, 'applied', c.admin2), code('separation_of_duties'))
  await assert.rejects(() => decide(c, req.id, 'rejected', c.admin2), code('separation_of_duties'))
  await assert.rejects(() => decide(c, req.id, 'applied', c.admin), code('separation_of_duties'))
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).payments.every((x) => (x as { status?: string }).status === 'live'), true)
  const done = await decide(c, req.id, 'applied', c.admin3)
  assert.equal(done.decision, 'applied')
  assert.equal(done.notice, 'Receipt repair applied.')
})

test('a receipt with no proved legacy reversal is refused: live and untouched, wrong or absent audit, refunded, already void, unknown recorder', async () => {
  const c = await campus(false)
  await invoiced(c)
  const live = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '10', method: 'cash', allowAdvance: true })
  await assert.rejects(() => request(c, live.id), code('receipt_repair_ineligible'))

  const noAudit = await legacyReversed(c, { audited: false })
  await assert.rejects(() => request(c, noAudit.id), code('receipt_repair_ineligible'))

  const wrongActor = await legacyReversed(c, { audited: c.admin3 })
  await assert.rejects(() => request(c, wrongActor.id), code('receipt_repair_ineligible'))

  const refunded = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '20', method: 'cash', allowAdvance: true })
  await api.refundPayment(keyed(c.admin2, 'rr-refund-0001'), { paymentId: refunded.id, amount: '5', reason: 'part given back' })
  await reverseFreeHand(c, refunded.id, c.admin2, true)
  await assert.rejects(() => request(c, refunded.id), code('receipt_repair_ineligible'))

  const voided = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '30', method: 'cash', allowAdvance: true })
  await api.voidPayment(c.admin, { paymentId: voided.id, reason: 'entered against the wrong student' })
  await assert.rejects(() => request(c, voided.id), code('receipt_repair_ineligible'))

  // A reversal that does not mirror the receipt line for line is not the one we can repair on.
  const skewed = await legacyReversed(c)
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(sql`update finance_journal_lines set debit_paise = debit_paise + 1
      where entry_id = (select r.id from finance_journal_entries r join finance_journal_entries o on o.id = r.reversal_of where o.source_ref = ${'payment:' + skewed.id})
        and debit_paise > 0`)
  })
  await assert.rejects(() => request(c, skewed.id), code('receipt_repair_ineligible'))

  // An unknown recorder can be requested but never approved.
  const unknown = await legacyReversed(c)
  await authDb.execute(sql`update fee_payments set recorded_by = null where id = ${unknown.id}::uuid`)
  const req = await request(c, unknown.id)
  await assert.rejects(() => decide(c, req.id, 'applied', c.admin2), code('receipt_repair_ineligible'))
  assert.equal(await auditCount(c, 'fee.receipt_repair_applied'), 0)
})

test('a repeated request or decision is the same one; a rejection frees the receipt for a fresh request', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  const first = await api.requestReceiptRepair(keyed(c.admin, 'rr-same-0001'), { paymentId: p.id, reason: 'reversed free-hand before the void existed' })
  const again = await api.requestReceiptRepair(keyed(c.admin, 'rr-same-0002'), { paymentId: p.id.toUpperCase(), reason: 'reversed free-hand before the void existed' })
  assert.equal(again.id, first.id)
  assert.equal(await auditCount(c, 'fee.receipt_repair_requested'), 1)
  await assert.rejects(() => request(c, p.id, c.admin, 'a different reason altogether'), code('receipt_repair_closed'))
  await assert.rejects(() => request(c, p.id, c.admin2), code('receipt_repair_closed'))

  const no = await decide(c, first.id, 'rejected', c.admin2, 'not convinced yet')
  assert.equal(no.notice, 'Receipt repair rejected.')
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).payments.every((x) => (x as { status?: string }).status === 'live'), true)
  assert.equal(await receiptNotes(c, c.s1), 0, 'a rejection tells no one')
  const replay = await api.decideReceiptRepair(keyed(c.admin2, 'rr-dec-again-1'), { repairId: first.id, decision: 'rejected', reason: 'not convinced yet' })
  assert.equal(replay.id, first.id)
  await assert.rejects(() => decide(c, first.id, 'applied', c.admin2, 'changed my mind now'), code('receipt_repair_closed'))
  await assert.rejects(() => decide(c, first.id, 'rejected', c.admin3, 'not convinced yet'), code('receipt_repair_closed'))

  const second = await request(c, p.id, c.admin3, 'fresh request after the rejection')
  assert.notEqual(second.id, first.id)
  const done = await decide(c, second.id, 'applied', c.admin2)
  assert.equal(done.decision, 'applied')
  const sameAgain = await api.decideReceiptRepair(keyed(c.admin2, 'rr-dec-again-2'), { repairId: second.id, decision: 'applied', reason: 'checked the journal and the audit trail' })
  assert.equal(sameAgain.id, second.id)
  await assert.rejects(() => decide(c, second.id, 'applied', c.admin), code('receipt_repair_closed'))
  assert.equal(await auditCount(c, 'fee.receipt_repair_applied'), 1)
  assert.equal(await receiptNotes(c, c.s1), 1, 'one notice, none on a replay')
  await assert.rejects(() => request(c, p.id, c.admin3, 'a third go at it'), code('receipt_repair_closed'))
})

test('applying leaves the books as they are, settles the ledger against them, tells the family once and keeps the receipt findable (NEW-92)', async () => {
  const c = await campus(false)
  const other = await campus(false)
  await invoiced(c)
  await invoiced(other)
  const p = await legacyReversed(c)
  const otherReceipt = await recordPayment(other.clerk, { studentId: other.s1, termId: other.termId, amount: '100', method: 'cash' })
  assert.equal(otherReceipt.receiptNo, p.receiptNo, 'fixture: the same receipt number in two institutions')

  const lines = async () => sqlRows(c, sql`select entry_id, account_id, debit_paise, credit_paise from finance_journal_lines order by entry_id, account_id, debit_paise`)
  const linesBefore = await lines()
  const before = await journalCount(c)

  // The exact number finds it; another spelling, and another institution's identical number, do not.
  const view = await api.receiptRepairView(c.admin, p.receiptNo)
  assert.equal(view.candidate?.paymentId, p.id)
  if (p.receiptNo.toLowerCase() !== p.receiptNo) assert.equal((await api.receiptRepairView(c.admin, p.receiptNo.toLowerCase())).candidate, null)
  assert.equal((await api.receiptRepairView(other.admin, otherReceipt.receiptNo)).candidate, null)
  assert.deepEqual((await api.receiptRepairView(other.admin)).pending, [])

  const req = await request(c, p.id)
  const pending = await api.receiptRepairView(c.admin)
  assert.deepEqual(pending.pending.map((x: { id: string }) => x.id), [req.id])
  assert.equal((await api.receiptRepairView(c.admin, p.receiptNo)).candidate, null, 'a request is open')
  assert.equal((await api.receiptRepairView(c.admin, p.receiptNo)).pending.length, 1)
  await decide(c, req.id, 'applied', c.admin2)
  assert.equal((await api.receiptRepairView(c.admin)).pending.length, 0)

  assert.equal(await journalCount(c), before, 'no journal entry was added')
  assert.deepEqual(await lines(), linesBefore, 'no line moved')
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.outstandingPaise, 10_000)
  assert.equal((l.payments[0] as { status?: string }).status, 'voided')
  await reconciled(c)
  assert.equal(await receiptNotes(c, c.s1), 1)
  // The receipt is still found by its number, now void.
  const found = await api.searchFeeReceipts(c.admin, new Request('https://x/?q=' + encodeURIComponent(p.receiptNo)))
  assert.deepEqual(found.hits.map((h: { id: string; detail: string }) => [h.id, h.detail]), [[p.id, 'Void']])
  // And the repair rows are retained evidence.
  assert.equal((await sqlRows(c, sql`select 1 from fee_receipt_repairs where decision = 'applied'`)).length, 1)
})

/** Hold the payment row lock, as a void, a refund or a repair would. */
async function holdingPayment(paymentId: string, during: () => Promise<void>) {
  let release!: () => void
  const held = new Promise<void>((ok) => (release = ok))
  let holding!: () => void
  const locked = new Promise<void>((ok) => (holding = ok))
  const holder = authDb.transaction(async (tx) => {
    await tx.execute(sql`select id from fee_payments where id = ${paymentId}::uuid for update`)
    holding()
    await held
  })
  await locked
  try {
    await during()
  } finally {
    release()
    await holder
  }
}

async function waitForPaymentWaiters(want: number) {
  const until = Date.now() + 5000
  for (;;) {
    const r = await authDb.execute(sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%fee_payments%for update%'`)
    if ((r.rows[0] as { n: number }).n >= want) return
    if (Date.now() > until) throw new Error(`fewer than ${want} waiters after 5 s`)
    await new Promise((ok) => setTimeout(ok, 50))
  }
}

test('two administrators approving at once on the payment lock: one repair applies, the other finds it closed, no journal moves', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  const req = await request(c, p.id, c.admin)
  const before = await journalCount(c)
  let a!: Promise<unknown>
  let b!: Promise<unknown>
  await holdingPayment(p.id, async () => {
    a = decide(c, req.id, 'applied', c.admin2).then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    b = decide(c, req.id, 'applied', c.admin3).then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    await waitForPaymentWaiters(2)
  })
  const results = (await Promise.all([a, b])) as { ok?: unknown; err?: { code?: string } }[]
  assert.equal(results.filter((r) => r.ok).length, 1)
  assert.equal(results.find((r) => r.err)!.err!.code, 'receipt_repair_closed')
  assert.equal(await auditCount(c, 'fee.receipt_repair_applied'), 1)
  assert.equal(await journalCount(c), before)
  assert.equal(await receiptNotes(c, c.s1), 1)
  await reconciled(c)
})

test('a refund before the request makes the receipt ineligible; a repair before a refund makes the refund refuse', async () => {
  const c = await campus(false)
  await invoiced(c)
  const a = await legacyReversed(c)
  const req = await request(c, a.id)
  // The refund lands between the request and the decision: the decision re-proves and refuses.
  await api.refundPayment(keyed(c.admin3, 'rr-race-refund-1'), { paymentId: a.id, amount: '10', reason: 'part given back' })
  await assert.rejects(() => decide(c, req.id, 'applied', c.admin2), code('receipt_repair_ineligible'))

  const b = await legacyReversed(c)
  const reqB = await request(c, b.id)
  await decide(c, reqB.id, 'applied', c.admin2)
  await assert.rejects(() => api.refundPayment(keyed(c.admin3, 'rr-race-refund-2'), { paymentId: b.id, amount: '10', reason: 'part given back' }), code('payment_not_live'))
})

test('the repair page finds an exact receipt, offers the request, then the decision, to administrators only (P1-03f)', async () => {
  const { pages } = await import('./pages')
  const page = pages.find((p) => p.path === '/receipt-repairs')
  assert.ok(page, 'the repair page is registered')
  assert.deepEqual([...page.roles!].sort(), ['institution_admin', 'super_admin'])

  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  const load = async (by: Actor, no?: string) =>
    (await page.load!(by as never, new Request('https://x/m/fees/receipt-repairs' + (no ? `?receiptNo=${encodeURIComponent(no)}` : '')))) as Record<string, unknown>
  const forms = (data: Record<string, unknown>) => page.sections(data as never).filter((s) => s.kind === 'form') as { path: string; fields: { name: string; value?: string }[] }[]

  const found = await load(c.admin, p.receiptNo)
  const request = forms(found).find((f) => f.path === '/receipt-repairs/request')
  assert.ok(request, 'a request form for the exact receipt')
  assert.equal(request.fields.find((f) => f.name === 'paymentId')!.value, p.id)
  assert.equal(forms(await load(c.admin)).some((f) => f.path === '/receipt-repairs/request'), false, 'no candidate without a number')
  await assert.rejects(() => load(c.clerk, p.receiptNo), code('forbidden'))

  const req = await api.requestReceiptRepair(keyed(c.admin, 'page-repair-0001'), { paymentId: p.id, reason: 'reversed free-hand before the void existed' })
  const pending = await load(c.admin2)
  assert.deepEqual((pending.pending as { id: string }[]).map((x) => x.id), [req.id])
  assert.ok(forms(pending).some((f) => f.path === '/receipt-repairs/decide'), 'a decision form when something waits')
  const done = await api.decideReceiptRepair(keyed(c.admin2, 'page-repair-0002'), { repairId: req.id, decision: 'applied', reason: 'checked the journal and the audit trail' })
  assert.equal(done.decision, 'applied')
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(JSON.stringify(l).includes('reversed free-hand before'), false, 'the request reason is not shown to the student')
})

test('a repair is refused when the books no longer differ from the ledger by the receipt (a later entry put the money back)', async () => {
  const c = await campus(false)
  await invoiced(c)
  const p = await legacyReversed(c)
  const req = await request(c, p.id)
  // After the free-hand reversal, a later entry of Fees' own kind posted the same money to the receivable again.
  await withTenant(c.id, async (tx) => {
    const { postWithin } = await import('@campusos/module-finance/api')
    await postWithin(tx, c.id, c.admin2.id, {
      memo: 'free-hand re-post',
      sourceModule: 'fees',
      sourceRef: `payment:${p.id}:repost`,
      lines: [
        { purpose: 'cash', debitPaise: 10_000 },
        { purpose: 'fees_receivable', creditPaise: 10_000 },
      ],
    })
  })
  await assert.rejects(() => decide(c, req.id, 'applied', c.admin3), code('receipt_repair_ineligible'))
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).payments.every((x) => (x as { status?: string }).status === 'live'), true)
  assert.equal(await auditCount(c, 'fee.receipt_repair_applied'), 0)
})

test('two legacy receipts of one student can both be repaired, in either order', async () => {
  const c = await campus(false)
  await invoiced(c)
  const a = await legacyReversed(c)
  const b = await legacyReversed(c)
  const ra = await request(c, a.id)
  const rb = await request(c, b.id)
  await decide(c, rb.id, 'applied', c.admin3)
  await decide(c, ra.id, 'applied', c.admin3)
  await reconciled(c)
})
