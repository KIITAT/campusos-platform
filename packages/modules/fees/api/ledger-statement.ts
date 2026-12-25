import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { assertCanAccessStudent } from '@campusos/module-framework'
import { formatPaise } from '@campusos/money'
import { settingsWithin } from '@campusos/module-finance/api'
import { postedOf, postedSql } from './books'
import { tenantOf, type Actor } from './operations'

/**
 * The student's statement (KAN-22): one dated row per money event, Dr and Cr
 * with a running balance. The events are the documents `postedSql` adds up, so
 * the last balance is the books' balance by construction; `reconciled` says it
 * held for this read, and the page draws nothing when it did not.
 *
 * Dates: an invoice by when each version was issued (a supplementary issue is
 * its own row), a payment by `received_at`, a
 * refund by `refunded_at`, a credit note by its posting date, a waiver by the invoice it rode in or
 * the revision's posting, an award by the day it was recorded, a dropped-course credit by its effective
 * day; all read in the institution's time zone. Voided and bounced payments
 * are left out, as `postedSql` leaves them out; the Payments table still lists
 * them.
 */

export interface StatementEvent {
  day: string
  at: string
  /** The order within a day: charges, then credits, then payments, then refunds. */
  rank: number
  id: string
  particulars: string
  /** Debit positive, credit negative. */
  net: number
}

export interface StatementRow {
  date: string
  particulars: string
  drPaise: number | null
  crPaise: number | null
  /** Text, so the side is read, not only seen: "2,500.00 Dr", with the currency sign. */
  balance: string
  balancePaise: number
}

const side = (paise: number) => (paise > 0 ? `${formatPaise(paise)} Dr` : paise < 0 ? `${formatPaise(-paise)} Cr` : formatPaise(0))

export function statementOf(events: StatementEvent[]): { rows: StatementRow[]; footer: StatementRow | null; closingPaise: number } {
  const sorted = [...events].sort(
    (a, b) => a.day.localeCompare(b.day) || a.rank - b.rank || a.at.localeCompare(b.at) || a.id.localeCompare(b.id),
  )
  let running = 0
  let dr = 0
  let cr = 0
  const rows = sorted.map((e): StatementRow => {
    if (!Number.isSafeInteger(e.net)) throw new Error('statement amount is not a safe integer')
    running += e.net
    if (e.net > 0) dr += e.net
    else cr -= e.net
    return {
      date: e.day,
      particulars: e.particulars,
      drPaise: e.net > 0 ? e.net : null,
      crPaise: e.net < 0 ? -e.net : null,
      balance: side(running),
      balancePaise: running,
    }
  })
  const footer: StatementRow | null = rows.length
    ? { date: '', particulars: 'Total', drPaise: dr, crPaise: cr, balance: side(running), balancePaise: running }
    : null
  return { rows, footer, closingPaise: running }
}

/**
 * The events and the books' balance in ONE statement, so both come from one
 * snapshot (the transaction is READ COMMITTED: two statements could straddle a
 * posting). One row: `events` as json, and the `postedSql` columns.
 *
 * An invoice is one row per version, dated `versions_issued_at[n]`, for that
 * version's delta: the credit to fee income of its journal entry
 * `invoice:<id>:v<n>`. Version 1 is the total less the later deltas, so the
 * rows sum to `charged_paise` (what `postedSql` counts) whatever the journal holds.
 * A waiver that rode in the invoice is dated at the first issue on or after it
 * was granted; each later revision posts its delta as `waiver:<id>:p<n>`, and
 * is one row dated at that entry.
 */
