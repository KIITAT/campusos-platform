import { sql } from 'drizzle-orm'
import {
  date,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { idempotencyKeysTable, institutions, tenantPolicy, users } from '@campusos/db'
import { offerings, rooms, sections, slots } from '@campusos/module-academic/schema'

/**
 * Attendance. dependsOn academic, so a session is always started against a
 * real timetable slot rather than a free-floating class.
 *
 * Nothing here is added to the academic module's tables. Geofences live in
 * this module's own table keyed by room, so disabling attendance leaves
 * academic clean and academic never learns that geofencing exists. Every later
 * module that wants to annotate an academic row should follow that.
 */

const tenantId = () =>
  uuid('institution_id')
    .notNull()
    .references(() => institutions.id, { onDelete: 'cascade' })

const pk = () => uuid().primaryKey().defaultRandom()
const createdAt = () =>
  timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

export const markMethodEnum = pgEnum('attendance_mark_method', [
  'scan',
  'manual_override',
])

export const deviceStatusEnum = pgEnum('attendance_device_status', [
  'active',
  'pending_approval',
  'revoked',
])

// --- per-institution settings ----------------------------------------------

/**
 * The two numbers the spec says are per-institution. Absent row means the
 * defaults in api/settings.ts, so an institution that never touches this is
 * not broken by its absence.
 */
export const settings = pgTable(
  'attendance_settings',
  {
    institutionId: uuid('institution_id')
      .primaryKey()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    /** Fallback when a room has no geofence of its own. */
    defaultRadiusM: integer('default_radius_m').notNull().default(100),
    /** Token rotation window. Short on purpose: a screenshot must go stale. */
    tokenWindowSeconds: smallint('token_window_seconds').notNull().default(7),
    /** Reject a fix whose own accuracy is worse than this; spoofers report huge radii. */
    maxAccuracyM: integer('max_accuracy_m').notNull().default(200),
    /**
     * The attendance a student must keep, per class: 75 is common, and it is
     * the university's to set, not ours.
     */
    minimumPercent: smallint('minimum_percent').notNull().default(75),
    /** Whether an excused absence counts towards that, as present does. */
    excusedCounts: boolean('excused_counts').notNull().default(true),
    /** The zone a class's date is read in. */
    timeZone: text('time_zone').notNull().default('Asia/Kolkata'),
    requireSignedScans: boolean('require_signed_scans').notNull().default(true),
    acceptLateSync: boolean('accept_late_sync').notNull().default(true),
    maxLateSyncHours: smallint('max_late_sync_hours').notNull().default(24),
    clockSkewSeconds: smallint('clock_skew_seconds').notNull().default(60),
  },
  () => [tenantPolicy('attendance_settings')],
)

// --- room geofences --------------------------------------------------------

export const roomGeofences = pgTable(
  'attendance_room_geofences',
  {
    institutionId: tenantId(),
    roomId: uuid('room_id')
      .primaryKey()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    latitude: doublePrecision().notNull(),
    longitude: doublePrecision().notNull(),
    /** Null means fall back to the institution default. */
    radiusM: integer('radius_m'),
    createdAt: createdAt(),
  },
  () => [
    check('attendance_geofence_lat', sql`latitude between -90 and 90`),
    check('attendance_geofence_lng', sql`longitude between -180 and 180`),
    check('attendance_geofence_radius', sql`radius_m is null or radius_m between 10 and 5000`),
    tenantPolicy('attendance_room_geofences'),
  ],
)

// --- device binding --------------------------------------------------------

/**
 * One device per student, which is the whole anti-proxy point. A lost or
 * replaced phone does not hard-block: the new device lands as
 * pending_approval and an admin releases it, because otherwise this generates
 * a support ticket every week.
 */
export const devices = pgTable(
  'attendance_devices',
  {
    id: pk(),
    institutionId: tenantId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Hash of a device identifier. The raw identifier is never stored. */
    deviceHash: text('device_hash').notNull(),
    publicKey: text('public_key'),
    label: text(),
    status: deviceStatusEnum().notNull().default('pending_approval'),
    approvedBy: text('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // At most one active device per student, enforced here rather than by
    // whichever code path last approved one.
    uniqueIndex('attendance_devices_one_active')
      .on(t.userId)
      .where(sql`status = 'active'`),
    uniqueIndex('attendance_devices_identity').on(t.userId, t.deviceHash),
    tenantPolicy('attendance_devices'),
  ],
)

// --- sessions --------------------------------------------------------------

/**
 * One attendance session per timetable slot occurrence. `tokenSecret` never
 * leaves the server: the rotating token is an HMAC over it, so nothing has to
 * be written per rotation and there is no expiry race.
 */
export const sessions = pgTable(
  'attendance_sessions',
  {
    id: pk(),
    institutionId: tenantId(),
    slotId: uuid('slot_id')
      .notNull()
      .references(() => slots.id, { onDelete: 'cascade' }),
    /** Denormalised from the slot so a later slot edit cannot re-point history. */
    offeringId: uuid('offering_id')
      .notNull()
      .references(() => offerings.id, { onDelete: 'restrict' }),
    openedBy: text('opened_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    tokenSecret: text('token_secret').notNull(),
    tokenWindowSeconds: smallint('token_window_seconds').notNull().default(7),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    // One open session per slot at a time. Two live sessions for one class
    // would split the roster in half.
    uniqueIndex('attendance_sessions_one_open')
      .on(t.slotId)
      .where(sql`closed_at is null`),
    index('attendance_sessions_offering').on(t.offeringId),
    tenantPolicy('attendance_sessions'),
  ],
)

// --- records ---------------------------------------------------------------

/**
 * A student is present in a session at most once, and that is a unique index
 * rather than a check-then-insert. This is what actually makes the token safe
 * to reuse within its rotation window: fifty students share one token, and the
 * constraint -- not the token -- is what stops one student marking twice.
 */
export const records = pgTable(
  'attendance_records',
  {
    id: pk(),
    institutionId: tenantId(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    method: markMethodEnum().notNull(),
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull().defaultNow(),

    // Captured for review, not for re-validation. Rounded coordinates would
    // defeat the identical-coordinates anomaly check.
    latitude: doublePrecision(),
    longitude: doublePrecision(),
    accuracyM: doublePrecision('accuracy_m'),
    deviceId: uuid('device_id').references(() => devices.id, { onDelete: 'set null' }),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    scanNonce: uuid('scan_nonce'),
    payloadHash: text('payload_hash'),

    /** Required for a manual override; feeds the phase 10 audit log. */
    overrideReason: text('override_reason'),
    markedBy: text('marked_by').references(() => users.id, { onDelete: 'set null' }),

    /**
     * Flags, never blocks. The spec is explicit that anomalies are surfaced for
     * review rather than auto-rejected, because every signal here has a benign
     * explanation as well as a suspicious one.
     */
    anomalies: text().array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    uniqueIndex('attendance_records_once').on(t.sessionId, t.studentId),
    uniqueIndex('attendance_records_nonce').on(t.institutionId, t.studentId, t.scanNonce),
    index('attendance_records_student').on(t.studentId),
    check(
      'attendance_records_override_reason',
      sql`method <> 'manual_override' or (override_reason is not null and length(trim(override_reason)) > 0)`,
    ),
    tenantPolicy('attendance_records'),
  ],
)

/**
 * A section's register, once a day, kept by its class teacher (P1-13a). One
 * row per student per day; absent is a row with present false, so a day is
 * held for a section once it has any mark. Not a session: no slot, no token,
 * no device -- a school's morning roll call.
 */
export const dailyMarks = pgTable(
  'attendance_daily_marks',
  {
    institutionId: tenantId(),
    sectionId: uuid('section_id').notNull().references(() => sections.id, { onDelete: 'cascade' }),
    onDate: date('on_date').notNull(),
    studentId: text('student_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    present: boolean().notNull(),
    /** present | absent | late | leave; null on a mark that predates it, read by `present`. Late counts as present; leave is an absence, excused only by an office excuse. */
    status: text(),
    markedBy: text('marked_by').references(() => users.id, { onDelete: 'set null' }),
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('attendance_daily_marks_status', sql`status is null or (status in ('present', 'late') and present) or (status in ('absent', 'leave') and not present)`),
    primaryKey({ name: 'attendance_daily_marks_pk', columns: [t.sectionId, t.onDate, t.studentId] }),
    index('attendance_daily_marks_student').on(t.studentId, t.onDate),
    tenantPolicy('attendance_daily_marks'),
  ],
)

/** One claim per register sent with an id (P2-34). */
export const attendanceIdempotencyKeys = idempotencyKeysTable('attendance_idempotency_keys')

/** A register save that carried an id: when it was made, when it arrived, and the answer given. Insert-only. */
export const dailySubmissions = pgTable(
  'attendance_daily_submissions',
  {
    id: pk(),
    institutionId: tenantId(),
    sectionId: uuid('section_id').notNull().references(() => sections.id, { onDelete: 'cascade' }),
    onDate: date('on_date').notNull(),
    markedBy: text('marked_by').references(() => users.id, { onDelete: 'set null' }),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    result: jsonb().$type<Record<string, unknown>>().notNull(),
  },
  (t) => [index('attendance_daily_submissions_day').on(t.sectionId, t.onDate), tenantPolicy('attendance_daily_submissions')],
)

export const offlineCredentials = pgTable(
  'attendance_offline_credentials',
  {
    id: pk(),
    institutionId: tenantId(),
    slotId: uuid('slot_id').notNull().references(() => slots.id, { onDelete: 'cascade' }),
    offeringId: uuid('offering_id').notNull().references(() => offerings.id, { onDelete: 'cascade' }),
    teacherId: text('teacher_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    onDate: date('on_date').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    tokenSecret: text('token_secret').notNull(),
    windowSeconds: smallint('window_seconds').notNull(),
    roomId: uuid('room_id').notNull().references(() => rooms.id, { onDelete: 'restrict' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('attendance_offline_occurrence').on(table.slotId, table.onDate),
    check('attendance_offline_dates', sql`ends_at > starts_at`),
    tenantPolicy('attendance_offline_credentials'),
  ],
)

export const excuseKindEnum = pgEnum('attendance_excuse_kind', ['medical', 'on_duty', 'leave', 'other'])

/**
 * Absence that is excused -- illness, college duty, approved leave -- for one
 * class or all of a student's classes, over days. A class missed inside it is
 * counted as excused rather than absent. Revoked with a reason, never
 * deleted; raised by another module (mentoring, for approved leave) when it
 * owns the reason.
 */
export const excuses = pgTable(
  'attendance_excuses',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** One class; absent means every class the student has. */
    offeringId: uuid('offering_id').references(() => offerings.id, { onDelete: 'cascade' }),
    fromOn: date('from_on').notNull(),
    toOn: date('to_on').notNull(),
    kind: excuseKindEnum().notNull(),
    reason: text().notNull(),
    grantedBy: text('granted_by').references(() => users.id, { onDelete: 'set null' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    sourceModule: text('source_module'),
    sourceId: text('source_id'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: text('revoked_by').references(() => users.id, { onDelete: 'set null' }),
    revokeReason: text('revoke_reason'),
  },
  (t) => [
    index('attendance_excuses_student').on(t.studentId, t.fromOn),
    uniqueIndex('attendance_excuses_source')
      .on(t.sourceModule, t.sourceId)
      .where(sql`source_id is not null and revoked_at is null`),
    check('attendance_excuses_dates', sql`to_on >= from_on`),
    check('attendance_excuses_reason', sql`length(trim(reason)) >= 5`),
    check('attendance_excuses_revoked', sql`(revoked_at is null) = (revoke_reason is null)`),
    tenantPolicy('attendance_excuses'),
  ],
)
