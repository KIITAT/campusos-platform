import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { setSingleOfficer, trialBalance, type Actor as Books } from '@campusos/module-finance/api'
import { chargeStudent, issueInvoices, listStudentCharges, receivableReport, recordPayment, studentLedger, type Actor } from './api'

// Loaded as a record so that, before the functions exist, the tests fail on
// their assertions rather than the whole file failing to load.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api = (await import('./api')) as Record<string, any>

/**
 * A credit note against one invoiced student charge (NEW-102, P1-03f): a
 * noncash correction of a billed amount, posted Dr fee income / Cr fees
 * receivable, so the student ledger and the books move together.
 */

let n = 0
const SLUG = 'fees-chargecredit-'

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
    .values({ slug: tag, name: 'Credit College', allowedEmailDomains: [`${tag}.test`] })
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
const INCOME = '4000'

async function reconciled(c: Campus) {
  const r = await withTenant(c.id, (tx) => receivableReport(tx))
  assert.equal(r.differencePaise, 0)
  assert.equal(r.unattributedPaise, 0)
  assert.equal(r.mismatchCount, 0)
}

/** An invoiced Rs 100 personal charge on student one. */
async function invoicedCharge(c: Campus, amount = '100') {
  await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Hostel, Sem 1', amount })
  await issueInvoices(c.admin, { termId: c.termId })
  const row = (await listStudentCharges(c.admin, c.termId)).rows.find((r) => r.studentId === c.s1)
  assert.ok(row, 'the charge exists')
  assert.equal(row.state, 'invoiced')
  return row
}

test('the charge credit workflow exists', () => {
  assert.equal(typeof api.issueChargeCredit, 'function', 'issueChargeCredit is missing')
})

test('a credit note moves the ledger and the books by the same amount and moves no cash (NEW-102)', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  const before = { rec: await balance(c, RECEIVABLE), inc: await balance(c, INCOME) }
  assert.equal(typeof api.issueChargeCredit, 'function', 'issueChargeCredit is missing')
  const r = await api.issueChargeCredit(keyed(c.admin, 'credit-key-0001'), { chargeId: ch.id, amount: '40', reason: 'unused days, left early' })
  assert.equal(r.amountPaise, 4000)

  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.chargedPaise, 10_000, 'the gross billed stays')
  assert.equal(l.creditedPaise, 4000)
  assert.equal(l.balancePaise, 6000)
  assert.equal(await balance(c, RECEIVABLE), before.rec - 4000)
  assert.equal(await balance(c, INCOME), before.inc - 4000, 'income is debited, so its balance falls')
  await reconciled(c)
  const cash = await withTenant(c.id, async (tx) =>
    (
      await tx.execute(sql`
        select count(*)::int as n from finance_journal_lines l
          join finance_accounts a on a.id = l.account_id and a.purpose in ('cash', 'bank')
          join finance_journal_entries e on e.id = l.entry_id where e.source_ref like 'charge-credit:%'`)
    ).rows[0] as { n: number },
  )
  assert.equal(cash.n, 0)
})

/** The database's own message, which drizzle keeps on the cause. */
const cause = (re: RegExp) => (e: unknown) => re.test(String((e as { cause?: { message?: string } }).cause?.message))

const sqlRows = (c: Campus, q: ReturnType<typeof sql>) => withTenant(c.id, async (tx) => (await tx.execute(q)).rows as Record<string, unknown>[])

