import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { test } from 'node:test'
import { Client, type Pool } from 'pg'
import { authDb, corePool } from './client'
import { publishReportPool } from './replica'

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

for (const [name, openPool] of Object.entries(pools)) {
  test(`the ${name} pool survives termination of an idle backend`, async (t) => {
    const pool = openPool()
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
      await pool.end()
      await owner.end()
    }
  })
}