export function statementSql(tz: string, studentId: string, termId: string) {
  return sql`
    with wv as (
      select w.id, w.postings, w.posted_paise, w.created_at, w.student_id, f.term_id, f.label
        from fee_waivers w join fee_items f on f.id = w.fee_item_id
       where w.student_id = ${studentId} and f.term_id = ${termId}::uuid),
    voided as materialized (
      select 'invoice-void:' || i.id as ref from fee_invoices i
       where i.voided_at is not null and i.student_id = ${studentId} and i.term_id = ${termId}::uuid),
    -- The references are built first, and each entry and then its lines are looked up by
    -- their own, in lateral subqueries the planner cannot turn round (\`offset 0\`): a LIKE
    -- or a plain join starts from the accounts and reads the whole journal (NEW-1884).
    wref as materialized (
      select wv.id as waiver_id, 'waiver:' || wv.id || ':p' || n as ref from wv cross join generate_series(1, wv.postings) n),
    -- A void takes back every waiver posted before it (NEW-1883). By when each entry was written:
    -- a void is dated noon of its day and a waiver by the clock, so those cannot be compared (NEW-2145).
    cut as (
      select max(e.created_at) as at from voided cross join lateral (
        select created_at from finance_journal_entries where source_module = 'fees' and source_ref = voided.ref offset 0) e),
    iref as materialized (
      select i.id, i.charged_paise, v.at, v.n, 'invoice:' || i.id || ':v' || v.n as ref
        from fee_invoices i cross join lateral unnest(i.versions_issued_at) with ordinality as v(at, n)
       where i.voided_at is null and i.student_id = ${studentId} and i.term_id = ${termId}::uuid),
    inv as (
      select iref.id, iref.charged_paise, iref.at, iref.n,
             coalesce((select sum(l.credit_paise)
                         from (select id from finance_journal_entries where source_module = 'fees' and source_ref = iref.ref offset 0) e
                        cross join lateral (select account_id, credit_paise from finance_journal_lines where entry_id = e.id offset 0) l
                         join finance_accounts a on a.id = l.account_id and a.purpose = 'fee_income'), 0)::bigint as delta
        from iref),
    rev as (
      select wref.waiver_id, e.id as entry_id, e.occurred_at,
             sum(l.debit_paise - l.credit_paise)::bigint as delta
        from wref
       cross join lateral (select id, occurred_at, created_at from finance_journal_entries where source_module = 'fees' and source_ref = wref.ref offset 0) e
       cross join lateral (select account_id, debit_paise, credit_paise from finance_journal_lines where entry_id = e.id offset 0) l
        join finance_accounts a on a.id = l.account_id and a.purpose = 'fee_waiver'
       where e.created_at > coalesce((select at from cut), '-infinity')
       group by wref.waiver_id, e.id, e.occurred_at),
    ev as (
      select (at at time zone ${tz})::date::text as day, at::text as at, 0 as rank, id::text || ':v' || n as id,
             case when n > 1 then 'Fees charged (supplementary)' else 'Fees charged' end as particulars,
             case when n = 1 then charged_paise - coalesce(sum(delta) filter (where n > 1) over (partition by id), 0) else delta end::bigint as net
        from inv
      union all
      select (b.at at time zone ${tz})::date::text, b.at::text, 1, w.id::text, 'Waiver: ' || w.label, -(w.posted_paise - coalesce(r.delta, 0))
        from wv w
        left join (select waiver_id, sum(delta) as delta from rev group by waiver_id) r on r.waiver_id = w.id
        left join fee_invoices i on i.student_id = w.student_id and i.term_id = w.term_id and i.voided_at is null
        cross join lateral (select coalesce((select min(v) from unnest(i.versions_issued_at) v where v >= w.created_at),
                                            i.versions_issued_at[i.version], w.created_at) as at) b
       where w.posted_paise - coalesce(r.delta, 0) <> 0
      union all
      select (rev.occurred_at at time zone ${tz})::date::text, rev.occurred_at::text, 1, rev.entry_id::text,
             case when rev.delta > 0 then 'Waiver: ' else 'Waiver withdrawn: ' end || w.label, -rev.delta
        from rev join wv w on w.id = rev.waiver_id
      union all
      select (a.created_at at time zone ${tz})::date::text, a.created_at::text, 1, a.id::text, 'Scholarship', -a.amount_paise
        from fee_scholarship_awards a where a.status = 'awarded' and a.student_id = ${studentId} and a.term_id = ${termId}::uuid
      union all
      select d.effective_on::text, d.created_at::text, 1, d.id::text, 'Credit for a dropped course', -d.amount_paise
        from fee_drop_credits d where d.student_id = ${studentId} and d.term_id = ${termId}::uuid
      union all
      select n.posting_date::text, n.issued_at::text, 1, n.id::text, 'Credit note: ' || s.label, -n.amount_paise
        from fee_charge_credit_notes n join fee_student_charges s on s.id = n.charge_id
       where n.student_id = ${studentId} and n.term_id = ${termId}::uuid
      union all
      select (p.received_at at time zone ${tz})::date::text, p.received_at::text, 2, p.id::text, 'Receipt ' || p.receipt_no, -p.amount_paise
        from fee_payments p where p.status = 'live' and p.student_id = ${studentId} and p.term_id = ${termId}::uuid
      union all
      select (r.refunded_at at time zone ${tz})::date::text, r.refunded_at::text, 3, r.id::text, 'Refund of receipt ' || p.receipt_no, r.amount_paise
        from fee_refunds r join fee_payments p on p.id = r.payment_id
       where p.student_id = ${studentId} and p.term_id = ${termId}::uuid)
    select (select coalesce(json_agg(row_to_json(ev)), '[]'::json) from ev) as events, p.*
      from (select 1) one left join (${postedSql({ termId, studentId })}) p on true`
}

/** The row of `statementSql`, as the statement and the books' balance it is held against. */
export function statementFromRow(row: Record<string, unknown> | undefined) {
  const raw = row?.events
  const found = (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? [])) as { day: string; at: string; rank: number; id: string; particulars: string; net: string | number }[]
  const built = statementOf(found.map((e) => ({ ...e, rank: Number(e.rank), net: Number(e.net) })))
  const booksPaise = postedOf(row?.invoiced_paise == null ? undefined : row).balancePaise
  return { ...built, booksPaise, reconciled: built.closingPaise === booksPaise }
}

/** The statement of one student's term, read in one statement with the books' balance it must equal. */
export async function feeLedgerStatement(actor: Actor, studentId: string, termId: string) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await assertCanAccessStudent(tx, actor, studentId, 'fee_ledger')
    const tz = (await settingsWithin(tx, tenant)).timeZone
    return statementFromRow((await tx.execute(statementSql(tz, studentId, termId))).rows[0] as Record<string, unknown> | undefined)
  })
}