test('the credit tables fence tenants, refuse a foreign or fixed row and keep what was written (fees 0014)', async () => {
  const c = await campus()
  const other = await campus()
  const ch = await invoicedCharge(c)
  const [inv] = await sqlRows(c, sql`select id from fee_invoices where student_id = ${c.s1} and term_id = ${c.termId}::uuid`)
  const invoiceId = String(inv!.id)
  await sqlRows(c, sql`insert into fee_invoice_student_charges (institution_id, invoice_id, charge_id) values (${c.id}::uuid, ${invoiceId}::uuid, ${ch.id}::uuid) on conflict do nothing`)
  const [note] = await sqlRows(
    c,
    sql`insert into fee_charge_credit_notes (institution_id, invoice_id, charge_id, student_id, term_id, amount_paise, reason, issued_by, posting_date)
        values (${c.id}::uuid, ${invoiceId}::uuid, ${ch.id}::uuid, ${c.s1}, ${c.termId}::uuid, 4000, 'unused days', ${c.admin.id}, '2026-03-01') returning id`,
  )

  // Another tenant reads nothing, and cannot link or credit this tenant's invoice.
  assert.equal((await sqlRows(other, sql`select 1 from fee_charge_credit_notes`)).length, 0)
  assert.equal((await sqlRows(other, sql`select 1 from fee_invoice_student_charges`)).length, 0)
  await assert.rejects(() =>
    sqlRows(other, sql`insert into fee_invoice_student_charges (institution_id, invoice_id, charge_id) values (${other.id}::uuid, ${invoiceId}::uuid, ${ch.id}::uuid)`),
  )
  // A note on a charge that is not on that invoice's student, or for a bigger paise than the check allows, is refused.
  await assert.rejects(() =>
    sqlRows(c, sql`insert into fee_charge_credit_notes (institution_id, invoice_id, charge_id, student_id, term_id, amount_paise, reason, issued_by, posting_date)
        values (${c.id}::uuid, ${invoiceId}::uuid, ${ch.id}::uuid, ${c.s2}, ${c.termId}::uuid, 100, 'wrong student', ${c.admin.id}, '2026-03-01')`),
  )
  // Fixed and retained.
  await assert.rejects(() => sqlRows(c, sql`update fee_charge_credit_notes set amount_paise = 1 where id = ${String(note!.id)}::uuid`), cause(/fixed/))
  await assert.rejects(() => sqlRows(c, sql`delete from fee_charge_credit_notes where id = ${String(note!.id)}::uuid`), cause(/retained/))
  await assert.rejects(() => sqlRows(c, sql`delete from fee_invoice_student_charges where invoice_id = ${invoiceId}::uuid`), cause(/retained/))
})

// --- the rules: refunds, caps, keys, roles, races (P1-03f step 5) ---------------

const credit = (c: Campus, chargeId: string, amount: string, key: string, by: Actor = c.admin) =>
  api.issueChargeCredit(keyed(by, key), { chargeId, amount, reason: 'unused days, left early' })

const notesOf = (c: Campus) => sqlRows(c, sql`select id, amount_paise::int as paise, posting_date::text as day from fee_charge_credit_notes order by issued_at`)

test('a fully paid charge credited is a refund waiting to happen: the books and the ledger agree at every step (NEW-102)', async () => {
  const c = await campus(false)
  const ch = await invoicedCharge(c)
  const p = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '100', method: 'cash' })
  await credit(c, ch.id, '40', 'credit-refund-1')
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.balancePaise, -4000)
  assert.equal(l.overpaidPaise, 4000)
  assert.equal(await balance(c, RECEIVABLE), -4000)
  await reconciled(c)
  // The money goes back through the existing refund against the receipt, by someone else.
  await api.refundPayment(keyed(c.admin2, 'refund-key-0001'), { paymentId: p.id, amount: '40', reason: 'credit note, unused days' })
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).balancePaise, 0)
  assert.equal(await balance(c, RECEIVABLE), 0)
  await reconciled(c)
})

test('an unpaid charge is credited in part, up to its face and no more; an invoice with a credit cannot be voided (NEW-102)', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  await credit(c, ch.id, '40', 'credit-cap-0001')
  await assert.rejects(() => credit(c, ch.id, '60.01', 'credit-cap-0002'), code('charge_credit_exceeds_limit'))
  await credit(c, ch.id, '60', 'credit-cap-0003')
  await assert.rejects(() => credit(c, ch.id, '0.01', 'credit-cap-0004'), code('charge_credit_exceeds_limit'))
  const l = await studentLedger(c.admin, c.s1, c.termId)
  assert.equal(l.balancePaise, 0)
  assert.equal(l.chargedPaise, 10_000)
  await assert.rejects(() => api.voidInvoice(c.admin, { studentId: c.s1, termId: c.termId, reason: 'issued in error' }), code('invoice_has_credits'))
  await reconciled(c)
})

