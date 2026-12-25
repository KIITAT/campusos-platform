import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions } from '@campusos/db'
import { books, staleStats, worst } from '../finance/ledger-probe.test'
import * as reg from './api'

/** NEW-2141: the ranking return's expenditure tables must not read journal lines times entries on stale statistics. */

const SLUG = 'reg-plan-'
const ENTRIES = 5100

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

test('the ranking return reads lines, not lines times entries, on stale statistics (NEW-2141)', async () => {
  await staleStats(
    SLUG,
    async () => {
      const b = await books(`${SLUG}new`, ENTRIES)
      await authDb.execute(sql`insert into regulator_account_heads (account_id, institution_id, head) values (${b.cash}, ${b.id}, 'opex_salaries')`)
      await reg.saveSettings(b.actor, { stateCode: 'KA' })
      return b
    },
    async ({ actor }) => {
      const rows = await worst(() => reg.nirfReturn(actor, { rankingYear: 2026 }))
      console.log({ 'ranking return': rows })
      assert.ok(rows <= 4 * ENTRIES, `the ranking return went through ${rows} rows`)
    },
  )
})
