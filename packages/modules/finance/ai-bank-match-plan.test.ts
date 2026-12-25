import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, claimJob, institutionModules, institutions, jobActor, runClaimedJob, users } from '@campusos/db'
import { closeAiPool, publishAiPool } from '@campusos/db/ai'
import { type Actor } from './api'
import { decideBankMatch, runNow, switchAgent } from './api/ai-bank-match'
import { jobs } from './jobs'
import { books, staleStats, worst } from './ledger-probe.test'

/**
 * NEW-2169: the bank matching agent joins journal lines to entries in its run, at intake and in every approval.
 * On statistics taken before an institution's rows exist that join must not read lines times entries.
 */

const SLUG = 'fin-aiplan-'
const ENTRIES = 5100
const LIMIT = 4 * ENTRIES
const aiUrl = process.env.AI_DATABASE_URL ?? (() => {
  const u = new URL(process.env.DATABASE_URL!)
  u.username = 'campusos_ai'
  u.password = 'campusos_ai'
  return u.href
})()

after(async () => {
  await closeAiPool()
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

/** A bank account on the cash account, three deposits that each fit one entry only, among 5,100 entries of another amount. */
async function written() {
  const b = await books(`${SLUG}new`, ENTRIES)
  await authDb.insert(institutionModules).values({ institutionId: b.id, moduleId: 'finance', enabled: true })
  const email = `clerk@${SLUG}new.test`
  const [u] = await authDb.insert(users).values({ email, institutionId: b.id, role: 'accounts_staff' as 'faculty', name: 'Clerk' }).returning({ id: users.id })
  const clerk: Actor = { id: u!.id, email, role: 'accounts_staff', institutionId: b.id }
  const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<{ id: string }>(q)).rows[0]!.id
  const bank = await one(sql`insert into finance_bank_accounts (institution_id, account_id, bank_name, account_number) values (${b.id}, ${b.cash}, 'Plan Bank', '0001') returning id`)
  const statement = await one(sql`
    insert into finance_bank_statements (institution_id, bank_account_id, file_name, file_sha256, format, line_count, imported_by)
    values (${b.id}, ${bank}, 's.csv', ${b.id}, 'csv', 3, ${clerk.id}) returning id`)
  await authDb.execute(sql`
    insert into finance_bank_statement_lines (institution_id, statement_id, bank_account_id, seq, txn_date, description, withdrawal_paise, deposit_paise)
    select ${b.id}, ${statement}, ${bank}, g, '2025-10-01', 'deposit', 0, 200 + g from generate_series(1, 3) g`)
  await authDb.execute(sql`
    with e as (
      insert into finance_journal_entries (institution_id, posting_date, memo, source_module, source_ref)
      select ${b.id}, '2025-10-01', 'Receipt ' || g, 'fees', 'one:' || g from generate_series(1, 3) g returning id, memo
    )
    insert into finance_journal_lines (institution_id, entry_id, account_id, fund_id, debit_paise, credit_paise)
    select ${b.id}, e.id, v.account, ${b.fund}::uuid, v.dr * (200 + right(e.memo, 1)::int), v.cr * (200 + right(e.memo, 1)::int)
      from e, lateral (values (${b.cash}::uuid, 1, 0), (${b.income}::uuid, 0, 1)) v(account, dr, cr)`)
  await switchAgent(b.actor, { enabled: 'on' })
  return { ...b, clerk }
}

test('a run, its intake and an approval read lines, not lines times entries, on stale statistics (NEW-2169)', async () => {
  publishAiPool(aiUrl)
  await staleStats(SLUG, written, async ({ id, actor, clerk }) => {
    const run = await worst(async () => {
      await runNow(clerk)
      const claimed = (await claimJob(id, 'ai-plan-worker'))!
      const handler = jobs.find((job) => job.kind === claimed.kind)!
      const made = await runClaimedJob(id, claimed.id, claimed.leaseToken!, async (tx, job) =>
        handler.run(await jobActor(tx, id, job.actorId, 'finance', handler.roles), tx, job.payload))
      assert.deepEqual(made, { proposals: 1 })
    })
    const proposal = (await authDb.execute<{ id: string }>(sql`select id::text as id from ai_proposals where institution_id = ${id}::uuid`)).rows[0]!.id
    const approval = await worst(() => decideBankMatch(actor, { proposalId: proposal, step: 1, decision: 'approved' }))
    const [matched] = (await authDb.execute<{ n: number }>(sql`
      select count(*)::int as n from finance_bank_statement_lines where institution_id = ${id}::uuid and status = 'matched'`)).rows
    assert.equal(matched!.n, 3)
    console.log({ run, approval })
    assert.ok(run <= LIMIT, `the run and its intake went through ${run} rows`)
    assert.ok(approval <= LIMIT, `the approval went through ${approval} rows`)
  })
})
