import { sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { HostelError, type Actor, type Tx } from './operations'
import { entitled } from './clock'
import { REPORTER_ESCALATE_MINUTES, TICKET_COLUMNS, canAct, levelSince, loadTicket, requireTicketRole, ticketActor, type TicketRow } from './ticket-access'
import { addEvent, categoryMap, holdersOf, levelLabel, refOf, tell, type Category } from './tickets'
import { ticketEscalateSchema } from './schemas'
import { DEFAULT_CATEGORIES, levelMinutes } from './tickets-rules'

const MODULE = 'hostel'
/** A sweep takes this many tickets per part; the rest wait for the next run (D1385). */
export const SWEEP_LIMIT = 200
export const AUTO_CLOSE_DAYS = 3

const ACTIVE_SQL = sql`t.status in ('open', 'acknowledged', 'in_progress')`

interface EscalateOpts {
  actorId: string | null
  /** The typed reason (manual) or the code `sla_breach` (automatic). */
  reason: string
  kind: 'escalated_manual' | 'escalated_auto'
  toLevel?: number
  now: Date
}

/**
 * Move a ticket up one level, or to `toLevel`, never past the administrator (D1378). A level nobody holds is skipped
 * in the same transaction, one event per skipped level. Everything is logged with who, when and why.
 */
export async function escalateOne(tx: Tx, tenant: string, t: TicketRow, o: EscalateOpts, cats?: Map<string, Category>): Promise<number> {
  const from = Number(t.level)
  let level = o.toLevel ?? from + 1
  let cursor = from
  while (level < 4 && (await holdersOf(tx, tenant, t, level)).length === 0) {
    await addEvent(tx, tenant, t.id, { actorId: null, kind: 'escalated_auto', fromLevel: cursor, toLevel: level, reason: 'no_holder' }, o.now)
    cursor = level
    level++
  }
  const cat = (cats ?? (await categoryMap(tx, tenant))).get(t.category)
  const minutes = levelMinutes(cat?.escalateAfterMinutes ?? DEFAULT_CATEGORIES[DEFAULT_CATEGORIES.length - 1]!.escalateAfterMinutes, t.priority)
  await tx.execute(sql`
    update hostel_tickets set level = ${level}, level_due_at = ${o.now.toISOString()}::timestamptz + make_interval(mins => ${minutes}) where id = ${t.id}`)
  await addEvent(tx, tenant, t.id, { actorId: o.actorId, kind: o.kind, fromLevel: cursor, toLevel: level, reason: o.reason }, o.now)
  const label = levelLabel(level)
  const ref = refOf(t.id)
  await tell(tx, tenant, await holdersOf(tx, tenant, t, level), o.actorId, t.id, `Ticket ${ref} escalated to ${label}`, o.kind === 'escalated_auto' ? 'The service time passed.' : o.reason)
  await tell(tx, tenant, [t.raised_by], o.actorId, t.id, `Ticket ${ref} passed up`, `Your ticket was passed up to the ${label}.`)
  return level
}

/** D1378: a holder who can act, or the reporter after an hour at the level (who may not pick the level). */
export async function escalateTicket(actor: Actor, input: unknown, now = new Date()) {
  const tenant = requireTicketRole(actor, 'mutate')
  const d = ticketEscalateSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const ctx = await ticketActor(tx, tenant, actor)
    const t = await loadTicket(tx, ctx, d.ticketId, true)
    const holder = canAct(t, ctx)
    if (!holder && t.raised_by !== actor.id) throw new HostelError(403, 'forbidden', 'not permitted')
    if (!['open', 'acknowledged', 'in_progress'].includes(t.status) || Number(t.level) >= 4) {
      throw new HostelError(409, 'bad_move', 'that change is not allowed from the current status')
    }
    if (!holder) {
      if (d.toLevel != null) throw new HostelError(400, 'bad_input', 'only the wardens may choose the level')
      const since = await levelSince(tx, t)
      if (now.getTime() - since.getTime() < REPORTER_ESCALATE_MINUTES * 60_000) {
        throw new HostelError(409, 'too_early', `a ticket can be passed up after ${REPORTER_ESCALATE_MINUTES} minutes at its level`)
      }
    }
    if (d.toLevel != null && d.toLevel <= Number(t.level)) throw new HostelError(400, 'bad_input', 'a ticket can only be passed up')
    const level = await escalateOne(tx, tenant, t, { actorId: actor.id, reason: d.reason, kind: 'escalated_manual', toLevel: d.toLevel ?? undefined, now })
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.ticket_escalated',
      entity: 'hostel_tickets',
      entityId: t.id,
      reason: 'ticket escalated',
      detail: { ref: refOf(t.id), fromLevel: Number(t.level), toLevel: level },
    })
    return { id: t.id, level, levelLabel: levelLabel(level) }
  })
}

