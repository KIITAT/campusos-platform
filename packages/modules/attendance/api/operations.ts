import { and, eq, isNull, sql } from 'drizzle-orm'
import { audit, users, withTenant } from '@campusos/db'
import { notify } from '@campusos/module-notices/api'
import { assertCanAccessStudent, viewsOnBehalf, type Role, type ViewerScope } from '@campusos/module-framework'
import {
  courses,
  offerings,
  rooms,
  sectionMembers,
  sections,
  slots,
} from '@campusos/module-academic/schema'
import {
  devices,
  offlineCredentials,
  records,
  roomGeofences,
  sessions,
  settings,
} from '../schema'
import {
  approveDeviceSchema,
  closeSessionSchema,
  openSessionSchema,
  overrideSchema,
  registerDeviceSchema,
  scanSchema,
  setGeofenceSchema,
  type Roster,
  type ScanRejectionCode,
} from './schemas'
import {
  currentQr,
  decodeQr,
  distanceM,
  encodeQr,
  newSessionSecret,
  verifyToken,
} from './token'
import { auditAttendance } from './structural-audit'

export interface Actor extends ViewerScope {
  id: string
  email?: string | null
  role: Role
  institutionId: string | null
  /** The request's idempotency key, set by the host. */
  idempotencyKey?: string
}

export class AttendanceError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message)
  }
}

/** A scan rejection is a 409 with a closed-set code the mobile client switches on. */
class ScanRejected extends AttendanceError {
  constructor(code: ScanRejectionCode, message: string, detail?: Record<string, unknown>) {
    super(409, code, message, detail)
  }
}

const DEFAULTS = { defaultRadiusM: 100, tokenWindowSeconds: 7, maxAccuracyM: 200 }

function tenantOf(actor: Actor): string {
  if (!actor.institutionId) {
    throw new AttendanceError(400, 'no_institution', 'no institution for this session')
  }
  return actor.institutionId
}

const canRunSessions = (r: Role) =>
  r === 'faculty' || r === 'hod' || r === 'institution_admin' || r === 'super_admin'

const isAdmin = (r: Role) => r === 'institution_admin' || r === 'super_admin'

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

/** Absent settings row means the defaults, so an untouched institution works. */
async function settingsFor(tx: Tx, institutionId: string) {
  const [row] = await tx.select().from(settings).where(eq(settings.institutionId, institutionId))
  return row ?? { institutionId, ...DEFAULTS }
}

// --- sessions --------------------------------------------------------------

