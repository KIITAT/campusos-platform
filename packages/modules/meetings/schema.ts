import { boolean, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { institutions, tenantPolicy, users } from '@campusos/db'

// CHECK constraints, partial indexes and the DPDP hooks live in migrations/0000_meeting_links.sql;
// this file only names what queries touch.
const tenantId = () => uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' })
const at = (name: string) => timestamp(name, { withTimezone: true })

export const meetingsSettings = pgTable('meetings_settings', {
  institutionId: uuid('institution_id').primaryKey().references(() => institutions.id, { onDelete: 'cascade' }),
  timeZone: text('time_zone').notNull(), updatedAt: at('updated_at').notNull().defaultNow(), updatedBy: text('updated_by').references(() => users.id),
}, () => [tenantPolicy('meetings_settings')])

export const meetings = pgTable('meetings', {
  id: uuid().primaryKey().defaultRandom(), institutionId: tenantId(), title: text().notNull(), note: text(),
  hostId: text('host_id').notNull().references(() => users.id), provider: text().notNull(), url: text(),
  startsAt: at('starts_at').notNull(), endsAt: at('ends_at').notNull(), status: text().notNull().default('scheduled'),
  safeguarded: boolean().notNull().default(false), remindedAt: at('reminded_at'),
  createdAt: at('created_at').notNull().defaultNow(), updatedAt: at('updated_at').notNull().defaultNow(),
}, table => [unique('meetings_institution_id_id_key').on(table.institutionId, table.id), index('meetings_window').on(table.institutionId, table.endsAt), index('meetings_host').on(table.hostId), tenantPolicy('meetings')])

export const meetingsInvites = pgTable('meetings_invites', {
  id: uuid().primaryKey().defaultRandom(), institutionId: tenantId(), meetingId: uuid('meeting_id').notNull(), kind: text().notNull(),
  userId: text('user_id').references(() => users.id), sectionId: uuid('section_id'), studentId: text('student_id').references(() => users.id),
  addedBy: text('added_by').notNull().references(() => users.id), addedAt: at('added_at').notNull().defaultNow(),
}, table => [foreignKey({ columns: [table.institutionId, table.meetingId], foreignColumns: [meetings.institutionId, meetings.id] }).onDelete('cascade'), tenantPolicy('meetings_invites')])

export const meetingsOpens = pgTable('meetings_opens', {
  institutionId: tenantId(), meetingId: uuid('meeting_id').notNull(), userId: text('user_id').notNull().references(() => users.id),
  firstAt: at('first_at').notNull().defaultNow(), lastAt: at('last_at').notNull().defaultNow(), times: integer().notNull().default(1),
}, table => [primaryKey({ columns: [table.meetingId, table.userId] }), foreignKey({ columns: [table.institutionId, table.meetingId], foreignColumns: [meetings.institutionId, meetings.id] }).onDelete('cascade'), tenantPolicy('meetings_opens')])
