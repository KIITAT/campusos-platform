import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { istWindow, safeInt } from '@campusos/module-framework/chart-datasets'
import { ADMIN, DomainError, type Actor } from './api/core'

const STATES = ['submitted', 'offered', 'accepted', 'rejected', 'withdrawn'] as const

/**
 * The Enquiries landing chart (P2-27a step 8): applications created in the last 90 IST days including today,
 * counted by current state, zero buckets included. Counts only: no applicant field is read.
 */
export async function readLandingChart(actor: Actor, now = new Date()): Promise<readonly { status: string; applications: number }[]> {
  if (!ADMIN.includes(actor.role) || !actor.institutionId) throw new DomainError(403, 'forbidden', 'not permitted')
  const tenant = actor.institutionId
  const to = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10)
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - 89 * 86_400_000).toISOString().slice(0, 10)
  const { start, end } = istWindow(from, to)
  const res = await withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    return tx.execute(sql`
      select status, count(*)::text as n from admissions_applications
       where institution_id = ${tenant}::uuid and created_at >= ${start}::timestamptz and created_at < ${end}::timestamptz
       group by status`)
  })
  const by = new Map((res.rows as { status: string; n: string }[]).map((r) => [r.status, safeInt(r.n)]))
  return STATES.map((status) => ({ status, applications: by.get(status) ?? 0 }))
}