test('a credit needs a key, replays on the same key and refuses the same key with other details', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  await assert.rejects(() => api.issueChargeCredit(c.admin, { chargeId: ch.id, amount: '10', reason: 'unused days' }), code('idempotency_key_required'))
  const first = await credit(c, ch.id, '10', 'credit-key-0010')
  assert.equal(first.notice, 'Credit note issued. No money was refunded.')
  const again = await credit(c, ch.id.toUpperCase(), '10', 'credit-key-0010')
  assert.equal(again.id, first.id)
  assert.equal(again.replayed, true)
  assert.equal(again.notice, 'Credit note already issued.')
  await assert.rejects(() => credit(c, ch.id, '20', 'credit-key-0010'), code('idempotency_key_reused'))
  assert.equal((await notesOf(c)).length, 1)
  await assert.rejects(() => api.issueChargeCredit(keyed(c.admin, 'credit-key-0011'), { chargeId: ch.id, amount: '10', reason: 'no' }))
  await assert.rejects(() => api.issueChargeCredit(keyed(c.admin, 'credit-key-0012'), { chargeId: ch.id, amount: '0', reason: 'unused days' }))
})

test('only an administrator of this institution credits, and a charge that is not billed or not ours is refused', async () => {
  const c = await campus()
  const other = await campus()
  const ch = await invoicedCharge(c)
  await assert.rejects(() => credit(c, ch.id, '10', 'credit-role-0001', c.clerk), code('forbidden'))
  await assert.rejects(() => credit(c, ch.id, '10', 'credit-role-0002', { id: c.s1, role: 'student', institutionId: c.id }), code('forbidden'))
  await assert.rejects(() => credit(c, ch.id, '10', 'credit-role-0003', other.admin), code('no_such_charge'))
  await assert.rejects(() => credit(c, '00000000-0000-4000-8000-000000000000', '10', 'credit-role-0004'), code('no_such_charge'))
  // Raised but not yet on an invoice: cancel it instead.
  const pending = await chargeStudent(c.clerk, { studentId: c.s2, termId: c.termId, label: 'Duplicate ID card', amount: '300' })
  await assert.rejects(() => credit(c, pending.id, '10', 'credit-role-0005'), code('charge_not_creditable'))
  assert.equal((await notesOf(c)).length, 0)
  assert.equal((await notesOf(other)).length, 0)
})

test('a closed period refuses the credit and nothing stays behind', async () => {
  const { localToday } = await import('@campusos/module-finance/api')
  const c = await campus()
  const ch = await invoicedCharge(c)
  const day = await withTenant(c.id, (tx) => localToday(tx, c.id))
  // The month in progress cannot be closed through Finance; a closed row, as the owner, stands for a day the books refuse.
  await authDb.execute(sql`insert into finance_periods (institution_id, year, month, status, closed_at) values (${c.id}::uuid, ${Number(day.slice(0, 4))}, ${Number(day.slice(5, 7))}, 'closed', now())`)
  await assert.rejects(() => credit(c, ch.id, '40', 'credit-closed-1'), code('period_closed'))
  assert.equal((await notesOf(c)).length, 0)
  const entries = await sqlRows(c, sql`select 1 from finance_journal_entries where source_ref like 'charge-credit:%'`)
  assert.equal(entries.length, 0)
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).balancePaise, 10_000)
})

/** Hold the term's issue lock, as an issue run or a void would. */
async function holdingTermLock(termId: string, during: () => Promise<void>) {
  let release!: () => void
  const held = new Promise<void>((ok) => (release = ok))
  let holding!: () => void
  const locked = new Promise<void>((ok) => (holding = ok))
  const holder = authDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'fees.issue:' + termId}, 0))`)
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

async function waitForLockWaiters(want: number) {
  const until = Date.now() + 5000
  for (;;) {
    const r = await authDb.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`)
    if ((r.rows[0] as { n: number }).n >= want) return
    if (Date.now() > until) throw new Error(`fewer than ${want} sessions waiting on the term lock after 5 s`)
    await new Promise((ok) => setTimeout(ok, 50))
  }
}

test('two credits racing for one charge wait on the term lock; one lands, the other is told the amount left', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  let a!: Promise<unknown>
  let b!: Promise<unknown>
  await holdingTermLock(c.termId, async () => {
    a = credit(c, ch.id, '60', 'credit-race-0001').then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    b = credit(c, ch.id, '60', 'credit-race-0002').then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    await waitForLockWaiters(2)
  })
  const results = (await Promise.all([a, b])) as { ok?: unknown; err?: { code?: string } }[]
  assert.equal(results.filter((r) => r.ok).length, 1)
  assert.equal(results.find((r) => r.err)!.err!.code, 'charge_credit_exceeds_limit')
  assert.equal((await notesOf(c)).length, 1)
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).outstandingPaise, 4000)
  await reconciled(c)
})

