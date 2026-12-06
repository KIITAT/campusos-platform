import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { safeInt } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { HrError } from './api/guards'

const OFFICE = ['institution_admin', 'super_admin', 'accounts_staff']

/**
 * The Staff landing chart (P2-27a step 7): active staff by employment type (joined on or before today in IST and not
 * yet left). Counts only: no name, department or pay is read.
 */
export async function readLandingChart(actor: Actor, now = new Date()): Promise<readonly { employment: string; staff: number }[]> {
  if (!OFFICE.includes(actor.role) || !actor.institutionId) throw new HrError(403, 'forbidden', 'not permitted')
  const tenant = actor.institutionId
  const today = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10)
  const res = await withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    return tx.execute(sql`
      select employment::text as employment, count(*)::text as staff
        from hr_staff
       where institution_id = ${tenant}::uuid and joined_on <= ${today}::date and (left_on is null or left_on > ${today}::date)
       group by employment
       order by count(*) desc, employment
       limit 21`)
  })
  const rows = res.rows as { employment: string; staff: string }[]
  if (rows.length > 20) throw new Error('too many employment types for this chart')
  return rows.map((r) => ({ employment: r.employment, staff: safeInt(r.staff) }))
}
