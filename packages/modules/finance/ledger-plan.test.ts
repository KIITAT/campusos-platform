import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, corePool, institutions } from '@campusos/db'
import {
  autoMatch, candidatesFor, cashMovements, closeFiscalYear, costCenterReport, dayBook, dayBookPage, fundBalances, fundStatement,
  generalLedger, glPage, reconciliation,
} from './api'
import { books, staleStats, worst } from './ledger-probe.test'

/**
 * NEW-1960: a report that joins journal lines to entries must not read lines
 * times entries. Statistics taken before an institution's rows exist make the
 * planner expect one row of each; the reports are run for real under exactly
 * that, and every statement they sent is then explained and its row counts
 * added up. NEW-2141 and 2142: the year end, the bank reconciliation and the
 * import's matching had the same fault.
 */

const SLUG = 'fin-plan-'
const ENTRIES = 5100
// This institution has 5,100 entries and 10,200 lines; 40 older ones have 20,000 entries between them.
// The highest correct figure is 10,200, and every institution's lines are 50,200 (NEW-2143).
const LIMIT = 4 * ENTRIES

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** A bank account standing for the cash account, with statement lines of the amount every posting has. */
async function bank(id: string, account: string, by: string) {
  const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<{ id: string }>(q)).rows[0]!.id
  const ba = await one(sql`insert into finance_bank_accounts (institution_id, account_id, bank_name, account_number) values (${id}, ${account}, 'Plan Bank', '0001') returning id`)
  const st = await one(sql`
    insert into finance_bank_statements (institution_id, bank_account_id, file_name, file_sha256, format, line_count, imported_by)
    values (${id}, ${ba}, 's.csv', ${id}, 'csv', 3, ${by}) returning id`)
  const line = await one(sql`
    insert into finance_bank_statement_lines (institution_id, statement_id, bank_account_id, seq, txn_date, description, withdrawal_paise, deposit_paise)
    select ${id}, ${st}, ${ba}, g, '2025-10-01', 'deposit', 0, 100 from generate_series(1, 3) g returning id`)
  return { ba, line }
}

/** Nested loops are on again on every pooled connection. */
async function assertLoopsOn() {
  const clients = await Promise.all(Array.from({ length: 5 }, () => corePool.connect()))
  try {
    for (const c of clients) assert.equal((await c.query('show enable_nestloop')).rows[0].enable_nestloop, 'on')
  } finally {
    for (const c of clients) c.release()
  }
}

test('queries over journal lines read lines, not lines times entries, on stale statistics (NEW-1960, 2141, 2142)', async () => {
  await staleStats(
    SLUG,
    async () => {
      const b = await books(`${SLUG}new`, ENTRIES)
      await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${b.id}, '2025-26', '2025-04-01', '2026-03-31')`)
      return { ...b, ...(await bank(b.id, b.cash, b.actor.id)) }
    },
    async ({ actor, cash, fund, ba, line }) => {
      const day = { from: '2025-10-01', to: '2025-10-01' }
      const ledger = { accountId: cash, ...day }
      const first = await generalLedger(actor, ledger, glPage(new Request('https://x/?n=100'), ''))
      const second = glPage(new Request(`https://x/?n=100&after=${first.next}`), '')
      const runs: [string, () => Promise<unknown>][] = [
        ['general ledger, whole', () => generalLedger(actor, ledger)],
        ['general ledger, second page', () => generalLedger(actor, ledger, second)],
        ['day book page', () => dayBook(actor, day, dayBookPage(new Request('https://x/?n=50'), ''))],
        ['day book, whole', () => dayBook(actor, day)],
        ['cost centres', () => costCenterReport(actor, day)],
        ['receipts and payments', () => cashMovements(actor, day)],
        ['fund statement', () => fundStatement(actor, { fundId: fund, ...day })],
        ['fund balances', () => fundBalances(actor, { on: day.to })],
        ['bank reconciliation', () => reconciliation(actor, { bankAccountId: ba, on: day.to })],
        ['candidates for a statement line', () => candidatesFor(actor, line)],
        ['automatic matching', () => autoMatch(actor, { bankAccountId: ba })],
        // Last: it writes the closing entry.
        ['closing the year', () => closeFiscalYear(actor, { label: '2025-26' })],
      ]
      const read: Record<string, number> = {}
      for (const [name, run] of runs) read[name] = await worst(run)
      console.log(read)
      for (const [name, rows] of Object.entries(read)) assert.ok(rows <= LIMIT, `${name} went through ${rows} rows`)
    },
  )
})

test('switching nested loops off never outlives its transaction (NEW-2144)', async () => {
  const { actor, cash } = await books(`${SLUG}leak`, 3)
  await Promise.all(Array.from({ length: 5 }, () => generalLedger(actor, { accountId: cash, from: '2025-10-01', to: '2025-10-01' })))
  await assertLoopsOn()
  // A date the database refuses, after the setting is made.
  await assert.rejects(costCenterReport(actor, { from: '2025-13-45', to: '2025-13-45' }))
  await assertLoopsOn()
})
