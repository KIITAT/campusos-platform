import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { safeInt, type ChartRows } from '@campusos/module-framework/chart-datasets'
import { HostelError, requireWarden, type Actor } from './api/operations'
import { requireScope, scopeSql } from './api/scope'

/**
 * Bed occupancy by block and floor (P2-27 b1.06), inside the asker's scope (`requireScope`, `scopeSql`).
 * Each unvacated allocation counts once, against its room. Never person rows.
 */
export async function bedCapacity(actor: Actor): Promise<ChartRows> {
  const tenant = requireWarden(actor)
  const res = await withTenant(tenant, async (tx) => {
    const scope = await requireScope(tx, tenant, actor)
    return tx.execute(sql`
      select b.code as block, r.floor::text as floor, sum(r.capacity)::text as beds,
             sum(coalesce(o.n, 0))::text as occupied, sum(greatest(0, r.capacity - coalesce(o.n, 0)))::text as free
        from hostel_rooms r
        join hostel_blocks b on b.id = r.block_id
        left join (select room_id, count(*) as n from hostel_allocations where vacated_on is null group by room_id) o on o.room_id = r.id
       where ${scopeSql(scope, sql`r.block_id`, sql`r.floor`)}
       group by b.code, r.floor
       order by b.code, r.floor
       limit 121`)
  })
  const rows = res.rows as { block: string; floor: string; beds: string; occupied: string; free: string }[]
  if (rows.length > 120) return { complete: false, rows: [] }
  return {
    complete: true,
    rows: rows.map((r) => {
      const [beds, occupied, free] = [safeInt(r.beds), safeInt(r.occupied), safeInt(r.free)]
      return [r.block, r.floor, beds, occupied, free, beds > 0 ? Math.round((1000 * occupied) / beds) / 10 : null]
    }),
  }
}

/** Whether this actor has a hostel scope at all: one boolean, no detail (P2-27 §3). */
export async function canChart(actor: Actor): Promise<boolean> {
  try {
    const tenant = requireWarden(actor)
    await withTenant(tenant, (tx) => requireScope(tx, tenant, actor))
    return true
  } catch (e) {
    // Only a refusal means "no scope"; a database error must reach the caller, or a stored pin is dropped as revoked (NEW-676).
    if (e instanceof HostelError && e.status === 403) return false
    throw e
  }
}
