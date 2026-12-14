import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { safeInt } from '@campusos/module-framework/chart-datasets'
import { requireWarden, type Actor } from './api/operations'
import { requireScope, scopeSql } from './api/scope'

/**
 * The Rooms landing chart (P2-27a step 5): occupied and free beds by block, inside the asker's scope, whatever
 * block filter the rooms list carries. At most 60 blocks; more gives no chart. Never person rows.
 */
export async function readLandingChart(actor: Actor): Promise<readonly { block: string; occupied: number; free: number }[]> {
  const tenant = requireWarden(actor)
  const res = await withTenant(tenant, async (tx) => {
    await tx.execute(sql`select set_config('statement_timeout', '3000', true)`)
    const scope = await requireScope(tx, tenant, actor)
    return tx.execute(sql`
      select b.code as block, sum(coalesce(o.n, 0))::text as occupied, sum(greatest(0, r.capacity - coalesce(o.n, 0)))::text as free
        from hostel_rooms r
        join hostel_blocks b on b.id = r.block_id
        left join (select room_id, count(*) as n from hostel_allocations where vacated_on is null group by room_id) o on o.room_id = r.id
       where ${scopeSql(scope, sql`r.block_id`, sql`r.floor`)}
       group by b.code
       order by b.code
       limit 61`)
  })
  const rows = res.rows as { block: string; occupied: string; free: string }[]
  if (rows.length > 60) throw new Error('too many blocks for this chart')
  return rows.map((r) => ({ block: r.block, occupied: safeInt(r.occupied), free: safeInt(r.free) }))
}
