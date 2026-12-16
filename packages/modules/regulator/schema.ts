import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { institutions, tenantPolicy, users } from '@campusos/db'
import { programs, terms } from '@campusos/module-academic/schema'

/**
 * What the regulators ask for and no other module holds (P3-01c, decisions 2161 to 2164): statutory facts about a
 * student and a staff member, the codes the portals issue, programme facts, sanctioned intakes and posts, what
 * became of a student after leaving, and which finance account is which NIRF head. No Aadhaar number is ever stored.
 * Written by hand in migration 0000; these are the Drizzle twins.
 */

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' })

const tenantId = () =>
  uuid('institution_id')
    .notNull()
    .references(() => institutions.id, { onDelete: 'cascade' })
const updatedBy = () => text('updated_by').references(() => users.id, { onDelete: 'set null' })

export const RELIGIONS = ['hindu', 'muslim', 'christian', 'sikh', 'buddhist', 'jain', 'parsi', 'other', 'not_stated'] as const
export const QUALIFICATIONS = ['below_secondary', 'secondary', 'higher_secondary', 'graduate', 'post_graduate', 'mphil', 'phd', 'post_doctoral'] as const
export const SOCIAL_CATEGORIES = ['general', 'ews', 'obc', 'sc', 'st'] as const
export const APPOINTMENTS = ['regular', 'contract', 'guest', 'part_time'] as const
export const ACCOUNT_HEADS = [
  'capex_library',
  'capex_lab_equipment',
  'capex_workshops',
  'capex_studios',
  'capex_other',
  'opex_salaries',
  'opex_maintenance',
  'opex_seminars',
] as const

