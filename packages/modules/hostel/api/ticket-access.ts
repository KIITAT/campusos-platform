import { sql, type SQL } from 'drizzle-orm'
import { viewsOnBehalf } from '@campusos/module-framework'
import { HostelError, tenantOf, type Actor, type Tx } from './operations'
import { covers, scopeOf, scopeSql, type WardenScope } from './scope'
import { ACTIVE, actingLevel, canActOn, canMove, type TicketLevel, type TicketStatus } from './tickets-rules'

/**
 * Who may see and who may act on a maintenance ticket (P2-22c, D1375, D1376). Scope comes from `scopeOf` and
 * `scopeSql` (P2-22b), the only places that decide it; estate rows add oversight of tickets at level 3 or above.
 */
export interface TicketCtx {
  actor: Actor
  tenant: string
  admin: boolean
  staff: boolean
  estate: boolean
  scope: WardenScope
  /** Null for a student, a guardian, or staff with nothing to act on. */
  level: TicketLevel | null
}

/** The columns every ticket operation reads, as the database returns them. */
export interface TicketRow {
  id: string
  category: string
  priority: 'low' | 'normal' | 'high' | 'urgent'
  title: string
  description: string
  raised_by: string
  student_id: string | null
  block_id: string
  room_id: string | null
  floor: number
  status: TicketStatus
  level: TicketLevel
  assigned_to: string | null
  created_at: Date | string
  due_at: Date | string
  level_due_at: Date | string
  acknowledged_at: Date | string | null
  resolved_at: Date | string | null
  closed_at: Date | string | null
  resolution_note: string | null
  closed_reason: string | null
  rating: number | null
  rating_comment: string | null
  reopen_count: number
}

export const TICKET_COLUMNS = sql.raw(
  `t.id, t.category, t.priority, t.title, t.description, t.raised_by, t.student_id, t.block_id, t.room_id, t.floor::int as floor,
   t.status, t.level::int as level, t.assigned_to, t.created_at, t.due_at, t.level_due_at, t.acknowledged_at, t.resolved_at, t.closed_at,
   t.resolution_note, t.closed_reason, t.rating::int as rating, t.rating_comment, t.reopen_count::int as reopen_count`,
)

export const at = (d: Date | string): Date => (d instanceof Date ? d : new Date(d))

/**
 * The role check every ticket operation makes before it reads its input: `mutate` is a student, hostel staff or an
 * administrator; `staff` is hostel staff or an administrator; `read` also lets a parent through, whose own relation to
 * the resident is then checked on the ticket (`canSee`).
 */
export function requireTicketRole(actor: Actor, kind: 'read' | 'mutate' | 'staff'): string {
  const tenant = tenantOf(actor)
  const staff = actor.role === 'hostel_staff' || actor.role === 'institution_admin' || actor.role === 'super_admin'
  const ok = kind === 'staff' ? staff : kind === 'mutate' ? staff || actor.role === 'student' : staff || actor.role === 'student' || actor.role === 'parent'
  if (!ok) throw new HostelError(403, 'forbidden', 'not permitted')
  return tenant
}

export async function ticketActor(tx: Tx, tenant: string, actor: Actor): Promise<TicketCtx> {
  const admin = actor.role === 'institution_admin' || actor.role === 'super_admin'
  const staff = actor.role === 'hostel_staff'
  if (!admin && !staff) {
    return { actor, tenant, admin: false, staff: false, estate: false, scope: await scopeOf(tx, tenant, actor), level: null }
  }
  const scope = await scopeOf(tx, tenant, actor)
  const estate = staff && (await tx.execute(sql`select 1 from hostel_warden_scopes where user_id = ${actor.id} and level = 'estate' limit 1`)).rows.length > 0
  const level = actingLevel({
    admin,
    estate,
    chief: staff && scope.chief,
    block: staff && scope.blocks.size > 0,
    floor: staff && scope.floors.size > 0,
    // Unscoped staff (no scope rows, scoped access off) count as chief; a scoped user who holds only estate rows does not.
    unscopedStaff: staff && scope.unrestricted && !scope.chief,
  })
  return { actor, tenant, admin, staff, estate, scope, level }
}

/** Reporter or the resident the ticket concerns. */
export const isParty = (t: Pick<TicketRow, 'raised_by' | 'student_id'>, ctx: TicketCtx): boolean =>
  t.raised_by === ctx.actor.id || t.student_id === ctx.actor.id

