/** The tables of P2-20 section 2.9: every constraint refuses by its name, and each institution sees its own rows. */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { inArray, sql } from 'drizzle-orm'
import { authDb, eraseSubject, exportSubject, institutions, users, withTenant } from '@campusos/db'
import { paymentsAttempts, paymentsCaptures, paymentsConnections } from './schema'

const created: string[] = []
after(async () => { if (created.length) await authDb.delete(institutions).where(inArray(institutions.id, created)) })

type Row = Record<string, unknown>
const insert = (table: string, row: Row, on: { execute: typeof authDb.execute } = authDb) => on.execute(sql`insert into ${sql.identifier(table)}
  (${sql.join(Object.keys(row).map((k) => sql.identifier(k)), sql`, `)}) values (${sql.join(Object.values(row).map((v) => sql`${v}`), sql`, `)})`)

/** The constraint and SQLSTATE an error names, however deep the driver wrapped it. */
const why = (e: unknown) => {
  for (let x = e as { code?: string; constraint?: string; cause?: unknown } | undefined; x; x = x.cause as never) {
    if (x.code && /^[0-9A-Z]{5}$/.test(x.code)) return { code: x.code, constraint: x.constraint }
  }
  return { code: undefined, constraint: String(e) }
}
const refuses = (run: Promise<unknown>, constraint: string) =>
  assert.rejects(run, (e) => (assert.equal(why(e).constraint, constraint), true))

