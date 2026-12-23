import { sql } from 'drizzle-orm'
import { check, date, index, integer, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { idempotencyKeysTable, institutions, tenantPolicy, users } from '@campusos/db'
import { offerings, sections } from '@campusos/module-academic/schema'

/**
 * Learning: what a teacher set for a class or a section, and who did it. The guards, the erasure function and the
 * purge live in migrations/0000_learning.sql, which is what creates these tables.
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

export const learnKeys = idempotencyKeysTable('learn_idempotency_keys')
