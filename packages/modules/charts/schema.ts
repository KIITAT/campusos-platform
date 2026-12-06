import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { institutions, tenantPolicy, users } from '@campusos/db'

// The CHECK constraints, row-level policies, grants and DPDP hooks live in migrations/0000_chart_definitions.sql;
// this file only names what queries touch. Recipes hold presentation choices and declared filters, never result rows.
const tenantId = () => uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' })

export const chartDefinitions = pgTable('charts_definitions', {
  institutionId: tenantId(), id: uuid().notNull(),
  ownerUserId: text('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  shareRole: text('share_role'), definition: jsonb().notNull(), revision: integer().notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.institutionId, table.id] }),
  index('charts_definitions_owner').on(table.institutionId, table.ownerUserId, table.createdAt.desc(), table.id.desc()),
  tenantPolicy('charts_definitions'),
])

export const chartSettings = pgTable('charts_settings', {
  institutionId: uuid('institution_id').primaryKey().references(() => institutions.id, { onDelete: 'cascade' }),
  colours: text().array().notNull().default([]),
}, () => [tenantPolicy('charts_settings')])
