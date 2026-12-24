import { sql } from 'drizzle-orm'
import { tenantPolicy } from './rls'
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core'

export const roleEnum = pgEnum('role', [
  'super_admin',
  'institution_admin',
  'hod',
  'faculty',
  'accounts_staff',
  'library_staff',
  'hostel_staff',
  'student',
  'parent',
  'pending',
])

// ---------------------------------------------------------------------------
// Control plane. No RLS: these are read to *establish* tenant context, so they
// cannot themselves depend on it.
// ---------------------------------------------------------------------------

export const institutions = pgTable('institutions', {
  id: uuid().primaryKey().defaultRandom(),
  slug: text().notNull().unique(),
  name: text().notNull(),
  customDomain: text('custom_domain').unique(),
  allowedEmailDomains: text('allowed_email_domains')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * Entitlements. Deliberately not RLS-scoped (spec 3.4): requireModule() has to
 * read this before a tenant transaction exists. Holds booleans and module ids
 * only -- never put tenant data here.
 */
export const institutionModules = pgTable(
  'institution_modules',
  {
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    moduleId: text('module_id').notNull(),
    enabled: boolean().notNull().default(false),
    enabledAt: timestamp('enabled_at', { withTimezone: true }),
    planTier: text('plan_tier'),
  },
  (t) => [primaryKey({ columns: [t.institutionId, t.moduleId] })],
)

// ---------------------------------------------------------------------------
// Tenant-scoped
// ---------------------------------------------------------------------------

/**
 * Shape of id/name/email/emailVerified/image is fixed by @auth/drizzle-adapter
 * -- including the camelCase `emailVerified` column name and `text` (not uuid)
 * id. institutionId is nullable because the adapter's createUser() runs before
 * we know the tenant; the signIn callback fills it from the subdomain.
 */
export const users = pgTable(
  'users',
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text(),
    email: text().unique(),
    emailVerified: timestamp('emailVerified', { mode: 'date' }),
    image: text(),
    institutionId: uuid('institution_id').references(() => institutions.id, {
      onDelete: 'cascade',
    }),
    role: roleEnum().notNull().default('pending'),
    /**
     * DPDP consent. Recorded with the version of the notice that was shown, so
     * "what did they agree to" has an answer after the notice is rewritten --
     * which it will be, and re-consenting everybody is the whole cost of not
     * having stored this.
     */
    consentedAt: timestamp('consented_at', { withTimezone: true }),
    consentVersion: text('consent_version'),
    /**
     * Erasure is anonymisation, not deletion. A payment, a mark and an
     * attendance record are the institution's own records with their own
     * retention obligations; removing the person leaves those intact and
     * unattributable. The row survives so the foreign keys do.
     */
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    /**
     * Age decides who may consent (DPDP Act s.9) and who may see the record.
     * The range is a trigger, not a CHECK: current_date is not immutable.
     * Read it through `ageStatus`; nothing else computes an age.
     */
    dateOfBirth: date('date_of_birth', { mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Record search (P1-09c, core 0018): a stored lower-cased name, compared as a plain column
    // because lower() and LIKE are not leakproof under row-level security (NEW-175).
    nameKey: text('name_key').generatedAlwaysAs(sql`lower(coalesce(name, ''))`),
  },
  (t) => [
    tenantPolicy('users'),
    index('campusos_users_student_name_key')
      .on(t.institutionId, t.nameKey)
      .where(sql`role = 'student' and erased_at is null`),
  ],
)

/**
 * One saved dashboard per person (P2-26, core 0022): block refs and sizes only.
 * Between users of one institution the isolation is the query (user_id).
 */
export const dashboardLayouts = pgTable(
  'dashboard_layouts',
  {
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    layout: jsonb().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.institutionId, t.userId] }),
    check('dashboard_layout_object', sql`jsonb_typeof(layout) = 'object'`),
    check('dashboard_layout_size', sql`pg_column_size(layout) <= 8192`),
    tenantPolicy('dashboard_layouts'),
  ],
)

