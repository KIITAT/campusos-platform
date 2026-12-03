import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { localParts, nightOf, zoneIn } from './clock'
import { requireWarden, type Actor } from './operations'
import { loadPolicy } from './policy'
import { literal, loadFacts } from './presence'
import { derivePresence, type PresenceStatus } from './presence-rules'
import { assertBlockInScope, blockSql, requireScope, scopeSql } from './scope'
import { dashboardQuerySchema, type Dashboard, type DashboardTotals } from './schemas'

/** The list behind a status filter is capped: a warden reads a screen, not a register (D1354). */
const MAX_LISTED = 200

const KEY: Record<PresenceStatus, keyof DashboardTotals> = {
  in_hostel: 'inHostel',
  in_library: 'inLibrary',
  in_class: 'inClass',
  out_of_campus: 'outOfCampus',
  unknown: 'unknown',
}
const empty = (): DashboardTotals => ({ residents: 0, inHostel: 0, inLibrary: 0, inClass: 0, outOfCampus: 0, unknown: 0 })
const add = (t: DashboardTotals, status: PresenceStatus) => {
  t.residents++
  t[KEY[status]]++
}

/**
 * The headcount (P2-22b, D1354, D1355): per block and floor how many residents are in the hostel, the library,
 * class, off campus or unknown, with consent coverage and three alert rules computed at read time, no table.
 * Everything is read in a handful of set-based queries so that 5,000 residents answer within a second and a half.
 */
