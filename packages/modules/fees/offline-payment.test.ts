import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { authDb, institutions, requestHash, users, verifyChains } from '@campusos/db'
import * as academic from '@campusos/module-academic/api'
import { closePeriod, setSingleOfficer } from '@campusos/module-finance/api'
import { createFeeItem, offlinePayers, paymentBySlip, recordPayment, recordPaymentSchema, voidPayment, type Actor } from './api'

/** P2-34, step b: one live receipt per provisional slip, whoever enters it and however often it arrives. */

const SLUG = 'fees-offline'
const OTHER = 'fees-offline-other'
let inst = ''
let other = ''
const ids = { clerk: '', clerk2: '', adm: '', s1: '', otherClerk: '', otherStudent: '', term: '', otherTerm: '' }

const as = (id: string, role: Actor['role'], institutionId: string): Actor => ({ id, role, institutionId, email: null })
const clerk = () => as(ids.clerk, 'accounts_staff', inst)
const keyed = (actor: Actor, key: string) => ({ ...actor, idempotencyKey: key }) as Actor
const body = (over: Record<string, unknown> = {}) => ({
  studentId: ids.s1,
  termId: ids.term,
  amount: '1000',
  method: 'cash',
  allowAdvance: true,
  ...over,
})
const code = (e: unknown) => (e as { code?: string }).code

/**
 * Drizzle wraps a driver error in a "Failed query" Error and hangs the real
 * Postgres message off .cause, so a policy message has to be looked for down
 * the chain rather than on the surface.
 */
const saysDb = (re: RegExp) => (e: unknown) => {
  let text = ''
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) {
    text += x.message + String.fromCharCode(10)
  }
  return re.test(text)
}

/** What a payment leaves behind, counted from the database itself. */
async function tally(institutionId = inst) {
  const r = await authDb.execute<{ payments: number; entries: number; audits: number; counter: number | null }>(sql`
    select
      (select count(*)::int from fee_payments where institution_id = ${institutionId}) as payments,
      (select count(*)::int from finance_journal_entries
        where institution_id = ${institutionId} and source_module = 'fees' and source_ref like 'payment:%') as entries,
      (select count(*)::int from audit_log
        where institution_id = ${institutionId} and action = 'fee.payment_recorded') as audits,
      (select coalesce(sum(next), 0)::int from fee_receipt_series where institution_id = ${institutionId}) as counter`)
  return r.rows[0]!
}


before(async () => {
  await authDb.delete(institutions).where(inArray(institutions.slug, [SLUG, OTHER]))
  const rows = await authDb
    .insert(institutions)
    .values([
      { slug: SLUG, name: 'Idempotent College', allowedEmailDomains: ['offline.test'] },
      { slug: OTHER, name: 'Other College', allowedEmailDomains: ['offline-other.test'] },
    ])
    .returning({ id: institutions.id })
  inst = rows[0]!.id
  other = rows[1]!.id

  const people = await authDb
    .insert(users)
    .values([
      { email: 'clerk@offline.test', institutionId: inst, role: 'accounts_staff', name: 'Clerk' },
      { email: 'clerk2@offline.test', institutionId: inst, role: 'accounts_staff', name: 'Clerk Two' },
      { email: 'adm@offline.test', institutionId: inst, role: 'institution_admin', name: 'Adm' },
      { email: 's1@offline.test', institutionId: inst, role: 'student', name: 'One Student' },
      { email: 'clerk@offline-other.test', institutionId: other, role: 'accounts_staff', name: 'Other Clerk' },
      { email: 'adm@offline-other.test', institutionId: other, role: 'institution_admin', name: 'Other Adm' },
      { email: 's@offline-other.test', institutionId: other, role: 'student', name: 'Other Student' },
    ])
    .returning({ id: users.id })
  ids.clerk = people[0]!.id
  ids.clerk2 = people[1]!.id
  ids.adm = people[2]!.id
  ids.s1 = people[3]!.id
  ids.otherClerk = people[4]!.id
  ids.otherStudent = people[6]!.id
  await setSingleOfficer(as(ids.adm, 'institution_admin', inst), { enabled: true, reason: 'test fixture: one officer' })

  ids.term = (
    await academic.createTerm(as(people[2]!.id, 'institution_admin', inst), {
      code: 't1', name: 'Sem 1', startsOn: '2026-07-01', endsOn: '2026-12-01',
    })
  ).id
  ids.otherTerm = (
    await academic.createTerm(as(people[5]!.id, 'institution_admin', other), {
      code: 't1', name: 'Sem 1', startsOn: '2026-07-01', endsOn: '2026-12-01',
    })
  ).id

  // The receipt counter row exists from the first payment on; the race below
  // holds it.
  await recordPayment(clerk(), body())
})

