import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { daysBetween, istWindow, safeInt } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { AttendanceError } from './api/operations'

const ADMINS = ['institution_admin', 'super_admin']
const TEACHING = [...ADMINS, 'faculty', 'hod']

/**
 * The Sessions landing chart (P2-27a step 4): sessions opened per IST day over 14 days including today, whether
 * closed or still open. Administrators see all, a head of department or lecturer only those they opened (as
 * `openSessions` does). No student is read and the daily register contributes nothing.
 */
export async function readLandingChart(actor: Actor, now = new Date()): Promise<readonly { day: string; sessions: number }[]> {
  if (!TEACHING.includes(actor.role) || !actor.institutionId) throw new AttendanceError(403, 'forbidden', 'not permitted')
  const tenant = actor.institutionId
  const to = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10)
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - 13 * 86_400_000).toISOString().slice(0, 10)
  const { start, end } = istWindow(from, to)
  const mine = ADMINS.includes(actor.role) ? sql`` : sql` and opened_by = ${actor.id}`
  const res = await withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    return tx.execute(sql`
      select to_char(opened_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, count(*)::text as n
        from attendance_sessions
       where institution_id = ${tenant}::uuid and opened_at >= ${start}::timestamptz and opened_at < ${end}::timestamptz${mine}
       group by 1`)
  })
  const counts = new Map((res.rows as { day: string; n: string }[]).map((r) => [r.day, safeInt(r.n)]))
  return daysBetween(from, to).map((day) => ({ day, sessions: counts.get(day) ?? 0 }))
}