export async function openSession(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!canRunSessions(actor.role)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }
  const { slotId } = openSessionSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${slotId}, 0))`)
    const [slot] = await tx
      .select({ offeringId: slots.offeringId, facultyUserId: offerings.facultyUserId })
      .from(slots)
      .innerJoin(offerings, eq(offerings.id, slots.offeringId))
      .where(eq(slots.id, slotId))
    if (!slot) throw new AttendanceError(404, 'no_such_slot', 'no such timetable slot')

    // Today's meeting may have been changed on the timetable: cancelled, moved
    // to another day, or handed to a substitute -- who may then open it.
    const rules = await rulesOf(tx, tenant)
    const [prepared] = await tx.select({ id: offlineCredentials.id, revokedAt: offlineCredentials.revokedAt }).from(offlineCredentials).where(and(eq(offlineCredentials.slotId, slotId), sql`${offlineCredentials.onDate} = (now() at time zone ${rules.timeZone})::date`))
    if (prepared && !prepared.revokedAt) throw new AttendanceError(409, 'offline_prepared', 'use the prepared offline credential for this occurrence')
    if (prepared) {
      const [held] = await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, prepared.id))
      if (held) throw new AttendanceError(409, 'occurrence_recorded', 'attendance already exists for this occurrence; use its roster for manual corrections')
    }
    const changed = await tx.execute(sql`
      select kind::text as kind, substitute_id, moved_on = (now() at time zone ${rules.timeZone})::date as moved_here
        from academic_class_changes
       where slot_id = ${slotId} and withdrawn_at is null
         and (on_date = (now() at time zone ${rules.timeZone})::date
              or (kind = 'rescheduled' and moved_on = (now() at time zone ${rules.timeZone})::date))
       order by moved_here desc limit 1`)
    const change = changed.rows[0] as { kind: string; substitute_id: string | null; moved_here: boolean | null } | undefined
    if (change?.kind === 'cancelled') throw new AttendanceError(409, 'class_cancelled', 'today’s class was cancelled')
    if (change?.kind === 'rescheduled' && !change.moved_here) {
      throw new AttendanceError(409, 'class_moved', 'today’s class was moved to another day')
    }
    const substitute = change?.kind === 'substitute' ? change.substitute_id : null

    // A lecturer may only open their own class -- or one they are substituting
    // in today. An admin may open any, because someone has to when the
    // lecturer's laptop dies mid-lecture.
    if (!isAdmin(actor.role) && slot.facultyUserId !== actor.id && substitute !== actor.id) {
      throw new AttendanceError(403, 'not_your_class', 'that is not your class')
    }

    try {
      const sessionSettings = await settingsFor(tx, tenant)
      const [row] = await tx
        .insert(sessions)
        .values({
          institutionId: tenant,
          slotId,
          offeringId: slot.offeringId,
          openedBy: actor.id,
          tokenSecret: newSessionSecret(),
          tokenWindowSeconds: sessionSettings.tokenWindowSeconds,
        })
        .returning({ id: sessions.id, openedAt: sessions.openedAt })
      await auditAttendance(tx, actor, tenant, 'attendance.session-opened', 'attendance_sessions', row!.id, 'Opened attendance session', {
        slotId,
        offeringId: slot.offeringId,
        openedAt: row!.openedAt.toISOString(),
      })
      return row!
    } catch (e) {
      if ((e as { cause?: { code?: string } }).cause?.code === '23505') {
        throw new AttendanceError(409, 'already_open', 'a session is already open for this slot')
      }
      throw e
    }
  })
}

export async function closeSession(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!canRunSessions(actor.role)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }
  const { sessionId } = closeSessionSchema.parse(input)

  await withTenant(tenant, async (tx) => {
    const [session] = await tx.select({ openedBy: sessions.openedBy }).from(sessions).where(eq(sessions.id, sessionId)).for('update')
    if (session && !isAdmin(actor.role) && session.openedBy !== actor.id) throw new AttendanceError(403, 'not_your_class', 'that is not your session')
    const closedAt = new Date()
    const [row] = await tx
      .update(sessions)
      .set({ closedAt })
      .where(and(eq(sessions.id, sessionId), isNull(sessions.closedAt)))
      .returning({ id: sessions.id })
    if (!row) throw new AttendanceError(404, 'no_open_session', 'no open session with that id')
    await tellAbsentees(tx, tenant, sessionId)
    await auditAttendance(tx, actor, tenant, 'attendance.session-closed', 'attendance_sessions', row.id, 'Closed attendance session', {
      closedAt: closedAt.toISOString(),
    })
  })
}

/**
 * Tell each student who did not scan, and their guardians, that they were
 * absent, and once more when this absence takes them below the minimum. Runs
 * in the close, so the alert and the close stand or fall together. Not sent
 * for an offline-held session (the scans sync after it) or for a day an
 * excuse covers; a later override does not withdraw an alert already sent.
 */
async function tellAbsentees(tx: Tx, tenant: string, sessionId: string) {
  const rules = await rulesOf(tx, tenant)
  const rows = (await tx.execute(sql`
    select u.id as student_id, coalesce(u.name, u.email) as name, c.code, c.title, cs.opened_at,
           (select count(*)::int from attendance_sessions s where s.offering_id = o.id) as held,
           (select count(*)::int from attendance_records r join attendance_sessions s on s.id = r.session_id
             where s.offering_id = o.id and r.student_id = u.id) as present,
           (select count(*)::int from attendance_sessions s
             where s.offering_id = o.id
               and not exists (select 1 from attendance_records r where r.session_id = s.id and r.student_id = u.id)
               and exists (select 1 from attendance_excuses e where e.student_id = u.id and e.revoked_at is null
                             and (e.offering_id is null or e.offering_id = o.id)
                             and (s.opened_at at time zone ${rules.timeZone})::date between e.from_on and e.to_on)) as excused,
           exists (select 1 from attendance_excuses e where e.student_id = u.id and e.revoked_at is null
                     and (e.offering_id is null or e.offering_id = o.id)
                     and (cs.opened_at at time zone ${rules.timeZone})::date between e.from_on and e.to_on) as excused_now
      from attendance_sessions cs
      join academic_offerings o on o.id = cs.offering_id
      join academic_courses c on c.id = o.course_id
      join academic_section_members m on m.section_id = o.section_id
      join users u on u.id = m.user_id and u.role = 'student'
     where cs.id = ${sessionId}
       and not exists (select 1 from attendance_records r where r.session_id = cs.id and r.student_id = u.id)`)).rows as {
    student_id: string; name: string; code: string; title: string; opened_at: string | Date
    held: number; present: number; excused: number; excused_now: boolean
  }[]
  // ponytail: one notify per absentee (about four queries each); batch if a class passes a few hundred.
  for (const r of rows) {
    const when = new Date(r.opened_at).toLocaleString('en-IN', { timeZone: rules.timeZone, dateStyle: 'medium', timeStyle: 'short' })
    const base = { offering_id: '', code: r.code, title: r.title, teacher: null, term: '', present: r.present }
    const now = line({ ...base, held: r.held, excused: r.excused }, rules)
    const before = line({ ...base, held: r.held - 1, excused: r.excused - (r.excused_now ? 1 : 0) }, rules)
    if (!r.excused_now) {
      await notify(tx, tenant, { userIds: [r.student_id], moduleId: 'attendance', title: `Absent from ${r.code}`, body: `${r.name} was absent from ${r.code} ${r.title} on ${when}.`, link: '/m/attendance/me', alsoGuardians: { link: '/m/parents' } })
    }
    if (now.short && !before.short) {
      const back = Number.isFinite(now.needed) ? ` ${now.needed} classes in a row bring it back to ${rules.minimumPercent}%.` : ''
      await notify(tx, tenant, { userIds: [r.student_id], moduleId: 'attendance', title: `Attendance below ${rules.minimumPercent}% in ${r.code}`, body: `${r.name}'s attendance in ${r.code} ${r.title} is ${now.percent}%.${back}`, link: '/m/attendance/me', alsoGuardians: { link: '/m/parents' } })
    }
  }
}

