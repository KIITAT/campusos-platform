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
 * Dates: an invoice by when it was issued (a supplementary issue folds into the
 * first one's day: only the total is stored), a payment by `received_at`, a
 * refund by `refunded_at`, a credit note by its posting date, a waiver or an
 * award by the day it was recorded, a dropped-course credit by its effective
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
  /** Text, so the side is read, not only seen: "₹2,500.00 Dr". */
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

/** The statement of one student's term, read in one transaction with the books' balance it must equal. */
export async function feeLedgerStatement(actor: Actor, studentId: string, termId: string) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await assertCanAccessStudent(tx, actor, studentId, 'fee_ledger')
    const tz = (await settingsWithin(tx, tenant)).timeZone
    const found = (
      await tx.execute(sql`
        select day, at, rank, id, particulars, net::bigint as net from (
          select (i.issued_at at time zone ${tz})::date::text as day, i.issued_at::text as at, 0 as rank, i.id::text as id,
                 'Fees charged' as particulars, i.charged_paise::bigint as net
            from fee_invoices i where i.voided_at is null and i.student_id = ${studentId} and i.term_id = ${termId}::uuid
          union all
          select (w.created_at at time zone ${tz})::date::text, w.created_at::text, 1, w.id::text, 'Waiver: ' || f.label, -w.posted_paise
            from fee_waivers w join fee_items f on f.id = w.fee_item_id
           where w.posted_paise <> 0 and w.student_id = ${studentId} and f.term_id = ${termId}::uuid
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
           where p.student_id = ${studentId} and p.term_id = ${termId}::uuid
        ) e`)
    ).rows as { day: string; at: string; rank: number; id: string; particulars: string; net: string | number }[]

    const built = statementOf(found.map((e) => ({ ...e, rank: Number(e.rank), net: Number(e.net) })))
    const [row] = (await tx.execute(sql`select * from (${postedSql({ termId, studentId })}) p`)).rows
    const booksPaise = postedOf(row as Record<string, unknown> | undefined).balancePaise
    return { ...built, booksPaise, reconciled: built.closingPaise === booksPaise }
  })
}
