import { sql } from 'drizzle-orm'
import { check, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import type { withTenant } from './client'
import { tenantPolicy } from './rls'
import { institutions } from './schema'

/**
 * One organisation profile per institution (P2-30, D2480 to D2483). No row means India, so nothing is written for an
 * existing customer. In cut a nobody can write the table: the application role may only read it.
 *
 * A subpath export (`@campusos/db/profile`) lent to plugins by the host. Nothing here may be exported from `index.ts` or
 * `schema.ts`: a new name there changes every module archive (D2512).
 */
export const institutionProfile = pgTable('institution_profile', {
  institutionId: uuid('institution_id').primaryKey().references(() => institutions.id, { onDelete: 'cascade' }),
  country: text().notNull().default('IN'),
  timeZone: text('time_zone').notNull().default('Asia/Kolkata'),
  baseCurrency: text('base_currency').notNull().default('INR'),
  fiscalYearStartMonth: smallint('fiscal_year_start_month').notNull().default(4),
  locale: text().notNull().default('en-IN'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, () => [
  check('institution_profile_country', sql`country ~ '^[A-Z]{2}$'`),
  check('institution_profile_zone', sql`length(time_zone) between 1 and 64`),
  check('institution_profile_currency', sql`base_currency ~ '^[A-Z]{3}$'`),
  check('institution_profile_fy_month', sql`fiscal_year_start_month between 1 and 12`),
  check('institution_profile_locale', sql`locale ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$'`),
  tenantPolicy('institution_profile'),
])

export type Profile = { country: string; timeZone: string; baseCurrency: string; fiscalYearStartMonth: number; locale: string }
type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

/** The zone and the day of the tenant, read once per query (D2513): there is no function to call per row. */
export const ZONE = sql`(select public.campusos_zone())`
export const TODAY = sql`(select public.campusos_today())`

const tenant = sql`current_setting('app.institution_id', true)`
const noTenant = () => new Error('the organisation profile was read without a tenant: the answer would be India for everybody')

/** Throws when the transaction carries no tenant. The rule of who is the source is written once, in `campusos_profile()`. */
export async function profileWithin(tx: Tx): Promise<Profile> {
  const [row] = (await tx.execute<Profile & { tenant: string | null }>(sql`select ${tenant} as tenant, p.country,
    p.time_zone as "timeZone", p.base_currency as "baseCurrency", p.fiscal_year_start_month as "fiscalYearStartMonth", p.locale
    from public.campusos_profile() p`)).rows
  const { tenant: id, ...profile } = row!
  if (!id) throw noTenant()
  return profile
}

/** The tenant's local date (YYYY-MM-DD) of `at`, or of now(). Throws without a tenant. */
export async function todayWithin(tx: Tx, at?: Date): Promise<string> {
  const [row] = (await tx.execute<{ tenant: string | null; day: string }>(sql`select ${tenant} as tenant,
    (coalesce(${at?.toISOString() ?? null}::timestamptz, now()) at time zone ${ZONE})::date::text as day`)).rows
  if (!row!.tenant) throw noTenant()
  return row!.day
}