/**
 * The current QR for a session. The faculty view polls this; every call
 * recomputes rather than reading a stored token, so there is no rotation write
 * and no expiry race.
 */
export async function currentQrFor(actor: Actor, sessionId: string) {
  const tenant = tenantOf(actor)
  if (!canRunSessions(actor.role)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }

  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({ secret: sessions.tokenSecret, closedAt: sessions.closedAt, openedBy: sessions.openedBy, windowSeconds: sessions.tokenWindowSeconds })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
    if (!row) throw new AttendanceError(404, 'no_such_session', 'no such session')
    if (!isAdmin(actor.role) && row.openedBy !== actor.id) throw new AttendanceError(403, 'not_your_class', 'that is not your session')
    if (row.closedAt) throw new AttendanceError(409, 'session_closed', 'session is closed')

    const qr = currentQr(row.secret, sessionId, row.windowSeconds)
    return {
      sessionId,
      qr: encodeQr(qr),
      expiresInMs: qr.expiresInMs,
      windowSeconds: row.windowSeconds,
    }
  })
}

// --- devices ---------------------------------------------------------------

/**
 * A student registers a device. The first one still needs approval: silently
 * trusting whichever handset appeared first would make the binding decorative.
 */
export async function registerDevice(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') {
    throw new AttendanceError(403, 'forbidden', 'only students register a device')
  }
  const data = registerDeviceSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(devices)
      .values({
        institutionId: tenant,
        userId: actor.id,
        deviceHash: data.deviceHash,
        label: data.label ?? null,
      })
      .onConflictDoNothing({ target: [devices.userId, devices.deviceHash] })
      .returning({ id: devices.id, status: devices.status })

    if (row) {
      await auditAttendance(tx, actor, tenant, 'attendance.device-registered', 'attendance_devices', row.id, 'Registered attendance device', {
        studentId: actor.id,
        status: row.status,
        signed: false,
      })
      return row
    }
    // Already known: report its current state rather than creating a duplicate.
    const [existing] = await tx
      .select({ id: devices.id, status: devices.status })
      .from(devices)
      .where(and(eq(devices.userId, actor.id), eq(devices.deviceHash, data.deviceHash)))
    return existing!
  })
}

/**
 * Admin releases a replacement device. Revokes whatever was active first, in
 * the same transaction, because the partial unique index permits only one.
 */
export async function approveDevice(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!isAdmin(actor.role)) throw new AttendanceError(403, 'forbidden', 'not permitted')
  const { deviceId } = approveDeviceSchema.parse(input)

  await withTenant(tenant, async (tx) => {
    const [owner] = await tx.select({ userId: devices.userId }).from(devices).where(eq(devices.id, deviceId))
    if (!owner) throw new AttendanceError(404, 'no_such_device', 'no such device')
    // Lock every device row of the student, in id order, so two approvals for one
    // student run one after the other (neither can leave two devices active).
    const mine = await tx
      .select({ id: devices.id, status: devices.status })
      .from(devices)
      .where(eq(devices.userId, owner.userId))
      .orderBy(devices.id)
      .for('update')
    const target = { userId: owner.userId, status: mine.find((r) => r.id === deviceId)?.status }
    if (!target.status) throw new AttendanceError(404, 'no_such_device', 'no such device')
    // A revoked device was retired by the office: it pairs again as a new device.
    if (target.status === 'revoked') throw new AttendanceError(409, 'device_revoked', 'a revoked device must be paired again')

    const revoked = await tx
      .update(devices)
      .set({ status: 'revoked' })
      .where(and(eq(devices.userId, target.userId), eq(devices.status, 'active')))
      .returning({ id: devices.id })

    await tx
      .update(devices)
      .set({ status: 'active', approvedBy: actor.id, approvedAt: new Date() })
      .where(eq(devices.id, deviceId))
    await auditAttendance(tx, actor, tenant, 'attendance.device-approved', 'attendance_devices', deviceId, 'Approved attendance device', {
      studentId: target.userId,
      status: 'active',
      replacedDeviceIds: revoked.map((r) => r.id).filter((id) => id !== deviceId).sort(),
    })
  })
}