async function base() {
  const slug = `pay-test-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ slug, name: 'Payments test', allowedEmailDomains: [] }).returning()
  const inst = institution!.id
  created.push(inst)
  const [admin, student, parent] = await authDb.insert(users).values(['institution_admin', 'student', 'parent'].map((role) =>
    ({ institutionId: inst, role: role as 'student', name: role, email: `${role}@${slug}.test` }))).returning()
  const account = randomUUID()
  await insert('finance_accounts', { id: account, institution_id: inst, code: '1090', name: 'Money on its way', type: 'asset', subtype: 'bank' })
  return { inst, admin: admin!.id, student: student!.id, parent: parent!.id, account }
}
type Base = Awaited<ReturnType<typeof base>>

const connection = (b: Base, over: Row = {}): Row & { id: string } =>
  ({ id: randomUUID(), institution_id: b.inst, gateway: 'razorpay', mode: 'test', label: 'Fees', ...over }) as never
const attempt = (b: Base, c: Row, over: Row = {}): Row & { id: string } => ({
  id: randomUUID(), institution_id: b.inst, connection_id: c.id, mode: c.mode, kind: 'fee', student_id: b.student, term_id: randomUUID(),
  amount: 100_000, currency: 'INR', token: randomUUID(), expires_at: new Date(Date.now() + 3_600_000).toISOString(), ...over,
}) as never
const capture = (b: Base, c: Row, over: Row = {}): Row & { id: string } => ({
  id: randomUUID(), institution_id: b.inst, connection_id: c.id, gateway: c.gateway, mode: c.mode, gateway_payment_id: `pay_${randomUUID()}`,
  amount: 100_000, currency: 'INR', paid_at: new Date().toISOString(), method: 'upi', ...over,
}) as never

async function seeded(b: Base, mode: 'test' | 'live' = 'live') {
  const c = connection(b, { mode, state: 'active', clearing_account_id: b.account })
  await insert('payments_connections', c)
  return c
}

test('connections: defaults and every constraint', async () => {
  const b = await base()
  const first = connection(b)
  await insert('payments_connections', first)
  const [row] = await authDb.select().from(paymentsConnections).where(sql`id = ${first.id}`)
  assert.deepEqual([row!.state, row!.settings, row!.sealed, row!.sealedPending, row!.settingsPending], ['draft', {}, null, null, null])
  const no = (over: Row, constraint: string) => refuses(insert('payments_connections', connection(b, over)), constraint)
  await no({ mode: 'sandbox' }, 'payments_connections_mode')
  await no({ label: '' }, 'payments_connections_label')
  await no({ label: 'x'.repeat(81) }, 'payments_connections_label')
  await no({ state: 'on' }, 'payments_connections_state')
  await no({ mode: 'live', state: 'waiting' }, 'payments_connections_clearing')
  await no({ mode: 'live', state: 'active' }, 'payments_connections_clearing')
  await no({ clearing_account_id: randomUUID() }, 'payments_connections_clearing_fk')
  await no({ set_by: 'nobody' }, 'payments_connections_set_by_fk')
  await no({ approved_by: 'nobody' }, 'payments_connections_approved_by_fk')
  // A test connection and a live draft need no account.
  await insert('payments_connections', connection(b, { state: 'active' }))
  await insert('payments_connections', connection(b, { mode: 'live', state: 'submitted' }))
  await seeded(b)
  await refuses(seeded(b), 'payments_connections_live')
  await insert('payments_connections', connection(b, { mode: 'live', state: 'stopped' }))
  await refuses(authDb.execute(sql`delete from finance_accounts where id = ${b.account}`), 'payments_connections_clearing_fk')
})

test('attempts: every constraint, and one open live fee attempt per student and term', async () => {
  const b = await base()
  const c = await seeded(b)
  const ok = attempt(b, c)
  await insert('payments_attempts', ok)
  const [row] = await authDb.select().from(paymentsAttempts).where(sql`id = ${ok.id}`)
  assert.deepEqual([row!.state, row!.checks, row!.amount, row!.gatewayRef, row!.nextCheckAt], ['new', 0, 100_000, null, null])
  const no = (over: Row, constraint: string) => refuses(insert('payments_attempts', attempt(b, c, over)), constraint)
  await no({ mode: 'x' }, 'payments_attempts_mode')
  await no({ kind: 'gift' }, 'payments_attempts_kind')
  await no({ student_id: null }, 'payments_attempts_subject')
  await no({ term_id: null }, 'payments_attempts_subject')
  await no({ invoice_id: randomUUID() }, 'payments_attempts_subject')
  await no({ kind: 'invoice' }, 'payments_attempts_subject')
  await no({ kind: 'invoice', student_id: null, term_id: null }, 'payments_attempts_subject')
  await no({ amount: 0 }, 'payments_attempts_amount')
  await no({ currency: 'inr' }, 'payments_attempts_currency')
  await no({ token: ok.token }, 'payments_attempts_token')
  await no({ state: 'done' }, 'payments_attempts_state')
  await no({ state: 'open' }, 'payments_attempts_gateway_ref')
  await no({ state: 'processing' }, 'payments_attempts_gateway_ref')
  await no({ connection_id: randomUUID() }, 'payments_attempts_connection_fk')
  await no({ student_id: 'nobody' }, 'payments_attempts_student_fk')
  await no({ started_by: 'nobody' }, 'payments_attempts_started_by_fk')
  await insert('payments_attempts', attempt(b, c, { kind: 'invoice', student_id: null, term_id: null, invoice_id: randomUUID() }))
  for (const state of ['new', 'creating', 'open', 'processing']) {
    await refuses(insert('payments_attempts', attempt(b, c, { term_id: ok.term_id, state, gateway_ref: 'g' })), 'payments_attempts_one_open')
  }
  await insert('payments_attempts', attempt(b, c, { term_id: ok.term_id, state: 'expired' }))
  await insert('payments_attempts', attempt(b, await seeded(b, 'test'), { term_id: ok.term_id }))
})

test('captures: every constraint, and what was paid never changes', async () => {
  const b = await base()
  const c = await seeded(b)
  const a = attempt(b, c)
  await insert('payments_attempts', a)
  const ok = capture(b, c, { attempt_id: a.id, student_id: b.student, term_id: a.term_id })
  await insert('payments_captures', ok)
  // D2636: a payment added by the office has no attempt.
  await insert('payments_captures', capture(b, c))
  const no = (over: Row, constraint: string) => refuses(insert('payments_captures', capture(b, c, over)), constraint)
  await no({ mode: 'x' }, 'payments_captures_mode')
  await no({ amount: 0 }, 'payments_captures_amount')
  await no({ currency: 'RUPEE' }, 'payments_captures_currency')
  await no({ method: 'cash' }, 'payments_captures_method')
  await no({ flag: 'odd' }, 'payments_captures_flag')
  await no({ gateway_payment_id: ok.gateway_payment_id }, 'payments_captures_payment')
  await no({ mode: 'test', receipt_id: randomUUID() }, 'payments_captures_test_receipt')
  await no({ resolved_at: new Date().toISOString() }, 'payments_captures_resolved')
  await no({ resolution: 'refunded at the gateway' }, 'payments_captures_resolved')
  await no({ resolved_at: new Date().toISOString(), resolution: 'no' }, 'payments_captures_resolution')
  await no({ resolved_at: new Date().toISOString(), resolution: 'x'.repeat(301) }, 'payments_captures_resolution')
  await no({ connection_id: randomUUID() }, 'payments_captures_connection_fk')
  await no({ attempt_id: randomUUID() }, 'payments_captures_attempt_fk')
  await no({ student_id: 'nobody' }, 'payments_captures_student_fk')
  await no({ resolved_by: 'nobody', resolved_at: new Date().toISOString(), resolution: 'refunded r_1' }, 'payments_captures_resolved_by_fk')

  const other = await seeded(b, 'test')
  for (const change of [sql`amount = 1`, sql`currency = 'USD'`, sql`gateway_payment_id = 'pay_x'`, sql`connection_id = ${other.id}`, sql`mode = 'test'`, sql`gateway = 'stripe'`]) {
    await refuses(authDb.execute(sql`update payments_captures set ${change} where id = ${ok.id}`), 'payments_capture_fixed')
  }
  // What the engine and the office do write.
  await withTenant(b.inst, (tx) => tx.execute(sql`update payments_captures set receipt_id = ${randomUUID()}, problem = 'retry', resolved_at = now(),
    resolved_by = ${b.admin}, resolution = 'refunded at the gateway r_1' where id = ${ok.id}`))
  assert.equal((await authDb.select().from(paymentsCaptures).where(sql`id = ${ok.id}`))[0]!.amount, 100_000)
  // Once a capture has its receipt, the receipt stays: an emptied one would be posted a second time.
  for (const change of [sql`receipt_id = null`, sql`receipt_id = ${randomUUID()}`]) {
    await refuses(authDb.execute(sql`update payments_captures set ${change} where id = ${ok.id}`), 'payments_capture_fixed')
  }
  // A capture names an attempt of its own connection.
  await no({ connection_id: other.id, mode: 'test', attempt_id: a.id, student_id: b.student, term_id: a.term_id }, 'payments_captures_attempt_fk')
  const index = await authDb.execute<{ n: number }>(sql`select count(*)::int as n from pg_indexes where indexname = 'payments_captures_attempt'`)
  assert.equal(index.rows[0]!.n, 1)
})

test('NEW-1830: attempts and captures carry the mode and gateway of their connection, and a used connection keeps its mode', async () => {
  const b = await base()
  const c = await seeded(b, 'test')
  const app = (table: string, row: Row) => withTenant(b.inst, (tx) => insert(table, row, tx))
  await refuses(app('payments_attempts', attempt(b, c, { mode: 'live' })), 'payments_attempts_connection_fk')
  await refuses(app('payments_captures', capture(b, c, { mode: 'live', receipt_id: randomUUID() })), 'payments_captures_connection_fk')
  await refuses(app('payments_captures', capture(b, c, { gateway: 'stripe' })), 'payments_captures_connection_fk')

  const toLive = (id: string) => withTenant(b.inst, (tx) => tx.execute(sql`update payments_connections set mode = 'live', clearing_account_id = ${b.account} where id = ${id}`))
  const asked = await seeded(b, 'test')
  await app('payments_attempts', attempt(b, asked))
  await refuses(toLive(asked.id), 'payments_attempts_connection_fk')
  const paid = await seeded(b, 'test')
  await app('payments_captures', capture(b, paid))
  await refuses(toLive(paid.id), 'payments_captures_connection_fk')
  await refuses(withTenant(b.inst, (tx) => tx.execute(sql`update payments_connections set gateway = 'stripe' where id = ${paid.id}`)), 'payments_captures_connection_fk')
})

test('NEW-1831: one gateway payment is stored once per institution, gateway and mode, whichever connection reports it', async () => {
  const b = await base()
  const first = await seeded(b)
  const app = (row: Row, inst = b.inst) => withTenant(inst, (tx) => insert('payments_captures', row, tx))
  const paid = { gateway_payment_id: 'pay_same' }
  await app(capture(b, first, paid))
  await withTenant(b.inst, (tx) => tx.execute(sql`update payments_connections set state = 'stopped' where id = ${first.id}`))
  await refuses(app(capture(b, await seeded(b), paid)), 'payments_captures_payment')
  // The same text from another gateway, mode or institution is another payment.
  const stripe = connection(b, { gateway: 'stripe' })
  await insert('payments_connections', stripe)
  await app(capture(b, stripe, paid))
  await app(capture(b, await seeded(b, 'test'), paid))
  const other = await base()
  await app(capture(other, await seeded(other), paid), other.inst)
})

/** Writes as the application role, as the module does. */
const appRole = (b: Base) => ({
  add: (table: string, row: Row) => withTenant(b.inst, (tx) => insert(table, row, tx)),
  set: (table: string, id: unknown, change: ReturnType<typeof sql>) =>
    withTenant(b.inst, (tx) => tx.execute(sql`update ${sql.identifier(table)} set ${change} where id = ${id}`)),
})

test('NEW-1834: a capture is for whoever its attempt names, and what was paid stays', async () => {
  const b = await base()
  const c = await seeded(b)
  const { add, set } = appRole(b)
  const a = attempt(b, c)
  const subject = { student_id: b.student, term_id: a.term_id }
  const invoiced = attempt(b, c, { kind: 'invoice', student_id: null, term_id: null, invoice_id: randomUUID() })
  const again = attempt(b, c, { term_id: a.term_id, state: 'expired' })
  for (const row of [a, invoiced, again]) await add('payments_attempts', row)

  for (const wrong of [{ ...subject, student_id: b.parent }, { term_id: a.term_id }, { ...subject, term_id: randomUUID() }, { student_id: b.student }, { ...subject, invoice_id: randomUUID() }]) {
    await refuses(add('payments_captures', capture(b, c, { attempt_id: a.id, ...wrong })), 'payments_captures_subject')
  }
  await refuses(add('payments_captures', capture(b, c, { attempt_id: invoiced.id })), 'payments_captures_subject')
  await add('payments_captures', capture(b, c, { attempt_id: invoiced.id, invoice_id: invoiced.invoice_id }))

  const linked = capture(b, c, { attempt_id: a.id, ...subject })
  await add('payments_captures', linked)
  const change = (what: ReturnType<typeof sql>, id: unknown = linked.id) => set('payments_captures', id, what)
  for (const what of [sql`student_id = ${b.parent}`, sql`student_id = null`, sql`term_id = ${randomUUID()}`]) await refuses(change(what), 'payments_captures_subject')
  for (const what of [sql`paid_at = now() - interval '1 year'`, sql`method = 'card'`, sql`attempt_id = null`, sql`attempt_id = ${again.id}`]) {
    await refuses(change(what), 'payments_capture_fixed')
  }

  // D2636: the office corrects a payment it added, and links it to its attempt later, before or after the receipt.
  for (const receipted of [false, true]) {
    const office = capture(b, c, { student_id: b.parent, term_id: a.term_id })
    await add('payments_captures', office)
    await change(sql`student_id = ${b.student}`, office.id)
    if (receipted) await change(sql`receipt_id = ${randomUUID()}`, office.id)
    await refuses(change(sql`attempt_id = ${invoiced.id}`, office.id), 'payments_captures_subject')
    await change(sql`attempt_id = ${a.id}`, office.id)
  }
  const receipted = capture(b, c, { ...subject, receipt_id: randomUUID() })
  await add('payments_captures', receipted)
  for (const what of [sql`student_id = ${b.parent}`, sql`term_id = ${randomUUID()}`, sql`invoice_id = ${randomUUID()}`]) {
    await refuses(change(what, receipted.id), 'payments_capture_fixed')
  }
  await authDb.delete(institutions).where(inArray(institutions.id, [b.inst]))
})

test('NEW-1834: what an attempt asked for is fixed, and a later answer is never undone', async () => {
  const b = await base()
  const c = await seeded(b)
  const spare = connection(b, { mode: 'live', state: 'stopped' })
  await insert('payments_connections', spare)
  const { add, set } = appRole(b)
  const make = async (over: Row = {}) => {
    const a = attempt(b, c, over)
    await add('payments_attempts', a)
    return { a, to: (what: ReturnType<typeof sql>) => set('payments_attempts', a.id, what), state: (s: string) => set('payments_attempts', a.id, sql`state = ${s}`) }
  }

  const one = await make()
  await one.state('creating')
  await one.to(sql`state = 'open', gateway_ref = 'gw-1', checkout_url = 'https://pay.example/1'`)
  for (const what of [sql`connection_id = ${spare.id}`, sql`mode = 'test'`, sql`kind = 'invoice'`, sql`student_id = ${b.parent}`, sql`term_id = ${randomUUID()}`,
    sql`invoice_id = ${randomUUID()}`, sql`amount = 1`, sql`currency = 'USD'`, sql`gateway_ref = 'gw-2'`, sql`gateway_ref = null`]) {
    await refuses(one.to(what), 'payments_attempt_fixed')
  }
  for (const s of ['processing', 'paid', 'attention', 'paid']) await one.state(s)
  for (const from of ['paid', 'attention']) {
    await one.state(from)
    for (const s of ['new', 'creating', 'open', 'processing', 'expired', 'failed']) await refuses(one.state(s), 'payments_attempt_state_back')
  }
  for (const [ended, other, late] of [['expired', 'failed', 'paid'], ['failed', 'expired', 'attention']] as const) {
    const two = await make({ state: ended, gateway_ref: 'gw-3' })
    await two.to(sql`state = ${ended}, next_check_at = now()`)
    for (const s of ['new', 'creating', 'open', 'processing', other]) await refuses(two.state(s), 'payments_attempt_state_back')
    await two.state(late)
  }
})

test('NEW-1837: an attempt never goes back to where a second checkout would be made', async () => {
  const b = await base()
  const c = await seeded(b)
  const { add, set } = appRole(b)
  for (const [from, refused] of [['creating', ['new']], ['open', ['new', 'creating']], ['processing', ['new', 'creating']]] as const) {
    const a = attempt(b, c, { term_id: randomUUID(), state: from, gateway_ref: from === 'creating' ? null : 'gw-1' })
    await add('payments_attempts', a)
    for (const s of refused) await refuses(set('payments_attempts', a.id, sql`state = ${s}`), 'payments_attempt_state_back')
    // A failed payment may be tried again on the same checkout.
    if (from === 'processing') await set('payments_attempts', a.id, sql`state = 'open'`)
  }
})

test('NEW-1834: a gateway name is lower case, so one gateway cannot be two', async () => {
  const b = await base()
  for (const gateway of ['Razorpay', 'razor pay', 'razorpay ', '-razorpay', '']) {
    await refuses(insert('payments_connections', connection(b, { gateway })), 'payments_connections_gateway')
  }
  await insert('payments_connections', connection(b, { gateway: 'campusos-fake-gateway' }))
})

test('each institution sees and writes its own rows, and the module can delete none', async () => {
  const a = await base()
  const other = await base()
  const c = await seeded(a)
  await insert('payments_attempts', attempt(a, c))
  await insert('payments_captures', capture(a, c))
  for (const table of ['payments_connections', 'payments_attempts', 'payments_captures']) {
    const count = (inst: string) => withTenant(inst, async (tx) =>
      Number((await tx.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)}`)).rows[0]!.n))
    assert.equal(await count(a.inst), 1, table)
    assert.equal(await count(other.inst), 0, `${table} leaks`)
    for (const verb of [sql`delete from`, sql`truncate`]) {
      await assert.rejects(withTenant(a.inst, (tx) => tx.execute(sql`${verb} ${sql.identifier(table)}`)), (e) => why(e).code === '42501', table)
    }
  }
  await assert.rejects(withTenant(other.inst, (tx) => insert('payments_connections', connection(a), tx)), (e) => why(e).code === '42501')
  // Another institution cannot hang its rows on this one's connection.
  await refuses(insert('payments_attempts', attempt(other, c)), 'payments_attempts_connection_fk')
  await refuses(insert('payments_captures', capture(other, c)), 'payments_captures_connection_fk')
  // The institution can still be removed as a whole.
  await authDb.delete(institutions).where(inArray(institutions.id, [a.inst]))
})

