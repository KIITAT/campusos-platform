import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { nightOf, zoneIn } from './clock'
import { curfewOf } from './late-stay'
import { HostelError, requireWarden, type Actor } from './operations'
import { loadPolicy } from './policy'
import { literal, loadFacts } from './presence'
import { curfewEvidence, derivePresence } from './presence-rules'
import { assertBlockInScope, scopeSql } from './scope'
import { nightQuerySchema, type NightRow, type NightView } from './schemas'

/** One screen is at most this many residents; a bigger block is asked for a floor at a time (D1353). */
const MAX_RESIDENTS = 1000

/**
 * Tonight's roll call with the answer filled in (P2-22b, D1353).
 *
 * Residents the evidence already accounts for (checked in, leave, a late pass, and, with consent, the library or a
 * class) come back `prefilled`; everyone else is an `exception` the warden verifies with `POST /rollcall/mark`.
 * The clock is the `now` argument, as in the curfew sweep.
 */
export async function nightView(actor: Actor, input: unknown, now = new Date()): Promise<NightView> {
  const tenant = requireWarden(actor)
  const d = nightQuerySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const scope = await assertBlockInScope(tx, tenant, actor, d.blockId, d.floor)
    const [block] = (await tx.execute(sql`select id, code, name from hostel_blocks where id = ${d.blockId}`)).rows as { id: string; code: string; name: string }[]
    if (!block) throw new HostelError(404, 'no_such_block', 'no such block')

    const zone = await zoneIn(tx, tenant)
    const night = await nightOf(tx, now, zone)
    const p = await loadPolicy(tx, tenant)
    const curfewAt = await curfewOf(tx, tenant, d.blockId, night, zone)

    const residents = (await tx.execute(sql`
      select a.student_id as "studentId", u.name, r.number as room, r.floor
        from hostel_allocations a
        join hostel_rooms r on r.id = a.room_id
        join users u on u.id = a.student_id
       where a.institution_id = ${tenant} and r.block_id = ${d.blockId} and a.vacated_on is null and a.allocated_on <= ${night}::date
         and ${d.floor === undefined ? sql`true` : sql`r.floor = ${d.floor}`}
         and ${scopeSql(scope, sql.raw('r.block_id'), sql.raw('r.floor'))}
       order by r.floor, r.number, u.name
       limit ${MAX_RESIDENTS + 1}`)).rows as { studentId: string; name: string | null; room: string; floor: number }[]
    if (residents.length > MAX_RESIDENTS) throw new HostelError(400, 'too_many', 'too many residents for one screen: choose a floor')

    const studentIds = residents.map((r) => r.studentId)
    const facts = await loadFacts(tx, tenant, studentIds, now, night)
    const cases = new Map(
      studentIds.length === 0
        ? []
        : ((await tx.execute(sql`
            select student_id, id from hostel_curfew_cases
             where night = ${night}::date and resolved_at is null and student_id = any(${literal(studentIds)}::text[])`)).rows as { student_id: string; id: string }[]).map((c) => [c.student_id, c.id]),
    )

    const pastCurfew = now.getTime() >= curfewAt.getTime()
    const minutes = Math.floor((now.getTime() - curfewAt.getTime()) / 60_000)
    const rows: NightRow[] = residents.map((r) => {
      const f = facts.get(r.studentId)!
      const shown = derivePresence({ ...f, pastCurfew })
      const evidence = curfewEvidence({ ...f, pastCurfew: true }, now, p.walkBackMin)
      return {
        studentId: r.studentId,
        name: r.name,
        room: r.room,
        floor: Number(r.floor),
        status: shown.status,
        label: shown.label,
        evidence,
        minutesPastCurfew: evidence === null && minutes > 0 ? minutes : null,
        caseId: cases.get(r.studentId) ?? null,
      }
    })
    const prefilled = rows.filter((r) => r.evidence !== null)
    // Longest past curfew first, then by room: the rows arrive in room order, so a stable sort keeps it.
    const exceptions = rows.filter((r) => r.evidence === null).sort((a, b) => (b.minutesPastCurfew ?? -1) - (a.minutesPastCurfew ?? -1))
    return {
      night,
      block: { id: block.id, code: block.code, name: block.name },
      floor: d.floor ?? null,
      curfewAt: curfewAt.toISOString(),
      summary: {
        residents: rows.length,
        accounted: prefilled.length,
        exceptions: exceptions.length,
        inLibrary: rows.filter((r) => r.status === 'in_library').length,
        onLeave: studentIds.filter((id) => facts.get(id)!.onLeave).length,
        inHostel: rows.filter((r) => r.status === 'in_hostel').length,
      },
      prefilled,
      exceptions,
    }
  })
}
