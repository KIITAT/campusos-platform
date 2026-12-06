import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { institutions, tenantPolicy, users } from '@campusos/db'

/**
 * Hostel.
 *
 * Residence, not academics: a student belongs to a room, and the roll call at
 * night is a different question from whether they attended a lecture. Nothing
 * here joins to an offering, which is why this module depends on academic only
 * for the roster it draws students from.
 */

const tenantId = () =>
  uuid('institution_id')
    .notNull()
    .references(() => institutions.id, { onDelete: 'cascade' })

const pk = () => uuid().primaryKey().defaultRandom()
const createdAt = () =>
  timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

/**
 * Indian hostels are almost always single-sex, and allocating a student to the
 * wrong block is the mistake with the worst consequences in this module. `any`
 * exists for institutions that do not work that way rather than as a default.
 */
export const blockKindEnum = pgEnum('hostel_block_kind', ['mens', 'womens', 'any'])

export const checkInStatusEnum = pgEnum('hostel_check_in_status', [
  'present',
  'absent',
  'on_leave',
])

/** How a check-in was recorded. Scan only exists when Attendance is enabled. */
export const checkInMethodEnum = pgEnum('hostel_check_in_method', ['scan', 'manual'])

// --- inventory -------------------------------------------------------------

export const blocks = pgTable(
  'hostel_blocks',
  {
    id: pk(),
    institutionId: tenantId(),
    code: text().notNull(),
    name: text().notNull(),
    kind: blockKindEnum().notNull().default('any'),
    wardenUserId: text('warden_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Overrides the institution's curfew for this block (P2-22a); null uses the policy. */
    curfewTime: time('curfew_time'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_blocks_code').on(t.institutionId, t.code),
    check('hostel_blocks_code_shape', sql`length(trim(code)) > 0`),
    check('hostel_blocks_curfew', sql`curfew_time is null or curfew_time between '17:00' and '23:59'`),
    tenantPolicy('hostel_blocks'),
  ],
)

export const rooms = pgTable(
  'hostel_rooms',
  {
    id: pk(),
    institutionId: tenantId(),
    blockId: uuid('block_id')
      .notNull()
      .references(() => blocks.id, { onDelete: 'cascade' }),
    number: text().notNull(),
    floor: smallint().notNull().default(0),
    capacity: smallint().notNull().default(2),
    /** What one bed costs a term, charged through fees. Null: not charged. */
    termFeePaise: bigint('term_fee_paise', { mode: 'number' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_rooms_number').on(t.blockId, t.number),
    index('hostel_rooms_block').on(t.blockId),
    check('hostel_rooms_capacity', sql`capacity between 1 and 20`),
    check('hostel_rooms_floor', sql`floor between -2 and 60`),
    check('hostel_rooms_term_fee', sql`term_fee_paise is null or term_fee_paise > 0`),
    tenantPolicy('hostel_rooms'),
  ],
)

// --- residence -------------------------------------------------------------

/**
 * A student in a room for a stretch of time. Open while `vacated_on` is null,
 * and a student has at most one open allocation -- a partial unique index, so
 * being in two rooms at once is refused by Postgres rather than by whichever
 * code path checked first.
 *
 * History is kept rather than overwritten: "who was in 204 last March" is a
 * question hostels are asked, usually by somebody official.
 */
export const allocations = pgTable(
  'hostel_allocations',
  {
    id: pk(),
    institutionId: tenantId(),
    roomId: uuid('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'restrict' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    allocatedOn: date('allocated_on').notNull(),
    vacatedOn: date('vacated_on'),
    allocatedBy: text('allocated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_allocations_one_open')
      .on(t.studentId)
      .where(sql`vacated_on is null`),
    index('hostel_allocations_room').on(t.roomId, t.vacatedOn),
    check(
      'hostel_allocations_dates',
      sql`vacated_on is null or vacated_on >= allocated_on`,
    ),
    tenantPolicy('hostel_allocations'),
  ],
)

// --- roll call -------------------------------------------------------------

/**
 * One row per resident per night. The unique index is the whole anti-replay
 * story: a second scan cannot produce a second row, exactly as in Attendance.
 */
export const checkIns = pgTable(
  'hostel_check_ins',
  {
    id: pk(),
    institutionId: tenantId(),
    blockId: uuid('block_id')
      .notNull()
      .references(() => blocks.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    onNight: date('on_night').notNull(),
    status: checkInStatusEnum().notNull().default('present'),
    method: checkInMethodEnum().notNull(),
    note: text(),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('hostel_check_ins_once').on(t.studentId, t.onNight),
    index('hostel_check_ins_night').on(t.blockId, t.onNight),
    tenantPolicy('hostel_check_ins'),
  ],
)

/**
 * Leave granted in advance, so the roll call knows an empty bed is expected
 * rather than missing. Overlapping leave for one student is refused by an
 * exclusion constraint in the migration -- drizzle-kit has no builder for it.
 */
export const leaves = pgTable(
  'hostel_leaves',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    fromOn: date('from_on').notNull(),
    toOn: date('to_on').notNull(),
    reason: text().notNull(),
    approvedBy: text('approved_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('hostel_leaves_student').on(t.studentId, t.fromOn),
    check('hostel_leaves_dates', sql`to_on >= from_on`),
    check('hostel_leaves_reason', sql`length(trim(reason)) >= 5`),
    tenantPolicy('hostel_leaves'),
  ],
)

// --- visitors --------------------------------------------------------------

/**
 * The gate register. Deliberately a log rather than an approval workflow: what
 * a hostel needs at 21:40 is a record of who came, who they came for, and
 * whether they have left yet.
 */
export const visitors = pgTable(
  'hostel_visitors',
  {
    id: pk(),
    institutionId: tenantId(),
    blockId: uuid('block_id')
      .notNull()
      .references(() => blocks.id, { onDelete: 'cascade' }),
    studentId: text('student_id').references(() => users.id, { onDelete: 'set null' }),
    name: text().notNull(),
    phone: text(),
    relation: text(),
    purpose: text(),
    enteredAt: timestamp('entered_at', { withTimezone: true }).notNull().defaultNow(),
    exitedAt: timestamp('exited_at', { withTimezone: true }),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('hostel_visitors_open').on(t.blockId, t.exitedAt),
    index('hostel_visitors_student').on(t.studentId),
    check('hostel_visitors_name', sql`length(trim(name)) > 0`),
    check('hostel_visitors_times', sql`exited_at is null or exited_at >= entered_at`),
    tenantPolicy('hostel_visitors'),
  ],
)

// --- presence and curfew (P2-22a) -------------------------------------------

/** One row per institution, created on first write; reads fall back to code defaults (D1320). */
export const policy = pgTable(
  'hostel_policy',
  {
    institutionId: uuid('institution_id')
      .primaryKey()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    curfewTime: time('curfew_time').notNull().default('21:30'),
    nudgeAfterMin: smallint('nudge_after_min').notNull().default(10),
    wardenAfterMin: smallint('warden_after_min').notNull().default(30),
    womensWardenAfterMin: smallint('womens_warden_after_min').notNull().default(15),
    guardianAfterMin: smallint('guardian_after_min').notNull().default(60),
    walkBackMin: smallint('walk_back_min').notNull().default(20),
    caseWindowHours: smallint('case_window_hours').notNull().default(6),
    latePassLatestTime: time('late_pass_latest_time').notNull().default('01:00'),
    notifyWardenOnLibraryEntry: boolean('notify_warden_on_library_entry').notNull().default(false),
    presenceRetentionDays: smallint('presence_retention_days').notNull().default(90),
    /** When on, hostel staff with no floor or block assigned see no residents (P2-22b, D1350). */
    scopedAccess: boolean('scoped_access').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [
    check(
      'hostel_policy_ladder',
      sql`nudge_after_min between 0 and 120 and womens_warden_after_min > nudge_after_min and warden_after_min > nudge_after_min and guardian_after_min > warden_after_min and guardian_after_min > womens_warden_after_min and guardian_after_min <= 360`,
    ),
    check('hostel_policy_curfew', sql`curfew_time between '17:00' and '23:59'`),
    check('hostel_policy_walk_back', sql`walk_back_min between 0 and 90`),
    check('hostel_policy_window', sql`case_window_hours between 1 and 12`),
    check('hostel_policy_retention', sql`presence_retention_days between 30 and 730`),
    check('hostel_policy_late_latest', sql`late_pass_latest_time <= '04:00'`),
    tenantPolicy('hostel_policy'),
  ],
)

/** Floor, block, chief and estate wardens are scope rows on the hostel_staff role (D1307, D1342). */
export const wardenScopes = pgTable(
  'hostel_warden_scopes',
  {
    id: pk(),
    institutionId: tenantId(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    level: text().notNull(),
    blockId: uuid('block_id').references(() => blocks.id, { onDelete: 'cascade' }),
    floor: smallint(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_scopes_unique').on(
      t.userId,
      t.level,
      sql`coalesce(block_id, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`coalesce(floor, -99)`,
    ),
    index('hostel_scopes_level_idx').on(t.institutionId, t.level),
    check('hostel_scopes_level', sql`level in ('floor', 'block', 'chief', 'estate')`),
    check(
      'hostel_scopes_shape',
      sql`(level = 'floor' and block_id is not null and floor is not null) or (level = 'block' and block_id is not null and floor is null) or (level in ('chief', 'estate') and block_id is null and floor is null)`,
    ),
    tenantPolicy('hostel_warden_scopes'),
  ],
)

/** An exam-period extension: curfew moves to `until_time` for a block (or all) on these dates (D1336). */
export const lateStayWindows = pgTable(
  'hostel_late_stay_windows',
  {
    id: pk(),
    institutionId: tenantId(),
    blockId: uuid('block_id').references(() => blocks.id, { onDelete: 'cascade' }),
    fromOn: date('from_on').notNull(),
    toOn: date('to_on').notNull(),
    untilTime: time('until_time').notNull(),
    reason: text().notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  },
  (t) => [
    index('hostel_windows_range').on(t.institutionId, t.fromOn, t.toOn),
    check('hostel_windows_dates', sql`to_on >= from_on and to_on - from_on <= 60`),
    check('hostel_windows_until', sql`until_time between '21:00' and '23:59'`),
    check('hostel_windows_reason', sql`length(trim(reason)) between 5 and 200`),
    tenantPolicy('hostel_late_stay_windows'),
  ],
)

/** A resident's late-stay pass for one night; nothing is auto-approved (D1337). */
export const latePasses = pgTable(
  'hostel_late_passes',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    night: date().notNull(),
    untilAt: timestamp('until_at', { withTimezone: true }).notNull(),
    reason: text().notNull(),
    status: text().notNull().default('requested'),
    requestedBy: text('requested_by').references(() => users.id, { onDelete: 'set null' }),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_late_passes_open')
      .on(t.studentId, t.night)
      .where(sql`status in ('requested', 'approved')`),
    index('hostel_late_passes_night').on(t.institutionId, t.night),
    check('hostel_passes_status', sql`status in ('requested', 'approved', 'refused', 'cancelled', 'lapsed')`),
    check('hostel_passes_reason', sql`length(trim(reason)) between 5 and 200`),
    tenantPolicy('hostel_late_passes'),
  ],
)

/** One case per resident per night once the nudge is due; the ladder is stamped on it (D1326, D1328). */
export const curfewCases = pgTable(
  'hostel_curfew_cases',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    blockId: uuid('block_id')
      .notNull()
      .references(() => blocks.id, { onDelete: 'cascade' }),
    night: date().notNull(),
    curfewAt: timestamp('curfew_at', { withTimezone: true }).notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    nudgeAt: timestamp('nudge_at', { withTimezone: true }),
    wardenAt: timestamp('warden_at', { withTimezone: true }),
    guardianAt: timestamp('guardian_at', { withTimezone: true }),
    heldKind: text('held_kind'),
    heldUntil: timestamp('held_until', { withTimezone: true }),
    ladderFrom: timestamp('ladder_from', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolution: text(),
    resolvedBy: text('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    note: text(),
  },
  (t) => [
    uniqueIndex('hostel_cases_once').on(t.studentId, t.night),
    index('hostel_cases_open')
      .on(t.institutionId)
      .where(sql`resolved_at is null`),
    index('hostel_cases_block_night').on(t.blockId, t.night),
    check(
      'hostel_cases_resolution',
      sql`resolution is null or resolution in ('checked_in', 'leave', 'warden_verified', 'warden_closed', 'lapsed')`,
    ),
    check('hostel_cases_held', sql`held_kind is null or held_kind in ('late_pass', 'library', 'class')`),
    check('hostel_cases_resolved_together', sql`(resolved_at is null) = (resolution is null)`),
    check('hostel_cases_note', sql`note is null or length(note) between 5 and 300`),
    tenantPolicy('hostel_curfew_cases'),
  ],
)

/** The timeline: what the hostel was told and what it did. Unique per source event, so a repeat is harmless (D1334). */
export const presenceLog = pgTable(
  'hostel_presence_log',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    at: timestamp({ withTimezone: true }).notNull(),
    kind: text().notNull(),
    source: text().notNull(),
    sourceRef: text('source_ref'),
    detail: jsonb().notNull().default({}),
  },
  (t) => [
    uniqueIndex('hostel_log_source_once')
      .on(t.institutionId, t.source, t.sourceRef, t.kind)
      .where(sql`source_ref is not null`),
    index('hostel_log_student').on(t.studentId, t.at.desc()),
    check(
      'hostel_log_kind',
      sql`kind in ('library_entered', 'library_exited', 'library_unconfirmed', 'case_opened', 'student_nudged', 'warden_alerted', 'guardian_alerted', 'case_resolved', 'late_pass_decided', 'case_held', 'manual_mark_replaced')`,
    ),
    tenantPolicy('hostel_presence_log'),
  ],
)

/** How far this institution's consumer has read each source's outbox. */
export const eventCursors = pgTable(
  'hostel_event_cursors',
  {
    institutionId: tenantId(),
    source: text().notNull(),
    lastId: bigint('last_id', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.institutionId, t.source] }), tenantPolicy('hostel_event_cursors')],
)

/** A disciplinary record against a resident; withdrawn rather than deleted (P2-22b, D1358). */
export const discipline = pgTable(
  'hostel_discipline',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    points: smallint().notNull(),
    action: text().notNull(),
    reason: text().notNull(),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    withdrawnBy: text('withdrawn_by').references(() => users.id, { onDelete: 'set null' }),
    withdrawReason: text('withdraw_reason'),
  },
  (t) => [
    index('hostel_discipline_student').on(t.studentId, t.createdAt.desc()),
    check('hostel_discipline_points', sql`points between 1 and 20`),
    check('hostel_discipline_action', sql`action in ('warning', 'written_warning', 'fine', 'suspension', 'other')`),
    check('hostel_discipline_reason', sql`length(trim(reason)) between 5 and 500`),
    check(
      'hostel_discipline_withdraw',
      sql`(withdrawn_at is null) = (withdraw_reason is null) and (withdraw_reason is null or length(trim(withdraw_reason)) between 5 and 300)`,
    ),
    tenantPolicy('hostel_discipline'),
  ],
)

// --- mess, room requests and the condition checklist (P2-22d, P2-22e) --------

/** A kitchen: one block's, or the campus's when `blockId` is null. */
export const messes = pgTable(
  'hostel_messes',
  {
    id: pk(),
    institutionId: tenantId(),
    blockId: uuid('block_id').references(() => blocks.id, { onDelete: 'set null' }),
    name: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_messes_name_once').on(t.institutionId, sql`lower(name)`),
    check('hostel_messes_name', sql`length(trim(name)) between 2 and 80`),
    tenantPolicy('hostel_messes'),
  ],
)

export const MEALS = ['breakfast', 'lunch', 'snacks', 'dinner'] as const
export const DIETS = ['veg', 'non_veg', 'jain'] as const

/** A meal plan: a monthly fee and the meals it includes. Charged through Fees like a bed (D1372). */
export const messPlans = pgTable(
  'hostel_mess_plans',
  {
    id: pk(),
    institutionId: tenantId(),
    messId: uuid('mess_id')
      .notNull()
      .references(() => messes.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    monthlyFeePaise: bigint('monthly_fee_paise', { mode: 'number' }).notNull(),
    meals: text().array().notNull().default(sql`ARRAY['breakfast', 'lunch', 'snacks', 'dinner']`),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_mess_plans_name_once').on(t.messId, sql`lower(name)`),
    check('hostel_mess_plans_name', sql`length(trim(name)) between 2 and 60`),
    check('hostel_mess_plans_fee', sql`monthly_fee_paise > 0`),
    check('hostel_mess_plans_meals', sql`cardinality(meals) between 1 and 4 and meals <@ ARRAY['breakfast', 'lunch', 'snacks', 'dinner']`),
    tenantPolicy('hostel_mess_plans'),
  ],
)

/** One dish line of the weekly menu: a weekday, a meal and a diet (D1370). */
export const messMenu = pgTable(
  'hostel_mess_menu',
  {
    id: pk(),
    institutionId: tenantId(),
    messId: uuid('mess_id')
      .notNull()
      .references(() => messes.id, { onDelete: 'cascade' }),
    weekday: smallint().notNull(),
    meal: text().notNull(),
    diet: text().notNull(),
    items: text().notNull(),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('hostel_mess_menu_slot').on(t.messId, t.weekday, t.meal, t.diet),
    check('hostel_mess_menu_weekday', sql`weekday between 1 and 7`),
    check('hostel_mess_menu_meal', sql`meal in ('breakfast', 'lunch', 'snacks', 'dinner')`),
    check('hostel_mess_menu_diet', sql`diet in ('veg', 'non_veg', 'jain')`),
    check('hostel_mess_menu_items', sql`length(trim(items)) between 2 and 300`),
    tenantPolicy('hostel_mess_menu'),
  ],
)

/** A resident on a plan; one open at a time. `toOn` is exclusive, as a stay's end is in Fees. */
export const messSubscriptions = pgTable(
  'hostel_mess_subscriptions',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    planId: uuid('plan_id')
      .notNull()
      .references(() => messPlans.id, { onDelete: 'restrict' }),
    diet: text().notNull().default('veg'),
    fromOn: date('from_on').notNull(),
    toOn: date('to_on'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_mess_subs_one_open')
      .on(t.studentId)
      .where(sql`to_on is null`),
    index('hostel_mess_subs_plan').on(t.planId),
    check('hostel_mess_subs_diet', sql`diet in ('veg', 'non_veg', 'jain')`),
    check('hostel_mess_subs_dates', sql`to_on is null or to_on >= from_on`),
    tenantPolicy('hostel_mess_subscriptions'),
  ],
)

/** A rebate for days away; recorded with its amount, posted to Fees when Fees has credit notes (D1376). */
export const messRebates = pgTable(
  'hostel_mess_rebates',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => messSubscriptions.id, { onDelete: 'cascade' }),
    fromOn: date('from_on').notNull(),
    toOn: date('to_on').notNull(),
    reason: text().notNull(),
    status: text().notNull().default('requested'),
    amountPaise: bigint('amount_paise', { mode: 'number' }),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    /** When an administrator posted it to Fees, and one entry per term it touched (D1376 revised). */
    postedAt: timestamp('posted_at', { withTimezone: true }),
    postedBy: text('posted_by').references(() => users.id, { onDelete: 'set null' }),
    postings: jsonb(),
    createdAt: createdAt(),
  },
  (t) => [
    index('hostel_mess_rebates_student').on(t.studentId, t.fromOn),
    index('hostel_mess_rebates_open')
      .on(t.institutionId)
      .where(sql`status = 'requested'`),
    check('hostel_mess_rebates_dates', sql`to_on >= from_on and to_on - from_on < 31`),
    check('hostel_mess_rebates_status', sql`status in ('requested', 'approved', 'refused', 'cancelled')`),
    check('hostel_mess_rebates_reason', sql`length(trim(reason)) >= 5`),
    check('hostel_mess_rebates_amount', sql`(status = 'approved') = (amount_paise is not null) and (amount_paise is null or amount_paise >= 0)`),
    tenantPolicy('hostel_mess_rebates'),
  ],
)

/** One rating per resident, meal and day; a second replaces the first. */
export const messRatings = pgTable(
  'hostel_mess_ratings',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    messId: uuid('mess_id')
      .notNull()
      .references(() => messes.id, { onDelete: 'cascade' }),
    onDate: date('on_date').notNull(),
    meal: text().notNull(),
    stars: smallint().notNull(),
    comment: text(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('hostel_mess_ratings_once').on(t.studentId, t.onDate, t.meal),
    index('hostel_mess_ratings_mess').on(t.messId, t.onDate),
    check('hostel_mess_ratings_meal', sql`meal in ('breakfast', 'lunch', 'snacks', 'dinner')`),
    check('hostel_mess_ratings_stars', sql`stars between 1 and 5`),
    check('hostel_mess_ratings_comment', sql`comment is null or length(comment) between 1 and 300`),
    tenantPolicy('hostel_mess_ratings'),
  ],
)

/** A resident's request to move or swap beds; the warden decides, and approval runs allocate and vacate (D1380). */
export const roomRequests = pgTable(
  'hostel_room_requests',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text().notNull(),
    reason: text().notNull(),
    fromAllocationId: uuid('from_allocation_id')
      .notNull()
      .references(() => allocations.id, { onDelete: 'cascade' }),
    preferredBlockId: uuid('preferred_block_id').references(() => blocks.id, { onDelete: 'set null' }),
    preferredRoomId: uuid('preferred_room_id').references(() => rooms.id, { onDelete: 'set null' }),
    peerId: text('peer_id').references(() => users.id, { onDelete: 'set null' }),
    peerAllocationId: uuid('peer_allocation_id').references(() => allocations.id, { onDelete: 'set null' }),
    peerStatus: text('peer_status'),
    status: text().notNull().default('requested'),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionReason: text('decision_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_room_requests_one_open')
      .on(t.studentId)
      .where(sql`status = 'requested'`),
    index('hostel_room_requests_peer')
      .on(t.peerId)
      .where(sql`status = 'requested'`),
    index('hostel_room_requests_queue')
      .on(t.institutionId, t.createdAt)
      .where(sql`status = 'requested'`),
    check('hostel_room_requests_kind', sql`kind in ('change', 'swap')`),
    check('hostel_room_requests_status', sql`status in ('requested', 'approved', 'refused', 'cancelled')`),
    check('hostel_room_requests_peer_status', sql`peer_status is null or peer_status in ('pending', 'accepted', 'declined')`),
    check('hostel_room_requests_swap_shape', sql`(kind = 'swap') = (peer_status is not null) and (kind = 'swap' or peer_id is null)`),
    check('hostel_room_requests_reason', sql`length(trim(reason)) >= 5`),
    check('hostel_room_requests_decided', sql`(status = 'requested') = (decided_at is null) or status = 'cancelled'`),
    tenantPolicy('hostel_room_requests'),
  ],
)

/** An item of a room's condition at check-in or check-out; a damaged one may carry a charge (D1383, D1385). */
export const conditionChecks = pgTable(
  'hostel_condition_checks',
  {
    id: pk(),
    institutionId: tenantId(),
    allocationId: uuid('allocation_id')
      .notNull()
      .references(() => allocations.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    phase: text().notNull(),
    item: text().notNull(),
    condition: text().notNull(),
    note: text(),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    damagePaise: bigint('damage_paise', { mode: 'number' }),
    damageReason: text('damage_reason'),
    damageChargedBy: text('damage_charged_by').references(() => users.id, { onDelete: 'set null' }),
    damageChargedAt: timestamp('damage_charged_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('hostel_condition_once').on(t.allocationId, t.phase, sql`lower(item)`),
    check('hostel_condition_phase', sql`phase in ('check_in', 'check_out')`),
    check('hostel_condition_item', sql`length(trim(item)) between 2 and 60`),
    check('hostel_condition_condition', sql`condition in ('good', 'fair', 'damaged')`),
    check('hostel_condition_note', sql`note is null or length(note) between 1 and 300`),
    check('hostel_condition_damage', sql`damage_paise is null or (damage_paise > 0 and condition = 'damaged' and phase = 'check_out')`),
    tenantPolicy('hostel_condition_checks'),
  ],
)

export type Block = typeof blocks.$inferSelect
export type Room = typeof rooms.$inferSelect
export type Allocation = typeof allocations.$inferSelect
export type CheckIn = typeof checkIns.$inferSelect
export type Leave = typeof leaves.$inferSelect
export type Visitor = typeof visitors.$inferSelect

// --- maintenance tickets (P2-22c) -------------------------------------------

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })

/** A tenant's override of a ticket category's service times; the defaults live in code (D1372). */
export const ticketCategories = pgTable(
  'hostel_ticket_categories',
  {
    institutionId: tenantId(),
    code: text().notNull(),
    label: text().notNull(),
    resolveMinutes: integer('resolve_minutes').notNull(),
    escalateAfterMinutes: integer('escalate_after_minutes').notNull(),
    active: boolean().notNull().default(true),
  },
  (t) => [
    primaryKey({ columns: [t.institutionId, t.code] }),
    check('hostel_ticket_categories_code', sql`code ~ '^[a-z][a-z_]{1,29}$'`),
    check('hostel_ticket_categories_label', sql`length(trim(label)) between 2 and 60`),
    check('hostel_ticket_categories_times', sql`resolve_minutes between 30 and 43200 and escalate_after_minutes between 15 and resolve_minutes`),
    tenantPolicy('hostel_ticket_categories'),
  ],
)

/** One maintenance ticket: a room or a common area, with a service time and a level in the escalation chain (D1370, D1371). */
export const tickets = pgTable(
  'hostel_tickets',
  {
    id: pk(),
    institutionId: tenantId(),
    category: text().notNull(),
    priority: text().notNull().default('normal'),
    title: text().notNull(),
    description: text().notNull(),
    raisedBy: text('raised_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
    studentId: text('student_id').references(() => users.id, { onDelete: 'cascade' }),
    blockId: uuid('block_id').notNull().references(() => blocks.id, { onDelete: 'cascade' }),
    roomId: uuid('room_id').references(() => rooms.id, { onDelete: 'set null' }),
    floor: smallint().notNull(),
    status: text().notNull().default('open'),
    level: smallint().notNull().default(0),
    assignedTo: text('assigned_to').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    levelDueAt: timestamp('level_due_at', { withTimezone: true }).notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    resolutionNote: text('resolution_note'),
    closedReason: text('closed_reason'),
    rating: smallint(),
    ratingComment: text('rating_comment'),
    reopenCount: smallint('reopen_count').notNull().default(0),
  },
  (t) => [
    index('hostel_tickets_active').on(t.institutionId, t.levelDueAt).where(sql`status in ('open', 'acknowledged', 'in_progress')`),
    index('hostel_tickets_place').on(t.blockId, t.floor, t.status),
    index('hostel_tickets_room').on(t.roomId).where(sql`status not in ('closed', 'cancelled')`),
    index('hostel_tickets_person').on(t.raisedBy),
    index('hostel_tickets_student').on(t.studentId),
    index('hostel_tickets_resolved').on(t.resolvedAt).where(sql`status = 'resolved'`),
    check('hostel_tickets_priority', sql`priority in ('low', 'normal', 'high', 'urgent')`),
    check('hostel_tickets_status', sql`status in ('open', 'acknowledged', 'in_progress', 'resolved', 'closed', 'cancelled')`),
    check('hostel_tickets_level', sql`level between 0 and 4`),
    check('hostel_tickets_title', sql`length(trim(title)) between 3 and 120`),
    check('hostel_tickets_description', sql`length(trim(description)) between 5 and 2000`),
    check('hostel_tickets_resolved', sql`status <> 'resolved' or (resolved_at is not null and resolution_note is not null)`),
    check('hostel_tickets_closed', sql`(status in ('closed', 'cancelled')) = (closed_at is not null and closed_reason is not null)`),
    check('hostel_tickets_closed_reason', sql`closed_reason is null or closed_reason in ('confirmed', 'auto', 'cancelled')`),
    check('hostel_tickets_rating', sql`rating is null or (rating between 1 and 5 and closed_reason is not distinct from 'confirmed')`),
    check('hostel_tickets_rating_comment', sql`rating_comment is null or (rating is not null and length(rating_comment) <= 500)`),
    tenantPolicy('hostel_tickets'),
  ],
)

/** Append-only history of a ticket (D1382); a trigger refuses edits and deletes. */
export const ticketEvents = pgTable(
  'hostel_ticket_events',
  {
    id: pk(),
    institutionId: tenantId(),
    ticketId: uuid('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
    at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    actorId: text('actor_id').references(() => users.id, { onDelete: 'set null' }),
    kind: text().notNull(),
    fromLevel: smallint('from_level'),
    toLevel: smallint('to_level'),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    reason: text(),
    detail: jsonb().notNull().default({}),
  },
  (t) => [
    index('hostel_ticket_events_ticket').on(t.ticketId, t.at),
    check(
      'hostel_ticket_events_kind',
      sql`kind in ('created', 'acknowledged', 'status_changed', 'assigned', 'escalated_manual', 'escalated_auto', 'sla_breached_final', 'resolved', 'reopened', 'cancelled', 'rated', 'closed', 'photo_added')`,
    ),
    check('hostel_ticket_events_reason', sql`reason is null or length(reason) between 3 and 500`),
    tenantPolicy('hostel_ticket_events'),
  ],
)

/** A photo of the fault, kept in the database like a notice attachment (D1381). */
export const ticketPhotos = pgTable(
  'hostel_ticket_photos',
  {
    id: pk(),
    institutionId: tenantId(),
    ticketId: uuid('ticket_id').notNull().references(() => tickets.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    type: text().notNull(),
    size: integer().notNull(),
    sha256: text().notNull(),
    content: bytea().notNull(),
    addedBy: text('added_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('hostel_ticket_photos_ticket').on(t.ticketId),
    check('hostel_ticket_photos_type', sql`type in ('image/png', 'image/jpeg')`),
    check('hostel_ticket_photos_size', sql`size = octet_length(content) and size between 1 and 5242880`),
    check('hostel_ticket_photos_name', sql`length(trim(name)) between 1 and 200`),
    tenantPolicy('hostel_ticket_photos'),
  ],
)