after(async () => {
  await authDb.delete(institutions).where(eq(institutions.slug, SLUG))
  await authDb.delete(institutions).where(eq(institutions.slug, OTHER))
})

const admin = () => as(ids.adm, 'institution_admin', inst)
let slips = 0
const slip = () => `A7K2-${String(++slips).padStart(4, '0')}`
const day = (back = 0) => new Date(Date.now() + 330 * 60_000 - back * 86_400_000).toISOString().slice(0, 10)
const balance = async () =>
  (await authDb.execute<{ n: string }>(sql`select coalesce(sum(debit_paise - credit_paise), 0)::text as n from finance_journal_lines where institution_id = ${inst}`)).rows[0]!.n
const posted = async (paymentId: string) =>
  (await authDb.execute<{ d: string }>(sql`select posting_date::text as d from finance_journal_entries where institution_id = ${inst} and source_ref = ${`payment:${paymentId}`}`)).rows[0]!.d
const row = async (paymentId: string) =>
  (await authDb.execute<{ offline_ref: string | null; captured: Date | null }>(sql`select offline_ref, offline_captured_at as captured from fee_payments where id = ${paymentId}`)).rows[0]!
/** mulberry32: a repeatable network. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
/** A body as the offline page sends it. */
const offline = (over: Record<string, unknown> = {}) => {
  const at = new Date().toISOString()
  return body({ offlineRef: slip(), receivedAt: at, capturedAt: at, ...over })
}

test('20 deliveries post once and the ledger balances', async () => {
  const before = await tally()
  const key = randomUUID()
  const sent = offline()
  for (let wave = 0; wave < 5; wave++) await Promise.all([1, 2, 3, 4].map(() => recordPayment(keyed(clerk(), key), sent)))
  assert.deepEqual(await tally(), { payments: before.payments + 1, entries: before.entries + 1, audits: before.audits + 1, counter: before.counter! + 1 })
  assert.equal(await balance(), '0')
})

test('random deliveries post each payment once', async () => {
  const before = await tally()
  let total = 0
  const made: string[] = []
  for (let seed = 1; seed <= 25; seed++) {
    const r = rng(seed)
    const commands = Array.from({ length: 6 }, () => {
      const amount = 1 + Math.floor(r() * 500)
      total += amount * 100
      return { key: randomUUID(), sent: offline({ amount: String(amount) }) }
    })
    const deliveries = commands.flatMap((c) => Array.from({ length: 1 + Math.floor(r() * 4) }, () => c)).sort(() => r() - 0.5)
    for (let i = 0; i < deliveries.length; i += 2) {
      const pair = deliveries.slice(i, i + 2)
      const send = (c: (typeof pair)[number]) => recordPayment(keyed(clerk(), c.key), c.sent)
      const got = r() < 0.5 ? await Promise.all(pair.map(send)) : [await send(pair[0]!), ...(pair[1] ? [await send(pair[1])] : [])]
      made.push(...got.map((p) => p.id))
    }
  }
  const distinct = [...new Set(made)]
  assert.equal(distinct.length, 150)
  assert.equal((await tally()).payments, before.payments + 150)
  const sum = (await authDb.execute<{ n: string }>(sql`select sum(amount_paise)::text as n from fee_payments where id in ${distinct}`)).rows[0]!.n
  assert.equal(Number(sum), total)
  assert.equal(await balance(), '0')
  assert.deepEqual((await verifyChains({ institutionId: inst })).problems, [])
})

test('the office entering the same slip is refused', async () => {
  const ref = slip()
  const first = await recordPayment(keyed(clerk(), randomUUID()), body({ offlineRef: ref }))
  await assert.rejects(recordPayment(keyed(admin(), randomUUID()), body({ offlineRef: ref.toLowerCase() })), (e: unknown) =>
    code(e) === 'slip_already_receipted' && (e as Error).message.includes(first.receiptNo))
  assert.equal((await row(first.id)).offline_ref, ref)
})

test('two people race on one slip', async () => {
  const before = await tally()
  const ref = slip()
  const got = await Promise.allSettled([clerk(), admin()].map((a) => recordPayment(keyed(a, randomUUID()), body({ offlineRef: ref }))))
  assert.equal(got.filter((g) => g.status === 'fulfilled').length, 1)
  assert.equal(code(got.find((g) => g.status === 'rejected')!.reason), 'slip_already_receipted')
  assert.equal((await tally()).payments, before.payments + 1)
})