/** Offline work (P2-34, 0027): the switch, off unless a row says on. */
export const offlineSettings = pgTable(
  'offline_settings',
  {
    institutionId: uuid('institution_id').primaryKey().references(() => institutions.id, { onDelete: 'cascade' }),
    enabled: boolean().notNull().default(false),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [tenantPolicy('offline_settings')],
)

/** Per person and browser, the key that encrypts what that browser keeps. Never deleted by the application. */
export const offlineDevices = pgTable(
  'offline_devices',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    code: text().notNull(),
    label: text().notNull(),
    dataKey: text('data_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    unique('offline_devices_code').on(t.institutionId, t.code),
    check('offline_devices_shape', sql`code ~ '^[A-Z2-9]{4}$' AND length(label) BETWEEN 1 AND 60 AND data_key ~ '^[A-Za-z0-9+/]{43}=$'`),
    index('offline_devices_user').on(t.userId),
    tenantPolicy('offline_devices'),
  ],
)

/** A refused command its author could not resolve: read and settled by a person, never executed. */
export const offlineHeld = pgTable(
  'offline_held',
  {
    institutionId: uuid('institution_id').notNull().references(() => institutions.id, { onDelete: 'cascade' }),
    id: uuid().notNull(),
    deviceId: uuid('device_id').references(() => offlineDevices.id, { onDelete: 'set null' }),
    authorId: text('author_id').references(() => users.id, { onDelete: 'set null' }),
    handedBy: text('handed_by').references(() => users.id, { onDelete: 'set null' }),
    kind: text().notNull(),
    summary: text().notNull(),
    slipRef: text('slip_ref'),
    body: jsonb(),
    code: text().notNull(),
    message: text().notNull(),
    uncertain: boolean().notNull(),
    capturedAt: timestamp('captured_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    outcome: text().$type<'recorded' | 'not_needed' | 'kept_server'>(),
    settledBy: text('settled_by').references(() => users.id, { onDelete: 'set null' }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    settledNote: text('settled_note'),
  },
  (t) => [
    primaryKey({ name: 'offline_held_pkey', columns: [t.institutionId, t.id] }),
    check('offline_held_shape', sql`kind ~ '^[a-z]+\\.[a-z_]+$' AND length(summary) <= 300 AND length(code) <= 80 AND length(message) <= 500 AND (body IS NULL OR pg_column_size(body) <= 131072)`),
    check(
      'offline_held_settled',
      sql`(outcome IS NULL AND settled_at IS NULL AND settled_note IS NULL AND body IS NOT NULL) OR (outcome IN ('recorded', 'not_needed', 'kept_server') AND settled_at IS NOT NULL AND settled_note IS NOT NULL AND length(btrim(settled_note)) >= 5 AND body IS NULL)`,
    ),
    index('offline_held_open').on(t.institutionId, t.receivedAt).where(sql`outcome IS NULL`),
    tenantPolicy('offline_held'),
  ],
)

/**
 * A guardian's, an adult student's or the office's recorded choice, one row per
 * decision. Append-only: the current decision is the latest row for the
 * student and purpose, and the history is the evidence (DPDP Act s.6(10)).
 */
export const guardianConsents = pgTable(
  'guardian_consents',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text().notNull(),
    decision: text().notNull(),
    basis: text().notNull(),
    guardianId: text('guardian_id').references(() => users.id, { onDelete: 'set null' }),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    note: text(),
    noticeVersion: text('notice_version').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true })
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (t) => [
    tenantPolicy('guardian_consents'),
    index('guardian_consents_latest').on(t.institutionId, t.studentId, t.purpose, t.recordedAt.desc()),
    check('guardian_consents_purpose', sql`purpose in ('privacy_notice', 'care_self_checks', 'apaar', 'hostel_presence')`),
    check('guardian_consents_decision', sql`decision in ('given', 'refused', 'withdrawn')`),
    check('guardian_consents_basis', sql`basis in ('guardian', 'office_record', 'student')`),
    check('guardian_consents_basis_guardian', sql`(basis = 'guardian') = (guardian_id is not null)`),
    check('guardian_consents_office_note', sql`basis <> 'office_record' or note is not null`),
    check('guardian_consents_note', sql`note is null or length(note) between 1 and 300`),
  ],
).enableRLS()

// ---------------------------------------------------------------------------
// Auth.js tables. Column names and types are dictated by the adapter; do not
// rename them. No RLS -- sign-in happens before tenant context exists, so
// authDb (owner role) owns this path. See client.ts.
// ---------------------------------------------------------------------------

export const accounts = pgTable(
  'accounts',
  {
    userId: text('userId')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text().notNull(),
    provider: text().notNull(),
    providerAccountId: text('providerAccountId').notNull(),
    refresh_token: text(),
    access_token: text(),
    expires_at: integer(),
    token_type: text(),
    scope: text(),
    id_token: text(),
    session_state: text(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerAccountId] })],
)

export const sessions = pgTable('sessions', {
  sessionToken: text('sessionToken').primaryKey(),
  userId: text('userId')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expires: timestamp({ mode: 'date' }).notNull(),
  /** Creation time (DB clock): browser sessions end 12 hours after it however busy they are (P1-15c.1). */
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Set when a privileged user passes the second factor; NULL until then. */
  mfaVerifiedAt: timestamp('mfa_verified_at', { withTimezone: true }),
})

/**
 * TOTP factor per user (P1-15c.2). The application role has no right on this table
 * (grant revoked in migration 0024); only the auth role reads and writes it.
 */
export const authMfa = pgTable(
  'auth_mfa',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    institutionId: uuid('institution_id').references(() => institutions.id, { onDelete: 'cascade' }),
    secretCipher: text('secret_cipher').notNull(),
    enrollmentExpiresAt: timestamp('enrollment_expires_at', { withTimezone: true }),
    enabledAt: timestamp('enabled_at', { withTimezone: true }),
    lastStep: bigint('last_step', { mode: 'bigint' }),
  },
  (t) => [
    check(
      'auth_mfa_enrollment_state',
      sql`(${t.enabledAt} IS NULL AND ${t.enrollmentExpiresAt} IS NOT NULL AND ${t.lastStep} IS NULL) OR (${t.enabledAt} IS NOT NULL AND ${t.enrollmentExpiresAt} IS NULL AND ${t.lastStep} >= 0 AND ${t.lastStep} IS NOT NULL)`,
    ),
    pgPolicy('auth_mfa_tenant', {
      for: 'all',
      to: 'campusos_app',
      using: sql`institution_id = nullif(current_setting('app.institution_id',true),'')::uuid`,
      withCheck: sql`institution_id = nullif(current_setting('app.institution_id',true),'')::uuid`,
    }),
  ],
)

export const verificationTokens = pgTable(
  'verificationToken',
  {
    identifier: text().notNull(),
    token: text().notNull(),
    expires: timestamp({ mode: 'date' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.identifier, t.token] })],
)
