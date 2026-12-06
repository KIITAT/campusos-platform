import { sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { HostelError, tenantOf, type Actor, type Tx } from './operations'
import { covers, scopeOf } from './scope'
import {
  CANCEL_MINUTES,
  REOPEN_DAYS,
  at,
  canAct,
  isParty,
  loadTicket,
  requireTicketRole,
  ticketActor,
  type TicketCtx,
  type TicketRow,
} from './ticket-access'
import { addEvent, categoryMap, holdersOf, levelLabel, refOf, tell } from './tickets'
import {
  ticketAssignSchema,
  ticketCancelSchema,
  ticketConfirmSchema,
  ticketIdSchema,
  ticketReopenSchema,
  ticketStatusSchema,
} from './schemas'
import { canMove, levelMinutes, PRIORITY_FACTOR, type TicketLevel } from './tickets-rules'

const MODULE = 'hostel'

const badMove = () => new HostelError(409, 'bad_move', 'that change is not allowed from the current status')
const forbidden = () => new HostelError(403, 'forbidden', 'not permitted')

/** One operation on one ticket: its row locked, the caller known, everything in one transaction (D1374). */
async function onTicket<T>(actor: Actor, ticketId: string, fn: (tx: Tx, ctx: TicketCtx, t: TicketRow, tenant: string) => Promise<T>): Promise<T> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const ctx = await ticketActor(tx, tenant, actor)
    const t = await loadTicket(tx, ctx, ticketId, true)
    return fn(tx, ctx, t, tenant)
  })
}

const auditAct = (tx: Tx, tenant: string, actor: Actor, action: string, t: TicketRow, detail: Record<string, unknown> = {}) =>
  audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action,
    entity: 'hostel_tickets',
    entityId: t.id,
    reason: action.replace('hostel.', '').replaceAll('_', ' '),
    // Ids and codes only: the words a person typed are theirs and go with an erasure.
    detail: { ref: refOf(t.id), ...detail },
  })

const nameOf = async (tx: Tx, id: string) => ((await tx.execute(sql`select name from users where id = ${id}`)).rows[0] as { name: string | null } | undefined)?.name ?? 'A member of staff'

/** open to acknowledged: the first warden to take it keeps it; a second gets 409 (D1374). */
export async function acknowledge(actor: Actor, input: unknown) {
  requireTicketRole(actor, 'staff')
  const { ticketId } = ticketIdSchema.parse(input)
  return onTicket(actor, ticketId, async (tx, ctx, t, tenant) => {
    if (!canAct(t, ctx)) throw forbidden()
    if (t.status === 'acknowledged') throw new HostelError(409, 'already_taken', 'someone has already taken this ticket')
    if (t.status !== 'open') throw badMove()
    await tx.execute(sql`update hostel_tickets set status = 'acknowledged', assigned_to = ${actor.id}, acknowledged_at = now() where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'acknowledged', fromStatus: 'open', toStatus: 'acknowledged' })
    await tell(tx, tenant, [t.raised_by], actor.id, t.id, `Ticket ${refOf(t.id)} taken`, `${await nameOf(tx, actor.id)} has taken your ticket.`)
    return { id: t.id, status: 'acknowledged' as const }
  })
}

/** In progress, or resolved with a note (D1379). */
export async function setTicketStatus(actor: Actor, input: unknown) {
  requireTicketRole(actor, 'staff')
  const d = ticketStatusSchema.parse(input)
  return onTicket(actor, d.ticketId, async (tx, ctx, t, tenant) => {
    if (!canAct(t, ctx)) throw forbidden()
    if (!canMove(t.status, d.status)) throw badMove()
    if (d.status === 'in_progress') {
      await tx.execute(sql`update hostel_tickets set status = 'in_progress' where id = ${t.id}`)
      await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'status_changed', fromStatus: t.status, toStatus: 'in_progress' })
      return { id: t.id, status: 'in_progress' as const }
    }
    const note = d.note?.trim() ?? ''
    if (note.length < 5) throw new HostelError(400, 'note_required', 'say what was done, in 5 to 500 characters')
    await tx.execute(sql`update hostel_tickets set status = 'resolved', resolved_at = now(), resolution_note = ${note} where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'resolved', fromStatus: t.status, toStatus: 'resolved', reason: note })
    await auditAct(tx, tenant, actor, 'hostel.ticket_resolved', t)
    await tell(tx, tenant, [t.raised_by], actor.id, t.id, `Ticket ${refOf(t.id)} resolved`, 'Please confirm it is fixed, or reopen it within 7 days.')
    return { id: t.id, status: 'resolved' as const }
  })
}

