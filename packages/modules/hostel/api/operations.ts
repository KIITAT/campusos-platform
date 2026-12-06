import { and, asc, desc, eq, gte, isNull, lte, sql } from 'drizzle-orm'
import { audit, users, withTenant } from '@campusos/db'
import { formatPaise, parseRupeesToPaise } from '@campusos/money'
import { chargeStayWithin, endStayWithin, localToday, termChoicesWithin, termOnWithin, type Stay } from '@campusos/module-fees/api'
import { manifest as feesManifest } from '@campusos/module-fees/manifest'
import { terms } from '@campusos/module-academic/schema'
import {
  cursorColumn,
  finishPage,
  keyset,
  moduleEnabled,
  orderKeys,
  readPage,
  searchAny,
  viewsOnBehalf,
  type Page,
  type SortSpec,
  type Role,
  type ViewerScope,
} from '@campusos/module-framework'
import { manifest as attendanceManifest } from '@campusos/module-attendance/manifest'
import { manifest as hostelManifest } from '../manifest'
import { allocations, blocks, checkIns, leaves, rooms, visitors } from '../schema'
import { endMessWithin, lockStudent as lockMessStudent } from './mess'
import { localParts, nightOf, zoneIn } from './clock'
import { derivePresence } from './presence-rules'
import { assertBlockInScope, assertStudentInScope, blockSql, requireScope, requireUnrestricted, scopeSql } from './scope'
import { loadFacts } from './presence'
import {
  ROLL_CALL_WINDOW_SECONDS,
  decodeQr,
  rollCallKey,
  rollCallQr,
  rollCallSecret,
  verifyToken,
  type RollCallMode,
} from './rollcall'
import {
  addRoomsSchema,
  allocateSchema,
  chargeTermSchema,
  createBlockSchema,
  grantLeaveSchema,
  markSchema,
  scanSchema,
  setRoomFeeSchema,
  vacateSchema,
  visitorInSchema,
  visitorOutSchema,
  type MyHostel,
  type RollCall,
  type RoomRow,
  type VisitorRow,
} from './schemas'

const MODULE = 'hostel'

export interface Actor extends ViewerScope {
  id: string
  email?: string | null
  role: Role
  institutionId: string | null
}

export class HostelError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

export const tenantOf = (actor: Actor): string => {
  if (!actor.institutionId) {
    throw new HostelError(400, 'no_institution', 'no institution for this session')
  }
  return actor.institutionId
}

/** The warden's desk, plus the administrators above it. */
const isWarden = (r: Role) =>
  r === 'hostel_staff' || r === 'institution_admin' || r === 'super_admin'

export const requireWarden = (actor: Actor) => {
  const tenant = tenantOf(actor)
  if (!isWarden(actor.role)) throw new HostelError(403, 'forbidden', 'not permitted')
  return tenant
}

/**
 * The price of a bed and billing a term are the office's, not the warden's
 * (LOW-11, decision 579). Blocks, rooms and who sleeps where stay with the
 * warden's desk.
 */
export const requireAdmin = (actor: Actor) => {
  const tenant = tenantOf(actor)
  if (actor.role !== 'institution_admin' && actor.role !== 'super_admin') {
    throw new HostelError(403, 'forbidden', 'only an administrator may set hostel fees or bill a term')
  }
  return tenant
}

/** Whether beds are charged through the student's fee account here. */
export const feesOn = (institutionId: string) =>
  moduleEnabled([hostelManifest, attendanceManifest, feesManifest], 'fees', institutionId)

interface Priced {
  blockCode: string
  number: string
  termFeePaise: number
}

/** One allocation, as a stay the fee account can charge (ACC-28). */
const stayOf = (a: { id: string; studentId: string; allocatedOn: string; vacatedOn: string | null }, room: Priced): Stay => ({
  sourceModule: MODULE,
  stayId: a.id,
  studentId: a.studentId,
  label: `Hostel ${room.blockCode}-${room.number}`,
  termFeePaise: room.termFeePaise,
  from: a.allocatedOn,
  until: a.vacatedOn,
})

/** The room's name and fee, or null when it is not charged. */
async function roomPrice(tx: Tx, roomId: string, unpriced = false): Promise<Priced | null> {
  const [r] = await tx
    .select({ blockCode: blocks.code, number: rooms.number, termFeePaise: rooms.termFeePaise })
    .from(rooms)
    .innerJoin(blocks, eq(blocks.id, rooms.blockId))
    .where(eq(rooms.id, roomId))
  // `unpriced`: the room's name even with no fee, for ending a stay already charged.
  return r && (r.termFeePaise || unpriced) ? { blockCode: r.blockCode, number: r.number, termFeePaise: r.termFeePaise ?? 0 } : null
}

