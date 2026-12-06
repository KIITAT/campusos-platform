import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { safeInt, type ChartRows, type ResolvedFilters } from '@campusos/module-framework/chart-datasets'
import { postedSql } from './api/books'
import { requireFinance } from './api/operations'
import type { Actor } from './api/operations'

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]
const unavailable = (): never => { throw new Error('this dataset is unavailable') }

/**
 * The term a code names, in this tenant: exactly one row whose dates span 1 to 366 days. Anything else
 * is unavailable, never a read across terms (P2-27 §3).
 */
async function termOf(tx: Tx, code: string): Promise<string> {
  const res = await tx.execute(sql`select id, (ends_on - starts_on + 1) as days from academic_terms where code = ${code}`)
  const rows = res.rows as { id: string; days: number }[]
  if (rows.length !== 1 || !(rows[0]!.days >= 1 && rows[0]!.days <= 366)) return unavailable()
  return rows[0]!.id
}

function termCode(filters: ResolvedFilters): string {
  if (typeof filters.termCode !== 'string' || !filters.termCode) throw new Error('chart needs a term')
  return filters.termCode
}

/** Posted fee totals for one term: the same arithmetic as the books (`postedSql`), summed over students. */
export async function postedTotals(actor: Actor, filters: ResolvedFilters): Promise<{ code: string; invoiced: number; waived: number; credited: number; paid: number; refunded: number; balance: number }> {
  const tenant = requireFinance(actor)
  const code = termCode(filters)
  return withTenant(tenant, async (tx) => {
    const termId = await termOf(tx, code)
    const res = await tx.execute(sql`
      select coalesce(sum(invoiced_paise), 0)::text as invoiced, coalesce(sum(waived_paise), 0)::text as waived,
             coalesce(sum(credited_paise), 0)::text as credited, coalesce(sum(paid_paise), 0)::text as paid,
             coalesce(sum(refunded_paise), 0)::text as refunded, coalesce(sum(balance_paise), 0)::text as balance
        from (${postedSql({ termId })}) p`)
    const r = res.rows[0] as Record<string, string>
    return { code, invoiced: safeInt(r.invoiced), waived: safeInt(r.waived), credited: safeInt(r.credited), paid: safeInt(r.paid), refunded: safeInt(r.refunded), balance: safeInt(r.balance) }
  })
}

export async function postedFees(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const t = await postedTotals(actor, filters)
  const billed = safeInt(t.invoiced - t.waived - t.credited)
  return { complete: true, rows: [[t.code, billed, t.paid, t.refunded, safeInt(t.paid - t.refunded), t.balance]] }
}

/** Live receipts split into what was kept and what was refunded against them. Zero edges are omitted. */
export async function receiptFlow(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const tenant = requireFinance(actor)
  const code = termCode(filters)
  return withTenant(tenant, async (tx) => {
    const termId = await termOf(tx, code)
    const res = await tx.execute(sql`
      with r as (select payment_id, sum(amount_paise)::bigint as refunded from fee_refunds group by payment_id)
      select coalesce(sum(p.amount_paise - coalesce(r.refunded, 0)), 0)::text as retained,
             coalesce(sum(coalesce(r.refunded, 0)), 0)::text as refunded,
             coalesce(bool_or(coalesce(r.refunded, 0) > p.amount_paise), false) as inconsistent
        from fee_payments p left join r on r.payment_id = p.id
       where p.status = 'live' and p.term_id = ${termId}::uuid`)
    const row = res.rows[0] as { retained: string; refunded: string; inconsistent: boolean }
    const [retained, refunded] = [safeInt(row.retained), safeInt(row.refunded)]
    if (row.inconsistent || retained < 0 || refunded < 0) throw new Error('inconsistent receipt data')
    const rows: (string | number)[][] = []
    if (retained > 0) rows.push(['Live receipts', 'Retained', retained])
    if (refunded > 0) rows.push(['Live receipts', 'Refunded', refunded])
    return { complete: true, rows }
  })
}

/**
 * Progress of posted collection against what was billed (P2-27 b1.11). The pair is bounded to 0 to 100% of the
 * billed target; the real net stays in its own column. Nothing billed gives no row.
 */
export async function collectionTarget(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const t = await postedTotals(actor, filters)
  const billed = safeInt(t.invoiced - t.waived - t.credited)
  if (billed <= 0) return { complete: true, rows: [] }
  const net = safeInt(t.paid - t.refunded)
  return { complete: true, rows: [[t.code, Math.min(billed, Math.max(0, net)), billed, net]] }
}