/** Hand a ticket to a member of hostel staff who covers it (D1375). */
export async function assignTicket(actor: Actor, input: unknown) {
  requireTicketRole(actor, 'staff')
  const d = ticketAssignSchema.parse(input)
  return onTicket(actor, d.ticketId, async (tx, ctx, t, tenant) => {
    if (!canAct(t, ctx)) throw forbidden()
    if (!['open', 'acknowledged', 'in_progress'].includes(t.status)) throw badMove()
    const [who] = (await tx.execute(sql`select id, role from users where id = ${d.userId} and erased_at is null`)).rows as { id: string; role: string }[]
    if (!who || who.role !== 'hostel_staff') throw new HostelError(400, 'bad_input', 'a ticket can only be given to hostel staff')
    const scope = await scopeOf(tx, tenant, { id: who.id, role: 'hostel_staff', institutionId: tenant })
    const estate = Number(t.level) >= 3 && (await tx.execute(sql`select 1 from hostel_warden_scopes where user_id = ${who.id} and level = 'estate' limit 1`)).rows.length > 0
    if (!covers(scope, t.block_id, Number(t.floor)) && !estate) throw new HostelError(400, 'bad_input', 'that person does not cover this ticket')
    await tx.execute(sql`update hostel_tickets set assigned_to = ${who.id} where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'assigned', detail: { userId: who.id } })
    await auditAct(tx, tenant, actor, 'hostel.ticket_assigned', t, { userId: who.id })
    return { id: t.id, assignedTo: who.id }
  })
}

/** D1380: the reporter in the first hour while it is open, or a holder with a reason. */
export async function cancelTicket(actor: Actor, input: unknown) {
  requireTicketRole(actor, 'mutate')
  const d = ticketCancelSchema.parse(input)
  return onTicket(actor, d.ticketId, async (tx, ctx, t, tenant) => {
    const holder = canAct(t, ctx)
    if (!holder && t.raised_by !== actor.id) throw forbidden()
    if (!canMove(t.status, 'cancelled')) throw badMove()
    let reason: string | null
    if (holder) {
      reason = d.reason?.trim() ?? ''
      if (reason.length < 5) throw new HostelError(400, 'reason_required', 'say why, in 5 to 300 characters')
    } else {
      if (t.status !== 'open') throw badMove()
      if (Date.now() - at(t.created_at).getTime() > CANCEL_MINUTES * 60_000) {
        throw new HostelError(409, 'cancel_window_closed', `a ticket can be withdrawn only in its first ${CANCEL_MINUTES} minutes; ask your warden`)
      }
      reason = d.reason?.trim() || null
    }
    await tx.execute(sql`update hostel_tickets set status = 'cancelled', closed_at = now(), closed_reason = 'cancelled' where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'cancelled', fromStatus: t.status, toStatus: 'cancelled', reason })
    await auditAct(tx, tenant, actor, 'hostel.ticket_cancelled', t)
    return { id: t.id, status: 'cancelled' as const }
  })
}

/** The reporter or the resident says it is fixed, with a rating (D1379). */
export async function confirmTicket(actor: Actor, input: unknown) {
  requireTicketRole(actor, 'mutate')
  const d = ticketConfirmSchema.parse(input)
  return onTicket(actor, d.ticketId, async (tx, ctx, t, tenant) => {
    if (!isParty(t, ctx)) throw forbidden()
    if (t.status !== 'resolved') throw badMove()
    await tx.execute(sql`
      update hostel_tickets set status = 'closed', closed_at = now(), closed_reason = 'confirmed', rating = ${d.rating}, rating_comment = ${d.comment?.trim() || null}
       where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'rated', detail: { rating: d.rating } })
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'closed', fromStatus: 'resolved', toStatus: 'closed', detail: { by: 'confirmed' } })
    await auditAct(tx, tenant, actor, 'hostel.ticket_rated', t, { rating: d.rating })
    return { id: t.id, status: 'closed' as const }
  })
}

/** Back to open within 7 days, with half the service time; the second reopen climbs a level (D1379). */
export async function reopenTicket(actor: Actor, input: unknown) {
  requireTicketRole(actor, 'mutate')
  const d = ticketReopenSchema.parse(input)
  return onTicket(actor, d.ticketId, async (tx, ctx, t, tenant) => {
    if (!isParty(t, ctx)) throw forbidden()
    if (t.status !== 'resolved') throw badMove()
    if (!t.resolved_at || Date.now() - at(t.resolved_at).getTime() > REOPEN_DAYS * 86_400_000) {
      throw new HostelError(409, 'reopen_window_closed', 'the 7 days for reopening are over')
    }
    const cat = (await categoryMap(tx, tenant)).get(t.category)
    const resolve = cat?.resolveMinutes ?? 1440
    const escalate = cat?.escalateAfterMinutes ?? 360
    const half = Math.ceil((resolve * PRIORITY_FACTOR[t.priority]) / 2)
    const count = Number(t.reopen_count) + 1
    const level = (count >= 2 ? Math.min(Number(t.level) + 1, 4) : Number(t.level)) as TicketLevel
    await tx.execute(sql`
      update hostel_tickets
         set status = 'open', reopen_count = ${count}, assigned_to = null, level = ${level}, acknowledged_at = null, resolved_at = null, resolution_note = null,
             due_at = now() + make_interval(mins => ${half}), level_due_at = now() + make_interval(mins => ${levelMinutes(escalate, t.priority)})
       where id = ${t.id}`)
    await addEvent(tx, tenant, t.id, { actorId: actor.id, kind: 'reopened', fromLevel: Number(t.level), toLevel: level, fromStatus: 'resolved', toStatus: 'open', reason: d.reason })
    await auditAct(tx, tenant, actor, 'hostel.ticket_reopened', t, { reopenCount: count })
    await tell(tx, tenant, await holdersOf(tx, tenant, t, level), actor.id, t.id, `Ticket ${refOf(t.id)} reopened`, d.reason)
    return { id: t.id, status: 'open' as const, level, levelLabel: levelLabel(level) }
  })
}