export async function dashboard(actor: Actor, input: unknown, now = new Date()): Promise<Dashboard> {
  const tenant = requireWarden(actor)
  const d = dashboardQuerySchema.parse(input)
  return withTenant(tenant, async (tx) => {
    // A block or floor outside the scope is refused; with none asked for, the scope itself narrows the counts.
    const scopeResolved = d.blockId ? await assertBlockInScope(tx, tenant, actor, d.blockId, d.floor) : await requireScope(tx, tenant, actor)
    const where = sql`${d.blockId ? sql`r.block_id = ${d.blockId}` : sql`true`} and ${d.floor === undefined ? sql`true` : sql`r.floor = ${d.floor}`}
                      and ${scopeSql(scopeResolved, sql.raw('r.block_id'), sql.raw('r.floor'))}`

    const zone = await zoneIn(tx, tenant)
    const night = await nightOf(tx, now, zone)
    const { time } = await localParts(tx, now, zone)
    const p = await loadPolicy(tx, tenant)

    const residents = (await tx.execute(sql`
      select a.student_id as "studentId", u.name, r.number as room, r.floor, r.block_id as "blockId"
        from hostel_allocations a
        join hostel_rooms r on r.id = a.room_id
        join users u on u.id = a.student_id
       where a.institution_id = ${tenant} and a.vacated_on is null and a.allocated_on <= ${night}::date and ${where}
       order by u.name, a.student_id`)).rows as { studentId: string; name: string | null; room: string; floor: number; blockId: string }[]
    const studentIds = residents.map((r) => r.studentId)
    const facts = await loadFacts(tx, tenant, studentIds, now, night)
    const pastCurfew = time >= p.curfewTime

    const totals = empty()
    const byBlock = new Map<string, { totals: DashboardTotals; floors: Map<number, DashboardTotals> }>()
    const listed: NonNullable<Dashboard['residents']> = []
    let given = 0
    const homes = new Map<string, (typeof residents)[number]>()
    for (const r of residents) {
      homes.set(r.studentId, r)
      const f = facts.get(r.studentId)!
      const shown = derivePresence({ ...f, pastCurfew })
      if (f.sharing) given++
      add(totals, shown.status)
      const b = byBlock.get(r.blockId) ?? { totals: empty(), floors: new Map() }
      byBlock.set(r.blockId, b)
      add(b.totals, shown.status)
      const fl = b.floors.get(Number(r.floor)) ?? empty()
      b.floors.set(Number(r.floor), fl)
      add(fl, shown.status)
      if (d.status === shown.status && listed.length < MAX_LISTED) {
        listed.push({ studentId: r.studentId, name: r.name, room: r.room, status: shown.status, label: shown.label })
      }
    }

    // Blocks and floors the scope reaches, with empty ones too, so a quiet floor shows as zero not as missing.
    const blockRows = (await tx.execute(sql`
      select b.id, b.code, b.name from hostel_blocks b
       where ${blockSql(scopeResolved, sql.raw('b.id'))} ${d.blockId ? sql`and b.id = ${d.blockId}` : sql``}
       order by b.code`)).rows as { id: string; code: string; name: string }[]
    const floorRows = (await tx.execute(sql`
      select distinct r.block_id as "blockId", r.floor from hostel_rooms r where ${where}`)).rows as { blockId: string; floor: number }[]
    const floorsOf = new Map<string, Set<number>>()
    for (const f of floorRows) floorsOf.set(f.blockId, (floorsOf.get(f.blockId) ?? new Set()).add(Number(f.floor)))

    // --- alerts (D1355): three fixed rules, scoped by the residents already in scope ----------------------
    const alerts: Dashboard['alerts'] = []
    const ids = literal(studentIds)
    const note = (kind: Dashboard['alerts'][number]['kind'], studentId: string, since: string) => {
      const h = homes.get(studentId)
      if (h) alerts.push({ kind, studentId, name: h.name, room: h.room, since })
    }
    let openCases = 0
    if (studentIds.length > 0) {
      const cases = (await tx.execute(sql`
        select student_id, opened_at from hostel_curfew_cases
         where institution_id = ${tenant} and resolved_at is null and student_id = any(${ids}::text[]) order by opened_at`)).rows as { student_id: string; opened_at: Date | string }[]
      openCases = cases.length
      for (const c of cases) note('open_case', c.student_id, new Date(c.opened_at).toISOString())

      // Seen in the library today with no confirmed exit, and no exit since.
      // The hostel night runs noon to noon (D1321), so the alert lives through midnight; a later check-in clears it.
      const lib = (await tx.execute(sql`
        select distinct on (l.student_id) l.student_id, l.at from hostel_presence_log l
         where l.institution_id = ${tenant} and l.kind = 'library_unconfirmed' and l.student_id = any(${ids}::text[])
           and l.at >= ((${night}::date + time '12:00') at time zone ${zone}) and l.at < ((${night}::date + 1 + time '12:00') at time zone ${zone})
           and not exists (select 1 from hostel_presence_log x where x.student_id = l.student_id and x.kind = 'library_exited' and x.at > l.at)
           and not exists (select 1 from hostel_check_ins c where c.student_id = l.student_id and c.status in ('present', 'on_leave') and c.recorded_at > l.at
                            and c.on_night between ${night}::date and ${night}::date + 1)
         order by l.student_id, l.at desc`)).rows as { student_id: string; at: Date | string }[]
      for (const l of lib) note('library_after_close', l.student_id, new Date(l.at).toISOString())

      // Three nights running marked absent, ending tonight or last night.
      const absent = (await tx.execute(sql`
        select student_id,
               count(*) filter (where on_night between ${night}::date - 2 and ${night}::date) as tonight,
               count(*) filter (where on_night between ${night}::date - 3 and ${night}::date - 1) as last,
               max(on_night)::text as latest
          from hostel_check_ins
         where institution_id = ${tenant} and status = 'absent' and on_night between ${night}::date - 3 and ${night}::date
           and student_id = any(${ids}::text[])
         group by student_id`)).rows as { student_id: string; tonight: number | string; last: number | string; latest: string }[]
      for (const a of absent) if (Number(a.tonight) === 3 || Number(a.last) === 3) note('absent_three_nights', a.student_id, a.latest)
    }

    return {
      generatedAt: now.toISOString(),
      totals,
      blocks: blockRows.map((b) => {
        const t = byBlock.get(b.id)
        const floors = new Set([...(floorsOf.get(b.id) ?? []), ...(t?.floors.keys() ?? [])])
        return {
          id: b.id,
          code: b.code,
          name: b.name,
          totals: t?.totals ?? empty(),
          floors: [...floors].sort((x, y) => x - y).map((floor) => ({ floor, totals: t?.floors.get(floor) ?? empty() })),
        }
      }),
      coverage: { given, total: residents.length },
      openCases,
      alerts,
      ...(d.status ? { residents: listed } : {}),
    }
  })
}
