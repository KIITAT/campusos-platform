import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { safeInt } from '@campusos/module-framework/chart-datasets'
import { postedSql } from './api/books'
import { requireFinance, type Actor } from './api/operations'

/**
 * The Charges landing chart (P2-27a step 3): posted fees for the current term, at most four, from the same
 * arithmetic as the books (`postedSql`). Billed is invoiced less waivers and credits; collected is live receipts;
 * refunded is linked refunds. No fallback to other terms. The read is its own transaction with a 3 s timeout.
 */
export async function readLandingChart(actor: Actor): Promise<readonly { term: string; billedPaise: number; collectedPaise: number; refundedPaise: number }[]> {
  const tenant = requireFinance(actor)
  return withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    const terms = (await tx.execute(sql`select id::text as id, code from academic_terms where is_current order by starts_on desc, code limit 4`)).rows as { id: string; code: string }[]
    if (terms.length === 0) return []
    const res = await tx.execute(sql`
      select term_id::text as term_id, coalesce(sum(invoiced_paise - waived_paise - credited_paise), 0)::text as billed,
             coalesce(sum(paid_paise), 0)::text as paid, coalesce(sum(refunded_paise), 0)::text as refunded
        from (${postedSql({ termIds: terms.map((t) => t.id) })}) p group by term_id`)
    const by = new Map((res.rows as { term_id: string; billed: string; paid: string; refunded: string }[]).map((r) => [r.term_id, r]))
    return terms.map((t) => {
      const r = by.get(t.id)
      return { term: t.code, billedPaise: safeInt(r?.billed ?? 0), collectedPaise: safeInt(r?.paid ?? 0), refundedPaise: safeInt(r?.refunded ?? 0) }
    })
  })
}