/**
 * The five-minute sweep (D1385): escalate tickets whose level time has passed, tell the administrators once when a ticket
 * is overdue at the top, close resolved tickets nobody answered. Each part takes rows `FOR UPDATE SKIP LOCKED`, so two
 * workers never act on one ticket twice; the conditions are checked by the same statement that locks.
 */
export async function ticketSweep(tx: Tx, tenant: string, now = new Date()): Promise<{ escalated: number; breachedFinal: number; closed: number }> {
  const out = { escalated: 0, breachedFinal: 0, closed: 0 }
  if (!(await entitled(tx, tenant, 'hostel'))) return out
  const at = now.toISOString()
  const cats = await categoryMap(tx, tenant)

  const late = (await tx.execute(sql`
    select ${TICKET_COLUMNS} from hostel_tickets t
     where t.institution_id = ${tenant} and ${ACTIVE_SQL} and t.level < 4 and t.level_due_at <= ${at}::timestamptz
     order by t.level_due_at, t.id limit ${SWEEP_LIMIT} for update of t skip locked`)).rows as unknown as TicketRow[]
  for (const t of late) {
    await escalateOne(tx, tenant, t, { actorId: null, reason: 'sla_breach', kind: 'escalated_auto', now }, cats)
    out.escalated++
  }

  const top = (await tx.execute(sql`
    select ${TICKET_COLUMNS} from hostel_tickets t
     where t.institution_id = ${tenant} and ${ACTIVE_SQL} and t.level = 4 and t.due_at <= ${at}::timestamptz
       and not exists (select 1 from hostel_ticket_events e where e.ticket_id = t.id and e.kind = 'sla_breached_final')
     order by t.due_at, t.id limit ${SWEEP_LIMIT} for update of t skip locked`)).rows as unknown as TicketRow[]
  for (const t of top) {
    await addEvent(tx, tenant, t.id, { actorId: null, kind: 'sla_breached_final', fromLevel: 4, toLevel: 4 }, now)
    await tell(tx, tenant, await holdersOf(tx, tenant, t, 4), null, t.id, `Ticket ${refOf(t.id)} is past its service time`, 'It is still open at the top of the chain.')
    out.breachedFinal++
  }

  const stale = (await tx.execute(sql`
    select ${TICKET_COLUMNS} from hostel_tickets t
     where t.institution_id = ${tenant} and t.status = 'resolved' and t.resolved_at <= ${at}::timestamptz - make_interval(days => ${AUTO_CLOSE_DAYS})
     order by t.resolved_at, t.id limit ${SWEEP_LIMIT} for update of t skip locked`)).rows as unknown as TicketRow[]
  for (const t of stale) {
    await tx.execute(sql`update hostel_tickets set status = 'closed', closed_at = ${at}::timestamptz, closed_reason = 'auto' where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: null, kind: 'closed', fromStatus: 'resolved', toStatus: 'closed', detail: { by: 'auto' } }, now)
    out.closed++
  }
  return out
}
