import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { HostelError, type Actor, type Tx } from './operations'

/**
 * Who may see which residents (P2-22b, D1350 to D1352).
 *
 * One place decides. Tenant RLS stays the institution boundary; inside it a hostel_staff user sees the blocks and
 * floors their scope rows name. Every operation that reads or writes resident data asks `scopeOf` and then uses
 * `scopeSql` (lists) or one of the two `assert` guards (single records). Administrators are never restricted.
 */
export interface WardenScope {
  unrestricted: boolean
  /** scoped_access is on and the user has no floor or block row (estate rows do not count). */
  none: boolean
  /** An administrator or a chief-level row: the people who may withdraw discipline (D1358). Not implied by `unrestricted`. */
  chief: boolean
  blocks: ReadonlySet<string>
  floors: ReadonlyMap<string, ReadonlySet<number>>
}

const OPEN: WardenScope = { unrestricted: true, none: false, chief: false, blocks: new Set(), floors: new Map() }
const CHIEF: WardenScope = { ...OPEN, chief: true }
const CLOSED: WardenScope = { unrestricted: false, none: true, chief: false, blocks: new Set(), floors: new Map() }

export async function scopeOf(tx: Tx, tenant: string, actor: Actor): Promise<WardenScope> {
  if (actor.role === 'institution_admin' || actor.role === 'super_admin') return CHIEF
  // Callers check the role first; anyone else who gets here sees nothing.
  if (actor.role !== 'hostel_staff') return CLOSED

  const rows = (await tx.execute(sql`
    select level, block_id, floor from hostel_warden_scopes where institution_id = ${tenant} and user_id = ${actor.id}`)).rows as {
    level: string
    block_id: string | null
    floor: number | null
  }[]
  if (rows.some((r) => r.level === 'chief')) return CHIEF

  const blocks = new Set<string>()
  const floors = new Map<string, Set<number>>()
  for (const r of rows) {
    if (r.level === 'block' && r.block_id) blocks.add(r.block_id)
    if (r.level === 'floor' && r.block_id && r.floor != null) floors.set(r.block_id, (floors.get(r.block_id) ?? new Set()).add(Number(r.floor)))
  }
  if (blocks.size > 0 || floors.size > 0) return { unrestricted: false, none: false, chief: false, blocks, floors }

  // No usable row: estate rows mean no resident access by design; no rows at all follows the switch.
  if (rows.length > 0) return CLOSED
  const [p] = (await tx.execute(sql`select scoped_access from hostel_policy where institution_id = ${tenant}`)).rows as { scoped_access: boolean }[]
  return p?.scoped_access ? CLOSED : OPEN
}

export function covers(s: WardenScope, blockId: string, floor: number): boolean {
  if (s.unrestricted) return true
  if (s.none) return false
  return s.blocks.has(blockId) || (s.floors.get(blockId)?.has(Number(floor)) ?? false)
}

/** Whether the scope reaches any part of a block (a floor warden may open the block's list, filtered). */
const touches = (s: WardenScope, blockId: string) => s.unrestricted || s.blocks.has(blockId) || s.floors.has(blockId)

/**
 * A where-clause over a block column and a floor column. Ids go in as parameters, never concatenated.
 * `true` when unrestricted, `false` when the user has no scope.
 */
export function scopeSql(s: WardenScope, blockCol: SQLWrapper, floorCol: SQLWrapper): SQL {
  if (s.unrestricted) return sql`true`
  const parts: SQL[] = []
  if (s.blocks.size > 0) parts.push(sql`${blockCol} = any(${`{${[...s.blocks].join(',')}}`}::uuid[])`)
  for (const [b, fl] of s.floors) {
    if (s.blocks.has(b)) continue
    parts.push(sql`(${blockCol} = ${b}::uuid and ${floorCol} = any(${`{${[...fl].join(',')}}`}::int[]))`)
  }
  if (parts.length === 0) return sql`false`
  return sql`(${sql.join(parts, sql` or `)})`
}

/** The scope, or 403 `no_scope` when the user has none: a user with no hostel block assigned sees no residents. */
export async function requireScope(tx: Tx, tenant: string, actor: Actor): Promise<WardenScope> {
  const s = await scopeOf(tx, tenant, actor)
  if (s.none) throw new HostelError(403, 'no_scope', 'you have no hostel block assigned')
  return s
}

const outOfScope = () => new HostelError(403, 'out_of_scope', 'that resident or room is outside your floor or block')

/** A block (and, when given, a floor of it) must be inside the scope; otherwise 403. */
export async function assertBlockInScope(tx: Tx, tenant: string, actor: Actor, blockId: string, floor?: number): Promise<WardenScope> {
  const s = await requireScope(tx, tenant, actor)
  if (s.unrestricted) return s
  if (floor === undefined ? !touches(s, blockId) : !covers(s, blockId, floor)) throw outOfScope()
  return s
}

/** A student must sleep inside the scope (D1352): no open allocation means only unrestricted users may see them. */
export async function assertStudentInScope(tx: Tx, tenant: string, actor: Actor, studentId: string): Promise<WardenScope> {
  const s = await requireScope(tx, tenant, actor)
  if (s.unrestricted) return s
  const [home] = (await tx.execute(sql`
    select r.block_id, r.floor from hostel_allocations a join hostel_rooms r on r.id = a.room_id
     where a.student_id = ${studentId} and a.vacated_on is null limit 1`)).rows as { block_id: string; floor: number }[]
  if (!home || !covers(s, home.block_id, home.floor)) throw outOfScope()
  return s
}

/** For the operations that shape the hostel itself (blocks and rooms): only unrestricted users. */
export async function requireUnrestricted(tx: Tx, tenant: string, actor: Actor): Promise<void> {
  const s = await requireScope(tx, tenant, actor)
  if (!s.unrestricted) throw outOfScope()
}

/** A where-clause over a block column alone, for rows that have no floor (visitors, windows): any block the scope touches. */
export function blockSql(s: WardenScope, blockCol: SQLWrapper): SQL {
  if (s.unrestricted) return sql`true`
  const all = new Set([...s.blocks, ...s.floors.keys()])
  if (all.size === 0) return sql`false`
  return sql`${blockCol} = any(${`{${[...all].join(',')}}`}::uuid[])`
}

/** A where-clause over a student id column: the student sleeps inside the scope (D1352). */
export function studentSql(s: WardenScope, studentCol: SQLWrapper): SQL {
  if (s.unrestricted) return sql`true`
  return sql`exists (
    select 1 from hostel_allocations sa join hostel_rooms sr on sr.id = sa.room_id
     where sa.student_id = ${studentCol} and sa.vacated_on is null and ${scopeSql(s, sql.raw('sr.block_id'), sql.raw('sr.floor'))})`
}
