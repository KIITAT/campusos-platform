import { sql } from 'drizzle-orm'
import { boolean, check, date, index, integer, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { idempotencyKeysTable, institutions, tenantPolicy, users } from '@campusos/db'
import { offerings, sections } from '@campusos/module-academic/schema'

/**
 * Learning: what a teacher set for a class or a section, and who did it. The guards, the erasure function and the
 * purge live in migrations/, which is what creates these tables.
 */

const tenantId = () => uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' })
const at = (name: string) => timestamp(name, { withTimezone: true })

export const spaces = pgTable(
  'learn_spaces',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    kind: text().$type<'class' | 'section' | 'training'>().notNull(),
    offeringId: uuid('offering_id').references(() => offerings.id),
    sectionId: uuid('section_id').references(() => sections.id),
    title: text(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('learn_spaces_tenant_id').on(t.institutionId, t.id),
    uniqueIndex('learn_spaces_offering').on(t.offeringId).where(sql`offering_id is not null`),
    uniqueIndex('learn_spaces_section').on(t.sectionId).where(sql`section_id is not null`),
    tenantPolicy('learn_spaces'),
  ],
)

export const posts = pgTable(
  'learn_posts',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    spaceId: uuid('space_id').notNull(),
    kind: text().$type<'homework' | 'diary'>().notNull(),
    title: text().notNull(),
    body: text().notNull().default(''),
    linkUrl: text('link_url'),
    forDate: date('for_date').notNull(),
    dueAt: at('due_at'),
    timeZone: text('time_zone').notNull(),
    revision: integer().notNull().default(1),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    withdrawnAt: at('withdrawn_at'),
    withdrawnBy: text('withdrawn_by').references(() => users.id, { onDelete: 'set null' }),
    withdrawReason: text('withdraw_reason'),
    /** What a pupil hands in here; `file` and `text_or_file` come with files (cut d). */
    accepts: text().$type<'none' | 'text' | 'file' | 'text_or_file'>().notNull().default('none'),
    cutoffAt: at('cutoff_at'),
  },
  (t) => [
    unique('learn_posts_tenant_id').on(t.institutionId, t.id),
    index('learn_posts_space_day').on(t.spaceId, t.forDate.desc(), t.id),
    tenantPolicy('learn_posts'),
  ],
)

export const ticks = pgTable(
  'learn_ticks',
  {
    institutionId: tenantId(),
    postId: uuid('post_id').notNull(),
    studentId: text('student_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    state: text().$type<'done' | 'not_done' | 'excused'>().notNull(),
    markedBy: text('marked_by'),
    markedAt: at('marked_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.studentId] }),
    index('learn_ticks_student').on(t.studentId),
    check('learn_ticks_state', sql`state in ('done', 'not_done', 'excused')`),
    tenantPolicy('learn_ticks'),
  ],
)

export const alerts = pgTable(
  'learn_alerts',
  {
    institutionId: tenantId(),
    studentId: text('student_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
    alertedAt: at('alerted_at').notNull(),
  },
  () => [tenantPolicy('learn_alerts')],
)

export const extensions = pgTable(
  'learn_extensions',
  {
    institutionId: tenantId(),
    postId: uuid('post_id').notNull(),
    studentId: text('student_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    dueAt: at('due_at').notNull(),
    reason: text().notNull(),
    grantedBy: text('granted_by'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.postId, t.studentId] }), tenantPolicy('learn_extensions')],
)

export const submissions = pgTable(
  'learn_submissions',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    postId: uuid('post_id').notNull(),
    studentId: text('student_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    attempt: smallint().notNull(),
    body: text().notNull().default(''),
    handedInAt: at('handed_in_at').notNull().defaultNow(),
    late: boolean().notNull().default(false),
    feedback: text(),
    again: boolean().notNull().default(false),
    returnedAt: at('returned_at'),
    returnedBy: text('returned_by'),
  },
  (t) => [
    unique('learn_submissions_tenant_id').on(t.institutionId, t.id),
    unique('learn_submissions_attempt').on(t.postId, t.studentId, t.attempt),
    index('learn_submissions_student').on(t.studentId),
    tenantPolicy('learn_submissions'),
  ],
)

/** Staff training (P2-39 g): what a space of kind `training` asks for. */
export const trainings = pgTable(
  'learn_trainings',
  {
    spaceId: uuid('space_id').primaryKey(),
    institutionId: tenantId(),
    body: text().notNull().default(''),
    linkUrl: text('link_url'),
    finish: text().$type<'self' | 'recorded'>().notNull(),
    days: smallint().notNull(),
    revision: integer().notNull().default(1),
    createdAt: at('created_at').notNull().defaultNow(),
    closedAt: at('closed_at'),
  },
  (t) => [unique('learn_trainings_tenant_id').on(t.institutionId, t.spaceId), tenantPolicy('learn_trainings')],
)

/** The groups a training was assigned to, so that somebody who joins one later is added. */
export const trainingGroups = pgTable(
  'learn_training_groups',
  {
    institutionId: tenantId(),
    trainingId: uuid('training_id').notNull(),
    kind: text().$type<'all' | 'department' | 'designation'>().notNull(),
    value: text().notNull().default(''),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.trainingId, t.kind, t.value] }), tenantPolicy('learn_training_groups')],
)