export async function listPendingDevices(actor: Actor) {
  const tenant = tenantOf(actor)
  if (!isAdmin(actor.role)) throw new AttendanceError(403, 'forbidden', 'not permitted')

  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: devices.id,
        label: devices.label,
        createdAt: devices.createdAt,
        studentName: users.name,
        studentEmail: users.email,
      })
      .from(devices)
      .innerJoin(users, eq(users.id, devices.userId))
      .where(eq(devices.status, 'pending_approval'))
      .orderBy(devices.createdAt),
  )
}

// --- geofences -------------------------------------------------------------

export async function setGeofence(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!isAdmin(actor.role)) throw new AttendanceError(403, 'forbidden', 'not permitted')
  const data = setGeofenceSchema.parse(input)

  await withTenant(tenant, async (tx) => {
    const [room] = await tx.select({ id: rooms.id }).from(rooms).where(eq(rooms.id, data.roomId))
    if (!room) throw new AttendanceError(404, 'no_such_room', 'no such room')

    await tx
      .insert(roomGeofences)
      .values({
        institutionId: tenant,
        roomId: data.roomId,
        latitude: data.latitude,
        longitude: data.longitude,
        radiusM: data.radiusM ?? null,
      })
      .onConflictDoUpdate({
        target: roomGeofences.roomId,
        set: {
          latitude: data.latitude,
          longitude: data.longitude,
          radiusM: data.radiusM ?? null,
        },
      })
    await auditAttendance(tx, actor, tenant, 'attendance.geofence-set', 'attendance_room_geofences', data.roomId, 'Set room geofence', {
      roomId: data.roomId,
      radiusM: data.radiusM ?? null,
    })
  })
}

// --- the scan --------------------------------------------------------------

/**
 * The validation pipeline, in the spec's order, rejecting on first failure:
 * token, then enrolment, then geofence, then device -- where the device step
 * covers both which handset this is and whether its owner just unlocked it.
 *
 * Order matters for what it reveals as much as for cost. A stale token is
 * answered before we say anything about enrolment, so the endpoint cannot be
 * used to enumerate who is in a section.
 */