test('a credit and a void of the invoice take turns under the term lock: exactly one stands', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  let credited!: Promise<unknown>
  let voided!: Promise<unknown>
  await holdingTermLock(c.termId, async () => {
    credited = credit(c, ch.id, '40', 'credit-void-0001').then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    voided = api.voidInvoice(c.admin, { studentId: c.s1, termId: c.termId, reason: 'issued in error' }).then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    await waitForLockWaiters(2)
  })
  const [cr, vo] = (await Promise.all([credited, voided])) as { ok?: unknown; err?: { code?: string } }[]
  assert.equal(Boolean(cr!.ok) !== Boolean(vo!.ok), true, 'one lands and the other is refused')
  if (cr!.ok) assert.equal(vo!.err!.code, 'invoice_has_credits')
  else assert.equal(cr!.err!.code, 'charge_not_creditable')
  await reconciled(c)
})

// --- a charge invoiced before fees 0014 has no recorded link (decision 1123) ---

/** What an upgrade leaves: the link rows are gone. Done as the owner, with the guards off for the transaction. */
async function forgetLinks(c: Campus) {
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`)
    await tx.execute(sql`delete from fee_invoice_student_charges where institution_id = ${c.id}::uuid`)
  })
}

test('a legacy charge is credited once its invoice is proved, and the link is stored with the first credit', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  await forgetLinks(c)
  assert.equal((await sqlRows(c, sql`select 1 from fee_invoice_student_charges`)).length, 0)
  await credit(c, ch.id, '40', 'credit-legacy-01')
  assert.equal((await sqlRows(c, sql`select 1 from fee_invoice_student_charges`)).length, 1)
  await reconciled(c)
})

test('a legacy charge whose invoice was voided and issued afresh cannot be matched, and nothing is guessed', async () => {
  const c = await campus()
  const ch = await invoicedCharge(c)
  await api.voidInvoice(c.admin, { studentId: c.s1, termId: c.termId, reason: 'issued in error' })
  await issueInvoices(c.admin, { termId: c.termId })
  await forgetLinks(c)
  await assert.rejects(() => credit(c, ch.id, '40', 'credit-legacy-02'), code('charge_not_creditable'))
  assert.equal((await notesOf(c)).length, 0)
})

// --- the office pages (P1-03f step 9) ---------------------------------------------------

test('the office pages: a credit link on invoiced charges for administrators, the form, and the note on the ledgers (P1-03f)', async () => {
  const { pages } = await import('./pages')
  const page = (path: string) => pages.find((p) => p.path === path)
  const credit = page('/charge-credit')
  assert.ok(credit, 'the credit page is registered')
  assert.deepEqual([...credit.roles!].sort(), ['institution_admin', 'super_admin'])

  const c = await campus()
  const ch = await invoicedCharge(c)
  const list = page('/student-charges')!
  const rowsFor = async (by: Actor) => {
    const d = (await list.load!(by as never, new Request('https://x/m/fees/student-charges'))) as { rows: { id: string; creditHref: string; creditText: string }[] }
    return d.rows.find((r) => r.id === ch.id)!
  }
  assert.equal((await rowsFor(c.admin)).creditHref, `/m/fees/charge-credit?chargeId=${ch.id}`)
  assert.equal((await rowsFor(c.clerk)).creditHref, '', 'the clerk is offered no credit link')

  const data = (await credit.load!(c.admin as never, new Request(`https://x/m/fees/charge-credit?chargeId=${ch.id}`))) as Record<string, unknown>
  const form = credit.sections(data as never).find((s) => s.kind === 'form') as { path: string; fields: { name: string; value?: string }[] }
  assert.equal(form.path, '/charges/credit')
  assert.equal(form.fields.find((f) => f.name === 'chargeId')!.value, ch.id)
  const nothing = (await credit.load!(c.admin as never, new Request('https://x/m/fees/charge-credit?chargeId=00000000-0000-4000-8000-000000000000'))) as Record<string, unknown>
  assert.equal(credit.sections(nothing as never).some((s) => s.kind === 'form'), false)

  const note = await api.issueChargeCredit(keyed(c.admin, 'page-credit-0001'), { chargeId: ch.id, amount: '40', reason: 'an internal reason' })
  const student: Actor = { id: c.s1, role: 'student', institutionId: c.id }
  const me = page('/me')!
  const mine = (await me.load!(student as never, new Request('https://x/m/fees/me'))) as Record<string, unknown>
  const section = me.sections(mine as never).find((s) => s.kind === 'table' && s.title === 'Charge credit notes') as { rows: string } | undefined
  assert.ok(section, 'the student sees the credit note')
  const shown = (mine.creditNotes as Record<string, unknown>[])[0]!
  assert.equal(shown.id, note.id)
  assert.equal(shown.amountPaise, 4000)
  assert.equal(shown.chargeLabel, 'Hostel, Sem 1')
  assert.equal(JSON.stringify(mine).includes('an internal reason'), false, 'the reason stays internal')
  const office = page('/student')!
  const theirs = (await office.load!(c.admin as never, new Request(`https://x/m/fees/student?studentId=${c.s1}`))) as Record<string, unknown>
  assert.equal((theirs.creditNotes as unknown[]).length, 1)
})