test('export: no keys, token, gateway reference or link; erasure: who started it is forgotten', async () => {
  const b = await base()
  const c = await seeded(b)
  await authDb.execute(sql`update payments_connections set sealed = 'v1.sealed-planted', set_by = ${b.admin} where id = ${c.id}`)
  const a = attempt(b, c, { started_by: b.parent, gateway_ref: 'gw-planted', checkout_url: 'https://pay.example/url-planted', token: 'token-planted', state: 'open' })
  await insert('payments_attempts', a)
  await insert('payments_captures', capture(b, c, { attempt_id: a.id, student_id: b.student, term_id: a.term_id, resolved_by: b.admin, resolved_at: new Date().toISOString(), resolution: 'refunded r_1' }))

  const bundles = await Promise.all([b.student, b.parent, b.admin].map((id) => exportSubject(b.inst, id)))
  assert.doesNotMatch(JSON.stringify(bundles), /planted/)
  const [student, parent, admin] = bundles
  assert.equal(student!.records['payments_attempts.student_id']?.length, 1)
  assert.equal(student!.records['payments_captures.student_id']?.length, 1)
  assert.equal(parent!.records['payments_attempts.started_by']?.length, 1)
  assert.equal(admin!.records['payments_connections.set_by'], undefined)
  // The officer who closed a capture does not receive whose money it was.
  assert.doesNotMatch(JSON.stringify(admin!.records), new RegExp(b.student))

  const receipt = await eraseSubject(b.inst, b.parent, { actorId: b.admin, reason: 'asked to be erased' })
  assert.equal(receipt.redacted.payments_attempts, 1)
  assert.ok(receipt.retained['payments_attempts.started_by'], 'the row itself is kept and said to be kept')
  assert.match(receipt.retainedBecause.payments_attempts!, /financial record/)
  assert.equal((await authDb.select().from(paymentsAttempts).where(sql`id = ${a.id}`))[0]!.startedBy, null)
})
