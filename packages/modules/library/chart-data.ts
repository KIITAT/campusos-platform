import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { daysBetween, istWindow, requireRange, safeInt, type ChartRows, type ResolvedFilters } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'

const DESK = ['library_staff', 'institution_admin', 'super_admin']

/**
 * Loans issued and returned per IST day (P2-27 b1.07). Issues and returns are separate events, each bounded by
 * the window on its own timestamp, so an older loan returned inside the range counts as a return. No borrower
 * or title is read.
 */
export async function circulation(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  if (!DESK.includes(actor.role) || !actor.institutionId) throw new Error('not permitted')
  const tenant = actor.institutionId
  const { from, to } = requireRange(filters)
  const days = daysBetween(from, to)
  if (days.length > 366) throw new Error('too many days for this chart')
  const { start, end } = istWindow(from, to)
  const res = await withTenant(tenant, (tx) => tx.execute(sql`
    select day, sum(issued)::text as issued, sum(returned)::text as returned from (
      select to_char(issued_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, 1 as issued, 0 as returned
        from library_loans
       where institution_id = ${tenant}::uuid and issued_at >= ${start}::timestamptz and issued_at < ${end}::timestamptz
      union all
      select to_char(returned_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD'), 0, 1
        from library_loans
       where institution_id = ${tenant}::uuid and returned_at is not null and returned_at >= ${start}::timestamptz and returned_at < ${end}::timestamptz
    ) e group by day`))
  const byDay = new Map((res.rows as { day: string; issued: string; returned: string }[]).map((r) => [r.day, [safeInt(r.issued), safeInt(r.returned)] as const]))
  return { complete: true, rows: days.map((d) => [d, ...(byDay.get(d) ?? [0, 0])]) }
}
