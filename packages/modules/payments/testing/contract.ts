/**
 * The contract every adapter keeps (P2-20 section 2.2). An adapter's test file builds a harness that
 * answers as its gateway does (the fake, or recorded sandbox answers) and calls `gatewayContract`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GatewayError, askPayment, askStatus, checkoutUrlAllowed, connect, type Gateway, type Mode } from '../gateway'

export type Scenario = 'open' | 'processing' | 'paid' | 'twice' | 'refunded' | 'wrong_amount' | 'wrong_currency'
  | 'wrong_reference' | 'bad_payment' | 'other_payment' | 'refused_keys' | 'too_many' | 'server_error' | 'unreachable' | 'not_found'
export interface Sample { reference: string; gatewayRef: string; amount: number; currency: string }
export interface Harness {
  gateway: Gateway
  values: Record<Mode, Record<string, string>>
  /** A fetch that answers as the gateway would for this sample. */
  play(scenario: Scenario, sample: Sample): typeof fetch
  /** What the adapter must send for this amount, and what the last create sent. */
  wire(amount: number, currency: string): string | number
  requested(): string | number | undefined
  /** States this gateway cannot report. */
  skip?: readonly Scenario[]
}

// A KWD amount ends in 0: some gateways refuse any other third decimal.
const AMOUNTS: Record<string, number> = { INR: 1234567, JPY: 5000, KWD: 12340 }

export function gatewayContract(harness: () => Harness) {
  const sample = (currency = 'INR'): Sample => ({ reference: crypto.randomUUID(), gatewayRef: 'chk_1', amount: AMOUNTS[currency] ?? 10000, currency }) // locale-ok: sample money of the shared contract test
  const open = (scenario: Scenario, s: Sample, mode: Mode = 'test') =>
    connect(harness().gateway, mode, harness().values[mode], harness().play(scenario, s))
  const create = (s: Sample, scenario: Scenario = 'open') => harness().gateway.create(open(scenario, s), {
    reference: s.reference, amount: s.amount, currency: s.currency, description: 'Fees, Term 1',
    returnUrl: 'https://school.example/pay/x', expiresAt: new Date(Date.now() + 3_600_000),
  })
  const status = (scenario: Scenario, s: Sample) => harness().gateway.status(open(scenario, s), { reference: s.reference, gatewayRef: s.gatewayRef })
  const kind = (k: GatewayError['kind']) => (e: unknown) => e instanceof GatewayError && e.kind === k
  const runs = (s: Scenario) => !harness().skip?.includes(s)

  test('contract: create sends the amount in the gateway unit and returns a link on a listed host', async () => {
    for (const currency of harness().gateway.currencies) {
      const s = sample(currency)
      const made = await create(s)
      assert.ok(made.gatewayRef)
      assert.ok(checkoutUrlAllowed(harness().gateway, made.url), made.url)
      assert.equal(harness().requested(), harness().wire(s.amount, currency), currency)
    }
  })

  test('contract: a captured payment comes back in our smallest unit, for every currency', async () => {
    for (const currency of harness().gateway.currencies) {
      const s = sample(currency)
      const got = await status('paid', s)
      assert.equal(got.captured.length, 1)
      const [p] = got.captured
      assert.deepEqual([p!.amount, p!.currency, p!.refunded], [s.amount, currency, false])
      assert.ok(p!.paidAt instanceof Date && !Number.isNaN(p!.paidAt.getTime()))
      assert.deepEqual(await harness().gateway.payment(open('paid', s), p!.id), p)
    }
  })

  test('contract: open, processing, two payments, a refunded one and a wrong one are reported as they are', async () => {
    const s = sample()
    assert.deepEqual(await status('open', s), { state: 'open', captured: [] })
    if (runs('processing')) assert.equal((await status('processing', s)).state, 'processing')
    if (runs('twice')) assert.equal(new Set((await status('twice', s)).captured.map((p) => p.id)).size, 2)
    if (runs('refunded')) assert.equal((await status('refunded', s)).captured[0]!.refunded, true)
    assert.equal((await status('wrong_amount', s)).captured[0]!.amount, s.amount + 1)
    assert.notEqual((await status('wrong_currency', s)).captured[0]!.currency, s.currency)
    assert.equal(await harness().gateway.payment(open('open', s), 'pay_unknown'), null)
  })

  test('contract: an answer about another payment is refused', async () => {
    await assert.rejects(status('wrong_reference', sample()), kind('bad_answer'))
    await assert.rejects(create(sample(), 'wrong_reference'), kind('bad_answer'))
  })

  test('contract: a payment that cannot be stored is named, and the good one beside it is kept', async () => {
    const s = sample()
    const got = await askStatus(harness().gateway, open('bad_payment', s), { reference: s.reference, gatewayRef: s.gatewayRef })
    assert.deepEqual(got.captured.map((p) => p.amount), [s.amount])
    assert.deepEqual(got.refused.map((r) => r.fault), ['amount'])
    assert.ok(got.refused[0]!.received)
    const [paid] = (await askStatus(harness().gateway, open('paid', s), { reference: s.reference, gatewayRef: s.gatewayRef })).captured
    assert.deepEqual(await askPayment(harness().gateway, open('paid', s), paid!.id), paid)
    await assert.rejects(askPayment(harness().gateway, open('other_payment', s), paid!.id),
      (e: unknown) => e instanceof GatewayError && e.kind === 'bad_answer' && e.fault === 'other_payment')
    assert.equal(await askPayment(harness().gateway, open('open', s), 'pay_unknown'), null)
  })

  test('contract: each failure has its kind, and no failure means "not paid"', async () => {
    for (const [scenario, expected] of [['refused_keys', 'refused_keys'], ['too_many', 'too_many'], ['server_error', 'unreachable'],
      ['unreachable', 'unreachable'], ['not_found', 'not_found']] as const) {
      await assert.rejects(status(scenario, sample()), kind(expected), scenario)
    }
    await harness().gateway.probe(open('open', sample()))
    await assert.rejects(harness().gateway.probe(open('refused_keys', sample())), kind('refused_keys'))
  })

  test('contract: a key of one mode never fits the other', () => {
    const h = harness()
    for (const [mode, other] of [['live', 'test'], ['test', 'live']] as const) {
      assert.throws(() => connect(h.gateway, mode, h.values[other]), kind('refused_keys'))
    }
  })
}
