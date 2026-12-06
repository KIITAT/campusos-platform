import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { daysBetween, istWindow, requireRange, safeInt, type ChartRows, type ResolvedFilters } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'

/**
 * Scheduled exams per IST day and kind (P2-27 b1.10): the window is bounded on `scheduled_at`, then grouped.
 * Unscheduled exams have no day and are not counted. No marks, student or exam name is read.
 */
export async function schedule(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  if (!['institution_admin', 'super_admin'].includes(actor.role) || !actor.institutionId) throw new Error('not permitted')
  const tenant = actor.institutionId
  const { from, to } = requireRange(filters)
  if (daysBetween(from, to).length > 366) throw new Error('too many days for this chart')
  const { start, end } = istWindow(from, to)
  const res = await withTenant(tenant, (tx) => tx.execute(sql`
    select to_char(scheduled_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, kind::text as kind, count(*)::text as n
      from exams
     where institution_id = ${tenant}::uuid and scheduled_at >= ${start}::timestamptz and scheduled_at < ${end}::timestamptz
     group by 1, 2
     order by 1, 2
     limit 367`))
  const rows = res.rows as { day: string; kind: string; n: string }[]
  if (rows.length > 366) return { complete: false, rows: [] }
  return { complete: true, rows: rows.map((r) => [r.day, r.kind, safeInt(r.n)]) }
}
