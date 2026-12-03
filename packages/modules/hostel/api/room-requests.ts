import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { audit, withTenant } from '@campusos/db'
import { formatPaise, parseRupeesToPaise } from '@campusos/money'
import { cancelChargeForSourceWithin, chargeStudentWithin, localToday, termOnWithin } from '@campusos/module-fees/api'
import { notify } from '@campusos/module-notices/api'
import { assertStudentInScope, requireScope, studentSql } from './scope'
import { HostelError, allocateWithin, feesOn, requireAdmin, requireWarden, tenantOf, vacateWithin, type Actor, type Tx } from './operations'

/**
 * Room requests (P2-22d): a resident asks to move or to swap beds, a warden
 * decides, and an approval runs the same vacate and allocate the warden's own
 * desk runs, in one transaction (D1380). Also the room's condition at check-in
 * and check-out, and a damage charge through Fees.
 */

const MODULE = 'hostel'
const day = z.iso.date()
const blank = <T extends z.ZodType>(s: T) => z.preprocess((v) => (v === '' || v === null ? undefined : v), s.optional())
const yes = z.preprocess((v) => (v === 'false' ? false : v === 'on' || v === 'true' ? true : v), z.boolean())

export const requestRoomSchema = z
  .object({
    kind: z.enum(['change', 'swap']),
    reason: z.string().trim().min(5).max(300),
    preferredBlockId: blank(z.uuid()),
    preferredRoomId: blank(z.uuid()),
    /** A swap names the resident to swap with, by e-mail address. */
    peerEmail: blank(z.string().trim().toLowerCase().max(254)),
  })
  .meta({ id: 'HostelRoomRequest' })

export const respondToSwapSchema = z.object({ requestId: z.uuid(), accept: yes }).meta({ id: 'HostelRoomSwapRespond' })
export const cancelRoomRequestSchema = z.object({ requestId: z.uuid() }).meta({ id: 'HostelRoomRequestCancel' })
export const decideRoomRequestSchema = z
  .object({
    requestId: z.uuid(),
    decision: z.enum(['approved', 'refused']),
    /** For a change: the bed to move to, when not the one asked for. */
    roomId: blank(z.uuid()),
    reason: blank(z.string().trim().max(300)),
    /** The day the move takes effect; today when empty. */
    on: blank(day),
  })
  .meta({ id: 'HostelRoomRequestDecide' })

export const recordConditionSchema = z
  .object({
    allocationId: z.uuid(),
    phase: z.enum(['check_in', 'check_out']),
    item: z.string().trim().min(2).max(60),
    condition: z.enum(['good', 'fair', 'damaged']),
    note: blank(z.string().trim().max(300)),
  })
  .meta({ id: 'HostelConditionRecord' })

export const chargeDamageSchema = z
  .object({
    checkId: z.uuid(),
    /** Rupees, as typed. */
    amount: z.string().trim().min(1),
    reason: z.string().trim().min(5).max(200),
    /** Which term to charge: the one this day falls in; today when empty. */
    on: blank(day),
    /** Needed above DAMAGE_CONFIRM_PAISE: a second look at a large charge to a student. */
    confirm: z.preprocess((v) => (v === 'false' ? false : v === 'on' || v === 'true' ? true : v), z.boolean()).default(false),
  })
  .meta({ id: 'HostelDamageCharge' })

export const cancelDamageSchema = z.object({ checkId: z.uuid(), reason: z.string().trim().min(5).max(200) }).meta({ id: 'HostelDamageCancel' })

/** A damage charge above this needs the administrator to confirm it. ponytail: a constant; make it a policy column when an institution asks to change it. */
export const DAMAGE_CONFIRM_PAISE = 500_000