export async function scan(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (actor.role !== 'student') {
    throw new AttendanceError(403, 'forbidden', 'only students scan')
  }
  const data = scanSchema.parse(input)

  const decoded = decodeQr(data.qr)
  if (!decoded) throw new ScanRejected('malformed_qr', 'that is not a CampusOS attendance code')

  return withTenant(tenant, async (tx) => {
    const s = await settingsFor(tx, tenant)

    const [policy] = await tx.select({ required: settings.requireSignedScans }).from(settings).where(eq(settings.institutionId, tenant))
    const [keyed] = await tx.select({ id: devices.id }).from(devices).where(and(eq(devices.userId, actor.id), sql`${devices.publicKey} is not null`)).limit(1)
    if ((policy?.required ?? true) || keyed) throw new ScanRejected('signed_scan_required', 'update the app and submit a scan signed by your registered device')

    // 1. the session and the token
    const [session] = await tx
      .select({
        id: sessions.id,
        secret: sessions.tokenSecret,
        windowSeconds: sessions.tokenWindowSeconds,
        closedAt: sessions.closedAt,
        offeringId: sessions.offeringId,
        sectionId: offerings.sectionId,
        courseCode: courses.code,
        roomId: slots.roomId,
      })
      .from(sessions)
      .innerJoin(offerings, eq(offerings.id, sessions.offeringId))
      .innerJoin(courses, eq(courses.id, offerings.courseId))
      .innerJoin(slots, eq(slots.id, sessions.slotId))
      .where(eq(sessions.id, decoded.sessionId))

    if (!session) throw new ScanRejected('no_such_session', 'that session does not exist')
    if (session.closedAt) {
      throw new ScanRejected('session_closed', 'attendance for that class has closed')
    }

    const verdict = verifyToken(session.secret, session.id, session.windowSeconds, decoded)
    if (verdict === 'stale') {
      throw new ScanRejected('token_stale', 'that code has expired -- scan the new one')
    }
    if (verdict === 'invalid') {
      throw new ScanRejected('token_invalid', 'that code is not valid for this class')
    }

    // 2. enrolment
    const [enrolled] = await tx
      .select({ userId: sectionMembers.userId })
      .from(sectionMembers)
      .where(
        and(
          eq(sectionMembers.sectionId, session.sectionId),
          eq(sectionMembers.userId, actor.id),
        ),
      )
    if (!enrolled) throw new ScanRejected('not_enrolled', 'you are not enrolled in this class')

    // 3. location
    if (data.accuracyM > s.maxAccuracyM) {
      throw new ScanRejected(
        'location_too_vague',
        `your location is only accurate to ${Math.round(data.accuracyM)}m -- move somewhere with a clearer signal`,
      )
    }

    const [fence] = await tx
      .select()
      .from(roomGeofences)
      .where(eq(roomGeofences.roomId, session.roomId))

    const anomalies: string[] = []
    if (fence) {
      const away = distanceM(fence, data)
      const radius = fence.radiusM ?? s.defaultRadiusM
      // The reported accuracy is allowed as slack: rejecting a student standing
      // in the room because their phone is unsure would be the common case.
      if (away - data.accuracyM > radius) {
        throw new ScanRejected(
          'outside_geofence',
          'you appear to be outside the classroom',
          { distanceM: Math.round(away) },
        )
      }
    } else {
      // Flagged, not blocked: an unmapped room is an admin omission, and
      // refusing the whole class for it would be worse than recording the gap.
      anomalies.push('room_has_no_geofence')
    }

    // A phone claiming sub-3m accuracy indoors is usually a mock-location app.
    if (data.accuracyM < 3) anomalies.push('implausible_accuracy')

    // 4. device binding
    //
    // The screen lock first, because it is the one check that costs nothing and
    // discloses nothing: a request that never proved a lock is refused before we
    // say whether this student has a device at all.
    if (!data.deviceLockConfirmed) {
      throw new ScanRejected(
        'device_not_confirmed',
        'unlock your phone with your fingerprint, face or PIN when it asks, then scan again',
      )
    }

    const [device] = await tx
      .select({ id: devices.id, hash: devices.deviceHash })
      .from(devices)
      .where(and(eq(devices.userId, actor.id), eq(devices.status, 'active')))

    if (!device) {
      const [pending] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.userId, actor.id), eq(devices.status, 'pending_approval')))
      throw new ScanRejected(
        pending ? 'device_pending_approval' : 'no_registered_device',
        pending
          ? 'your device is waiting for an administrator to approve it'
          : 'register this device with your institution first',
      )
    }
    if (device.hash !== data.deviceHash) {
      throw new ScanRejected(
        'wrong_device',
        'this is not your registered device -- ask an administrator to move your registration',
      )
    }

    // Many students at one exact coordinate within a session is the classic
    // shared-GPS-spoof signature. Flagged for review, never auto-blocked.
    const [twin] = await tx
      .select({ id: records.id })
      .from(records)
      .where(
        and(
          eq(records.sessionId, session.id),
          sql`round(${records.latitude}::numeric, 5) = round(${data.latitude}::numeric, 5)`,
          sql`round(${records.longitude}::numeric, 5) = round(${data.longitude}::numeric, 5)`,
        ),
      )
      .limit(1)
    if (twin) anomalies.push('identical_coordinates')

    // 5. mark. The unique index is what makes a shared token safe: fifty
    // students use the same one, and this is what stops any of them twice.
    try {
      const [row] = await tx
        .insert(records)
        .values({
          institutionId: tenant,
          sessionId: session.id,
          studentId: actor.id,
          method: 'scan',
          latitude: data.latitude,
          longitude: data.longitude,
          accuracyM: data.accuracyM,
          deviceId: device.id,
          anomalies,
        })
        .returning({ markedAt: records.markedAt })
      return {
        status: 'present' as const,
        courseCode: session.courseCode,
        markedAt: row!.markedAt.toISOString(),
      }
    } catch (e) {
      if ((e as { cause?: { code?: string } }).cause?.code === '23505') {
        throw new ScanRejected('already_marked', 'you are already marked present for this class')
      }
      throw e
    }
  })
}

// --- manual override -------------------------------------------------------

/**
 * Illness, a dead phone, an accessibility need. The reason is mandatory in the
 * schema as well as here, and every override is distinguishable from a scan
 * forever, which is what makes the phase 10 audit trail possible.
 */
