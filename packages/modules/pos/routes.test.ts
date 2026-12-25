import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { ADMIN, STAFF, authorizeRoute, validatePlugin, type Role } from '@campusos/module-framework'
import plugin from './plugin'
import { routeRoles } from './route-roles'
import { specs } from './routes'
import { jobs } from './jobs'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`
const bare = (path: string) => `https://cafe.test/api/v1/modules/pos${path}`

test('route-roles list equals the routes and there are 98', () => {
  assert.equal(specs.length, 98)
  assert.deepEqual(Object.keys(routeRoles).sort(), specs.map(key).sort())
})

test('no route is open to a student, a parent or a pending account, and admin routes are for administrators only', () => {
  for (const r of specs) {
    const roles = routeRoles[key(r)] as readonly Role[]
    for (const bad of ['student', 'parent', 'pending'] as Role[]) assert.ok(!roles.includes(bad), `${key(r)} admits ${bad}`)
    assert.ok(roles === ADMIN || roles === STAFF)
  }
  for (const k of ['POST /outlet/save', 'POST /item/save', 'POST /staff/appoint', 'GET /staff', 'POST /posting/retry-on-date']) {
    assert.deepEqual(routeRoles[k], ADMIN, k)
  }
})

test('every route refuses an unappointed colleague before any data is read', async () => {
  const o = await pos()
  for (const r of specs) {
    const url = bare(r.path) + (r.method === 'GET' ? '?id=00000000-0000-4000-8000-000000000000' : '')
    const request = new Request(url, r.method === 'GET' ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    await assert.rejects(async () => r.handler(o.outsider, request), (e) => ['not_appointed', 'forbidden'].includes(String(code(e))), key(r))
  }
})

test('the OpenAPI paths match the routes and the plugin validates', () => {
  const paths = Object.keys(plugin.openapiPaths ?? {})
  assert.equal(paths.length > 0, true)
  for (const r of specs) assert.ok((plugin.openapiPaths as Record<string, Record<string, unknown>>)[`/api/v1/modules/pos${r.path}`]?.[r.method.toLowerCase()], key(r))
  assert.equal(plugin.manifest.id, 'pos')
  validatePlugin(plugin)
})

test('the route gate denies a manager every administrator route', () => {
  for (const route of specs.filter((r) => routeRoles[key(r)] === ADMIN)) {
    assert.equal(authorizeRoute(plugin.manifest, route, 'faculty'), 'deny', key(route))
  }
})

test('the plugin exports the receipt mailer and its three jobs', () => {
  assert.equal(typeof (plugin as unknown as { receiptMailer: { queue: unknown } }).receiptMailer.queue, 'function')
  assert.deepEqual(jobs.map((j) => j.kind).sort(), ['pos.expire-points', 'pos.post-pending', 'pos.table-orders-expire'])
})

test('GET /print/receipt writes a print row and a malformed bill body gives 400 not 500', async () => {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const route = specs.find((r) => key(r) === 'GET /print/receipt')!
  await route.handler(o.cashierA, new Request(bare(`/print/receipt?billId=${b.billId}`)))
  const n = await withTenant(o.id, async (tx) => Number(((await tx.execute(sql`select count(*)::int as c from pos_prints where subject_id = ${b.billId}`)).rows[0] as { c: number }).c))
  assert.equal(n, 1)
  const issue = specs.find((r) => key(r) === 'POST /bill/issue')!
  await assert.rejects(async () => issue.handler(o.cashierA, new Request(bare('/bill/issue'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId: b.billId }) })), (e) => (e as { name?: string }).name === 'ZodError')
})

test('the offline routes are for staff; the capability is checked inside', () => {
  for (const k of ['POST /offline/arm', 'GET /offline/pack', 'POST /offline/upload', 'POST /offline/end', 'POST /offline/release', 'GET /offline/leases', 'GET /offline/flagged']) {
    assert.deepEqual(routeRoles[k], STAFF, k)
  }
})
