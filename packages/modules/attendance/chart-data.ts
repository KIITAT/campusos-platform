import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { daysBetween, istWindow, requireRange, safeInt, type ChartRows, type ResolvedFilters } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'

const TEACHING = ['faculty', 'hod', 'institution_admin', 'super_admin']
const ADMINS = ['institution_admin', 'super_admin']

export const canChart = async (actor: Actor): Promise<boolean> => TEACHING.includes(actor.role) && !!actor.institutionId

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** The ISO Monday of a date. */
function mondayOf(day: string): string {
  const t = Date.parse(`${day}T00:00:00Z`)
  const back = (new Date(t).getUTCDay() + 6) % 7
  return new Date(t - back * 86_400_000).toISOString().slice(0, 10)
}

/**
 * Sessions opened per IST day (P2-27 b1.05), whether closed or still open. Administrators see every
 * session, a head of department or lecturer only those they opened (as `openSessions` does). No student
 * is joined and the daily register contributes nothing.
 */
export async function sessionsByDay(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  if (!(await canChart(actor))) throw new Error('not permitted')
  const tenant = actor.institutionId!
  const { from, to } = requireRange(filters)
  const days = daysBetween(from, to)
  if (days.length > 366) throw new Error('too many days for this chart')
  const { start, end } = istWindow(from, to)
  const mine = ADMINS.includes(actor.role) ? sql`` : sql` and opened_by = ${actor.id}`
  const res = await withTenant(tenant, (tx) => tx.execute(sql`
    select to_char(opened_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, count(*)::text as n
      from attendance_sessions
     where institution_id = ${tenant}::uuid and opened_at >= ${start}::timestamptz and opened_at < ${end}::timestamptz${mine}
     group by 1`))
  const counts = new Map((res.rows as { day: string; n: string }[]).map((r) => [r.day, safeInt(r.n)]))
  return {
    complete: true,
    rows: days.map((d) => [d, WEEKDAYS[new Date(`${d}T00:00:00Z`).getUTCDay()]!, mondayOf(d), counts.get(d) ?? 0]),
  }
}