export async function override(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!canRunSessions(actor.role)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }
  const data = overrideSchema.parse(input)

  await withTenant(tenant, async (tx) => {
    const [session] = await tx
      .select({ id: sessions.id, sectionId: offerings.sectionId, openedBy: sessions.openedBy })
      .from(sessions)
      .innerJoin(offerings, eq(offerings.id, sessions.offeringId))
      .where(eq(sessions.id, data.sessionId))
    if (!session) throw new AttendanceError(404, 'no_such_session', 'no such session')
    if (!isAdmin(actor.role) && session.openedBy !== actor.id) throw new AttendanceError(403, 'not_your_class', 'that is not your session')

    const [enrolled] = await tx
      .select({ userId: sectionMembers.userId })
      .from(sectionMembers)
      .where(
        and(
          eq(sectionMembers.sectionId, session.sectionId),
          eq(sectionMembers.userId, data.studentId),
        ),
      )
    if (!enrolled) {
      throw new AttendanceError(404, 'not_enrolled', 'that student is not in this class')
    }

    const [row] = await tx
      .insert(records)
      .values({
        institutionId: tenant,
        sessionId: session.id,
        studentId: data.studentId,
        method: 'manual_override',
        overrideReason: data.reason,
        markedBy: actor.id,
      })
      .onConflictDoUpdate({
        target: [records.sessionId, records.studentId],
        set: {
          method: 'manual_override',
          overrideReason: data.reason,
          markedBy: actor.id,
          markedAt: new Date(),
        },
      })
      .returning({ id: records.id })

    // The shared audit utility, not a second implementation of one. The reason
    // is also kept on the record itself because the roster shows it inline;
    // the audit row is what survives a later correction of the same mark.
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: 'attendance',
      action: 'attendance.override',
      entity: 'attendance_records',
      entityId: row!.id,
      reason: data.reason,
      detail: { sessionId: session.id, studentId: data.studentId },
    })
  })
}

// --- reads -----------------------------------------------------------------

/** The full cohort with who is marked, for the faculty view and the reports. */
export async function roster(actor: Actor, sessionId: string): Promise<Roster> {
  const tenant = tenantOf(actor)
  if (!canRunSessions(actor.role)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }

  return withTenant(tenant, async (tx) => {
    const [head] = await tx
      .select({
        sessionId: sessions.id,
        openedAt: sessions.openedAt,
        closedAt: sessions.closedAt,
        sectionId: offerings.sectionId,
        courseCode: courses.code,
        sectionLabel: sections.label,
        roomCode: rooms.code,
        openedBy: sessions.openedBy,
      })
      .from(sessions)
      .innerJoin(offerings, eq(offerings.id, sessions.offeringId))
      .innerJoin(courses, eq(courses.id, offerings.courseId))
      .innerJoin(sections, eq(sections.id, offerings.sectionId))
      .innerJoin(slots, eq(slots.id, sessions.slotId))
      .innerJoin(rooms, eq(rooms.id, slots.roomId))
      .where(eq(sessions.id, sessionId))
    if (!head) throw new AttendanceError(404, 'no_such_session', 'no such session')
    if (!isAdmin(actor.role) && head.openedBy !== actor.id) throw new AttendanceError(403, 'not_your_class', 'that is not your session')

    const rows = await tx
      .select({
        studentId: sectionMembers.userId,
        name: users.name,
        email: users.email,
        method: records.method,
        markedAt: records.markedAt,
        overrideReason: records.overrideReason,
        anomalies: records.anomalies,
      })
      .from(sectionMembers)
      .innerJoin(users, eq(users.id, sectionMembers.userId))
      .leftJoin(
        records,
        and(eq(records.studentId, sectionMembers.userId), eq(records.sessionId, sessionId)),
      )
      .where(eq(sectionMembers.sectionId, head.sectionId))
      .orderBy(users.email)

    const entries = rows.map((r) => ({
      studentId: r.studentId,
      name: r.name,
      email: r.email,
      status: (r.method ? 'present' : 'absent') as 'present' | 'absent',
      method: r.method,
      markedAt: r.markedAt?.toISOString() ?? null,
      overrideReason: r.overrideReason,
      anomalies: r.anomalies ?? [],
    }))

    return {
      sessionId: head.sessionId,
      courseCode: head.courseCode,
      sectionLabel: head.sectionLabel,
      roomCode: head.roomCode,
      openedAt: head.openedAt.toISOString(),
      closedAt: head.closedAt?.toISOString() ?? null,
      present: entries.filter((e) => e.status === 'present').length,
      total: entries.length,
      entries,
    }
  })
}

