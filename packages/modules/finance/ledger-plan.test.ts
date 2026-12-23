import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, corePool, institutions, users, withTenant } from '@campusos/db'
import { cashMovements, costCenterReport, dayBook, dayBookPage, fundBalances, fundStatement, generalLedger, glPage, type Actor } from './api'

/**
 * NEW-1960: a report that joins journal lines to entries must not read lines
 * times entries. Statistics taken before an institution's rows exist make the
 * planner expect one row of each; the reports are run for real under exactly
 * that, and every statement they sent is then explained and its row counts
 * added up. The clock is not asked.
 */

const SLUG = 'fin-plan-'
const ENTRIES = 5100

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** An institution with `n` two-line entries on one day, in one fund, written in bulk by the owner. */
async function books(tag: string, n: number) {
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Plan', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const [u] = await authDb
    .insert(users)
    .values({ email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' })
    .returning({ id: users.id })
  const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<{ id: string }>(q)).rows[0]!.id
  const cash = await one(sql`insert into finance_accounts (institution_id, code, name, type, subtype) values (${id}, '1', 'Cash', 'asset', 'cash') returning id`)
  const income = await one(sql`insert into finance_accounts (institution_id, code, name, type) values (${id}, '2', 'Fees', 'income') returning id`)
  const fund = await one(sql`insert into finance_funds (institution_id, code, name, kind) values (${id}, 'F', 'Fund', 'restricted') returning id`)
  await authDb.execute(sql`
    with e as (
      insert into finance_journal_entries (institution_id, posting_date, memo, source_module, source_ref)
      select ${id}, '2026-10-01', 'Fee ' || g, 'fees', 'ref:' || g from generate_series(1, ${n}::int) g returning id
    )
    insert into finance_journal_lines (institution_id, entry_id, account_id, fund_id, debit_paise, credit_paise)
    select ${id}, e.id, v.account, ${fund}::uuid, v.dr, v.cr
      from e, lateral (values (${cash}::uuid, 100, 0), (${income}::uuid, 0, 100)) v(account, dr, cr)`)
  const actor: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  return { actor, cash, fund }
}

type Plan = {
  'Relation Name'?: string
  'Index Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
  Plans?: Plan[]
}
/** The most journal rows any one step reads, or any join throws away, over all its loops. */
const rowsRead = (p: Plan): number => {
  const journal = /^finance_(journal|lines_|entries_)/.test(p['Relation Name'] ?? p['Index Name'] ?? '')
  const scanned = journal ? p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0) : 0
  return Math.max((scanned + (p['Rows Removed by Join Filter'] ?? 0)) * p['Actual Loops'], ...(p.Plans ?? []).map(rowsRead))
}

/** The most rows any step of any statement `run` sends has to go through, replayed as the app role in the same transaction settings. */
async function worst(run: () => Promise<unknown>) {
  const probe = await corePool.connect()
  const proto = Object.getPrototypeOf(probe) as { query: (...a: unknown[]) => unknown }
  probe.release()
  const real = proto.query
  const sent: { text: string; values: unknown[] }[] = []
  proto.query = function (this: unknown, ...a: unknown[]) {
    const q = a[0] as string | { text: string }
    sent.push({ text: typeof q === 'string' ? q : q.text, values: (Array.isArray(a[1]) ? a[1] : []) as unknown[] })
    return real.apply(this, a)
  }
  try {
    await run()
  } finally {
    proto.query = real
  }
  let max = 0
  const client = await corePool.connect()
  try {
    for (const { text, values } of sent) {
      if (/finance_journal_lines/.test(text)) {
        const { rows } = await client.query(`explain (analyze, format json) ${text}`, values)
        max = Math.max(max, rowsRead((rows[0] as { 'QUERY PLAN': { Plan: Plan }[] })['QUERY PLAN'][0]!.Plan))
      } else if (/^\s*(begin|commit|rollback|set |select set_config)/i.test(text)) await client.query(text, values)
    }
  } finally {
    client.release()
  }
  assert.ok(max > 0, 'a statement over journal lines was explained')
  return max
}

test('reports over journal lines read lines, not lines times entries, on stale statistics (NEW-1960)', async () => {
  const tables = ['finance_journal_entries', 'finance_journal_lines']
  const each = (what: (table: string) => string) => Promise.all(tables.map((t) => authDb.execute(sql.raw(what(t)))))
  // Autovacuum would analyse in between and let a bad plan pass.
  await each((t) => `alter table ${t} set (autovacuum_enabled = false)`)
  try {
    for (let i = 0; i < 40; i++) await books(`${SLUG}old-${i}`, 500)
    for (const t of [...tables, 'institutions', 'finance_accounts', 'finance_funds']) await authDb.execute(sql.raw(`analyze ${t}`))
    const { actor, cash, fund } = await books(`${SLUG}new`, ENTRIES)
    const day = { from: '2026-10-01', to: '2026-10-01' }
    const ledger = { accountId: cash, ...day }
    const first = await generalLedger(actor, ledger, glPage(new Request('https://x/?n=100'), ''))
    const second = glPage(new Request(`https://x/?n=100&after=${first.next}`), '')
    const reports: [string, () => Promise<unknown>][] = [
      ['general ledger, whole', () => generalLedger(actor, ledger)],
      ['general ledger, second page', () => generalLedger(actor, ledger, second)],
      ['day book page', () => dayBook(actor, day, dayBookPage(new Request('https://x/?n=50'), ''))],
      ['day book, whole', () => dayBook(actor, day)],
      ['cost centres', () => costCenterReport(actor, day)],
      ['receipts and payments', () => cashMovements(actor, day)],
      ['fund statement', () => fundStatement(actor, { fundId: fund, ...day })],
      ['fund balances', () => fundBalances(actor, { on: day.to })],
    ]
    const read: Record<string, number> = {}
    for (const [name, run] of reports) read[name] = await worst(run)
    console.log(read)
    // This institution has the 5,100 entries of the report that failed, and 10,200 lines.
    for (const [name, rows] of Object.entries(read)) assert.ok(rows <= 10 * ENTRIES, `${name} went through ${rows} rows`)
  } finally {
    await each((t) => `alter table ${t} reset (autovacuum_enabled)`)
  }
})
