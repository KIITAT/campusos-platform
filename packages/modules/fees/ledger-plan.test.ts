import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, withTenant } from '@campusos/db'
import { books, staleStats, worst } from '../finance/ledger-probe.test'
import { receivableReport, studentBooksMismatch } from './api/books'

/** NEW-2141: the fee receivable report must not read journal lines times entries on stale statistics. */

const SLUG = 'fees-plan-'
const ENTRIES = 5100

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

test('the receivable report reads lines, not lines times entries, on stale statistics (NEW-2141)', async () => {
  await staleStats(
    SLUG,
    () => books(`${SLUG}new`, ENTRIES, { cashPurpose: 'fees_receivable', ref: sql`'invoice:' || gen_random_uuid()` }),
    async ({ id, actor }) => {
      const read = {
        'receivable report': await worst(() => withTenant(id, (tx) => receivableReport(tx))),
        'one student': await worst(() => withTenant(id, (tx) => studentBooksMismatch(tx, actor.id))),
      }
      console.log(read)
      for (const [name, rows] of Object.entries(read)) assert.ok(rows <= 4 * ENTRIES, `${name} went through ${rows} rows`)
    },
  )
})