const invoicedNotice = (codes: string[]) =>
  codes.length ? ` Already invoiced for ${codes.join(', ')}: an administrator can issue a credit note in Fees → Student charges.` : ''

/** The institution's own day (not the server's UTC date): allocation, roll call and leave must agree on it. */
const dayOf = (tenant: string) => withTenant(tenant, (tx) => localToday(tx, tenant))

/**
 * The soft dependency, in one function.
 *
 * Only these two manifests are passed, not the app's registry: a module cannot
 * import the registry without a cycle, and it does not need to -- it depends on
 * the Attendance package already, so it can name the manifest directly.
 */
export async function rollCallMode(institutionId: string): Promise<RollCallMode> {
  const on = await moduleEnabled(
    [hostelManifest, attendanceManifest],
    'attendance',
    institutionId,
  )
  return on ? 'scan' : 'manual'
}

// --- inventory -------------------------------------------------------------

export async function createBlock(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = createBlockSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    await requireUnrestricted(tx, tenant, actor)
    const [row] = await tx
      .insert(blocks)
      .values({
        institutionId: tenant,
        code: d.code,
        name: d.name,
        kind: d.kind,
        wardenUserId: d.wardenUserId ?? null,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) throw new HostelError(409, 'exists', 'that block code is already in use')
    return row
  })
}

export async function addRooms(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = addRoomsSchema.parse(input)

  const unique = [...new Set(d.numbers)]
  if (unique.length !== d.numbers.length) {
    throw new HostelError(400, 'duplicate_number', 'that list repeats a room number')
  }

  return withTenant(tenant, async (tx) => {
    await requireUnrestricted(tx, tenant, actor)
    const [block] = await tx.select().from(blocks).where(eq(blocks.id, d.blockId))
    if (!block) throw new HostelError(404, 'no_such_block', 'no such block')

    const rows = await tx
      .insert(rooms)
      .values(
        unique.map((number) => ({
          institutionId: tenant,
          blockId: d.blockId,
          number,
          floor: d.floor,
          capacity: d.capacity,
        })),
      )
      .onConflictDoNothing()
      .returning()

    if (rows.length !== unique.length) {
      throw new HostelError(409, 'room_exists', 'one of those room numbers already exists')
    }
    return rows
  })
}

export async function listRooms(actor: Actor, blockId?: string): Promise<RoomRow[]> {
  const tenant = requireWarden(actor)

  return withTenant(tenant, async (tx): Promise<RoomRow[]> => {
    const scope = await requireScope(tx, tenant, actor)
    const inScope = scopeSql(scope, rooms.blockId, rooms.floor)
    const roomRows = await tx
      .select({
        id: rooms.id,
        blockId: rooms.blockId,
        blockCode: blocks.code,
        number: rooms.number,
        floor: rooms.floor,
        capacity: rooms.capacity,
        termFeePaise: rooms.termFeePaise,
      })
      .from(rooms)
      .innerJoin(blocks, eq(blocks.id, rooms.blockId))
      .where(and(blockId ? eq(rooms.blockId, blockId) : undefined, inScope))
      .orderBy(asc(blocks.code), asc(rooms.floor), asc(rooms.number))

    const living = await tx
      .select({
        allocationId: allocations.id,
        roomId: allocations.roomId,
        studentId: allocations.studentId,
        allocatedOn: allocations.allocatedOn,
        name: users.name,
        email: users.email,
      })
      .from(allocations)
      .innerJoin(users, eq(users.id, allocations.studentId))
      .innerJoin(rooms, eq(rooms.id, allocations.roomId))
      .where(and(isNull(allocations.vacatedOn), inScope))

    const byRoom = new Map<string, typeof living>()
    for (const a of living) {
      byRoom.set(a.roomId, [...(byRoom.get(a.roomId) ?? []), a])
    }

    return roomRows.map((r) => {
      const residents = byRoom.get(r.id) ?? []
      return {
        ...r,
        occupied: residents.length,
        residents: residents.map((a) => ({
          allocationId: a.allocationId,
          studentId: a.studentId,
          name: a.name,
          email: a.email,
          allocatedOn: a.allocatedOn,
        })),
      }
    })
  })
}

