import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { HostelError, requireWarden, type Actor } from './operations'
import { assertBlockInScope } from './scope'
import { roomQuerySchema, type RoomView } from './schemas'

/** One room for a warden (P2-22b, D1357): who sleeps there and how full it is. */
export async function roomView(actor: Actor, input: unknown): Promise<RoomView> {
  const tenant = requireWarden(actor)
  const { roomId } = roomQuerySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [r] = (await tx.execute(sql`
      select r.id, r.number, r.floor, r.capacity, b.id as block_id, b.code, b.name
        from hostel_rooms r join hostel_blocks b on b.id = r.block_id where r.id = ${roomId}`)).rows as {
      id: string; number: string; floor: number; capacity: number; block_id: string; code: string; name: string
    }[]
    if (!r) throw new HostelError(404, 'no_such_room', 'no such room')
    await assertBlockInScope(tx, tenant, actor, r.block_id, Number(r.floor))
    const occupants = (await tx.execute(sql`
      select a.student_id as "studentId", u.name, a.allocated_on::text as "allocatedOn"
        from hostel_allocations a join users u on u.id = a.student_id
       where a.room_id = ${roomId} and a.vacated_on is null order by u.name, a.student_id`)).rows as { studentId: string; name: string | null; allocatedOn: string }[]
    return {
      id: r.id,
      block: { id: r.block_id, code: r.code, name: r.name },
      number: r.number,
      floor: Number(r.floor),
      capacity: Number(r.capacity),
      occupied: occupants.length,
      occupants,
      // Maintenance tickets arrive with P2-22c and the condition checklist with P2-22d; nothing to show before then.
      tickets: [],
      inventory: null,
    }
  })
}