const staffSees = (t: Pick<TicketRow, 'block_id' | 'floor' | 'level'>, ctx: TicketCtx): boolean =>
  ctx.admin || covers(ctx.scope, t.block_id, Number(t.floor)) || (ctx.estate && Number(t.level) >= 3)

/** D1376: the reporter, the resident, that resident's verified guardians, administrators, and staff by scope. */
export function canSee(t: TicketRow, ctx: TicketCtx): boolean {
  if (isParty(t, ctx)) return true
  if (t.student_id && viewsOnBehalf(ctx.actor, t.student_id)) return true
  return (ctx.staff || ctx.admin) && staffSees(t, ctx)
}

/** D1375: the acting level reaches the ticket's level and the ticket is one this person may see as staff. */
export function canAct(t: TicketRow, ctx: TicketCtx): boolean {
  return (ctx.staff || ctx.admin) && staffSees(t, ctx) && canActOn(ctx.level, Number(t.level) as TicketLevel)
}

/** A where-clause over the alias `t` that matches exactly the tickets `canSee` allows, except guardians (who read one at a time). */
export function visibleSql(ctx: TicketCtx): SQL {
  const own = sql`(t.raised_by = ${ctx.actor.id} or t.student_id = ${ctx.actor.id})`
  if (ctx.admin) return sql`true`
  if (!ctx.staff) return own
  const parts: SQL[] = [own, scopeSql(ctx.scope, sql.raw('t.block_id'), sql.raw('t.floor'))]
  if (ctx.estate) parts.push(sql`t.level >= 3`)
  return sql`(${sql.join(parts, sql` or `)})`
}

/** Loads a ticket the caller may see, locking its row when asked; anything else is 404, never 403, so ids reveal nothing. */
export async function loadTicket(tx: Tx, ctx: TicketCtx, id: string, lock = false): Promise<TicketRow> {
  const [t] = (await tx.execute(sql`select ${TICKET_COLUMNS} from hostel_tickets t where t.id = ${id} ${lock ? sql`for update` : sql``}`)).rows as unknown as TicketRow[]
  if (!t || !canSee(t, ctx)) throw new HostelError(404, 'no_such_record', 'no such ticket')
  return t
}

export const isActive = (s: TicketStatus): boolean => ACTIVE.includes(s)

export const REOPEN_DAYS = 7
export const CANCEL_MINUTES = 60
export const REPORTER_ESCALATE_MINUTES = 60

/** What the caller may do now, computed once for the detail page and by each operation. */
export interface Can {
  acknowledge: boolean
  setStatus: boolean
  resolve: boolean
  assign: boolean
  escalate: boolean
  cancel: boolean
  confirm: boolean
  reopen: boolean
}

export function abilities(t: TicketRow, ctx: TicketCtx, now: Date, levelSince: Date): Can {
  const acts = canAct(t, ctx)
  const party = isParty(t, ctx)
  const minutes = (d: Date) => (now.getTime() - d.getTime()) / 60_000
  const status = t.status
  const reporter = t.raised_by === ctx.actor.id
  return {
    acknowledge: acts && status === 'open',
    setStatus: acts && canMove(status, 'in_progress'),
    resolve: acts && canMove(status, 'resolved'),
    assign: acts && isActive(status),
    escalate: isActive(status) && Number(t.level) < 4 && (acts || (reporter && minutes(levelSince) >= REPORTER_ESCALATE_MINUTES)),
    cancel: canMove(status, 'cancelled') && (acts || (reporter && status === 'open' && minutes(at(t.created_at)) <= CANCEL_MINUTES)),
    confirm: party && status === 'resolved',
    reopen: party && status === 'resolved' && !!t.resolved_at && minutes(at(t.resolved_at)) <= REOPEN_DAYS * 1440,
  }
}

/** When the ticket reached its current level: the last escalation or reopen event, else its creation. */
export async function levelSince(tx: Tx, t: Pick<TicketRow, 'id' | 'created_at'>): Promise<Date> {
  const [r] = (await tx.execute(sql`
    select max(at) as at from hostel_ticket_events where ticket_id = ${t.id} and kind in ('escalated_manual', 'escalated_auto', 'reopened') and to_level is not null`)).rows as { at: Date | string | null }[]
  return r?.at ? at(r.at) : at(t.created_at)
}

export { tenantOf }
