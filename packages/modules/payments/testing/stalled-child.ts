/**
 * Run by gateway.test.ts in its own process with --expose-gc (NEW-1833): five gateways send headers and then
 * nothing, while memory is cleaned up every 200 ms. It prints how each call ended and how many sockets closed.
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect } from '../gateway'
import { fakeGateway } from './fake-gateway'

let closed = 0
const server = createServer((req, res) => {
  req.socket.on('close', () => closed++)
  res.writeHead(200)
  res.write('{')
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
const conn = connect(fakeGateway, 'test', { keyId: 'fk_test_Abc123', keySecret: 'planted-secret-value' }, (_url, init) => fetch(local, init))
setInterval(() => void globalThis.gc!(), 200)
const started = Date.now()
const ends = await Promise.all([1, 2, 3, 4, 5].map(() => conn.call('GET', '/a').then(() => 'answered', (e: { kind?: string }) => e.kind)))
const took = Date.now() - started
await sleep(500)
console.log(JSON.stringify({ ends, took, closed }))
process.exit(0)