export async function listBlocks(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    // Page loaders call this for every role; only the warden's desk is narrowed (D1351).
    const scope = actor.role === 'hostel_staff' ? await requireScope(tx, tenant, actor) : null
    return tx
      .select({
        id: blocks.id,
        code: blocks.code,
        name: blocks.name,
        kind: blocks.kind,
        wardenUserId: blocks.wardenUserId,
      })
      .from(blocks)
      .where(scope ? blockSql(scope, blocks.id) : undefined)
      .orderBy(asc(blocks.code))
  })
}

// --- residence -------------------------------------------------------------

export async function allocate(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = allocateSchema.parse(input)
  const billed = await feesOn(tenant)
  return withTenant(tenant, (tx) => allocateWithin(tx, tenant, actor, d, billed))
}

/** The bed and its fee in the caller's transaction, so a move can vacate and allocate as one (P2-22d). */
export async function allocateWithin(
  tx: Tx,
  tenant: string,
  actor: Actor,
  d: { roomId: string; studentId: string; allocatedOn?: string | null | undefined },
  billed: boolean,
) {
  {
    const [student] = await tx
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, d.studentId))
    if (!student) throw new HostelError(404, 'no_such_student', 'no such student')
    if (student.role !== 'student') {
      throw new HostelError(400, 'not_a_student', 'only students are allocated beds')
    }

    const [open] = await tx
      .select({ id: allocations.id })
      .from(allocations)
      .where(and(eq(allocations.studentId, d.studentId), isNull(allocations.vacatedOn)))
    if (open) {
      throw new HostelError(
        409,
        'already_allocated',
        'that student already has a bed; vacate it first',
      )
    }

    if (actor.role === 'hostel_staff') {
      const [r] = await tx.select({ blockId: rooms.blockId, floor: rooms.floor }).from(rooms).where(eq(rooms.id, d.roomId))
      if (!r) throw new HostelError(404, 'no_such_room', 'no such room')
      await assertBlockInScope(tx, tenant, actor, r.blockId, r.floor)
    }
    const [row] = await tx
      .insert(allocations)
      .values({
        institutionId: tenant,
        roomId: d.roomId,
        studentId: d.studentId,
        allocatedOn: d.allocatedOn ?? (await localToday(tx, tenant)),
        allocatedBy: actor.id,
      })
      .returning()

    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.allocated',
      entity: 'hostel_allocations',
      entityId: row!.id,
      reason: 'allocated a bed',
      detail: { studentId: row!.studentId, roomId: row!.roomId, allocatedOn: row!.allocatedOn },
    })

    // The bed and its fee land together or not at all (ACC-28, decision 577).
    const price = billed ? await roomPrice(tx, row!.roomId) : null
    const term = price ? await termOnWithin(tx, row!.allocatedOn) : null
    if (price && term) await chargeStayWithin(tx, tenant, actor.id, stayOf(row!, price), term.id)
    return row!
  }
}

/**
 * Vacating is audited: a bed changing hands mid-term is a decision somebody
 * made, and "why was I moved" is asked often enough to be worth answering.
 */
export async function vacate(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = vacateSchema.parse(input)
  const billed = await feesOn(tenant)
  return withTenant(tenant, async (tx) => {
    // The student's mess lock before the term locks vacateWithin and the plan's end take, as a rebate posting takes them (no deadlock).
    const [bed] = await tx.select({ studentId: allocations.studentId }).from(allocations).where(eq(allocations.id, d.allocationId))
    if (bed) await lockMessStudent(tx, bed.studentId)
    const row = await vacateWithin(tx, tenant, actor, d, billed)
    // A resident with no bed left has no mess plan either (NEW-361). A move to another bed goes through vacateWithin and keeps it.
    const [still] = (await tx.execute(sql`select 1 from hostel_allocations where student_id = ${row.studentId} and vacated_on is null limit 1`)).rows
    if (!still) await endMessWithin(tx, tenant, actor, row.studentId, row.vacatedOn, billed, false)
    return row
  })
}

