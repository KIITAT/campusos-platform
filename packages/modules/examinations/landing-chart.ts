import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { istWindow, safeInt } from '@campusos/module-framework/chart-datasets'
import type { Actor } from './api'
import { ExamError } from './api/operations'

/**
 * The Exams landing chart (P2-27a step 9): exams scheduled from today through today + 29 IST days, counted by
 * kind. Unscheduled exams have no day and are not counted. No marks, student or exam name is read.
 */
export async function readLandingChart(actor: Actor, now = new Date()): Promise<readonly { examKind: string; exams: number }[]> {
  if (!['institution_admin', 'super_admin'].includes(actor.role) || !actor.institutionId) throw new ExamError(403, 'forbidden', 'not permitted')
  const tenant = actor.institutionId
  const from = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10)
  const to = new Date(Date.parse(`${from}T00:00:00Z`) + 29 * 86_400_000).toISOString().slice(0, 10)
  const { start, end } = istWindow(from, to)
  const res = await withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    return tx.execute(sql`
      select kind::text as kind, count(*)::text as n from exams
       where institution_id = ${tenant}::uuid and scheduled_at >= ${start}::timestamptz and scheduled_at < ${end}::timestamptz
       group by kind order by kind limit 21`)
  })
  const rows = res.rows as { kind: string; n: string }[]
  if (rows.length > 20) throw new Error('too many exam kinds for this chart')
  return rows.map((r) => ({ examKind: r.kind, exams: safeInt(r.n) }))
}