test('a voided slip can be receipted again', async () => {
  const ref = slip()
  const first = await recordPayment(clerk(), body({ offlineRef: ref }))
  await voidPayment(admin(), { paymentId: first.id, reason: 'entered twice by mistake' })
  const again = await recordPayment(clerk(), body({ offlineRef: ref }))
  assert.notEqual(again.id, first.id)
  assert.equal((await row(again.id)).offline_ref, ref)
})

test('the day money was taken is the day posted', async () => {
  const at = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const p = await recordPayment(clerk(), offline({ receivedAt: at, capturedAt: at }))
  assert.equal(await posted(p.id), day(2))
})

test('a closed month refuses and leaves the id free', async () => {
  const past = new Date()
  past.setUTCDate(15)
  past.setUTCMonth(past.getUTCMonth() - 2)
  await closePeriod(admin() as never, { year: past.getUTCFullYear(), month: past.getUTCMonth() + 1, override: true, overrideReason: 'closed for the offline test' })
  const key = randomUUID()
  const sent = offline({ receivedAt: past.toISOString(), capturedAt: past.toISOString() })
  await assert.rejects(recordPayment(keyed(clerk(), key), sent), (e: unknown) => code(e) === 'period_closed')
  const claims = await authDb.execute(sql`select 1 from fee_idempotency_keys where institution_id = ${inst} and key = ${key}`)
  assert.equal(claims.rows.length, 0)
  const p = await recordPayment(keyed(clerk(), key), { ...sent, receivedAt: new Date().toISOString() })
  assert.equal(await posted(p.id), day())
  assert.equal(new Date((await row(p.id)).captured!).toISOString(), past.toISOString())
})

test('a payment entered by hand carries the day on the slip', async () => {
  const earlier = await recordPayment(clerk(), body({ offlineRef: slip(), receivedOn: day(2) }))
  assert.equal(await posted(earlier.id), day(2))
  const now = await recordPayment(clerk(), body({ receivedOn: day(0) }))
  assert.equal(await posted(now.id), day(0))
  await assert.rejects(recordPayment(clerk(), body({ receivedOn: day(-1) })), (e: unknown) => code(e) === 'future_receipt')
  await assert.rejects(recordPayment(clerk(), body({ receivedOn: day(1), receivedAt: new Date().toISOString() })))
  await assert.rejects(recordPayment(clerk(), body({ capturedAt: new Date().toISOString() })), 'a time of capture needs its slip')
})

test('blank new fields are no answer, and change no stored fingerprint', async () => {
  assert.equal(requestHash(recordPaymentSchema.parse(body({ offlineRef: '', receivedOn: '' }))), requestHash(recordPaymentSchema.parse(body())))
})

test('the slip reference never changes', async () => {
  const p = await recordPayment(clerk(), body({ offlineRef: slip() }))
  await assert.rejects(authDb.execute(sql`update fee_payments set offline_ref = 'B7K2-0001' where id = ${p.id}`), saysDb(/the slip a payment came from never changes/))
})

test('an old request still replays', async () => {
  const key = randomUUID()
  const first = await recordPayment(keyed(clerk(), key), body())
  await authDb.execute(sql`
    update fee_idempotency_keys set request_hash = ${requestHash({ studentId: ids.s1, termId: ids.term, amount: 100000, method: 'cash' })}
     where institution_id = ${inst} and key = ${key}`)
  const again = await recordPayment(keyed(clerk(), key), body({ allowAdvance: undefined }))
  assert.equal(again.id, first.id)
  assert.equal((again as { replayed?: boolean }).replayed, true)
})

/** A programme with a fee of 500 rupees: one pupil without a name who owes it, one who has paid it. */
let listed: Promise<{ program: string; owes: string; settled: string }> | undefined
const list = () => (listed ??= (async () => {
  const adm = admin() as never
  await academic.setCurrentTerm(adm, { termId: ids.term })
  const dept = await academic.createDepartment(adm, { code: 'com', name: 'Commerce' })
  const program = (await academic.createProgram(adm, { departmentId: dept.id, code: 'bcom', name: 'B.Com', level: 'undergraduate', durationTerms: 6 })).id
  const people = await authDb.insert(users).values([
    { email: 'owes@offline.test', institutionId: inst, role: 'student' as const },
    { email: 'settled@offline.test', institutionId: inst, role: 'student' as const, name: 'Settled' },
  ]).returning({ id: users.id })
  const [owes, settled] = people.map((p) => p.id) as [string, string]
  for (const studentId of [owes, settled]) await academic.declareProgram(adm, { studentId, programId: program, declaredOn: '2025-07-01' })
  await createFeeItem(admin(), { programId: program, termId: ids.term, label: 'Tuition', amount: '500' })
  await recordPayment(clerk(), body({ studentId: settled, amount: '500', allowAdvance: false }))
  return { program, owes, settled }
})())
const downloads = async () => (await authDb.execute(sql`select 1 from audit_log where institution_id = ${inst} and action = 'fees.offline_list_downloaded'`)).rows.length