/** The vacate in the caller's transaction (P2-22d). */
export async function vacateWithin(
  tx: Tx,
  tenant: string,
  actor: Actor,
  d: { allocationId: string; reason: string; vacatedOn?: string | null | undefined },
  billed: boolean,
) {
  {
    const [row] = await tx
      .select()
      .from(allocations)
      .where(eq(allocations.id, d.allocationId))
      // Locked, so a swap or a second vacate of the same bed takes its turn and is then refused below (NEW-363).
      .for('update')
    if (!row) throw new HostelError(404, 'no_such_allocation', 'no such allocation')
    if (actor.role === 'hostel_staff') {
      const [r] = await tx.select({ blockId: rooms.blockId, floor: rooms.floor }).from(rooms).where(eq(rooms.id, row.roomId))
      await assertBlockInScope(tx, tenant, actor, r!.blockId, r!.floor)
    }
    if (row.vacatedOn) throw new HostelError(409, 'already_vacated', 'already vacated')

    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.vacated',
      entity: 'hostel_allocations',
      entityId: row.id,
      reason: d.reason,
      detail: { studentId: row.studentId, roomId: row.roomId, since: row.allocatedOn },
    })

    const [updated] = await tx
      .update(allocations)
      .set({ vacatedOn: d.vacatedOn ?? (await localToday(tx, tenant)) })
      .where(and(eq(allocations.id, d.allocationId), isNull(allocations.vacatedOn)))
      .returning()
    if (!updated) throw new HostelError(409, 'already_vacated', 'already vacated')

    // Charges not yet invoiced shrink to the nights used (ACC-28, decision 575),
    // each at the fee it was raised at, so a changed or cleared tariff does not matter.
    const price = billed ? await roomPrice(tx, updated!.roomId, true) : null
    const invoiced = price
      ? (await endStayWithin(tx, tenant, actor.id, { ...stayOf(updated!, price), until: updated!.vacatedOn! })).invoiced
      : []
    return { ...updated!, invoiced, notice: `Vacated.${invoicedNotice(invoiced)}`, ...(invoiced.length > 0 ? { link: '/m/fees/student-charges' } : {}) }
  }
}

// --- hostel fees (ACC-28, decisions 576, 577) ---------------------------------

/** Whether the fee forms apply here, and the terms they bill. */
export async function feeChoices(actor: Actor) {
  const tenant = requireWarden(actor)
  if (!(await feesOn(tenant))) return { on: false, terms: [] as { value: string; label: string }[] }
  return { on: true, terms: await withTenant(tenant, (tx) => termChoicesWithin(tx)) }
}

export async function setRoomFee(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = setRoomFeeSchema.parse(input)
  const termFeePaise = d.termFee === '' ? null : parseRupeesToPaise(d.termFee)
  if (d.termFee !== '' && (termFeePaise === null || termFeePaise <= 0)) {
    throw new HostelError(400, 'bad_amount', 'enter the fee in rupees, more than nothing, or leave it empty')
  }

  return withTenant(tenant, async (tx) => {
    const [block] = await tx.select().from(blocks).where(eq(blocks.id, d.blockId))
    if (!block) throw new HostelError(404, 'no_such_block', 'no such block')
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'hostel.room_fee_set',
      entity: 'hostel_rooms',
      entityId: block.id,
      reason: d.reason,
      detail: { blockId: block.id, capacity: d.capacity ?? null, termFeePaise },
    })
    const changed = await tx
      .update(rooms)
      .set({ termFeePaise })
      .where(and(eq(rooms.blockId, block.id), d.capacity ? eq(rooms.capacity, d.capacity) : undefined))
      .returning({ id: rooms.id })
    return { rooms: changed.length, termFeePaise, notice: `Fee set on ${changed.length} rooms.` }
  })
}

/**
 * Charge every resident of a term who has no charge for it yet: residents who
 * stayed on from last term, and anyone allocated before the fee was set. Safe
 * to repeat; two runs of one term take turns.
 */
