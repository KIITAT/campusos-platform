import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { istWindow, requireRange, safeInt, type ChartRows, type ResolvedFilters } from '@campusos/module-framework/chart-datasets'
import { ADMIN, type Actor } from './api/core'

const STATES = ['submitted', 'offered', 'accepted', 'rejected', 'withdrawn'] as const

/** Applications created in the range, counted by current state (zero buckets included). Never a row per applicant. */
async function counts(actor: Actor, filters: ResolvedFilters): Promise<Record<(typeof STATES)[number], number>> {
  if (!ADMIN.includes(actor.role) || !actor.institutionId) throw new Error('not permitted')
  const tenant = actor.institutionId
  const { from, to } = requireRange(filters)
  const { start, end } = istWindow(from, to)
  const res = await withTenant(tenant, (tx) => tx.execute(sql`
    select status, count(*)::text as n from admissions_applications
     where institution_id = ${tenant}::uuid and created_at >= ${start}::timestamptz and created_at < ${end}::timestamptz
     group by status`))
  const out = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<(typeof STATES)[number], number>
  for (const r of res.rows as { status: string; n: string }[]) if (r.status in out) out[r.status as (typeof STATES)[number]] = safeInt(r.n)
  return out
}

export async function status(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const c = await counts(actor, filters)
  return { complete: true, rows: STATES.map((s) => [s, c[s]]) }
}

/** Active applications that reached each stage: no inferred history, rejected and withdrawn excluded. */
export async function pipeline(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const c = await counts(actor, filters)
  return { complete: true, rows: [['Submitted', c.submitted + c.offered + c.accepted], ['Offered', c.offered + c.accepted], ['Accepted', c.accepted]] }
}

/** Edges of the same state machine: submitted to offered, offered to accepted. Zero edges are omitted. */
export async function stageFlow(actor: Actor, filters: ResolvedFilters): Promise<ChartRows> {
  const c = await counts(actor, filters)
  const rows: (string | number)[][] = []
  if (c.offered + c.accepted > 0) rows.push(['Submitted', 'Offered', c.offered + c.accepted])
  if (c.accepted > 0) rows.push(['Offered', 'Accepted', c.accepted])
  return { complete: true, rows }
}
