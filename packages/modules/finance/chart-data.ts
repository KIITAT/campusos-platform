import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { monthsBetween, requireRange, safeInt, type ChartRows, type ResolvedFilters } from '@campusos/module-framework/chart-datasets'
import { requireRead, type Actor } from './api/core'

/**
 * Cash and bank movement by month (P2-27 b1.03). Each day is netted across every cash and bank
 * account (so a transfer between them is nothing), then the days are split into inflow (days with a
 * net debit), outflow (days with a net credit) and the signed net. Read from the daily balances.
 */
export async function cashMovement(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const tenant = requireRead(actor)
  const { from, to } = requireRange(filters)
  const months = monthsBetween(from, to)
  if (months.length > 13) throw new Error('too many months for this chart')
  const res = await withTenant(tenant, (tx) => tx.execute(sql`
    with cash as (
      select id from finance_accounts
       where institution_id = ${tenant}::uuid and (subtype in ('cash', 'bank') or purpose in ('cash', 'bank'))
    ), daily as (
      select b.posting_date, sum(b.debit_paise - b.credit_paise) as net
        from finance_daily_balances b
       where b.institution_id = ${tenant}::uuid and b.posting_date between ${from}::date and ${to}::date
         and b.account_id in (select id from cash)
       group by b.posting_date
    )
    select to_char(posting_date, 'YYYY-MM') as month,
           coalesce(sum(greatest(net, 0)), 0)::text as inflow,
           coalesce(sum(greatest(-net, 0)), 0)::text as outflow,
           coalesce(sum(net), 0)::text as net
      from daily group by 1 order by 1`))
  const byMonth = new Map((res.rows as { month: string; inflow: string; outflow: string; net: string }[])
    .map((r) => [r.month, [safeInt(r.inflow), safeInt(r.outflow), safeInt(r.net)] as const]))
  return {
    complete: true,
    rows: months.map((m) => {
      const [inflow, outflow, net] = byMonth.get(m) ?? [0, 0, 0]
      return [m, inflow, outflow, safeInt(inflow + outflow), net]
    }),
  }
}
