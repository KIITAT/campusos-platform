import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { eq, like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import { applyRules, autoMatch, createBankAccount, deleteStatement, importStatement, postEntry, reconciliation, reconciliationPage, type Actor } from './api'
import { bankMatchKind } from './api/ai-bank-match'
import { bankAccounts } from './schema'

/**
 * The bank reconciliation's totals cover every line while its lists are pages
 * (P1-10b, REL-03): a BRS with a great many uncleared lines no longer loads them all.
 */

let n = 0
const SLUG = 'fin-brs-'

async function books() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb
    .insert(institutions)
    .values({ slug: tag, name: 'Reconciling College', allowedEmailDomains: [`${tag}.test`] })
    .returning({ id: institutions.id })
  const id = i!.id
  const people = await authDb
    .insert(users)
    .values([
      { email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' },
      { email: `acc@${tag}.test`, institutionId: id, role: 'accounts_staff', name: 'Clerk' },
    ])
    .returning({ id: users.id })
  return {
    id,
    admin: { id: people[0]!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id } as Actor,
    staff: { id: people[1]!.id, email: `acc@${tag}.test`, role: 'accounts_staff', institutionId: id } as Actor,
  }
}

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

const PAYMENTS = 120
const CLEARED = 20
/** Each payment moves a different amount, so a statement line can only mean one of them. */
const amount = (i: number) => 10_000 + i * 100
/** The cleared payments are all posted on the 1st; the rest spread over three days. */
const day = (i: number) => (i < CLEARED ? 1 : 1 + (i % 3))
const date = (d: number) => `2025-05-0${d}`

test('the reconciliation\'s totals cover every line while its lists are paged (REL-03)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1234567890', ifsc: 'SBIN0001234' })) as { id: string }

  // The bank account has a ledger account of its own; the postings go to it by id.
  const [bankRow] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
  const bankLedger = bankRow!.accountId

  for (let i = 0; i < PAYMENTS; i++) {
    await postEntry(b.admin, {
      memo: `Payment ${i}`,
      sourceModule: 'manual',
      sourceRef: `pay:${i}`,
      postingDate: date(day(i)),
      lines: [
        { purpose: 'purchase_expense', debitPaise: amount(i) },
        { accountId: bankLedger, creditPaise: amount(i) },
      ],
    })
  }
  for (let r = 1; r <= 3; r++) {
    await postEntry(b.admin, {
      memo: `Receipt ${r}`,
      sourceModule: 'manual',
      sourceRef: `rec:${r}`,
      postingDate: date(r),
      lines: [
        { accountId: bankLedger, debitPaise: 20_000 * r },
        { purpose: 'fee_income', creditPaise: 20_000 * r },
      ],
    })
  }

  // 20 withdrawals, one per cleared payment, and one deposit the books do not have.
  const rows = ['Txn Date,Narration,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance']
  for (let i = 0; i < CLEARED; i++) rows.push(`02/05/2025,CHQ ${i},CHQ${i},${(amount(i) / 100).toFixed(2)},,0.00`)
  rows.push('02/05/2025,CASH DEPOSIT,,,5.00,0.00')
  const csv = rows.join('\n') + '\n'
  const imp = (await importStatement(b.staff, {
    bankAccountId: ba.id,
    file: { name: 'may.csv', type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') },
  })) as { lines: number; matched: number }
  assert.equal(imp.lines, CLEARED + 1)
  assert.equal(imp.matched, CLEARED)

  const uncleared = Array.from({ length: PAYMENTS - CLEARED }, (_, k) => amount(CLEARED + k)).reduce((s, v) => s + v, 0)
  const first = await reconciliation(b.staff, { bankAccountId: ba.id, on: '2025-05-31' })
  assert.equal(first.notPresented.length, 50)
  assert.equal(first.notPresentedPage.total, PAYMENTS - CLEARED)
  assert.equal(first.notPresentedPaise, uncleared)
  assert.equal(first.notCreditedPage.total, 3)
  assert.equal(first.notCreditedPaise, 20_000 * (1 + 2 + 3))
  assert.equal(first.bankOnlyPage.total, 1)
  assert.equal(first.bankOnlyNetPaise, 500)

  const next = await reconciliation(b.staff, { bankAccountId: ba.id, on: '2025-05-31' }, {
    notPresented: reconciliationPage(new Request('https://x/?notPresented.after=' + encodeURIComponent(first.notPresentedPage.next!)), 'notPresented'),
    notCredited: reconciliationPage(new Request('https://x/'), 'notCredited'),
    bankOnly: reconciliationPage(new Request('https://x/'), 'bankOnly'),
  })
  assert.equal(next.notPresented.length, 50)
  const seen = new Set(first.notPresented.map((p) => p.id))
  assert.ok(next.notPresented.every((p) => !seen.has(p.id)), 'the second page repeats nothing')

  // Before the statement line's date the 20 cleared payments were still outstanding.
  const early = await reconciliation(b.staff, { bankAccountId: ba.id, on: '2025-05-01' })
  const postedByThe1st = Array.from({ length: PAYMENTS }, (_, i) => i).filter((i) => day(i) === 1).length
  assert.equal(early.notPresentedPage.total, postedByThe1st)
})

