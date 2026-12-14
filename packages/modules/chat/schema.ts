import { bigint, boolean, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { institutions, tenantPolicy, users } from '@campusos/db'

// CHECK constraints, guards, notify triggers and the DPDP hooks live in
// migrations/0000_chat.sql; this file only names what queries touch.
const tenantId = () => uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' })
const at = (name: string) => timestamp(name, { withTimezone: true })

export const chatSettings = pgTable('chat_settings', {
  institutionId: uuid('institution_id').primaryKey().references(() => institutions.id, { onDelete: 'cascade' }),
  retentionDays: integer('retention_days').notNull().default(365), updatedAt: at('updated_at').notNull().defaultNow(), updatedBy: text('updated_by').references(() => users.id),
}, () => [tenantPolicy('chat_settings')])

export const chatConversations = pgTable('chat_conversations', {
  id: uuid().primaryKey().defaultRandom(), institutionId: tenantId(), kind: text().notNull(), name: text(), topic: text(),
  createdBy: text('created_by').notNull().references(() => users.id), studentId: text('student_id').references(() => users.id), dmKey: text('dm_key'),
  safeguarded: boolean().notNull().default(false), lastSeq: bigint('last_seq', { mode: 'number' }).notNull().default(0),
  archivedAt: at('archived_at'), createdAt: at('created_at').notNull().defaultNow(),
}, table => [unique('chat_conversations_institution_id_id_key').on(table.institutionId, table.id), tenantPolicy('chat_conversations')])

export const chatMembers = pgTable('chat_members', {
  institutionId: uuid('institution_id').notNull(), conversationId: uuid('conversation_id').notNull(), userId: text('user_id').notNull().references(() => users.id),
  role: text().notNull().default('member'), joinedAt: at('joined_at').notNull().defaultNow(), lastReadSeq: bigint('last_read_seq', { mode: 'number' }).notNull().default(0), notifiedAt: at('notified_at'),
}, table => [primaryKey({ columns: [table.conversationId, table.userId] }), foreignKey({ columns: [table.institutionId, table.conversationId], foreignColumns: [chatConversations.institutionId, chatConversations.id] }).onDelete('cascade'), index('chat_members_user').on(table.userId), tenantPolicy('chat_members')])

export const chatMessages = pgTable('chat_messages', {
  id: uuid().primaryKey().defaultRandom(), institutionId: uuid('institution_id').notNull(), conversationId: uuid('conversation_id').notNull(),
  seq: bigint({ mode: 'number' }).notNull(), authorId: text('author_id').notNull().references(() => users.id), threadRootId: uuid('thread_root_id'),
  body: text().notNull(), version: integer().notNull().default(1), editedAt: at('edited_at'), deletedAt: at('deleted_at'), deletedBy: text('deleted_by').references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
}, table => [unique('chat_messages_institution_id_id_key').on(table.institutionId, table.id), unique('chat_messages_conversation_id_seq_key').on(table.conversationId, table.seq), foreignKey({ columns: [table.institutionId, table.conversationId], foreignColumns: [chatConversations.institutionId, chatConversations.id] }).onDelete('cascade'), index('chat_messages_age').on(table.institutionId, table.createdAt), index('chat_messages_author').on(table.authorId), tenantPolicy('chat_messages')])

export const chatMessageVersions = pgTable('chat_message_versions', {
  institutionId: uuid('institution_id').notNull(), messageId: uuid('message_id').notNull(), version: integer().notNull(), body: text().notNull(), replacedAt: at('replaced_at').notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.messageId, table.version] }), foreignKey({ columns: [table.institutionId, table.messageId], foreignColumns: [chatMessages.institutionId, chatMessages.id] }).onDelete('cascade'), tenantPolicy('chat_message_versions')])