export const enrolments = pgTable(
  'learn_enrolments',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    trainingId: uuid('training_id').notNull(),
    /** `hr_staff.id`, with no foreign key: `hr` may be absent. */
    staffId: uuid('staff_id'),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    personName: text('person_name').notNull(),
    assignedOn: date('assigned_on').notNull().default(sql`public.campusos_today()`),
    dueOn: date('due_on').notNull(),
    assignedBy: text('assigned_by'),
    completedOn: date('completed_on'),
    source: text().$type<'self' | 'recorded'>(),
    completedRevision: integer('completed_revision'),
    note: text(),
    recordedBy: text('recorded_by'),
    cancelledAt: at('cancelled_at'),
    cancelReason: text('cancel_reason'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('learn_enrolments_training_idx').on(t.trainingId),
    index('learn_enrolments_user').on(t.userId).where(sql`user_id is not null`),
    index('learn_enrolments_staff').on(t.staffId).where(sql`staff_id is not null`),
    tenantPolicy('learn_enrolments'),
  ],
)

/** Files (cut d): the switch and the space. Only the operator of the server gives space (D2923). */
export const settings = pgTable(
  'learn_settings',
  {
    institutionId: uuid('institution_id').primaryKey().references(() => institutions.id, { onDelete: 'cascade' }),
    teacherFiles: boolean('teacher_files').notNull().default(false),
    fileQuotaMb: integer('file_quota_mb').notNull().default(0),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  () => [tenantPolicy('learn_settings')],
)

/** What a stored file belongs to. The bytes are a `documents_files` row and may be gone; this row outlives them. */
export const files = pgTable(
  'learn_files',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    postId: uuid('post_id'),
    submissionId: uuid('submission_id'),
    itemId: uuid('item_id'),
    studentId: text('student_id').references(() => users.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id'),
    name: text().notNull(),
    mediaType: text('media_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text().notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    removedAt: at('removed_at'),
    freedAt: at('freed_at'),
  },
  (t) => [
    uniqueIndex('learn_files_one_per_post').on(t.postId).where(sql`post_id is not null and removed_at is null and freed_at is null`),
    index('learn_files_stored').on(t.institutionId).where(sql`document_id is not null`),
    index('learn_files_document').on(t.documentId).where(sql`document_id is not null`),
    index('learn_files_student_idx').on(t.studentId).where(sql`student_id is not null`),
    tenantPolicy('learn_files'),
  ],
)

/** Material (cut e): units of a class, their pages and links, and who said "I have read this". Removed, never deleted. */
export const units = pgTable(
  'learn_units',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    spaceId: uuid('space_id').notNull(),
    title: text().notNull(),
    position: smallint().notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    removedAt: at('removed_at'),
  },
  (t) => [unique('learn_units_tenant_id').on(t.institutionId, t.id), index('learn_units_order').on(t.spaceId, t.position, t.createdAt).where(sql`removed_at is null`), tenantPolicy('learn_units')],
)

export const items = pgTable(
  'learn_items',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    unitId: uuid('unit_id').notNull(),
    kind: text().$type<'page' | 'link'>().notNull(),
    title: text().notNull(),
    body: text().notNull().default(''),
    linkUrl: text('link_url'),
    position: smallint().notNull(),
    revision: integer().notNull().default(1),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
    removedAt: at('removed_at'),
  },
  (t) => [unique('learn_items_tenant_id').on(t.institutionId, t.id), index('learn_items_order').on(t.unitId, t.position, t.createdAt).where(sql`removed_at is null`), tenantPolicy('learn_items')],
)

export const reads = pgTable(
  'learn_reads',
  {
    institutionId: tenantId(),
    itemId: uuid('item_id').notNull(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    revision: integer().notNull(),
    readAt: at('read_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.userId] }), index('learn_reads_user').on(t.userId), tenantPolicy('learn_reads')],
)

export const learnKeys = idempotencyKeysTable('learn_idempotency_keys')