/** The codes the portals issue to the institution (decision 2190). One row. */
export const settings = pgTable(
  'regulator_settings',
  {
    institutionId: uuid('institution_id')
      .primaryKey()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    aisheCode: text('aishe_code'),
    udiseCode: text('udise_code'),
    nirfId: text('nirf_id'),
    nadOrgCode: text('nad_org_code'),
    orgName: text('org_name'),
    stateCode: text('state_code'),
    updatedBy: updatedBy(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [tenantPolicy('regulator_settings')],
)

/** What a student's statutory returns need and nothing else holds. Never an Aadhaar number (decision 2161). */
export const studentFacts = pgTable(
  'regulator_student_facts',
  {
    studentId: text('student_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    institutionId: tenantId(),
    gender: text(),
    nameAsAadhaar: text('name_as_aadhaar'),
    religion: text(),
    pwbd: boolean().notNull().default(false),
    disabilityCode: smallint('disability_code'),
    disabilityCertificate: boolean('disability_certificate'),
    disabilityPercent: smallint('disability_percent'),
    nationality: text().notNull().default('IN'),
    domicileState: text('domicile_state'),
    motherTongue: text('mother_tongue'),
    pen: text(),
    rteAdmitted: boolean('rte_admitted').notNull().default(false),
    bpl: boolean().notNull().default(false),
    updatedBy: updatedBy(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('regulator_student_facts_pen').on(t.institutionId, t.pen).where(sql`pen is not null`),
    check('regulator_student_facts_disability', sql`pwbd or (disability_code is null and disability_certificate is null and disability_percent is null)`),
    tenantPolicy('regulator_student_facts'),
  ],
)

/** The same for a staff member; the id is HR's staff id, which may have no login. */
export const staffFacts = pgTable(
  'regulator_staff_facts',
  {
    staffId: uuid('staff_id').primaryKey(),
    institutionId: tenantId(),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    gender: text(),
    socialCategory: text('social_category'),
    religion: text(),
    pwbd: boolean().notNull().default(false),
    highestQualification: text('highest_qualification'),
    isTeaching: boolean('is_teaching').notNull().default(false),
    appointment: text(),
    updatedBy: updatedBy(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [tenantPolicy('regulator_staff_facts')],
)

/** How a programme is named on each return. */
export const programFacts = pgTable(
  'regulator_program_facts',
  {
    programId: uuid('program_id').primaryKey(),
    institutionId: tenantId(),
    aisheLevel: text('aishe_level'),
    discipline: smallint(),
    nirfType: text('nirf_type'),
    udiseGrade: text('udise_grade'),
    udiseStream: smallint('udise_stream'),
    mode: text().notNull().default('regular'),
  },
  (t) => [
    foreignKey({ columns: [t.institutionId, t.programId], foreignColumns: [programs.institutionId, programs.id] }).onDelete('cascade'),
    tenantPolicy('regulator_program_facts'),
  ],
)

/** Seats the regulator sanctioned for a programme in an academic year (the year it starts in). */
export const intakes = pgTable(
  'regulator_intakes',
  {
    institutionId: tenantId(),
    programId: uuid('program_id').notNull(),
    academicYear: smallint('academic_year').notNull(),
    sanctioned: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.programId, t.academicYear] }),
    foreignKey({ columns: [t.institutionId, t.programId], foreignColumns: [programs.institutionId, programs.id] }).onDelete('cascade'),
    tenantPolicy('regulator_intakes'),
  ],
)

/** Sanctioned teaching posts for an academic year. */
export const posts = pgTable(
  'regulator_posts',
  {
    institutionId: tenantId(),
    academicYear: smallint('academic_year').notNull(),
    sanctionedTeaching: integer('sanctioned_teaching').notNull(),
  },
  (t) => [primaryKey({ columns: [t.institutionId, t.academicYear] }), tenantPolicy('regulator_posts')],
)

/** What became of a student after leaving: higher studies, or a qualifying examination (NIRF, NAAC 5.2). */
export const progressions = pgTable(
  'regulator_progressions',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    academicYear: smallint('academic_year').notNull(),
    kind: text().notNull(),
    detail: text().notNull(),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('regulator_progressions_year').on(t.institutionId, t.academicYear, t.kind), tenantPolicy('regulator_progressions')],
)

/** Which finance account feeds which NIRF expenditure head. */
export const accountHeads = pgTable(
  'regulator_account_heads',
  {
    accountId: uuid('account_id').primaryKey(),
    institutionId: tenantId(),
    head: text().notNull(),
  },
  () => [tenantPolicy('regulator_account_heads')],
)

// --- NAD batches (migration 0001; P3-01d) -------------------------------------

/**
 * One generated NAD file, kept as sent: its bytes, hash and row count never change, and the database refuses a
 * change or a delete (decision 2193). Statutory submissions are kept indefinitely (decision 2191).
 */
export const nadBatches = pgTable(
  'regulator_nad_batches',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: tenantId(),
    kind: text().notNull(),
    termId: uuid('term_id').references(() => terms.id, { onDelete: 'restrict' }),
    trial: boolean().notNull().default(false),
    status: text().notNull().default('built'),
    fileName: text('file_name').notNull(),
    fileSha256: text('file_sha256').notNull(),
    fileBytes: bytea('file_bytes').notNull(),
    rowCount: integer('row_count').notNull(),
    blocked: jsonb('blocked').$type<{ studentId: string; name: string | null; reason: string }[]>().notNull().default(sql`'[]'::jsonb`),
    builtBy: text('built_by').references(() => users.id, { onDelete: 'set null' }),
    builtAt: timestamp('built_at', { withTimezone: true }).notNull().defaultNow(),
    uploadedBy: text('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    uploadedAt: timestamp('uploaded_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('regulator_nad_batches_one_open').on(t.institutionId, t.kind).where(sql`status in ('built','uploaded') and not trial`),
    tenantPolicy('regulator_nad_batches'),
  ],
)

/** The rows of a batch, one student each; `matchKey` is what a NAD status file names (decision 2171). */
export const nadBatchRows = pgTable(
  'regulator_nad_batch_rows',
  {
    batchId: uuid('batch_id')
      .notNull()
      .references(() => nadBatches.id, { onDelete: 'cascade' }),
    institutionId: tenantId(),
    subjectKey: text('subject_key').notNull(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    op: text().notNull(),
    contentSha256: text('content_sha256').notNull(),
    matchKey: text('match_key').notNull(),
    status: text(),
    remarks: text(),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.subjectKey] }),
    uniqueIndex('regulator_nad_batch_rows_match').on(t.batchId, t.matchKey),
    tenantPolicy('regulator_nad_batch_rows'),
  ],
)

/** What NAD holds for each marksheet or certificate, as of the last upload: the hash decides O, M or skip (decision 2170). */
export const nadRecords = pgTable(
  'regulator_nad_records',
  {
    institutionId: tenantId(),
    kind: text().notNull(),
    subjectKey: text('subject_key').notNull(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    contentSha256: text('content_sha256').notNull(),
    lastOp: text('last_op').notNull(),
    lastBatchId: uuid('last_batch_id')
      .notNull()
      .references(() => nadBatches.id, { onDelete: 'restrict' }),
    status: text().notNull(),
    remarks: text(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.institutionId, t.kind, t.subjectKey] }), tenantPolicy('regulator_nad_records')],
)