/** Open sessions the caller may act on, for the faculty landing view. */
export async function openSessions(actor: Actor) {
  const tenant = tenantOf(actor)
  if (!canRunSessions(actor.role)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }

  return withTenant(tenant, (tx) =>
    tx
      .select({
        sessionId: sessions.id,
        slotId: sessions.slotId,
        openedAt: sessions.openedAt,
        courseCode: courses.code,
        sectionLabel: sections.label,
        roomCode: rooms.code,
      })
      .from(sessions)
      .innerJoin(offerings, eq(offerings.id, sessions.offeringId))
      .innerJoin(courses, eq(courses.id, offerings.courseId))
      .innerJoin(sections, eq(sections.id, offerings.sectionId))
      .innerJoin(slots, eq(slots.id, sessions.slotId))
      .innerJoin(rooms, eq(rooms.id, slots.roomId))
      .where(and(isNull(sessions.closedAt), isAdmin(actor.role) ? undefined : eq(sessions.openedBy, actor.id)))
      .orderBy(sessions.openedAt),
  )
}

/** A student's own history. Read-only, own rows only. */
/**
 * One student's own record. `studentId` is only honoured for a caller that has
 * been verified to view it -- a parent, through the Parent Portal -- so the
 * default and the common case remain "mine".
 */
export async function myAttendance(actor: Actor, studentId?: string) {
  const tenant = tenantOf(actor)
  const target = studentId ?? actor.id
  if (target !== actor.id && !viewsOnBehalf(actor, target)) {
    throw new AttendanceError(403, 'forbidden', 'not permitted')
  }

  return withTenant(tenant, (tx) =>
    tx
      .select({
        sessionId: records.sessionId,
        courseCode: courses.code,
        markedAt: records.markedAt,
        method: records.method,
      })
      .from(records)
      .innerJoin(sessions, eq(sessions.id, records.sessionId))
      .innerJoin(offerings, eq(offerings.id, sessions.offeringId))
      .innerJoin(courses, eq(courses.id, offerings.courseId))
      .where(eq(records.studentId, target))
      .orderBy(records.markedAt),
  )
}

export interface AttendanceRules {
  minimumPercent: number
  excusedCounts: boolean
  timeZone: string
}

/** The institution's attendance rules, or the defaults where it has set none. */
export async function rulesOf(tx: Tx, tenant: string): Promise<AttendanceRules> {
  const [r] = await tx.select().from(settings).where(eq(settings.institutionId, tenant))
  return { minimumPercent: r?.minimumPercent ?? 75, excusedCounts: r?.excusedCounts ?? true, timeZone: r?.timeZone ?? 'Asia/Kolkata' }
}

export interface AttendanceLine {
  /** A class's sessions, or a section's daily register (P1-13a). */
  kind: 'period' | 'daily'
  offeringId: string
  courseCode: string
  courseTitle: string
  teacher: string | null
  term: string
  held: number
  present: number
  /** Missed inside an excuse: illness, college duty, approved leave. */
  excused: number
  absent: number
  percent: number | null
  /** Below the institution's minimum. */
  short: boolean
  /** Classes in a row to attend to reach the minimum again; 0 when there. */
  needed: number
}

/**
 * Classes in a row a student must attend to reach the minimum: the smallest k
 * with (counted + k) / (held + k) >= minimum.
 */
export function classesNeeded(counted: number, held: number, minimumPercent: number): number {
  if (held === 0 || counted * 100 >= minimumPercent * held) return 0
  if (minimumPercent >= 100) return Number.POSITIVE_INFINITY
  return Math.ceil((minimumPercent * held - 100 * counted) / (100 - minimumPercent))
}

/**
 * A student's attendance class by class, as KIIT's portal shows it: the
 * teacher, sessions held, present, excused, absent and the percentage, by the
 * institution's own rule for whether excused absence counts. Held is every
 * session opened for the class; present is a mark in it; excused is a session
 * missed on a day an excuse covers. For a term, or every term.
 *
 * The student reads their own, a verified guardian theirs, and whoever
 * teaches, mentors or heads them (SEC-07): not every lecturer.
 */
export async function attendanceSummary(actor: Actor, studentId: string, termId?: string | null): Promise<AttendanceLine[]> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await assertCanAccessStudent(tx, actor, studentId, 'attendance')
    return (await attendanceSummaryWithin(tx, tenant, studentId, termId)).lines
  })
}

/**
 * The institution's rules and a student's lines, read inside the caller's
 * tenant transaction. The caller authorizes its own purpose (the examination
 * gate does, through the admit-card access check); `attendanceSummary` is the
 * public, access-checked reader.
 */
