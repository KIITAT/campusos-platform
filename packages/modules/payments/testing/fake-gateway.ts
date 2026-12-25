/**
 * The fake gateway: an adapter and a small loopback server that plays a gateway. Test code only: nothing
 * in plugin.ts reaches this folder, so the archive cannot carry it (pack-plugins.test.mjs checks).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { GatewayError, type Captured, type Conn, type Gateway, type Mode } from '../gateway'
import type { Harness, Sample, Scenario } from './contract'

export const FAKE_ID = 'campusos-fake-gateway'

type Wire = { id: string; amount: number; currency: string; paidAt: string; method: Captured['method']; refunded: boolean }
const captured = (p: Wire): Captured => ({ ...p, paidAt: new Date(p.paidAt) })
const basic = (c: Conn) => ({ authorization: `Basic ${Buffer.from(`${c.values.keyId}:${c.values.keySecret}`).toString('base64')}` })
const bad = () => new GatewayError('bad_answer')

export const fakeGateway: Gateway = {
  id: FAKE_ID,
  label: 'Fake gateway (tests only)',
  currencies: ['INR', 'JPY', 'KWD'], // locale-ok: currencies of the test-only fake gateway
  fields: [
    { name: 'keyId', label: 'Key id', secret: false, pattern: { test: /^fk_test_[A-Za-z0-9]+$/, live: /^fk_live_[A-Za-z0-9]+$/ } },
    { name: 'keySecret', label: 'Key secret', secret: true, pattern: { test: /^\S{8,}$/, live: /^\S{8,}$/ } },
  ],
  apiHosts: { test: 'api.test.fake.invalid', live: 'api.live.fake.invalid' },
  checkoutHosts: ['pay.fake.invalid'],
  async create(c, a) {
    const r = await c.call('POST', '/checkouts', { headers: basic(c), body: JSON.stringify(a) })
    const j = r.json as { id?: unknown; reference?: unknown; url?: unknown } | null
    if (r.status !== 200 || j?.reference !== a.reference || typeof j.id !== 'string' || typeof j.url !== 'string') throw bad()
    return { gatewayRef: j.id, url: j.url }
  },
  async status(c, a) {
    const r = await c.call('GET', `/checkouts/${encodeURIComponent(a.gatewayRef)}`, { headers: basic(c) })
    if (r.status === 404) throw new GatewayError('not_found', 404)
    const j = r.json as { id?: unknown; reference?: unknown; state?: 'open' | 'processing' | 'closed'; payments?: Wire[] } | null
    if (r.status !== 200 || j?.id !== a.gatewayRef || j.reference !== a.reference || !j.state || !j.payments) throw bad()
    return { state: j.state, captured: j.payments.map(captured) }
  },
  async payment(c, id) {
    const r = await c.call('GET', `/payments/${encodeURIComponent(id)}`, { headers: basic(c) })
    if (r.status === 404) return null
    if (r.status !== 200) throw bad()
    const p = r.json as Wire & { captured: boolean }
    return p.captured ? captured({ id: p.id, amount: p.amount, currency: p.currency, paidAt: p.paidAt, method: p.method, refunded: p.refunded }) : null
  },
  async probe(c) {
    if ((await c.call('GET', '/ping', { headers: basic(c) })).status !== 200) throw bad()
  },
}

/** A loopback server answering for one sample at a time, and a fetch that sends the adapter's https calls to it. */
export async function startFake(): Promise<Harness & { close(): Promise<void> }> {
  let scenario: Scenario = 'open'
  let sample: Sample = { reference: '', gatewayRef: 'chk_1', amount: 0, currency: 'INR' } // locale-ok: sample money of the test-only fake gateway
  let requested: string | number | undefined

  const pay = (id: string, over: Partial<Wire> = {}): Wire =>
    ({ id, amount: sample.amount, currency: sample.currency, paidAt: '2026-12-22T10:00:00.000Z', method: 'upi', refunded: false, ...over })
  const payments = (): Wire[] => ({
    paid: [pay('pay_1')], other_payment: [pay('pay_1')], bad_payment: [pay('pay_1'), pay('pay_2', { amount: 0 })], twice: [pay('pay_1'), pay('pay_2')], wrong_amount: [pay('pay_1', { amount: sample.amount + 1 })],
    wrong_currency: [pay('pay_1', { currency: 'USD' })], refunded: [pay('pay_1', { refunded: true })],
  } as Partial<Record<Scenario, Wire[]>>)[scenario] ?? []

  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const fail = ({ refused_keys: 401, too_many: 429, server_error: 500, not_found: 404 } as Partial<Record<Scenario, number>>)[scenario]
    if (fail) return send(fail, { error: { code: scenario } })
    const path = req.url!
    const reference = scenario === 'wrong_reference' ? 'somebody-else' : sample.reference
    if (path === '/ping') return send(200, {})
    if (path === '/checkouts') {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { amount: number }
      requested = body.amount
      return send(200, { id: sample.gatewayRef, reference, url: `https://pay.fake.invalid/c/${sample.gatewayRef}` })
    }
    if (path.startsWith('/checkouts/')) {
      const state = scenario === 'open' ? 'open' : scenario === 'processing' ? 'processing' : 'closed'
      return send(200, { id: sample.gatewayRef, reference, state, payments: payments() })
    }
    const found = payments().find((p) => path === `/payments/${p.id}`)
    return found ? send(200, { ...found, ...(scenario === 'other_payment' && { id: 'pay_OTHER' }), captured: true }) : send(404, {})
  }

  const server = createServer((req, res) => void answer(req, res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const local: typeof fetch = (input, init) => {
    const url = new URL(String(input))
    return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init)
  }
  const values = (mode: Mode) => ({ keyId: `fk_${mode}_Abc123`, keySecret: `planted-secret-${mode}` })

  return {
    gateway: fakeGateway,
    values: { test: values('test'), live: values('live') },
    play(next, of) {
      scenario = next
      sample = of
      return scenario === 'unreachable' ? () => Promise.reject(new TypeError('fetch failed')) : local
    },
    wire: (amount) => amount,
    requested: () => requested,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