test('the offline list holds who owes, by name and never by address', async () => {
  const f = await list()
  const audits = await downloads()
  const got = await offlinePayers(clerk(), [f.program])
  assert.equal(got.term?.id, ids.term)
  assert.deepEqual(got.students.map((s) => [s.id, s.name, s.dueMinor]), [[f.owes, 'No name', 50_000]])
  assert.equal(got.truncated, false)
  assert.ok(!JSON.stringify(got).includes('@'))
  assert.equal(await downloads(), audits + 1)
  await assert.rejects(recordPayment(clerk(), body({ studentId: f.owes, amount: '500.01', allowAdvance: false })), (e: unknown) => code(e) === 'exceeds_outstanding')
  await recordPayment(clerk(), body({ studentId: f.owes, amount: '500', allowAdvance: false }))
  assert.deepEqual((await offlinePayers(clerk(), [f.program])).students, [])
})

test('the offline list is for the office of its own institution', async () => {
  const f = await list()
  for (const role of ['faculty', 'student'] as const) {
    await assert.rejects(offlinePayers(as(ids.clerk, role, inst), [f.program]), (e: unknown) => code(e) === 'forbidden')
    await assert.rejects(paymentBySlip(as(ids.clerk, role, inst), 'A7K2-0001'), (e: unknown) => code(e) === 'forbidden')
  }
  await assert.rejects(offlinePayers(clerk(), ['nonsense']), (e: unknown) => code(e) === 'bad_programmes')
  const theirs = await offlinePayers(as(ids.otherClerk, 'accounts_staff', other), [f.program])
  assert.deepEqual(theirs.students, [])
})

test('a slip is answered with what became of it', async () => {
  const ref = slip()
  assert.deepEqual(await paymentBySlip(clerk(), ref), { ref, payment: null })
  const p = await recordPayment(clerk(), body({ offlineRef: ref }))
  const live = (await paymentBySlip(clerk(), ref.toLowerCase())).payment!
  assert.deepEqual([live.receiptNo, live.payer, live.amountPaise, live.status], [p.receiptNo, 'One Student', 100_000, 'live'])
  await voidPayment(admin(), { paymentId: p.id, reason: 'entered twice by mistake' })
  assert.equal((await paymentBySlip(clerk(), ref)).payment!.status, 'voided')
  assert.equal((await paymentBySlip(as(ids.otherClerk, 'accounts_staff', other), ref)).payment, null)
})

test('one slip has one printed form, however it is typed', async () => {
  const p = await recordPayment(clerk(), body({ offlineRef: 'B7K2-0007' }))
  for (const spelt of ['B7K2-7', 'B7K2-007', 'b7k2-07']) {
    await assert.rejects(recordPayment(clerk(), body({ offlineRef: spelt })), (e: unknown) => code(e) === 'slip_already_receipted', spelt)
    assert.equal((await paymentBySlip(clerk(), spelt)).payment?.receiptNo, p.receiptNo, spelt)
  }
  assert.equal(recordPaymentSchema.parse(body({ offlineRef: 'B7K2-012345' })).offlineRef, 'B7K2-12345')
  // And the database takes no other form, whoever writes.
  await assert.rejects(authDb.execute(sql`
    insert into fee_payments (institution_id, student_id, term_id, amount_paise, method, received_at, receipt_no, offline_ref)
    select institution_id, student_id, term_id, amount_paise, method, received_at, 'FORM-1', 'B7K2-7' from fee_payments where id = ${p.id}`), saysDb(/fee_payments_offline_shape/))
})

test('the audit row names the slip and when the device saved it', async () => {
  const sent = offline()
  const p = await recordPayment(clerk(), sent)
  const [a] = (await authDb.execute<{ detail: Record<string, unknown> }>(sql`select detail from audit_log where institution_id = ${inst} and action = 'fee.payment_recorded' and entity_id = ${p.id}`)).rows
  assert.equal(a!.detail.offlineRef, p.offlineRef)
  assert.equal(new Date(a!.detail.offlineCapturedAt as string).toISOString(), new Date(p.offlineCapturedAt!).toISOString())
})

test('a slip is not made in the future', async () => {
  const later = new Date(Date.now() + 86_400_000).toISOString()
  await assert.rejects(recordPayment(clerk(), offline({ capturedAt: later })), (e: unknown) => code(e) === 'future_receipt')
})

test('a list cut by the dues report says so', async () => {
  const f = await list()
  assert.equal((await offlinePayers(clerk(), [f.program], 1)).truncated, true)
})