test('automatic matching leaves a line that was matched while it ran, and counts only what it changed (NEW-2048)', async () => {
  const b = await books()
  const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '9876543210', ifsc: 'SBIN0001234' })) as { id: string }
  const csv = 'Txn Date,Narration,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance\n01/05/2025,CASH DEPOSIT,,,500.00,0.00\n'
  await importStatement(b.staff, { bankAccountId: ba.id, file: { name: 'one.csv', type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') } })
  const [bankRow] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
  for (const [ref, postingDate] of [['near', '2025-05-01'], ['far', '2025-05-05']] as const) {
    await postEntry(b.admin, {
      memo: ref,
      sourceModule: 'manual',
      sourceRef: ref,
      postingDate,
      lines: [{ accountId: bankRow!.accountId, debitPaise: 50_000 }, { purpose: 'fee_income', creditPaise: 50_000 }],
    })
  }
  const lineNow = async () =>
    (await withTenant(b.id, (tx) => tx.execute(sql`
      select s.id, s.status, s.matched_by, e.source_ref from finance_bank_statement_lines s
        left join finance_journal_lines l on l.id = s.matched_line_id left join finance_journal_entries e on e.id = l.entry_id
       where s.bank_account_id = ${ba.id}`))).rows[0] as { id: string; status: string; matched_by: string | null; source_ref: string | null }
  const line = await lineNow()

  // One connection matches the line by hand and holds its lock; the automatic run reads and then waits on another.
  let running!: ReturnType<typeof autoMatch>
  await withTenant(b.id, async (tx) => {
    await tx.execute(sql`
      update finance_bank_statement_lines set status = 'matched', matched_by = ${b.admin.id}, matched_at = now(),
             matched_line_id = (select l.id from finance_journal_lines l join finance_journal_entries e on e.id = l.entry_id
                                 where e.source_ref = 'far' and l.account_id = ${bankRow!.accountId})
       where id = ${line.id}`)
    running = autoMatch(b.staff, { bankAccountId: ba.id })
    for (let waited = 0; ; waited++) {
      await tx.execute(sql`select pg_stat_clear_snapshot()`)
      const blocked = await tx.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%finance_bank_statement_lines%' and datname = current_database()`)
      if (blocked.rows.length > 0) break
      assert.ok(waited < 500, 'the automatic run did not reach the line')
      await new Promise((r) => setTimeout(r, 20))
    }
  })

  assert.equal((await running).matched, 0)
  const after = await lineNow()
  assert.deepEqual([after.status, after.source_ref, after.matched_by], ['matched', 'far', b.admin.id])
})

test('a line or a posting taken by hand while automatic matching runs does not fail the run (NEW-2159)', async () => {
  for (const taken of [0, 1]) {
    const b = await books()
    const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '9876543210', ifsc: 'SBIN0001234' })) as { id: string }
    const csv = 'Txn Date,Narration,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance\n01/05/2025,FIRST,,,500.00,0.00\n02/05/2025,SECOND,,,500.00,0.00\n'
    await importStatement(b.staff, { bankAccountId: ba.id, file: { name: 'two.csv', type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') } })
    const [bankRow] = await withTenant(b.id, (tx) => tx.select().from(bankAccounts).where(eq(bankAccounts.id, ba.id)))
    // The import matches nothing yet: the posting comes after it.
    await postEntry(b.admin, { memo: 'one', sourceModule: 'manual', sourceRef: 'one', postingDate: '2025-05-01', lines: [{ accountId: bankRow!.accountId, debitPaise: 50_000 }, { purpose: 'fee_income', creditPaise: 50_000 }] })
    const lines = async () => (await withTenant(b.id, (tx) => tx.execute(sql`select id, status from finance_bank_statement_lines where bank_account_id = ${ba.id} order by txn_date`))).rows as { id: string; status: string }[]
    const line = (await lines())[taken]!

    let running!: ReturnType<typeof autoMatch>
    await withTenant(b.id, async (tx) => {
      await tx.execute(sql`
        update finance_bank_statement_lines set status = 'matched', matched_by = ${b.admin.id}, matched_at = now(),
               matched_line_id = (select l.id from finance_journal_lines l join finance_journal_entries e on e.id = l.entry_id
                                   where e.source_ref = 'one' and l.account_id = ${bankRow!.accountId})
         where id = ${line.id}`)
      running = autoMatch(b.staff, { bankAccountId: ba.id })
      running.catch(() => {})
      for (let waited = 0; ; waited++) {
        await tx.execute(sql`select pg_stat_clear_snapshot()`)
        const blocked = await tx.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%finance_bank_statement_lines%' and datname = current_database()`)
        if (blocked.rows.length > 0) break
        assert.ok(waited < 500, 'the automatic run did not reach the line')
        await new Promise((r) => setTimeout(r, 20))
      }
    })
    assert.equal((await running).matched, 0)
    assert.deepEqual((await lines()).map((l) => l.status), taken === 0 ? ['matched', 'unmatched'] : ['unmatched', 'matched'])
  }
})

test('a reversal is found by index, not by reading the ledger once for every posting (NEW-2035)', async () => {
  const [row] = (await authDb.execute(sql`select indexdef from pg_indexes where indexname = 'finance_entries_reversal'`)).rows
  assert.match(String(row?.indexdef), /ON public\.finance_journal_entries USING btree \(reversal_of\) WHERE \(reversal_of IS NOT NULL\)/)
})

test('lines with the same date and number are locked in the order of their ids', async () => {
  // Two statements with one line each, the first line stored carrying the larger id.
  let b!: Awaited<ReturnType<typeof books>>, ba!: { id: string }, ids!: string[]
  for (let tries = 0; ; tries++) {
    assert.ok(tries < 40)
    b = await books()
    ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1122334455', ifsc: 'SBIN0001234' })) as { id: string }
    ids = []
    for (const name of ['FIRST', 'SECOND']) {
      const csv = `Txn Date,Narration,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance\n01/05/2025,${name},,,500.00,0.00\n`
      await importStatement(b.staff, { bankAccountId: ba.id, file: { name: `${name}.csv`, type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') } })
      const rows = (await withTenant(b.id, (tx) => tx.execute(sql`select id from finance_bank_statement_lines where bank_account_id = ${ba.id} and description = ${name}`))).rows as { id: string }[]
      ids.push(rows[0]!.id)
    }
    if (ids[0]! > ids[1]!) break
  }
  const [larger, smaller] = ids
  let running!: ReturnType<typeof autoMatch>
  await withTenant(b.id, async (tx) => {
    await tx.execute(sql`select id from finance_bank_statement_lines where id = ${smaller} for update`)
    running = autoMatch(b.staff, { bankAccountId: ba.id })
    running.catch(() => {})
    for (let waited = 0; ; waited++) {
      await tx.execute(sql`select pg_stat_clear_snapshot()`)
      const blocked = await tx.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%finance_bank_statement_lines%' and datname = current_database()`)
      if (blocked.rows.length > 0) break
      assert.ok(waited < 500, 'the automatic run did not reach the lines')
      await new Promise((r) => setTimeout(r, 20))
    }
    const free = await withTenant(b.id, (other) => other.execute(sql`select id from finance_bank_statement_lines where id = ${larger} for update skip locked`))
    assert.equal(free.rows.length, 1, 'the line with the larger id was locked first')
  })
  await running
})

/** Two lines with the same date and number, the one stored first carrying the larger id; one statement each, or one for both. */
async function tied(shared = false) {
  for (let tries = 0; ; tries++) {
    assert.ok(tries < 40)
    const b = await books()
    const ba = (await createBankAccount(b.admin, { bankName: 'State Bank', accountNumber: '1122334455', ifsc: 'SBIN0001234' })) as { id: string }
    const row = (name: string) => `01/05/2025,${name},,,500.00,0.00\n`
    for (const names of shared ? [['FIRST', 'SECOND']] : [['FIRST'], ['SECOND']]) {
      const csv = `Txn Date,Narration,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance\n${names.map(row).join('')}`
      await importStatement(b.staff, { bankAccountId: ba.id, file: { name: `${names[0]}.csv`, type: 'text/csv', size: csv.length, base64: Buffer.from(csv).toString('base64') } })
    }
    // A statement line is otherwise kept as the bank sent it.
    await authDb.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`)
      await tx.execute(sql`update finance_bank_statement_lines set seq = 1 where bank_account_id = ${ba.id}`)
    })
    const rows = (await withTenant(b.id, (tx) => tx.execute(sql`select id, statement_id from finance_bank_statement_lines where bank_account_id = ${ba.id} order by description`))).rows as { id: string; statement_id: string }[]
    const [first, second] = rows
    if (first!.id > second!.id) return { b, ba, statementId: first!.statement_id, larger: first!.id, smaller: second!.id }
  }
}

/** Holds the line with the smaller id, runs the operation until it waits, and asks that the other line is still free. */
async function locksSmallerFirst({ b, larger, smaller }: Awaited<ReturnType<typeof tied>>, operation: () => Promise<unknown>) {
  let running!: Promise<unknown>
  await withTenant(b.id, async (tx) => {
    await tx.execute(sql`select id from finance_bank_statement_lines where id = ${smaller} for update`)
    running = operation().catch(() => {})
    for (let waited = 0; ; waited++) {
      await tx.execute(sql`select pg_stat_clear_snapshot()`)
      const blocked = await tx.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%finance_bank_statement_lines%' and datname = current_database()`)
      if (blocked.rows.length > 0) break
      assert.ok(waited < 500, 'the operation did not reach the lines')
      await new Promise((r) => setTimeout(r, 20))
    }
    const free = await withTenant(b.id, (other) => other.execute(sql`select id from finance_bank_statement_lines where id = ${larger} for update skip locked`))
    assert.equal(free.rows.length, 1, 'the line with the larger id was locked first')
  })
  await running
}

test('deleting a statement locks tied lines in the order of their ids', async () => {
  const t = await tied(true)
  await locksSmallerFirst(t, () => deleteStatement(t.b.staff, { statementId: t.statementId }))
})

test('applying bank rules locks tied lines in the order of their ids', async () => {
  const t = await tied()
  await locksSmallerFirst(t, () => applyRules(t.b.staff, { bankAccountId: t.ba.id }))
})

test('the matching agent locks the lines of a proposal in the order of their ids', async () => {
  const t = await tied()
  await locksSmallerFirst(t, () => withTenant(t.b.id, (tx) => bankMatchKind.lock!(tx as never, [t.larger, t.smaller])))
})

test('the matching agent rebuilds a proposal with its lines locked in the order of their ids', async () => {
  const t = await tied()
  const pairs = [t.larger, t.smaller].map((lineId) => ({ lineId, glLineId: crypto.randomUUID() }))
  await locksSmallerFirst(t, () => withTenant(t.b.id, (tx) => bankMatchKind.rebuild(tx, { bankAccountId: t.ba.id, pairs })))
})
