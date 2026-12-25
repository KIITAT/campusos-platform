import { sql, type SQL } from 'drizzle-orm'
import type { withTenant } from '@campusos/db'
import { withoutNestedLoops } from '@campusos/module-finance/api'
import { priceListSql } from './enrolment'

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

/**
 * What the books were told, per student and term (ACC-20, decision 526). One
 * row per student and term that has any posted fee document. The arithmetic
 * mirrors posting.ts line for line: an invoice debits the receivable by its
 * charged amount less the waivers that rode in it, and every waiver's
 * posted_paise is exactly what the books have been told it forgives, so
 * charged - waived - credited - paid + refunded is the receivable. A voided
 * invoice and a voided or bounced payment are not counted: their entries are
 * reversed (P1-03b). A student charge credit note (P1-03f) is a credit, like
 * a scholarship; includeChargeNotes: false leaves the notes out, for the one
 * reader that dates them per instalment (the late-fee run).
 */
export function postedSql(filter: { termId?: string | null; termIds?: readonly string[]; studentId?: string | null; includeChargeNotes?: boolean } = {}): SQL {
  // A bounded set of terms (the landing chart, P2-27a): 1 to 4 distinct UUIDs, never combined with termId.
  const ids = filter.termIds
  if (ids && (filter.termId || ids.length < 1 || ids.length > 4 || new Set(ids).size !== ids.length ||
      !ids.every((i) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(i)))) throw new Error('postedSql: term set must be 1 to 4 distinct term ids')
  const set = ids ? sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `) : null
  const t = (col: SQL) => (set ? sql` and ${col} in (${set})` : filter.termId ? sql` and ${col} = ${filter.termId}::uuid` : sql``)
  const s = (col: SQL) => (filter.studentId ? sql` and ${col} = ${filter.studentId}` : sql``)
  return sql`
    select student_id, term_id,
           sum(invoiced)::bigint as invoiced_paise,
           sum(waived)::bigint as waived_paise,
           sum(credited)::bigint as credited_paise,
           sum(paid)::bigint as paid_paise,
           sum(refunded)::bigint as refunded_paise,
           sum(unreconciled)::bigint as unreconciled_paise,
           sum(invoiced - waived - credited - paid + refunded)::bigint as balance_paise
      from (
        select i.student_id, i.term_id, i.charged_paise::bigint as invoiced, 0::bigint as waived, 0::bigint as credited,
               0::bigint as paid, 0::bigint as refunded, 0::bigint as unreconciled
          from fee_invoices i where i.voided_at is null${t(sql`i.term_id`)}${s(sql`i.student_id`)}
        union all
        select w.student_id, f.term_id, 0, w.posted_paise, 0, 0, 0, 0
          from fee_waivers w join fee_items f on f.id = w.fee_item_id
         where w.posted_paise <> 0${t(sql`f.term_id`)}${s(sql`w.student_id`)}
        union all
        select a.student_id, a.term_id, 0, 0, a.amount_paise, 0, 0, 0
          from fee_scholarship_awards a where a.status = 'awarded'${t(sql`a.term_id`)}${s(sql`a.student_id`)}
        union all
        select d.student_id, d.term_id, 0, 0, d.amount_paise, 0, 0, 0
          from fee_drop_credits d where true${t(sql`d.term_id`)}${s(sql`d.student_id`)}
        union all
        select n.student_id, n.term_id, 0, 0, n.amount_paise, 0, 0, 0
          from fee_charge_credit_notes n where ${filter.includeChargeNotes === false ? sql`false` : sql`true`}${t(sql`n.term_id`)}${s(sql`n.student_id`)}
        union all
        select p.student_id, p.term_id, 0, 0, 0, p.amount_paise, 0,
               case when p.reconciled_at is null then p.amount_paise else 0 end
          from fee_payments p where p.status = 'live'${t(sql`p.term_id`)}${s(sql`p.student_id`)}
        union all
        select p.student_id, p.term_id, 0, 0, 0, 0, r.amount_paise, 0
          from fee_refunds r join fee_payments p on p.id = r.payment_id
         where true${t(sql`p.term_id`)}${s(sql`p.student_id`)}
      ) d
     group by student_id, term_id`
}

/**
 * Due before `today` and unpaid, per student (P1-03d). A line with no due date
 * is due once invoiced; credits and payments settle the earliest instalments
 * first, so overdue never exceeds outstanding.
 */
export function overdueSql(termId: string, studentId: string | null, today: string): SQL {
  return sql`
    select b.student_id,
           greatest(0, least(b.invoiced_paise - b.waived_paise, coalesce(s.scheduled, 0))
                       - b.credited_paise - (b.paid_paise - b.refunded_paise))::bigint as overdue_paise
      from (${postedSql({ termId, studentId })}) b
      left join (select student_id, sum(charged - waived)::bigint as scheduled
                   from (${priceListSql(termId, studentId ? [studentId] : null)}) l
                  where l.due_on is null or l.due_on < ${today}::date
                  group by student_id) s on s.student_id = b.student_id`
}

export interface Posted {
  invoicedPaise: number
  waivedPaise: number
  creditedPaise: number
  paidPaise: number
  refundedPaise: number
  unreconciledPaise: number
  balancePaise: number
}

export const NOTHING_POSTED: Posted = {
  invoicedPaise: 0, waivedPaise: 0, creditedPaise: 0, paidPaise: 0, refundedPaise: 0, unreconciledPaise: 0, balancePaise: 0,
}

/** A postedSql row, as numbers. */
export const postedOf = (r: Record<string, unknown> | undefined): Posted =>
  r
    ? {
        invoicedPaise: Number(r.invoiced_paise), waivedPaise: Number(r.waived_paise), creditedPaise: Number(r.credited_paise),
        paidPaise: Number(r.paid_paise), refundedPaise: Number(r.refunded_paise), unreconciledPaise: Number(r.unreconciled_paise),
        balancePaise: Number(r.balance_paise),
      }
    : NOTHING_POSTED

/**
 * The fee document a fees journal entry came from, by its source reference, and
 * so its student. A revoked waiver's row is deleted after its reversal posts;
 * its student is then read from the `fee.waiver_revoked` audit row written in
 * the same transaction, because a waiver that rode in the invoice leaves its
 * reversal as the only `waiver:` posting (review P1-03a HIGH).
 *
 * A reversal (`reversal:<entryId>`: a voided or bounced payment) is attributed
 * through the entry it reverses, and an `invoice-void:` entry through its
 * invoice (P1-03b; decision 527).
 */
const BOOKS_BY_STUDENT = sql`
  select coalesce(i.student_id, p.student_id, rp.student_id, w.student_id, wr.student_id, aw.student_id, dc.student_id, cn.student_id) as student_id,
         sum(l.debit_paise - l.credit_paise)::bigint as books_paise
    from finance_journal_lines l
    join finance_accounts a on a.id = l.account_id and a.purpose = 'fees_receivable'
    join finance_journal_entries e on e.id = l.entry_id
    left join finance_journal_entries o on o.id = e.reversal_of
    cross join lateral (
      select case when coalesce(o.source_module, e.source_module) = 'fees' then coalesce(o.source_ref, e.source_ref) end as ref) r
    left join fee_invoices i on split_part(r.ref, ':', 1) in ('invoice', 'invoice-void') and i.id::text = split_part(r.ref, ':', 2)
    left join fee_payments p on split_part(r.ref, ':', 1) = 'payment' and p.id::text = split_part(r.ref, ':', 2)
    left join fee_refunds rf on split_part(r.ref, ':', 1) = 'refund' and rf.id::text = split_part(r.ref, ':', 2)
    left join fee_payments rp on rp.id = rf.payment_id
    left join fee_waivers w on split_part(r.ref, ':', 1) = 'waiver' and w.id::text = split_part(r.ref, ':', 2)
    left join lateral (
      select al.detail->>'studentId' as student_id from audit_log al
       where w.id is null and split_part(r.ref, ':', 1) = 'waiver'
         and al.entity = 'fee_waivers' and al.entity_id = split_part(r.ref, ':', 2) and al.action = 'fee.waiver_revoked'
       limit 1) wr on true
    left join fee_scholarship_awards aw on split_part(r.ref, ':', 1) in ('award', 'award-revoked') and aw.id::text = split_part(r.ref, ':', 2)
    left join fee_drop_credits dc on split_part(r.ref, ':', 1) = 'drop' and dc.id::text = split_part(r.ref, ':', 2)
    left join fee_charge_credit_notes cn on split_part(r.ref, ':', 1) = 'charge-credit' and cn.id::text = split_part(r.ref, ':', 2)
   -- A list the index on the lines takes: without nested loops a join would read every institution's lines (NEW-2141).
   where l.account_id = any(array(select id from finance_accounts where purpose = 'fees_receivable'))
   group by 1`

/**
 * What the books say a student owes less what the student ledger says, over every term (the receivable report's
 * mismatch for one student): zero when the two agree, and the receipt's amount for a receipt reversed in the
 * books alone (P1-03f).
 */
export async function studentBooksMismatch(tx: Tx, studentId: string): Promise<number> {
  const [r] = (await withoutNestedLoops(tx, () => tx.execute(sql`
    select (select coalesce(sum(books_paise), 0) from (${BOOKS_BY_STUDENT}) b where b.student_id = ${studentId})::bigint
         - (select coalesce(sum(balance_paise), 0) from (${postedSql({ studentId })}) l)::bigint as mismatch`))).rows as { mismatch: string | number }[]
  return Number(r!.mismatch)
}

export interface ReceivableReport {
  booksPaise: number
  ledgerPaise: number
  differencePaise: number
  unattributedPaise: number
  mismatchCount: number
  students: { studentId: string; studentName: string | null; studentEmail: string | null; booksPaise: number; ledgerPaise: number; differencePaise: number }[]
}

/**
 * Σ student ledgers against the fees receivable account (ACC-20, decision 530).
 * A new source reference that posts to the receivable must be added to
 * BOOKS_BY_STUDENT, or its postings read as unattributed.
 */
export async function receivableReport(tx: Tx): Promise<ReceivableReport> {
  const both = sql`
    with books as (${BOOKS_BY_STUDENT}),
    ledger as (select student_id, sum(balance_paise)::bigint as ledger_paise from (${postedSql()}) x group by student_id),
    j as (select coalesce(b.student_id, g.student_id) as student_id, coalesce(b.books_paise, 0) as books_paise, coalesce(g.ledger_paise, 0) as ledger_paise
            from books b full join ledger g on g.student_id = b.student_id)`
  const [t] = (await withoutNestedLoops(tx, () => tx.execute(sql`${both}
    select coalesce(sum(books_paise), 0)::bigint as books, coalesce(sum(ledger_paise), 0)::bigint as ledger,
           coalesce(sum(books_paise) filter (where student_id is null), 0)::bigint as unattributed,
           count(*) filter (where student_id is not null and books_paise <> ledger_paise)::int as mismatches
      from j`))).rows as Record<string, unknown>[]
  const rows = (await withoutNestedLoops(tx, () => tx.execute(sql`${both}
    select j.student_id, u.name, u.email, j.books_paise, j.ledger_paise
      from j left join users u on u.id = j.student_id
     where j.student_id is not null and j.books_paise <> j.ledger_paise
     order by abs(j.books_paise - j.ledger_paise) desc, j.student_id
     limit 100`))).rows as Record<string, unknown>[]
  const books = Number(t!.books), ledger = Number(t!.ledger)
  return {
    booksPaise: books, ledgerPaise: ledger, differencePaise: books - ledger,
    unattributedPaise: Number(t!.unattributed), mismatchCount: Number(t!.mismatches),
    students: rows.map((r) => ({
      studentId: String(r.student_id), studentName: (r.name as string | null) ?? null, studentEmail: (r.email as string | null) ?? null,
      booksPaise: Number(r.books_paise), ledgerPaise: Number(r.ledger_paise), differencePaise: Number(r.books_paise) - Number(r.ledger_paise),
    })),
  }
}
