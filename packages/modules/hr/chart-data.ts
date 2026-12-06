import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { safeInt, type ChartRows } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'

const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff']
const IST = 330 * 60_000

/**
 * Active staff by employment type (P2-27 b1.08): joined on or before today (IST) and not yet left. Counts only:
 * no name, department or pay is read.
 */
export async function activeStaff(actor: Actor, _filters: unknown, now: Date): Promise<ChartRows> {
  if (!OFFICE.includes(actor.role) || !actor.institutionId) throw new Error('not permitted')
  const tenant = actor.institutionId
  const today = new Date(now.getTime() + IST).toISOString().slice(0, 10)
  const res = await withTenant(tenant, (tx) => tx.execute(sql`
    select employment::text as employment, count(*)::text as staff
      from hr_staff
     where institution_id = ${tenant}::uuid and joined_on <= ${today}::date and (left_on is null or left_on > ${today}::date)
     group by employment
     order by count(*) desc, hr_staff.employment
     limit 21`))
  const rows = res.rows as { employment: string; staff: string }[]
  if (rows.length > 20) return { complete: false, rows: [] }
  return { complete: true, rows: rows.map((r) => [r.employment, safeInt(r.staff)]) }
}
