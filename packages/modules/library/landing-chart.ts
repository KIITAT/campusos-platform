import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { istWindow, safeInt } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { LibraryError } from './api/operations'

const DESK = ['library_staff', 'institution_admin', 'super_admin']

/**
 * The Desk landing chart (P2-27a step 6): loans issued and returned per IST ISO week (weeks start on Monday),
 * eight weeks including the current partial one, zero weeks filled. Issues and returns are separate events, each
 * bounded by the window on its own timestamp, so an older loan returned in range counts as a return only. No
 * borrower or title is read.
 */
export async function readLandingChart(actor: Actor, now = new Date()): Promise<readonly { week: string; issued: number; returned: number }[]> {
  if (!DESK.includes(actor.role) || !actor.institutionId) throw new LibraryError(403, 'forbidden', 'not permitted')
  const tenant = actor.institutionId
  const today = new Date(now.getTime() + 19_800_000)
  const monday = Date.parse(`${today.toISOString().slice(0, 10)}T00:00:00Z`) - ((today.getUTCDay() + 6) % 7) * 86_400_000
  const weeks = Array.from({ length: 8 }, (_, i) => new Date(monday - (7 - i) * 7 * 86_400_000).toISOString().slice(0, 10))
  const { start, end } = istWindow(weeks[0]!, new Date(monday + 6 * 86_400_000).toISOString().slice(0, 10))
  const res = await withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    return tx.execute(sql`
      select week, sum(issued)::text as issued, sum(returned)::text as returned from (
        select to_char(date_trunc('week', issued_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD') as week, 1 as issued, 0 as returned
          from library_loans
         where institution_id = ${tenant}::uuid and issued_at >= ${start}::timestamptz and issued_at < ${end}::timestamptz
        union all
        select to_char(date_trunc('week', returned_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD'), 0, 1
          from library_loans
         where institution_id = ${tenant}::uuid and returned_at is not null and returned_at >= ${start}::timestamptz and returned_at < ${end}::timestamptz
      ) e group by week`)
  })
  const by = new Map((res.rows as { week: string; issued: string; returned: string }[]).map((r) => [r.week, r]))
  return weeks.map((week) => ({ week, issued: safeInt(by.get(week)?.issued ?? 0), returned: safeInt(by.get(week)?.returned ?? 0) }))
}