export async function attendanceSummaryWithin(
  tx: Tx,
  tenant: string,
  studentId: string,
  termId?: string | null,
): Promise<{ rules: AttendanceRules; lines: AttendanceLine[] }> {
  const rules = await rulesOf(tx, tenant)
  // The student's marks are read once and joined to the lessons of their classes (NEW-2652); a lesson has one mark a student at most.
  const rows = await tx.execute(sql`
    with classes as (
           select o.id, o.course_id, o.term_id, o.faculty_user_id
             from academic_offerings o
             join academic_section_members m on m.section_id = o.section_id and m.user_id = ${studentId}
            where (${termId ?? null}::uuid is null or o.term_id = ${termId ?? null}::uuid)),
         marks as materialized (select session_id from attendance_records where student_id = ${studentId}),
         counts as (
           select s.offering_id, count(*)::int as held, count(r.session_id)::int as present,
                  (count(*) filter (where r.session_id is null and exists (
                     select 1 from attendance_excuses e
                      where e.student_id = ${studentId} and e.revoked_at is null
                        and (e.offering_id is null or e.offering_id = s.offering_id)
                        and (s.opened_at at time zone ${rules.timeZone})::date between e.from_on and e.to_on)))::int as excused
             from attendance_sessions s
             left join marks r on r.session_id = s.id
            where s.offering_id in (select id from classes)
            group by s.offering_id)
    select o.id as offering_id, c.code, c.title, coalesce(f.name, f.email) as teacher, t.code as term,
           coalesce(n.held, 0) as held, coalesce(n.present, 0) as present, coalesce(n.excused, 0) as excused
      from classes o
      join academic_courses c on c.id = o.course_id
      join academic_terms t on t.id = o.term_id
      left join counts n on n.offering_id = o.id
      left join users f on f.id = o.faculty_user_id
     order by t.starts_on desc, c.code`)
  // The section's daily register (P1-13a): a day held is a day marked; excused is an absent day under a whole-day office excuse (a day marked on leave is only a label).
  const daily = await tx.execute(sql`
    select s.id as offering_id, 'Daily' as code, p.code || '-' || s.label as title,
           coalesce(ct.name, ct.email) as teacher,
           coalesce((select code from academic_terms where id = ${termId ?? null}::uuid), '') as term,
           count(*)::int as held,
           (count(*) filter (where d.present))::int as present,
           (count(*) filter (where not d.present and (exists (
              select 1 from attendance_excuses e
               where e.student_id = d.student_id and e.revoked_at is null and e.offering_id is null
                 and d.on_date between e.from_on and e.to_on))))::int as excused
      from attendance_daily_marks d
      join academic_sections s on s.id = d.section_id
      join academic_programs p on p.id = s.program_id
      left join users ct on ct.id = s.class_teacher_id
     where d.student_id = ${studentId}
       and (${termId ?? null}::uuid is null or exists (
             select 1 from academic_terms t where t.id = ${termId ?? null}::uuid and d.on_date between t.starts_on and t.ends_on))
     group by s.id, p.code, s.label, ct.name, ct.email, s.admission_year
     order by s.admission_year desc, p.code, s.label`)
  type Row = { offering_id: string; code: string; title: string; teacher: string | null; term: string; held: number; present: number; excused: number }
  return {
    rules,
    lines: [...(rows.rows as Row[]).map((r) => line(r, rules)), ...(daily.rows as Row[]).map((r) => line(r, rules, 'daily'))],
  }
}

/**
 * The lines a single percentage may add up. A register day and a period
 * session are different units, so the two never share a total: period lines
 * where there are any, else the register (a school student has only that).
 */
export function totalLines(lines: AttendanceLine[]): AttendanceLine[] {
  return lines.some((l) => l.kind === 'period') ? lines.filter((l) => l.kind === 'period') : lines
}

/** One class's figures by the institution's rule. */
export function line(
  r: { offering_id: string; code: string; title: string; teacher: string | null; term: string; held: number; present: number; excused: number },
  rules: AttendanceRules,
  kind: 'period' | 'daily' = 'period',
): AttendanceLine {
  const counted = r.present + (rules.excusedCounts ? r.excused : 0)
  const percent = r.held ? Math.round((counted / r.held) * 1000) / 10 : null
  return {
    kind,
    offeringId: r.offering_id,
    courseCode: r.code,
    courseTitle: r.title,
    teacher: r.teacher,
    term: r.term,
    held: r.held,
    present: r.present,
    excused: r.excused,
    absent: Math.max(0, r.held - r.present - r.excused),
    percent,
    short: percent !== null && percent < rules.minimumPercent,
    needed: classesNeeded(counted, r.held, rules.minimumPercent),
  }
}
