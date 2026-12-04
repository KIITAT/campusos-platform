import { sql } from 'drizzle-orm'
import { check, index, integer, pgPolicy, pgTable, primaryKey, smallint, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { appRole, inCurrentTenant } from './rls'
import { institutions, users } from './schema'

const actorExists = (erased: boolean) => sql`exists (select 1 from public.users u
  where u.id = assistant_events.actor_id and u.institution_id = assistant_events.institution_id
    and u.erased_at is ${erased ? sql`not null` : sql`null`})`

export const assistantEvents = pgTable('assistant_events', {
  institutionId: uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' }),
  actorId: text('actor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  turnId: uuid('turn_id').notNull(),
  ordinal: smallint().notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  kind: text().notNull(),
  status: text().notNull(),
  tool: text(),
  source: text(),
  rowCount: integer('row_count'),
  keyVersion: smallint('key_version').notNull().default(1),
  commitment: text().notNull(),
}, t => [
  primaryKey({ columns: [t.institutionId, t.turnId, t.ordinal] }),
  uniqueIndex('assistant_one_question').on(t.institutionId, t.turnId).where(sql`kind = 'question'`),
  uniqueIndex('assistant_one_answer').on(t.institutionId, t.turnId).where(sql`kind = 'answer'`),
  index('assistant_event_expiry').on(t.institutionId, t.occurredAt),
  index('assistant_event_subject').on(t.institutionId, t.actorId),
  check('assistant_ordinal', sql`ordinal between 0 and 63`),
  check('assistant_kind', sql`kind in ('question','tool','answer')`),
  check('assistant_status', sql`status in ('received','started','ok','unavailable','denied','limited','busy','cancelled','failed','changed','csv','print')`),
  check('assistant_tool', sql`tool ~ '^[a-z][a-z0-9_]{0,63}$'`),
  check('assistant_source', sql`source ~ '^/[a-z0-9/-]{1,63}$'`),
  check('assistant_row_count', sql`row_count between 0 and 2000`),
  check('assistant_commitment', sql`commitment ~ '^[0-9a-f]{64}$'`),
  pgPolicy('assistant_read', { for: 'select', to: appRole, using: inCurrentTenant() }),
  pgPolicy('assistant_write', { for: 'insert', to: appRole, withCheck: sql`${inCurrentTenant()} and ${actorExists(false)}` }),
  pgPolicy('assistant_erase', { for: 'delete', to: appRole, using: sql`${inCurrentTenant()} and ${actorExists(true)}` }),
]).enableRLS()