export async function chargeTerm(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const d = chargeTermSchema.parse(input)
  if (!(await feesOn(tenant))) throw new HostelError(409, 'fees_not_enabled', 'hostel charges need the Fees module')

  return withTenant(tenant, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'hostel.charge:' + d.termId}, 0))`)
    const [term] = await tx.select().from(terms).where(eq(terms.id, d.termId))
    if (!term) throw new HostelError(404, 'no_such_term', 'no such term')
    const stays = await tx
      .select({
        id: allocations.id,
        studentId: allocations.studentId,
        allocatedOn: allocations.allocatedOn,
        vacatedOn: allocations.vacatedOn,
        blockCode: blocks.code,
        number: rooms.number,
        termFeePaise: rooms.termFeePaise,
      })
      .from(allocations)
      .innerJoin(rooms, eq(rooms.id, allocations.roomId))
      .innerJoin(blocks, eq(blocks.id, rooms.blockId))
      .where(
        and(
          lte(allocations.allocatedOn, term.endsOn),
          sql`(${allocations.vacatedOn} is null or ${allocations.vacatedOn} > ${term.startsOn})`,
          sql`${rooms.termFeePaise} is not null`,
        ),
      )
    let charged = 0
    let alreadyCharged = 0
    let amountPaise = 0
    for (const s of stays) {
      const r = await chargeStayWithin(tx, tenant, actor.id, stayOf(s, { ...s, termFeePaise: s.termFeePaise! }), term.id)
      if (r?.existing) alreadyCharged++
      else if (r) {
        charged++
        amountPaise += r.amountPaise
      }
    }
    return {
      termCode: term.code,
      charged,
      alreadyCharged,
      amountPaise,
      notice: `Charged ${charged} residents ${formatPaise(amountPaise)} for ${term.code}. ${alreadyCharged} already had their charge. Billed on the next invoice.`,
    }
  })
}

export async function grantLeave(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = grantLeaveSchema.parse(input)
  if (d.toOn < d.fromOn) {
    throw new HostelError(400, 'bad_dates', 'leave cannot end before it starts')
  }

  return withTenant(tenant, async (tx) => {
    await assertStudentInScope(tx, tenant, actor, d.studentId)
    const [row] = await tx
      .insert(leaves)
      .values({
        institutionId: tenant,
        studentId: d.studentId,
        fromOn: d.fromOn,
        toOn: d.toOn,
        reason: d.reason,
        approvedBy: actor.id,
      })
      .returning()
    return row!
  })
}

// --- roll call -------------------------------------------------------------

/**
 * The QR for a gate screen, when Attendance is enabled. Refuses rather than
 * silently returning a code nobody can scan when it is not: a blank screen with
 * an explanation beats a QR that does nothing.
 */
export async function rollCallCode(actor: Actor, blockId: string, secret?: string) {
  const tenant = requireWarden(actor)
  await withTenant(tenant, (tx) => assertBlockInScope(tx, tenant, actor, blockId))
  if ((await rollCallMode(tenant)) !== 'scan') {
    throw new HostelError(
      409,
      'attendance_not_enabled',
      'scan roll call needs the Attendance module; take the manual register instead',
    )
  }
  return rollCallQr(secret ?? rollCallSecret(tenant), blockId, await dayOf(tenant))
}

export async function scanCheckIn(actor: Actor, input: unknown, secret?: string, now = new Date()) {
  const tenant = tenantOf(actor)
  const d = scanSchema.parse(input)
  const night = d.onNight ?? (await dayOf(tenant))

  if ((await rollCallMode(tenant)) !== 'scan') {
    throw new HostelError(
      409,
      'attendance_not_enabled',
      'scan roll call needs the Attendance module',
    )
  }

  const presented = decodeQr(d.code)
  if (!presented) throw new HostelError(400, 'malformed_code', 'that code is not readable')
  if (presented.sessionId !== rollCallKey(d.blockId, night)) {
    throw new HostelError(400, 'wrong_block', 'that code belongs to another block or night')
  }

  const verdict = verifyToken(
    secret ?? rollCallSecret(tenant),
    presented.sessionId,
    ROLL_CALL_WINDOW_SECONDS,
    presented,
  )
  if (verdict !== 'ok') {
    throw new HostelError(409, verdict === 'stale' ? 'stale_code' : 'invalid_code', 'that code is no longer valid')
  }

  return recordNight(tenant, {
    blockId: d.blockId,
    studentId: actor.id,
    onNight: night,
    status: 'present',
    method: 'scan',
    note: null,
    recordedBy: actor.id,
    now,
  })
}

/** The manual register: a warden ticking names off a list. */
export async function mark(actor: Actor, input: unknown, now = new Date()) {
  const tenant = requireWarden(actor)
  const d = markSchema.parse(input)
  await withTenant(tenant, (tx) => assertStudentInScope(tx, tenant, actor, d.studentId))
  return recordNight(tenant, {
    blockId: d.blockId,
    studentId: d.studentId,
    onNight: d.onNight ?? (await dayOf(tenant)),
    status: d.status,
    method: 'manual',
    note: d.note ?? null,
    recordedBy: actor.id,
    now,
  })
}

async function recordNight(
  tenant: string,
  v: {
    blockId: string
    studentId: string
    onNight: string
    status: 'present' | 'absent' | 'on_leave'
    method: 'scan' | 'manual'
    note: string | null
    recordedBy: string
    now: Date
  },
) {
  const { now, ...fields } = v
  return withTenant(tenant, async (tx) => {
    const zone = await zoneIn(tx, tenant)
    // Noon of the night's own date: a mark stamped on a date before noon belongs to the night before (NEW-231).
    const noon = sql`((${checkIns.onNight} + time '12:00') at time zone ${zone})`
    // The trigger refuses this too; asking first answers a scan with a reason
    // rather than a server error (NEW-20, decision 580).
    const [lives] = await tx
      .select({ id: allocations.id })
      .from(allocations)
      .innerJoin(rooms, eq(rooms.id, allocations.roomId))
      .where(
        and(
          eq(allocations.studentId, v.studentId),
          eq(rooms.blockId, v.blockId),
          lte(allocations.allocatedOn, v.onNight),
          sql`(${allocations.vacatedOn} is null or ${allocations.vacatedOn} > ${v.onNight})`,
        ),
      )
      .limit(1)
    if (!lives) {
      throw new HostelError(409, 'not_resident', `that student was not resident in this block on ${v.onNight}`)
    }
    const [before] = await tx.select().from(checkIns).where(and(eq(checkIns.studentId, v.studentId), eq(checkIns.onNight, v.onNight)))
    const [row] = await tx
      .insert(checkIns)
      .values({ institutionId: tenant, ...fields, recordedAt: now })
      .onConflictDoUpdate({
        target: [checkIns.studentId, checkIns.onNight],
        // A scan cannot overwrite a warden's manual decision: the register is
        // the record of last resort. A manual mark may always correct a scan.
        set: {
          status: v.status,
          method: v.method,
          note: v.note,
          recordedBy: v.recordedBy,
          recordedAt: now,
        },
        // A scan after noon also replaces a warden's mark from before noon: that mark was the late return of the
        // night before, stamped on this date, and must not shut the new night's check-in (review HIGH 2).
        setWhere: sql`${checkIns.method} <> 'manual' or excluded.method = 'manual' or (${checkIns.recordedAt} < ${noon} and excluded.recorded_at >= ${noon})`,
      })
      .returning()
    if (!row) {
      throw new HostelError(409, 'already_marked', 'that night is already recorded')
    }
    if (before && before.method === 'manual' && row.method === 'scan') {
      // The warden's mark was the register's only record of a late return; keep it on the timeline (review NOTE).
      await tx.execute(sql`
        insert into hostel_presence_log (institution_id, student_id, at, kind, source, detail)
        values (${tenant}, ${v.studentId}, ${now.toISOString()}::timestamptz, 'manual_mark_replaced', 'hostel',
                ${JSON.stringify({ onNight: v.onNight, status: before.status, recordedAt: before.recordedAt, recordedBy: before.recordedBy })}::jsonb)`)
    }
    return row
  })
}

export async function rollCall(
  actor: Actor,
  blockId: string,
  night?: string,
): Promise<RollCall> {
  const tenant = requireWarden(actor)
  const onNight = night ?? (await dayOf(tenant))
  const mode = await rollCallMode(tenant)

  return withTenant(tenant, async (tx): Promise<RollCall> => {
    const scope = await assertBlockInScope(tx, tenant, actor, blockId)
    const [block] = await tx.select().from(blocks).where(eq(blocks.id, blockId))
    if (!block) throw new HostelError(404, 'no_such_block', 'no such block')

    const residents = await tx
      .select({
        studentId: allocations.studentId,
        name: users.name,
        email: users.email,
        roomNumber: rooms.number,
      })
      .from(allocations)
      .innerJoin(rooms, eq(rooms.id, allocations.roomId))
      .innerJoin(users, eq(users.id, allocations.studentId))
      .where(
        and(
          eq(rooms.blockId, blockId),
          scopeSql(scope, rooms.blockId, rooms.floor),
          lte(allocations.allocatedOn, onNight),
          // Strictly greater: vacating on the 6th means sleeping elsewhere on
          // the night of the 6th. The check-in trigger agrees.
          sql`(${allocations.vacatedOn} is null or ${allocations.vacatedOn} > ${onNight})`,
        ),
      )
      .orderBy(asc(rooms.number), asc(users.name))

    const marked = await tx
      .select({
        studentId: checkIns.studentId,
        status: checkIns.status,
        method: checkIns.method,
        note: checkIns.note,
      })
      .from(checkIns)
      .where(and(eq(checkIns.blockId, blockId), eq(checkIns.onNight, onNight)))

    const onLeaveRows = await tx
      .select({ studentId: leaves.studentId })
      .from(leaves)
      .where(and(lte(leaves.fromOn, onNight), gte(leaves.toOn, onNight)))

    const byStudent = new Map(marked.map((m) => [m.studentId, m]))
    const leaveSet = new Set(onLeaveRows.map((l) => l.studentId))

    const rows = residents.map((r) => {
      const m = byStudent.get(r.studentId)
      return {
        studentId: r.studentId,
        name: r.name,
        email: r.email,
        roomNumber: r.roomNumber,
        status: m?.status ?? null,
        method: m?.method ?? null,
        note: m?.note ?? null,
        onLeave: leaveSet.has(r.studentId),
      }
    })

    return {
      blockId,
      blockCode: block.code,
      onNight,
      mode,
      rows,
      present: rows.filter((r) => r.status === 'present').length,
      absent: rows.filter((r) => r.status === 'absent').length,
      onLeave: rows.filter((r) => r.onLeave || r.status === 'on_leave').length,
      unmarked: rows.filter((r) => r.status === null && !r.onLeave).length,
    }
  })
}

// --- visitors --------------------------------------------------------------

export async function visitorIn(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = visitorInSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    await assertBlockInScope(tx, tenant, actor, d.blockId)
    if (d.studentId) await assertStudentInScope(tx, tenant, actor, d.studentId)
    const [row] = await tx
      .insert(visitors)
      .values({
        institutionId: tenant,
        blockId: d.blockId,
        studentId: d.studentId ?? null,
        name: d.name,
        phone: d.phone ?? null,
        relation: d.relation ?? null,
        purpose: d.purpose ?? null,
        recordedBy: actor.id,
      })
      .returning()
    return row!
  })
}

export async function visitorOut(actor: Actor, input: unknown) {
  const tenant = requireWarden(actor)
  const d = visitorOutSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    const [row] = await tx.select().from(visitors).where(eq(visitors.id, d.visitorId))
    if (!row) throw new HostelError(404, 'no_such_visitor', 'no such visitor')
    await assertBlockInScope(tx, tenant, actor, row.blockId)
    if (row.exitedAt) throw new HostelError(409, 'already_out', 'already signed out')

    const [updated] = await tx
      .update(visitors)
      .set({ exitedAt: new Date() })
      .where(eq(visitors.id, d.visitorId))
      .returning()
    return updated!
  })
}

const VISITOR_SORTS: SortSpec = {
  entered: {
    dir: 'desc',
    keys: [{ sql: sql`${visitors.enteredAt}`, type: 'timestamptz' }, { sql: sql`${visitors.id}`, type: 'uuid' }],
  },
}
export const visitorPage = (req: Request, prefix: string) => readPage(req, prefix, VISITOR_SORTS, 'entered', 50)

/** The gate register, newest first, a page at a time (NEW-66). */
export async function visitorLog(
  actor: Actor,
  blockId?: string,
  openOnly = false,
  page = visitorPage(new Request('https://x/'), ''),
): Promise<Page<VisitorRow>> {
  const tenant = requireWarden(actor)
  const keys = VISITOR_SORTS[page.sort]!.keys

  return withTenant(tenant, async (tx) => {
    // A floor warden sees the register of their block: visitors have no floor (NEW-243).
    const scope = await requireScope(tx, tenant, actor)
    const where = and(
      blockId ? eq(visitors.blockId, blockId) : undefined,
      openOnly ? isNull(visitors.exitedAt) : undefined,
      searchAny(page.q, [sql`${visitors.name}`]),
      blockSql(scope, visitors.blockId),
    )
    const rows = await tx
      .select({
        id: visitors.id,
        name: visitors.name,
        phone: visitors.phone,
        relation: visitors.relation,
        purpose: visitors.purpose,
        studentName: users.name,
        enteredAt: visitors.enteredAt,
        exitedAt: visitors.exitedAt,
        _cursor: cursorColumn(keys),
      })
      .from(visitors)
      .leftJoin(users, eq(users.id, visitors.studentId))
      .where(and(where, keyset(keys, page)))
      .orderBy(...orderKeys(keys, page.dir))
      .limit(page.limit + 1)
    const [{ n }] = (await tx.select({ n: sql<number>`count(*)::int` }).from(visitors).where(where)) as [{ n: number }]

    return finishPage(
      rows.map((r) => ({
        ...r,
        enteredAt: r.enteredAt.toISOString(),
        exitedAt: r.exitedAt?.toISOString() ?? null,
      })),
      page,
      Number(n),
    )
  })
}

// --- the student's own view ------------------------------------------------

export async function myHostel(actor: Actor, studentId?: string): Promise<MyHostel> {
  const tenant = tenantOf(actor)
  const target = studentId ?? actor.id
  if (!viewsOnBehalf(actor, target) && !isWarden(actor.role) && target !== actor.id) {
    throw new HostelError(403, 'forbidden', 'not permitted')
  }

  return withTenant(tenant, async (tx): Promise<MyHostel> => {
    // Only the warden's desk is scoped: a guardian or the student keeps the own-record check above.
    if (actor.role === 'hostel_staff' && target !== actor.id) await assertStudentInScope(tx, tenant, actor, target)
    const [mine] = await tx
      .select({
        allocationId: allocations.id,
        roomId: allocations.roomId,
        allocatedOn: allocations.allocatedOn,
        roomNumber: rooms.number,
        floor: rooms.floor,
        blockCode: blocks.code,
        blockName: blocks.name,
      })
      .from(allocations)
      .innerJoin(rooms, eq(rooms.id, allocations.roomId))
      .innerJoin(blocks, eq(blocks.id, rooms.blockId))
      .where(and(eq(allocations.studentId, target), isNull(allocations.vacatedOn)))

    const nights = await tx
      .select({ onNight: checkIns.onNight, status: checkIns.status, method: checkIns.method })
      .from(checkIns)
      .where(eq(checkIns.studentId, target))
      .orderBy(desc(checkIns.onNight))
      .limit(30)

    const upcoming = await tx
      .select({ fromOn: leaves.fromOn, toOn: leaves.toOn, reason: leaves.reason })
      .from(leaves)
      .where(and(eq(leaves.studentId, target), gte(leaves.toOn, await localToday(tx, tenant))))
      .orderBy(asc(leaves.fromOn))

    if (!mine) {
      return {
        allocated: false,
        allocationId: null,
        blockCode: null,
        blockName: null,
        roomNumber: null,
        floor: null,
        roommates: [],
        allocatedOn: null,
        recentNights: nights,
        upcomingLeave: upcoming,
        presence: null,
        policyNotice: PRESENCE_NOTICE,
        roomRequest: await latestRoomRequest(tx, target),
      }
    }

    const roommates = await tx
      .select({ studentId: allocations.studentId, name: users.name })
      .from(allocations)
      .innerJoin(users, eq(users.id, allocations.studentId))
      .where(
        and(
          eq(allocations.roomId, mine.roomId),
          isNull(allocations.vacatedOn),
          sql`${allocations.studentId} <> ${target}`,
        ),
      )

    return {
      allocated: true,
      allocationId: mine.allocationId,
      blockCode: mine.blockCode,
      blockName: mine.blockName,
      roomNumber: mine.roomNumber,
      floor: mine.floor,
      roommates,
      allocatedOn: mine.allocatedOn,
      recentNights: nights,
      upcomingLeave: upcoming,
      presence: await presenceOf(tx, tenant, target),
      policyNotice: PRESENCE_NOTICE,
      roomRequest: await latestRoomRequest(tx, target),
    }
  })
}

async function latestRoomRequest(tx: Tx, studentId: string): Promise<MyHostel['roomRequest']> {
  const [r] = (await tx.execute(sql`
    select id, kind, status, peer_status as "peerStatus", decision_reason as "decisionReason"
      from hostel_room_requests where student_id = ${studentId} order by created_at desc limit 1`)).rows as NonNullable<MyHostel['roomRequest']>[]
  return r ?? null
}

/** What a resident is told about the link between library, class and hostel (NEW-236: counsel to confirm the wording). */
export const PRESENCE_NOTICE =
  'Library and class status is used to avoid false alarms and to tell your guardian when you have not checked in. A parent or guardian, or you if you are 18 or over, can switch this on or off in Consents.'

/** The resident's own status line: consent, and what the hostel currently shows. */
async function presenceOf(tx: Tx, tenant: string, studentId: string): Promise<{ sharing: boolean; status: string; label: string }> {
  const now = new Date()
  const zone = await zoneIn(tx, tenant)
  const night = await nightOf(tx, now, zone)
  const f = (await loadFacts(tx, tenant, [studentId], now, night)).get(studentId)!
  const { time } = await localParts(tx, now, zone)
  const [pol] = (await tx.execute(sql`select curfew_time::text as t from hostel_policy where institution_id = ${tenant}`)).rows as { t: string }[]
  const shown = derivePresence({ ...f, pastCurfew: time >= (pol?.t ?? '21:30:00') })
  return { sharing: f.sharing, status: shown.status, label: shown.label }
}

export type { Tx }
