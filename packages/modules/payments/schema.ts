import { bigint, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { tenantPolicy } from '@campusos/db'

// Written by hand from migrations/0000_payments.sql; this file only names the columns queries touch.
// The CHECK and foreign-key constraints, unique and partial indexes, grants, trigger and DPDP hook live in the migration.

const at = (name: string) => timestamp(name, { withTimezone: true })

export const paymentsConnections = pgTable('payments_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  gateway: text('gateway').notNull(),
  mode: text('mode').$type<'test' | 'live'>().notNull(),
  label: text('label').notNull(),
  settings: jsonb('settings').$type<Record<string, string>>().notNull().default({}),
  sealed: text('sealed'),
  sealedPending: text('sealed_pending'),
  settingsPending: jsonb('settings_pending').$type<Record<string, string>>(),
  state: text('state').$type<'draft' | 'submitted' | 'waiting' | 'active' | 'stopped'>().notNull().default('draft'),
  clearingAccountId: uuid('clearing_account_id'),
  setBy: text('set_by'),
  approvedBy: text('approved_by'),
  setAt: at('set_at'),
  approvedAt: at('approved_at'),
  activeFrom: at('active_from'),
  siteOrigin: text('site_origin'),
  probedAt: at('probed_at'),
  lastJobAt: at('last_job_at'),
  createdAt: at('created_at').notNull().defaultNow(),
}, () => [tenantPolicy('payments_connections')])

export const paymentsAttempts = pgTable('payments_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  mode: text('mode').$type<'test' | 'live'>().notNull(),
  kind: text('kind').$type<'fee' | 'invoice'>().notNull(),
  studentId: text('student_id'),
  termId: uuid('term_id'),
  invoiceId: uuid('invoice_id'),
  amount: bigint('amount', { mode: 'number' }).notNull(),
  currency: text('currency').notNull(),
  token: text('token').notNull(),
  gatewayRef: text('gateway_ref'),
  checkoutUrl: text('checkout_url'),
  state: text('state').$type<'new' | 'creating' | 'open' | 'processing' | 'paid' | 'attention' | 'expired' | 'failed'>().notNull().default('new'),
  stateAt: at('state_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  nextCheckAt: at('next_check_at'),
  askedAt: at('asked_at'),
  checks: integer('checks').notNull().default(0),
  problem: text('problem'),
  startedBy: text('started_by'),
  createdAt: at('created_at').notNull().defaultNow(),
}, () => [tenantPolicy('payments_attempts')])

export const paymentsCaptures = pgTable('payments_captures', {
  id: uuid('id').primaryKey().defaultRandom(),
  institutionId: uuid('institution_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  attemptId: uuid('attempt_id'),
  gateway: text('gateway').notNull(),
  mode: text('mode').$type<'test' | 'live'>().notNull(),
  studentId: text('student_id'),
  termId: uuid('term_id'),
  invoiceId: uuid('invoice_id'),
  gatewayPaymentId: text('gateway_payment_id').notNull(),
  amount: bigint('amount', { mode: 'number' }).notNull(),
  currency: text('currency').notNull(),
  paidAt: at('paid_at').notNull(),
  method: text('method').$type<'upi' | 'card' | 'bank_transfer' | 'other'>().notNull(),
  receiptId: uuid('receipt_id'),
  problem: text('problem'),
  flag: text('flag').$type<'second_payment' | 'not_due' | 'maybe_double'>(),
  resolvedAt: at('resolved_at'),
  resolvedBy: text('resolved_by'),
  resolution: text('resolution'),
  createdAt: at('created_at').notNull().defaultNow(),
}, () => [tenantPolicy('payments_captures')])