const lockStudent = (tx: Tx, studentId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'hostel.request:' + studentId}, 0))`)

interface OpenBed {
  allocationId: string
  roomId: string
  blockId: string
  kind: string
  label: string
}

async function openBed(tx: Tx, studentId: string): Promise<OpenBed | null> {
  const [r] = (await tx.execute(sql`
    select a.id as "allocationId", a.room_id as "roomId", r.block_id as "blockId", b.kind::text as kind, b.code || '-' || r.number as label
      from hostel_allocations a join hostel_rooms r on r.id = a.room_id join hostel_blocks b on b.id = r.block_id
     where a.student_id = ${studentId} and a.vacated_on is null`)).rows as unknown as OpenBed[]
  return r ?? null
}

/** A resident asks to move, or to swap with a named resident who must accept. One open request at a time. */
export async function requestRoom(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
  const d = requestRoomSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    await lockStudent(tx, actor.id)
    const mine = await openBed(tx, actor.id)
    if (!mine) throw new HostelError(400, 'not_housed', 'you do not have a bed in the hostel')
    if ((await tx.execute(sql`select 1 from hostel_room_requests where student_id = ${actor.id} and status = 'requested'`)).rows.length > 0) {
      throw new HostelError(409, 'request_open', 'you already have a room request open; withdraw it first')
    }
    let peerId: string | null = null
    let peerBed: OpenBed | null = null
    if (d.kind === 'swap') {
      const [peer] = d.peerEmail
        ? ((await tx.execute(sql`select id from users where lower(email) = ${d.peerEmail} and role = 'student' and id <> ${actor.id}`)).rows as { id: string }[])
        : []
      peerBed = peer ? await openBed(tx, peer.id) : null
      if (!peer || !peerBed) throw new HostelError(400, 'bad_peer', 'name another resident of the hostel, by e-mail address')
      if (peerBed.kind !== mine.kind) throw new HostelError(400, 'bad_peer', 'a swap stays within one kind of block')
      peerId = peer.id
    }
    const [row] = (await tx.execute(sql`
      insert into hostel_room_requests (institution_id, student_id, kind, reason, from_allocation_id, preferred_block_id, preferred_room_id, peer_id, peer_allocation_id, peer_status)
      values (${tenant}, ${actor.id}, ${d.kind}, ${d.reason}, ${mine.allocationId}, ${d.preferredBlockId ?? null}, ${d.preferredRoomId ?? null},
              ${peerId}, ${peerBed?.allocationId ?? null}, ${d.kind === 'swap' ? 'pending' : null})
      returning id, kind, status, peer_status as "peerStatus"`)).rows as { id: string; kind: string; status: string; peerStatus: string | null }[]
    if (peerId) {
      await notify(tx, tenant, {
        userIds: [peerId],
        moduleId: 'hostel',
        title: 'A room swap is asked of you',
        body: `A resident of ${mine.label} asks to swap rooms with you. Accept or decline under Room requests.`,
        link: '/m/hostel/requests',
      })
    }
    return row!
  })
}

/** The named resident accepts or declines a swap. Only they may, and only once. */
export async function respondToSwap(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
  const d = respondToSwapSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [r] = (await tx.execute(sql`
      select id, student_id, peer_status from hostel_room_requests
       where id = ${d.requestId} and peer_id = ${actor.id} and status = 'requested' for update`)).rows as { id: string; student_id: string; peer_status: string }[]
    if (!r) throw new HostelError(404, 'no_such_request', 'no such swap request')
    if (r.peer_status !== 'pending') throw new HostelError(409, 'already_answered', 'you have already answered')
    const next = d.accept ? 'accepted' : 'declined'
    await tx.execute(sql`update hostel_room_requests set peer_status = ${next} where id = ${r.id}`)
    await notify(tx, tenant, {
      userIds: [r.student_id],
      moduleId: 'hostel',
      title: `Your room swap was ${next}`,
      body: d.accept ? 'The other resident accepted. A warden decides next.' : 'The other resident declined, so the request cannot go ahead.',
      link: '/m/hostel/requests',
    })
    return { id: r.id, peerStatus: next }
  })
}

export async function cancelRoomRequest(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') throw new HostelError(403, 'forbidden', 'not permitted')
  const d = cancelRoomRequestSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [r] = (await tx.execute(sql`select id, status from hostel_room_requests where id = ${d.requestId} and student_id = ${actor.id} for update`)).rows as { id: string; status: string }[]
    if (!r) throw new HostelError(404, 'no_such_request', 'no such request')
    if (r.status !== 'requested') throw new HostelError(409, 'already_decided', 'this request is already decided')
    await tx.execute(sql`update hostel_room_requests set status = 'cancelled' where id = ${r.id}`)
    return { id: r.id, status: 'cancelled' }
  })
}

export interface RoomRequestRow {
  id: string
  studentId: string
  name: string | null
  kind: string
  /** Hidden from the other resident of a swap: it is the requester's own business. */
  reason: string | null
  status: string
  peerName: string | null
  peerStatus: string | null
  asPeer: boolean
  fromRoom: string
  wantsRoom: string | null
  decisionReason: string | null
  createdAt: string
}

/** Wardens: the open queue, then the latest decided. A resident: their own requests, and swaps asked of them. */
export async function listRoomRequests(actor: Actor): Promise<RoomRequestRow[]> {
  const tenant = tenantOf(actor)
  const student = actor.role === 'student'
  if (!student) requireWarden(actor)
  return withTenant(tenant, async (tx) => {
    const inScope = student ? sql`true` : studentSql(await requireScope(tx, tenant, actor), sql.raw('q.student_id'))
    return (await tx.execute(sql`
      select q.id, q.student_id as "studentId", u.name, q.kind,
             case when ${student} and q.student_id <> ${actor.id} then null else q.reason end as reason,
             q.status, pu.name as "peerName", q.peer_status as "peerStatus",
             (q.peer_id = ${actor.id}) as "asPeer",
             fb.code || '-' || fr.number as "fromRoom",
             case when pr.id is null then null else pb.code || '-' || pr.number end as "wantsRoom",
             q.decision_reason as "decisionReason", q.created_at::text as "createdAt"
        from hostel_room_requests q
        join users u on u.id = q.student_id
        join hostel_allocations fa on fa.id = q.from_allocation_id join hostel_rooms fr on fr.id = fa.room_id join hostel_blocks fb on fb.id = fr.block_id
        left join users pu on pu.id = q.peer_id
        left join hostel_rooms pr on pr.id = q.preferred_room_id left join hostel_blocks pb on pb.id = pr.block_id
       where ${student ? sql`(q.student_id = ${actor.id} or q.peer_id = ${actor.id})` : inScope}
       order by (q.status = 'requested') desc, q.created_at desc limit 100`)).rows as unknown as RoomRequestRow[]
  })
}

/**
 * A warden decides. Approving a change moves the resident to the bed named (or the one asked for); approving a swap,
 * once the other resident has accepted, moves both. Vacating and allocating share this transaction, so a refused bed
 * leaves everybody where they were, and Fees' bed charges follow the move as they do when a warden does it by hand.
 */
export async function decideRoomRequest(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = decideRoomRequestSchema.parse(input)
  if (d.decision === 'refused' && (d.reason ?? '').length < 5) throw new HostelError(400, 'reason_needed', 'say why, in at least five characters')
  const billed = await feesOn(tenant)

  return withTenant(tenant, async (tx) => {
    const [q] = (await tx.execute(sql`
      select id, student_id, kind, status, peer_status, peer_id, from_allocation_id, peer_allocation_id, preferred_room_id
        from hostel_room_requests where id = ${d.requestId} for update`)).rows as {
      id: string; student_id: string; kind: string; status: string; peer_status: string | null; peer_id: string | null
      from_allocation_id: string; peer_allocation_id: string | null; preferred_room_id: string | null
    }[]
    if (!q) throw new HostelError(404, 'no_such_request', 'no such request')
    await assertStudentInScope(tx, tenant, actor, q.student_id)
    if (q.peer_id && d.decision === 'approved') await assertStudentInScope(tx, tenant, actor, q.peer_id)
    if (q.status !== 'requested') throw new HostelError(409, 'already_decided', 'this request is already decided')

    if (d.decision === 'approved') {
      const on = d.on ?? (await localToday(tx, tenant))
      if (q.kind === 'swap') {
        if (q.peer_status === 'pending') throw new HostelError(409, 'peer_pending', 'the other resident has not answered yet')
        if (q.peer_status === 'declined') throw new HostelError(409, 'peer_declined', 'the other resident declined')
      }
      const roomId = d.roomId ?? q.preferred_room_id
      if (q.kind === 'change' && !roomId) throw new HostelError(400, 'room_needed', 'name the room to move to')

      // Both beds still as they were when asked: someone may have been moved meanwhile.
      const ids = [q.from_allocation_id, ...(q.kind === 'swap' ? [q.peer_allocation_id!] : [])]
      const beds = (await tx.execute(sql`
        select id, room_id, student_id, vacated_on from hostel_allocations where id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) order by id for update`)).rows as {
        id: string; room_id: string; student_id: string; vacated_on: string | null
      }[]
      if (beds.length !== ids.length || beds.some((b) => b.vacated_on)) throw new HostelError(409, 'allocation_changed', 'a resident has been moved since this was asked')
      const mine = beds.find((b) => b.id === q.from_allocation_id)!
      const theirs = beds.find((b) => b.id === q.peer_allocation_id)

      try {
        if (q.kind === 'change') {
          await vacateWithin(tx, tenant, actor, { allocationId: mine.id, vacatedOn: on, reason: 'room change request approved' }, billed)
          await allocateWithin(tx, tenant, actor, { roomId: roomId!, studentId: mine.student_id, allocatedOn: on }, billed)
        } else {
          await vacateWithin(tx, tenant, actor, { allocationId: mine.id, vacatedOn: on, reason: 'room swap request approved' }, billed)
          await vacateWithin(tx, tenant, actor, { allocationId: theirs!.id, vacatedOn: on, reason: 'room swap request approved' }, billed)
          await allocateWithin(tx, tenant, actor, { roomId: theirs!.room_id, studentId: mine.student_id, allocatedOn: on }, billed)
          await allocateWithin(tx, tenant, actor, { roomId: mine.room_id, studentId: theirs!.student_id, allocatedOn: on }, billed)
        }
      } catch (e) {
        const c = (e as { cause?: { code?: string; message?: string } }).cause
        if (c?.code === '23514' && /room is full/.test(c.message ?? '')) throw new HostelError(409, 'room_full', 'that room has no free bed')
        throw e
      }
    }

    await tx.execute(sql`
      update hostel_room_requests set status = ${d.decision}, decided_by = ${actor.id}, decided_at = now(), decision_reason = ${d.reason ?? null}
       where id = ${q.id}`)
    const told = [q.student_id, ...(d.decision === 'approved' && q.peer_id ? [q.peer_id] : [])]
    await notify(tx, tenant, {
      userIds: told,
      moduleId: 'hostel',
      title: `Room request ${d.decision}`,
      body: d.decision === 'approved' ? 'Your room request was approved. Your new bed is under My hostel.' : `Your room request was refused: ${d.reason}`,
      link: '/m/hostel/me',
    })
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.room_request_decided',
      entity: 'hostel_room_requests',
      entityId: q.id,
      reason: d.reason ?? `room ${q.kind} request approved`,
      detail: { studentId: q.student_id, kind: q.kind, decision: d.decision, peerId: q.peer_id },
    })
    return { id: q.id, status: d.decision }
  })
}

// --- the condition checklist and the damage charge ---------------------------

/** One line of the room's condition for a resident's stay, at check-in or check-out. */
export async function recordCondition(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = recordConditionSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [a] = (await tx.execute(sql`select student_id from hostel_allocations where id = ${d.allocationId}`)).rows as { student_id: string }[]
    if (!a) throw new HostelError(404, 'no_such_allocation', 'no such allocation')
    await assertStudentInScope(tx, tenant, actor, a.student_id)
    const [row] = (await tx.execute(sql`
      insert into hostel_condition_checks (institution_id, allocation_id, student_id, phase, item, condition, note, recorded_by)
      values (${tenant}, ${d.allocationId}, ${a.student_id}, ${d.phase}, ${d.item}, ${d.condition}, ${d.note ?? null}, ${actor.id})
      on conflict do nothing
      returning id, phase, item, condition`)).rows as { id: string }[]
    if (!row) throw new HostelError(409, 'condition_exists', 'that item is already recorded for this stay and phase')
    return row
  })
}

export interface ConditionRow {
  id: string
  phase: string
  item: string
  condition: string
  note: string | null
  checkInCondition: string | null
  damagePaise: number | null
}

/** The checklist of one stay; a resident sees only their own. Check-out lines carry what the item was at check-in. */
export async function listConditions(actor: Actor, q: { allocationId: string }): Promise<ConditionRow[]> {
  const tenant = tenantOf(actor)
  const student = actor.role === 'student'
  if (!student) requireWarden(actor)
  const allocationId = z.uuid().parse(q.allocationId)
  return withTenant(tenant, async (tx) => {
    const [a] = (await tx.execute(sql`select student_id from hostel_allocations where id = ${allocationId}`)).rows as { student_id: string }[]
    if (!a || (student && a.student_id !== actor.id)) throw new HostelError(403, 'forbidden', 'not permitted')
    if (!student) await assertStudentInScope(tx, tenant, actor, a.student_id)
    return (await tx.execute(sql`
      select c.id, c.phase, c.item, c.condition, c.note, i.condition as "checkInCondition", c.damage_paise::int as "damagePaise"
        from hostel_condition_checks c
        left join hostel_condition_checks i on i.allocation_id = c.allocation_id and i.phase = 'check_in' and lower(i.item) = lower(c.item) and c.phase = 'check_out'
       where c.allocation_id = ${allocationId} order by c.phase desc, c.item`)).rows as unknown as ConditionRow[]
  })
}

/**
 * A damaged item at check-out is charged to the student's fee account by an administrator, with a reason that is
 * audited. Once per line: the line is locked and stamped, and Fees refuses a second charge for the same source (D1385).
 */
export async function chargeDamage(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = chargeDamageSchema.parse(input)
  const amountPaise = parseRupeesToPaise(d.amount)
  if (amountPaise === null || amountPaise <= 0) throw new HostelError(400, 'bad_amount', 'enter the amount in rupees, more than nothing')
  if (amountPaise > DAMAGE_CONFIRM_PAISE && !d.confirm) {
    throw new HostelError(409, 'confirm_needed', `a charge above ${formatPaise(DAMAGE_CONFIRM_PAISE)} needs your confirmation: tick the box to charge ${formatPaise(amountPaise)}`)
  }
  if (!(await feesOn(tenant))) throw new HostelError(409, 'fees_not_enabled', 'a damage charge needs the Fees module')

  return withTenant(tenant, async (tx) => {
    const [c] = (await tx.execute(sql`
      select id, student_id, item, condition, phase, damage_charged_at from hostel_condition_checks where id = ${d.checkId} for update`)).rows as {
      id: string; student_id: string; item: string; condition: string; phase: string; damage_charged_at: string | null
    }[]
    if (!c) throw new HostelError(404, 'no_such_check', 'no such checklist line')
    if (c.condition !== 'damaged' || c.phase !== 'check_out') throw new HostelError(400, 'not_damaged', 'only an item found damaged at check-out is charged')
    if (c.damage_charged_at) throw new HostelError(409, 'already_charged', 'this item has been charged already')
    const term = await termOnWithin(tx, d.on ?? (await localToday(tx, tenant)))
    if (!term) throw new HostelError(409, 'no_term', 'no term covers that day, so there is no fee account to charge')
    const charge = await chargeStudentWithin(tx, tenant, actor.id, {
      studentId: c.student_id,
      termId: term.id,
      label: `Hostel damage: ${c.item}`,
      amountPaise,
      sourceModule: MODULE,
      sourceId: `damage:${c.id}`,
    })
    await tx.execute(sql`
      update hostel_condition_checks set damage_paise = ${amountPaise}, damage_reason = ${d.reason}, damage_charged_by = ${actor.id}, damage_charged_at = now() where id = ${c.id}`)
    await notify(tx, tenant, {
      userIds: [c.student_id],
      moduleId: 'hostel',
      title: 'A hostel damage charge',
      body: `${c.item} was found damaged at check-out and has been charged to your fee account.`,
      link: '/m/hostel/me',
    })
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.damage_charged',
      entity: 'hostel_condition_checks',
      entityId: c.id,
      reason: d.reason,
      detail: { studentId: c.student_id, item: c.item, amountPaise, chargeId: charge.id },
    })
    return { checkId: c.id, chargeId: charge.id, amountPaise, notice: 'Charged. It is billed on the next invoice.' }
  })
}

/**
 * An administrator takes back a damage charge not yet on an invoice: the charge is cancelled in Fees (its source is
 * `damage:<line>`), the line is released so it can be charged again, and the reason is audited. Once invoiced, the way
 * back is a credit note in Fees.
 */
export async function cancelDamage(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = cancelDamageSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const [c] = (await tx.execute(sql`
      select id, student_id, item, damage_paise::int as paise, damage_charged_at from hostel_condition_checks where id = ${d.checkId} for update`)).rows as {
      id: string; student_id: string; item: string; paise: number | null; damage_charged_at: string | null
    }[]
    if (!c) throw new HostelError(404, 'no_such_check', 'no such checklist line')
    if (!c.damage_charged_at) throw new HostelError(409, 'not_charged', 'this item has no damage charge to cancel')
    const [live] = (await tx.execute(sql`
      select invoiced_at is not null as invoiced from fee_student_charges
       where source_module = 'hostel' and source_id = ${'damage:' + c.id} and cancelled_at is null`)).rows as { invoiced: boolean }[]
    if (live?.invoiced) throw new HostelError(409, 'charge_invoiced', 'that charge is on an invoice; issue a credit note in Fees instead')
    await cancelChargeForSourceWithin(tx, MODULE, `damage:${c.id}`, d.reason)
    await tx.execute(sql`
      update hostel_condition_checks set damage_paise = null, damage_reason = null, damage_charged_by = null, damage_charged_at = null where id = ${c.id}`)
    await notify(tx, tenant, {
      userIds: [c.student_id],
      moduleId: 'hostel',
      title: 'A hostel damage charge was withdrawn',
      body: `The damage charge for ${c.item} was withdrawn from your fee account.`,
      link: '/m/hostel/me',
    })
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.damage_cancelled',
      entity: 'hostel_condition_checks',
      entityId: c.id,
      reason: d.reason,
      detail: { studentId: c.student_id, item: c.item, amountPaise: c.paise },
    })
    return { checkId: c.id, notice: 'The charge is withdrawn.' }
  })
}

/** Rooms with a free bed, as picker options: a resident choosing where to ask to move sees numbers and free beds, never who lives there. */
export async function freeRoomChoices(actor: Actor): Promise<{ value: string; label: string }[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) =>
    (
      (await tx.execute(sql`
        select r.id, b.code || '-' || r.number as label, r.capacity - count(a.id)::int as free
          from hostel_rooms r join hostel_blocks b on b.id = r.block_id
          left join hostel_allocations a on a.room_id = r.id and a.vacated_on is null
         group by r.id, b.code, r.number, r.capacity having r.capacity - count(a.id) > 0
         order by b.code, r.number`)).rows as { id: string; label: string; free: number }[]
    ).map((r) => ({ value: r.id, label: `${r.label}, ${r.free} free` })),
  )
}

/** Damaged check-out lines nobody has charged yet (or, with `charged`, those charged), for the administrator's forms. */
export async function damagedLines(actor: Actor, charged = false): Promise<{ value: string; label: string }[]> {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) =>
    (
      (await tx.execute(sql`
        select c.id, u.name, c.item from hostel_condition_checks c join users u on u.id = c.student_id
         where c.condition = 'damaged' and c.phase = 'check_out' and (c.damage_charged_at is not null) = ${charged} order by c.created_at desc limit 100`)).rows as { id: string; name: string | null; item: string }[]
    ).map((r) => ({ value: r.id, label: `${r.name ?? 'Resident'}: ${r.item}` })),
  )
}
