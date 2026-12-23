/** `Conn.call`: the only way an adapter reaches the network (D2606). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { inspect, promisify } from 'node:util'
import { GatewayError, askPayment, askStatus, checkoutUrlAllowed, connect, paymentFault, type Captured, type Gateway } from './gateway'
import { fakeGateway } from './testing/fake-gateway'

const SECRET = 'planted-secret-value'
const values = { keyId: 'fk_test_Abc123', keySecret: SECRET }

/** A server that answers with `handle`, and a connection whose https calls land on it. */
async function served(handle: (res: ServerResponse) => void) {
  const server = createServer((_req, res) => handle(res))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const asked: { url: string; init: RequestInit }[] = []
  const conn = connect(fakeGateway, 'test', values, (input, init) => {
    asked.push({ url: String(input), init: init! })
    const u = new URL(String(input))
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${u.pathname}`, init)
  })
  return { conn, asked, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

const fails = (kind: GatewayError['kind']) => (e: unknown) => {
  assert.ok(e instanceof GatewayError, String(e))
  assert.equal(e.kind, kind)
  assert.equal(e.cause, undefined)
  assert.ok(!`${e.message} ${e.stack} ${JSON.stringify(e)}`.includes(SECRET), 'the error carries the secret')
  return true
}

test('it calls https on the host of the mode and no other, whatever the path says', async () => {
  const s = await served((res) => res.end('{}'))
  for (const path of ['/a', '//evil.example/x', '/\\evil.example', '/../../x', '/@evil.example']) {
    await s.conn.call('GET', path)
    const url = new URL(s.asked.at(-1)!.url)
    assert.deepEqual([url.protocol, url.host, url.username], ['https:', 'api.test.fake.invalid', ''], path)
  }
  assert.equal(s.asked.at(-1)!.init.redirect, 'error')
  const before = s.asked.length
  for (const path of ['https://evil.example/', '@evil.example/', '.evil.example', ':81/', '']) {
    await assert.rejects(s.conn.call('GET', path), fails('bad_answer'))
  }
  assert.equal(s.asked.length, before, 'a refused address is not fetched')
  await s.close()
})

test('a redirect is refused and not followed', async () => {
  let hits = 0
  const s = await served((res) => { hits++; res.writeHead(302, { location: '/elsewhere' }).end() })
  await assert.rejects(s.conn.call('GET', '/a'), fails('unreachable'))
  assert.equal(hits, 1)
  await s.close()
})

test('an endless body is cut off at 1 MB', { timeout: 20_000 }, async () => {
  const chunk = 'x'.repeat(64 * 1024)
  const s = await served((res) => {
    res.writeHead(200)
    const pump = () => { while (!res.destroyed && res.write(chunk)); if (!res.destroyed) res.once('drain', pump) }
    pump()
  })
  await assert.rejects(s.conn.call('GET', '/a'), fails('bad_answer'))
  await s.close()
})

test('8 seconds cover the answer and its body', { timeout: 30_000 }, async (t) => {
  const silent = await served(() => {})
  const trickle = await served((res) => { res.writeHead(200); res.write('{') })
  t.after(() => Promise.all([silent.close(), trickle.close()]))
  const started = Date.now()
  await Promise.all([silent, trickle].map((s) => assert.rejects(s.conn.call('GET', '/a'), fails('unreachable'))))
  const took = Date.now() - started
  assert.ok(took >= 7_500 && took < 12_000, `took ${took} ms`)
})

test('NEW-1833: the 8 seconds still cover the body when memory is cleaned up during the wait', { timeout: 40_000 }, async () => {
  // Its own process: a call that hangs is killed there, and only that process needs --expose-gc.
  const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', '--import', 'tsx', 'testing/stalled-child.ts'],
    { cwd: fileURLToPath(new URL('.', import.meta.url)), timeout: 25_000 })
  const { ends, took, closed } = JSON.parse(stdout) as { ends: string[]; took: number; closed: number }
  assert.deepEqual(ends, Array(5).fill('unreachable'))
  assert.ok(took >= 7_500 && took < 12_000, `took ${took} ms`)
  assert.equal(closed, 5, 'a stalled answer keeps its socket')
})

test('statuses, bodies that are not JSON, and what is logged', async (t) => {
  const lines: string[] = []
  t.mock.method(console, 'warn', (...a: unknown[]) => lines.push(a.join(' ')))
  let next: [number, string] = [200, '']
  const s = await served((res) => res.writeHead(next[0]).end(next[1]))
  t.after(s.close)
  const get = () => s.conn.call('GET', '/a?x=private')
  assert.deepEqual(await get(), { status: 200, json: null })
  next = [400, '{"error":{"code":"BAD_REQUEST_ERROR","description":"name of a person"}}']
  assert.equal((await get()).status, 400)
  assert.equal(lines.at(-1), `payments: ${fakeGateway.id} answered 400 BAD_REQUEST_ERROR`)
  next = [400, JSON.stringify({ code: SECRET })]
  await get()
  assert.equal(lines.at(-1), `payments: ${fakeGateway.id} answered 400 unrecognised`)
  next = [401, 'nope']
  await assert.rejects(get(), fails('refused_keys'))
  next = [403, '']
  await assert.rejects(get(), fails('refused_keys'))
  next = [429, '']
  await assert.rejects(get(), fails('too_many'))
  next = [502, '<html>']
  await assert.rejects(get(), fails('unreachable'))
  next = [200, '<html>']
  await assert.rejects(get(), fails('bad_answer'))
  assert.ok(!lines.join('\n').includes(SECRET) && !lines.join('\n').includes('private'))
})

test('NEW-1836: an error code reaches the log only in a safe form', async (t) => {
  const lines: string[] = []
  t.mock.method(console, 'warn', (...a: unknown[]) => lines.push(a.join(' ')))
  let code: unknown
  const s = await served((res) => res.writeHead(400).end(JSON.stringify({ error: { code } })))
  t.after(s.close)
  const logged = async (c: unknown) => {
    code = c
    await s.conn.call('GET', '/a')
    return lines.at(-1)!.replace(`payments: ${fakeGateway.id} answered 400`, '')
  }
  const encoded = (text: string, as: 'base64' | 'hex') => Buffer.from(text).toString(as).replace(/=+$/, '')
  for (const unsafe of [encoded(`${values.keyId}:${SECRET}`, 'base64'), encoded(SECRET, 'base64'), encoded(SECRET, 'hex'), SECRET.toUpperCase(),
    'PLANTED', 'Secret', '9876543210', 'call_9876543210', 'asha.rao', 'x'.repeat(41), 'two words']) {
    assert.equal(await logged(unsafe), ' unrecognised', unsafe)
  }
  for (const safe of ['BAD_REQUEST_ERROR', 'card_declined']) assert.equal(await logged(safe), ` ${safe}`)
  assert.equal(await logged(undefined), '')
})

test('a key that breaks a header does not reach the error', async () => {
  const broken = `${SECRET}\nx`
  const conn = connect(fakeGateway, 'test', values, fetch)
  await assert.rejects(conn.call('GET', '/a', { headers: { authorization: broken } }), fails('unreachable'))
})

test('values that do not fit their fields are refused by field name, never by value', () => {
  for (const bad of [{}, { keyId: values.keyId }, { keyId: values.keyId, keySecret: 'short' }, { keyId: `fk_live_${SECRET.replaceAll('-', '')}`, keySecret: SECRET }]) {
    assert.throws(() => connect(fakeGateway, 'test', bad as Record<string, string>), fails('refused_keys'))
  }
})

test('NEW-1832: each field of a returned payment is checked', () => {
  const good = { id: 'pay_1', amount: 100, currency: 'INR', paidAt: new Date('2026-12-22T10:00:00Z'), method: 'upi', refunded: false }
  assert.equal(paymentFault(good), null)
  assert.equal(paymentFault(good, 'pay_1'), null)
  assert.equal(paymentFault({ ...good, currency: 'USD', amount: 1 }), null, 'unexpected but well formed is reported as it is')
  assert.equal(paymentFault(good, 'pay_2'), 'other_payment')
  const cases: [string, unknown[]][] = [
    ['id', [undefined, '', 7, '..', 'a b', 'x'.repeat(201)]],
    ['amount', [100.5, 0, -5, 1e21, '100', NaN, undefined]],
    ['currency', ['inr', 'RUPEE', '', undefined]],
    ['paidAt', [new Date('nope'), '2026-12-22', new Date(1_766_000_000), new Date(1_766_000_000_000_000), undefined]],
    ['method', ['wallet', undefined]],
    ['refunded', [undefined, 'false']],
  ]
  for (const [field, values] of cases) {
    for (const v of values) assert.equal(paymentFault({ ...good, [field]: v }), field === 'paidAt' ? 'date' : field, `${field} ${String(v)}`)
  }
  for (const nothing of [null, undefined, 'pay_1']) assert.equal(paymentFault(nothing), 'id')
})

test('NEW-1832: an answer without a list or a known state is refused, and an id that walks the path is never asked', async () => {
  const conn = connect(fakeGateway, 'test', values, () => Promise.reject(new TypeError('not reached')))
  const answering = (r: unknown): Gateway => ({ ...fakeGateway, status: async () => r as never, payment: async () => r as Captured })
  for (const r of [null, { state: 'closed' }, { state: 'done', captured: [] }]) {
    await assert.rejects(askStatus(answering(r), conn, { reference: 'r', gatewayRef: 'g' }), fails('bad_answer'))
  }
  await assert.rejects(askPayment(answering(undefined), conn, 'pay_1'), fails('bad_answer'))
  for (const id of ['..', '.', '', 'a b']) await assert.rejects(askPayment(fakeGateway, conn, id), fails('not_found'))
})

test('printing a connection shows no key', () => {
  const conn = connect(fakeGateway, 'test', values)
  assert.ok(!`${inspect(conn, { depth: 5 })}${JSON.stringify(conn)}`.includes(SECRET))
  assert.equal(conn.values.keySecret, SECRET)
})

test('a checkout address is accepted only over https on a listed host', () => {
  assert.ok(checkoutUrlAllowed(fakeGateway, 'https://pay.fake.invalid/c/1'))
  for (const url of ['http://pay.fake.invalid/c/1', 'https://pay.fake.invalid.evil.example/c', 'https://evil.example/?pay.fake.invalid',
    'https://user@pay.fake.invalid/', 'https://pay.fake.invalid:8443/', 'javascript:alert(1)', '/pay', '']) {
    assert.ok(!checkoutUrlAllowed(fakeGateway, url), url)
  }
})