test('a charge stamped invoiced but never priced into the invoice is not credited (review NEW-330)', async () => {
  const c = await campus()
  await invoicedCharge(c)
  // What Fees did before NEW-91: a charge raised while the issue priced inherited the invoiced stamp, and was never billed.
  const raised = await chargeStudent(c.clerk, { studentId: c.s1, termId: c.termId, label: 'Bus, Sem 1', amount: '50' })
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.audit_reason', 'test legacy stamp', true)`)
    await tx.execute(sql`update fee_student_charges set invoiced_at = now() where id = ${raised.id}::uuid`)
  })
  await forgetLinks(c)
  await assert.rejects(() => credit(c, raised.id, '50', 'credit-unpriced-1'), code('charge_not_creditable'))
  assert.equal((await notesOf(c)).length, 0)
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).balancePaise, 10_000, 'the debt is not understated')
})

test('refunds are capped by the credit the student holds as well as by the receipt (orchestrator decision, review NOTE on NEW-193)', async () => {
  const c = await campus(false)
  const ch = await invoicedCharge(c)
  const p = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '100', method: 'cash' })
  await credit(c, ch.id, '40', 'credit-refcap-01')
  const refund = (by: Actor, key: string, amount: string, paymentId = p.id) =>
    api.refundPayment(keyed(by, key), { paymentId, amount, reason: 'credit note, unused days' })
  await assert.rejects(() => refund(c.admin2, 'refund-cap-0001', '40.01'), code('refund_exceeds_credit'))
  await refund(c.admin2, 'refund-cap-0002', '40')
  // The same credit is not refunded twice, under another key.
  await assert.rejects(() => refund(c.admin3, 'refund-cap-0003', '40'), code('refund_exceeds_credit'))
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).balancePaise, 0)
  await reconciled(c)
})

test('two refunds of one credit against two receipts, started together, pay out once', async () => {
  const c = await campus(false)
  const ch = await invoicedCharge(c)
  const a = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '50', method: 'cash' })
  const b = await recordPayment(c.clerk, { studentId: c.s1, termId: c.termId, amount: '50', method: 'cash' })
  await credit(c, ch.id, '40', 'credit-refcap-02')
  let r1!: Promise<unknown>
  let r2!: Promise<unknown>
  await holdingTermLock(c.termId, async () => {
    r1 = api.refundPayment(keyed(c.admin2, 'refund-race-0001'), { paymentId: a.id, amount: '40', reason: 'credit note, unused days' }).then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    r2 = api.refundPayment(keyed(c.admin3, 'refund-race-0002'), { paymentId: b.id, amount: '40', reason: 'credit note, unused days' }).then((v: unknown) => ({ ok: v }), (e: unknown) => ({ err: e }))
    await waitForLockWaiters(2)
  })
  const results = (await Promise.all([r1, r2])) as { ok?: unknown; err?: { code?: string } }[]
  assert.equal(results.filter((r) => r.ok).length, 1)
  assert.equal(results.find((r) => r.err)!.err!.code, 'refund_exceeds_credit')
  assert.equal((await studentLedger(c.admin, c.s1, c.termId)).balancePaise, 0)
  await reconciled(c)
})
