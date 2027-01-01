import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { after, test } from 'node:test'
import { sql } from 'drizzle-orm'
import { Client, type Pool } from 'pg'
import { closeAiPool, publishAiPool, withAi } from './ai'
import { authDb, corePool, db } from './client'
import { publishReportPool, withTenantRead } from './replica'

const pools = {
  core: () => corePool,
  auth: () => authDb.$client,
  reports: () => {
    const url = process.env.REPORTS_DATABASE_URL ?? process.env.DATABASE_URL
    assert.ok(url)
    publishReportPool(url)
    const pool = (globalThis as { __campusosReportPool?: Pool }).__campusosReportPool
    assert.ok(pool)
    return pool
  },
}

const openedPools = new Set<Pool>()
after(async () => {
  for (const pool of openedPools) await pool.end()
  await closeAiPool()
})

const sleep = sql`select pg_sleep(10)`
const transactionQueries = {
  core: () => db.transaction((tx) => tx.execute(sleep)),
  auth: () => authDb.transaction((tx) => tx.execute(sleep)),
  reports: () => withTenantRead('00000000-0000-0000-0000-000000000001', (tx) => tx.execute(sleep)),
  assistant: () => withAi('00000000-0000-0000-0000-000000000001', (ai) => ai.execute(sleep)),
}

// The assistant's pool is only reachable through withAi; any login shows the failure, so the test uses the app's.
const transactionPools = {
  ...pools,
  assistant: () => {
    publishAiPool(process.env.DATABASE_URL!)
    return (globalThis as { __campusosAiPool?: Pool }).__campusosAiPool!
  },
}

for (const name of ['core', 'auth', 'reports', 'assistant'] as const) {
  test(`the ${name} pool survives termination during a transaction query`, async () => {
    const pool = transactionPools[name]()
    if (name !== 'assistant') openedPools.add(pool)
    const owner = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
    try {
      await owner.connect()
      const { rows: [backend] } = await pool.query<{ pid: number }>('select pg_backend_pid() as pid')
      const pid = backend!.pid
      const rejected = assert.rejects(transactionQueries[name]())

      // Wait until PostgreSQL is executing pg_sleep on this backend.
      const terminate = async () => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const { rows: [activity] } = await owner.query(
            'select wait_event from pg_stat_activity where pid = $1',
            [pid],
          )
          if (activity?.wait_event === 'PgSleep') {
            const { rows: [termination] } = await owner.query(
              'select pg_terminate_backend($1, 5000) as terminated',
              [pid],
            )
            assert.equal(termination.terminated, true)
            return
          }
          await setTimeout(20)
        }
        assert.fail('transaction backend did not enter pg_sleep')
      }
      await Promise.all([rejected, terminate()])

      const { rows: [replacement] } = await pool.query<{ pid: number; value: number }>(
        'select pg_backend_pid() as pid, 1 as value',
      )
      assert.equal(replacement!.value, 1)
      assert.notEqual(replacement!.pid, pid)
    } finally {
      await owner.end()
    }
  })
}

for (const [name, openPool] of Object.entries(pools)) {
  test(`the ${name} pool survives termination of an idle backend`, async (t) => {
    const pool = openPool()
    openedPools.add(pool)
    const owner = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL })
    const log = t.mock.method(console, 'error', () => {})
    try {
      await owner.connect()
      const { rows: [idle] } = await pool.query<{ pid: number }>('select pg_backend_pid() as pid')
      assert.equal(pool.idleCount, 1)
      const { rows: [termination] } = await owner.query('select pg_terminate_backend($1, 5000) as terminated', [idle!.pid])
      assert.equal(termination.terminated, true)

      await setTimeout(500)
      const { rows: [replacement] } = await pool.query<{ pid: number; value: number }>('select pg_backend_pid() as pid, 1 as value')
      assert.equal(replacement!.value, 1)
      assert.notEqual(replacement!.pid, idle!.pid)
      assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
        [JSON.stringify({ event: 'db.pool_idle_error', pool: name, code: '57P01' })],
      ])
    } finally {
      await owner.end()
    }
  })
}

const T = '00000000-0000-0000-0000-000000000001'
const emptyTransactions = {
  core: () => db.transaction(async () => 'ok'),
  auth: () => authDb.transaction(async () => 'ok'),
  reports: () => withTenantRead(T, async () => 'ok'),
  assistant: () => withAi(T, async () => 'ok'),
}

// drizzle takes a client and sends `begin` before its `try/finally`: a connection that dies there is never released by
// drizzle (NEW-3015). These come last, because they leave every slot of a pool warm.
for (const name of ['core', 'auth', 'reports', 'assistant'] as const) {
  test(`the ${name} pool serves again after every slot lost its connection before begin`, async (t) => {
    const pool = transactionPools[name]()
    if (name !== 'assistant') openedPools.add(pool)
    const max = pool.options.max
    const all = () => Promise.allSettled(Array.from({ length: max }, () => emptyTransactions[name]()))
    const log = t.mock.method(console, 'error', () => {})

    // The socket is cut as the client is handed out, so `begin` goes to a dead connection.
    const cut = (client: unknown) => (client as { connection: { stream: { destroy(): void } } }).connection.stream.destroy()
    pool.on('acquire', cut)
    const lost = await all()
    pool.off('acquire', cut)
    assert.deepEqual(lost.map((r) => r.status), Array(max).fill('rejected'))
    await setTimeout(100)

    const served = await all()
    assert.deepEqual(served.map((r) => (r.status === 'rejected' ? String(r.reason) : r.value)), Array(max).fill('ok'))
    // A healthy client is kept: the same backend answers twice.
    const pid = async () => (await pool.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid
    assert.equal(await pid(), await pid())
    assert.equal(pool.totalCount, max)
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), Array(max).fill([JSON.stringify({ event: 'db.pool_client_error', pool: name, code: null })]))
  })
}
