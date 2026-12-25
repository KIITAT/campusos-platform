import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { idempotencyKeysTable, institutions, tenantPolicy, users } from '@campusos/db'
import { programs, terms } from '@campusos/module-academic/schema'
import { accounts as financeAccounts } from '@campusos/module-finance/schema'

/**
 * Fees and finance.
 *
 * Every amount is an integer number of paise. Not numeric, not float: numeric
 * is exact in Postgres but arrives in JavaScript as a string that the next line
 * of code turns into a double, which is exactly how the examinations module
 * nearly shipped a grade boundary off by one. Integer minor units remove the
 * question rather than answering it carefully.
 *
 * bigint at mode 'number' is safe to 2^53 paise, about ninety trillion rupees,
 * which is comfortably past any institution's ledger.
 */

const tenantId = () =>
  uuid('institution_id')
    .notNull()
    .references(() => institutions.id, { onDelete: 'cascade' })

const pk = () => uuid().primaryKey().defaultRandom()
const createdAt = () =>
  timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

const paise = (name: string) => bigint(name, { mode: 'number' })

export const paymentMethodEnum = pgEnum('fee_payment_method', [
  'cash',
  'cheque',
  'bank_transfer',
  'upi',
  'card',
  'other',
])

// --- what is charged -------------------------------------------------------

/**
 * One chargeable line, per programme and term. There is no separate "fee
 * structure" wrapper: the structure for BTech-CSE in term 1 simply *is* the set
 * of rows matching that pair, and a wrapper would add a join and a second
 * source of truth about which structure is live.
 */
export const feeItems = pgTable(
  'fee_items',
  {
    id: pk(),
    institutionId: tenantId(),
    programId: uuid('program_id')
      .notNull()
      .references(() => programs.id, { onDelete: 'cascade' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'cascade' }),
    label: text().notNull(),
    amountPaise: paise('amount_paise').notNull(),
    /**
     * Whether dropping a course reduces this line. Tuition does; a one-off
     * registration or examination fee does not, and defaulting to false is the
     * safe direction -- refunding nothing is an argument, refunding wrongly is
     * an audit finding.
     */
    proratable: boolean().notNull().default(false),
    /** An instalment is a line with a due date (P1-03d). */
    dueOn: timestamp('due_on', { withTimezone: true }),
    /** For one batch only (the admission year); null is every batch. */
    admissionYear: smallint('admission_year'),
    /** For one reservation category only (STUDENT_CATEGORIES); null is every category. */
    category: text(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_items_identity').on(
      t.programId,
      t.termId,
      t.label,
      sql`coalesce(${t.admissionYear}, 0)`,
      sql`coalesce(${t.category}, '')`,
    ),
    index('fee_items_term').on(t.termId),
    check('fee_items_amount', sql`amount_paise > 0`),
    check('fee_items_admission_year', sql`admission_year is null or admission_year between 1900 and 2200`),
    check('fee_items_category', sql`category is null or category in ('general','ews','obc','sc','st')`),
    tenantPolicy('fee_items'),
  ],
)

/**
 * A late-fee rule for a term: a student still owing on an instalment `afterDays`
 * after its due date is charged `amountPaise` once (P1-03d). Several rules on
 * a term are slabs.
 */
export const lateFees = pgTable(
  'fee_late_fees',
  {
    id: pk(),
    institutionId: tenantId(),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'cascade' }),
    afterDays: smallint('after_days').notNull(),
    amountPaise: paise('amount_paise').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_late_fees_slab').on(t.termId, t.afterDays),
    check('fee_late_fees_days', sql`after_days between 0 and 365`),
    check('fee_late_fees_amount', sql`amount_paise between 1 and 10000000`),
    tenantPolicy('fee_late_fees'),
  ],
)

// --- what is forgiven ------------------------------------------------------

/**
 * A scholarship or waiver against one charged line for one student. One row per
 * student and item, so a change is an audited revision of the same row rather
 * than a second waiver quietly stacking on the first.
 *
 * The reason is mandatory in the column, in the schema, and in the audit row.
 */
export const feeWaivers = pgTable(
  'fee_waivers',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    feeItemId: uuid('fee_item_id')
      .notNull()
      .references(() => feeItems.id, { onDelete: 'cascade' }),
    amountPaise: paise('amount_paise').notNull(),
    reason: text().notNull(),
    grantedBy: text('granted_by').references(() => users.id, { onDelete: 'set null' }),
    /**
     * How much of this waiver the books have already been told about, and how
     * many times they have been told. A waiver granted before the invoice is
     * issued rides along in the invoice entry; one granted or revised after it
     * posts the difference. Keeping the posted figure on the row is what makes
     * that difference arithmetic rather than a guess, and the counter is what
     * gives each posting a source reference of its own.
     */
    postedPaise: paise('posted_paise').notNull().default(0),
    postings: integer().notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_waivers_once').on(t.studentId, t.feeItemId),
    index('fee_waivers_student').on(t.studentId),
    check('fee_waivers_amount', sql`amount_paise > 0`),
    check('fee_waivers_reason', sql`length(trim(reason)) >= 5`),
    tenantPolicy('fee_waivers'),
  ],
)

// --- what is paid ----------------------------------------------------------

/**
 * A payment against a term, not against a line: students pay a lump sum and
 * the institution allocates it. Allocating per line would invent a decision
 * nobody made at the counter.
 *
 * Recording and reconciling are separate acts. A recorded payment is a claim
 * that money arrived; a reconciled one has been matched against the bank. The
 * dues report counts both but shows them apart, because an unreconciled cheque
 * is not the same asset as cleared funds.
 */
export const feePayments = pgTable(
  'fee_payments',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'restrict' }),
    amountPaise: paise('amount_paise').notNull(),
    method: paymentMethodEnum().notNull(),
    /** Cheque number, UTR, UPI reference. Free text because reality is. */
    reference: text(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    recordedBy: text('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    /** Human-readable receipt number, unique per institution. */
    receiptNo: text('receipt_no').notNull(),
    receiptNoKey: text('receipt_no_key').generatedAlwaysAs(sql`lower(receipt_no)`),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    reconciledBy: text('reconciled_by').references(() => users.id, { onDelete: 'set null' }),
    notes: text(),
    createdAt: createdAt(),
    /**
     * A payment is never deleted (ACC-23, fees 0009): a mistake is voided and a
     * returned cheque is bounced. Either is final, reverses the journal entry
     * and leaves the student ledger, which counts live payments only.
     */
    status: text().$type<'live' | 'voided' | 'bounced'>().notNull().default('live'),
    /** When the void or the return was recorded. */
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedBy: text('voided_by').references(() => users.id, { onDelete: 'set null' }),
    voidReason: text('void_reason'),
    /** The bank's date of return, for a bounced cheque only. */
    bouncedOn: date('bounced_on', { mode: 'string' }),
    /** The drawer's IFSC and account, printed on a CTS-2010 cheque. */
    drawerIfsc: text('drawer_ifsc'),
    drawerAccount: text('drawer_account'),
    /** The fee heads at recording, as printed on the receipt (ACC-30). */
    breakup: jsonb().$type<{ heads: { label: string; chargedPaise: number; waivedPaise: number }[] }>(),
    /** The provisional slip this payment was taken on offline, and when the device saved it (P2-34, fees 0017). */
    offlineRef: text('offline_ref'),
    offlineCapturedAt: timestamp('offline_captured_at', { withTimezone: true }),
    /** Where a gateway's money sits until it is settled (fees 0018); null: cash or the bank. */
    clearingAccountId: uuid('clearing_account_id').references(() => financeAccounts.id, { onDelete: 'no action' }),
  },
  (t) => [
    uniqueIndex('fee_payments_receipt').on(t.institutionId, t.receiptNo),
    // One live receipt per UTR or UPI reference (ACC-18, fees 0007; live only
    // since 0009). Cheque numbers repeat across banks, so cheques are unique by
    // drawer IFSC, account and number instead.
    uniqueIndex('fee_payments_reference')
      .on(t.institutionId, sql`upper(btrim(${t.reference}))`)
      .where(sql`method IN ('bank_transfer', 'upi') AND reference IS NOT NULL AND btrim(reference) <> '' AND status = 'live'`),
    uniqueIndex('fee_payments_cheque')
      .on(t.institutionId, t.drawerIfsc, t.drawerAccount, sql`upper(btrim(${t.reference}))`)
      .where(sql`method = 'cheque' AND drawer_ifsc IS NOT NULL AND reference IS NOT NULL AND btrim(reference) <> '' AND status = 'live'`),
    // Record search (P1-09c, 0013): a receipt number found ignoring case, one tenant at a time.
    index('fee_payments_receipt_key').on(t.institutionId, t.receiptNoKey),
    index('fee_payments_student').on(t.studentId),
    index('fee_payments_term').on(t.termId),
    check('fee_payments_amount', sql`amount_paise > 0`),
    check('fee_payments_clearing', sql`clearing_account_id IS NULL OR (method NOT IN ('cash', 'cheque') AND btrim(coalesce(reference, '')) <> '')`),
    uniqueIndex('fee_payments_clearing_reference')
      .on(t.institutionId, t.clearingAccountId, t.reference)
      .where(sql`clearing_account_id IS NOT NULL AND status = 'live'`),
    check('fee_payments_status', sql`status IN ('live', 'voided', 'bounced')`),
    check(
      'fee_payments_void_shape',
      sql`(status = 'live') = (voided_at IS NULL) AND (status = 'live' OR length(btrim(coalesce(void_reason, ''))) >= 5) AND ((status = 'bounced') = (bounced_on IS NOT NULL))`,
    ),
    uniqueIndex('fee_payments_offline_ref')
      .on(t.institutionId, t.offlineRef)
      .where(sql`offline_ref IS NOT NULL AND status = 'live'`),
    check(
      'fee_payments_offline_shape',
      sql`(offline_ref IS NULL OR offline_ref ~ '^[A-Z0-9]{4}-([0-9]{4}|[1-9][0-9]{4,5})$') AND (offline_captured_at IS NULL OR offline_ref IS NOT NULL)`,
    ),
    check('fee_payments_bounce_cheque', sql`status <> 'bounced' OR method = 'cheque'`),
    check(
      'fee_payments_drawer',
      sql`(drawer_ifsc IS NULL) = (drawer_account IS NULL) AND (drawer_ifsc IS NULL OR (method = 'cheque' AND drawer_ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$' AND drawer_account ~ '^[0-9A-Z]{6,20}$'))`,
    ),
    tenantPolicy('fee_payments'),
  ],
)

/**
 * Per-institution receipt numbering. A sequence rather than counting rows,
 * because two clerks taking money at once must not be handed the same number.
 */
export const receiptCounters = pgTable(
  'fee_receipt_counters',
  {
    institutionId: uuid('institution_id')
      .primaryKey()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    prefix: text().notNull().default('R'),
    next: bigint({ mode: 'number' }).notNull().default(1),
  },
  () => [tenantPolicy('fee_receipt_counters')],
)

/**
 * Receipt numbering per institution and fiscal year (ACC-30, fees 0009): a
 * gap-free series that restarts each year, <prefix>/<fy>/<n>. The prefix is
 * still fee_receipt_counters.prefix; that table's own counter is no longer used.
 */
export const receiptSeries = pgTable(
  'fee_receipt_series',
  {
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    fiscalYear: text('fiscal_year').notNull(),
    next: bigint({ mode: 'number' }).notNull().default(1),
  },
  (t) => [
    primaryKey({ name: 'fee_receipt_series_pk', columns: [t.institutionId, t.fiscalYear] }),
    check('fee_receipt_series_year', sql`fiscal_year ~ '^[0-9]{2}([0-9]{2})?$'`),
    check('fee_receipt_series_next', sql`next >= 1`),
    tenantPolicy('fee_receipt_series'),
  ],
)

// --- what is issued --------------------------------------------------------

/**
 * The moment a term's charges become money owed.
 *
 * Until an invoice is issued, a charge is a price list: the student's cohort
 * matches a fee item, so a screen can add it up. Nothing is receivable and
 * nothing belongs in the books. Issuing is the act that turns the list into a
 * debt, and gives it a date the ledger can post against.
 *
 * One row per student and term. `chargedPaise` is what was issued, not what is
 * currently in the price list -- a fee item added afterwards is a supplementary
 * issue, which bumps `version`, updates the snapshot, and posts only the
 * difference.
 */
export const feeInvoices = pgTable(
  'fee_invoices',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'restrict' }),
    /** Gross charges issued so far, before any waiver. */
    chargedPaise: paise('charged_paise').notNull(),
    /** Incremented by a supplementary issue, so each posting has its own ref. */
    version: integer().notNull().default(1),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    /** When each version was issued, version k at index k: what had been invoiced by a given day (P1-03d late fees). */
    versionsIssuedAt: timestamp('versions_issued_at', { withTimezone: true }).array().notNull().default(sql`ARRAY[now()]`),
    /**
     * What the invoice asked for, net of the waivers posted against the term,
     * after each issue, each waiver change and each void, and when: what was
     * owed as at a given day (P1-03d late fees). owed_dues[k] is the amount from
     * owed_at[k] per due date ({"2026-10-17": paise, "undated": paise}), empty
     * for a void; an instalment's figure is the keys up to its day and 'undated'.
     */
    owedAt: timestamp('owed_at', { withTimezone: true }).array().notNull().default(sql`'{}'`),
    owedDues: jsonb('owed_dues').array().notNull().default(sql`'{}'`),
    issuedBy: text('issued_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    /** An invoice issued in error is voided, never deleted (fees 0009). */
    voidedAt: timestamp('voided_at', { withTimezone: true }),
    voidedBy: text('voided_by').references(() => users.id, { onDelete: 'set null' }),
    voidReason: text('void_reason'),
  },
  (t) => [
    // One live invoice per student and term; a voided one frees them.
    uniqueIndex('fee_invoices_once').on(t.studentId, t.termId).where(sql`voided_at IS NULL`),
    index('fee_invoices_term').on(t.termId),
    check('fee_invoices_amount', sql`charged_paise > 0`),
    check('fee_invoices_versions', sql`cardinality(versions_issued_at) = version`),
    check('fee_invoices_owed', sql`cardinality(owed_at) = cardinality(owed_dues)`),
    check(
      'fee_invoices_void_shape',
      sql`(voided_at IS NULL) = (void_reason IS NULL) AND (void_reason IS NULL OR length(btrim(void_reason)) >= 5)`,
    ),
    tenantPolicy('fee_invoices'),
  ],
)

// --- what goes back --------------------------------------------------------

/**
 * Money returned to a student, against the payment it came in on.
 *
 * Against the payment rather than against the term, because the refund has to
 * leave by a route the institution can defend: a cash payment refunded by
 * cheque is a different conversation with the auditor, and the payment row is
 * where the method and the reference already live.
 *
 * Never a delete of the payment. The payment happened; so did the refund.
 */
export const feeRefunds = pgTable(
  'fee_refunds',
  {
    id: pk(),
    institutionId: tenantId(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => feePayments.id, { onDelete: 'cascade' }),
    amountPaise: paise('amount_paise').notNull(),
    method: paymentMethodEnum().notNull(),
    reference: text(),
    /** The receipt's clearing account, filled by the database (0018). Never written here. */
    clearingAccountId: uuid('clearing_account_id'),
    reason: text().notNull(),
    refundedAt: timestamp('refunded_at', { withTimezone: true }).notNull().defaultNow(),
    refundedBy: text('refunded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('fee_refunds_payment').on(t.paymentId),
    uniqueIndex('fee_refunds_clearing_reference')
      .on(t.institutionId, t.clearingAccountId, sql`upper(btrim(reference))`)
      .where(sql`clearing_account_id IS NOT NULL`),
    check('fee_refunds_amount', sql`amount_paise > 0`),
    check('fee_refunds_clearing', sql`clearing_account_id IS NULL OR coalesce(reference, '') ~ '^[!-~]+$'`),
    check('fee_refunds_reason', sql`length(trim(reason)) >= 5`),
    tenantPolicy('fee_refunds'),
  ],
)

// --- what the institution pays for a student -------------------------------

export const scholarshipKindEnum = pgEnum('fee_scholarship_kind', [
  'merit',
  'need',
  'staff',
  'sport',
  'other',
])

export const awardBasisEnum = pgEnum('fee_award_basis', [
  /** A fixed sum per term. */
  'fixed',
  /** A share of what the student was charged that term. */
  'proportional',
])

/**
 * A scholarship the institution itself funds and defines.
 *
 * Deliberately data rather than code. Every institution's rules are its own,
 * they change between intakes, and a rule compiled into the product is a rule
 * nobody can correct without a release. What the product supplies is the shape:
 * who qualifies, how much, and whether the amount is fixed or a share of the
 * bill.
 *
 * Government and state schemes are not modelled here. Their eligibility is
 * statutory, changes by notification, and getting it subtly wrong produces a
 * number that looks right and is not -- which is worse than not offering it. An
 * institution that administers one records the outcome as an ordinary award
 * with the scheme named on it.
 */
export const scholarships = pgTable(
  'fee_scholarships',
  {
    id: pk(),
    institutionId: tenantId(),
    code: text().notNull(),
    name: text().notNull(),
    kind: scholarshipKindEnum().notNull(),
    basis: awardBasisEnum().notNull(),
    /** For a fixed award. Null when the award is proportional. */
    amountPaise: paise('amount_paise'),
    /** For a proportional award: basis points of the term's charges. */
    percentBps: integer('percent_bps'),
    /** Minimum registered credits that term. Zero asks nothing. */
    minCredits: smallint('min_credits').notNull().default(0),
    /** Minimum cumulative average. Null asks nothing. */
    minCgpa: numeric('min_cgpa', { precision: 4, scale: 2 }),
    /** Awards may still be revoked; this only stops new ones. */
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_scholarships_code').on(t.institutionId, t.code),
    check(
      'fee_scholarships_amount',
      sql`(basis = 'fixed' and amount_paise > 0 and percent_bps is null)
          or (basis = 'proportional' and percent_bps between 1 and 10000 and amount_paise is null)`,
    ),
    check('fee_scholarships_credits', sql`min_credits between 0 and 60`),
    tenantPolicy('fee_scholarships'),
  ],
)

export const awardStatusEnum = pgEnum('fee_award_status', ['awarded', 'revoked'])

/**
 * One student, one scholarship, one term.
 *
 * The amount is settled and frozen when the award is made rather than computed
 * on read: a proportional award is a share of what the student was charged that
 * term, and re-deriving it after a supplementary charge would silently change
 * an award somebody was told about in writing.
 *
 * Revoking sets the status and posts the reversal; it never deletes. A student
 * who lost a scholarship and a student who never had one are different facts.
 */
export const scholarshipAwards = pgTable(
  'fee_scholarship_awards',
  {
    id: pk(),
    institutionId: tenantId(),
    scholarshipId: uuid('scholarship_id')
      .notNull()
      .references(() => scholarships.id, { onDelete: 'restrict' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'cascade' }),
    amountPaise: paise('amount_paise').notNull(),
    status: awardStatusEnum().notNull().default('awarded'),
    /** What was true when it was granted, kept so the decision can be explained. */
    creditsAtAward: smallint('credits_at_award'),
    cgpaAtAward: numeric('cgpa_at_award', { precision: 4, scale: 2 }),
    reason: text(),
    awardedBy: text('awarded_by').references(() => users.id, { onDelete: 'set null' }),
    revokedReason: text('revoked_reason'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_scholarship_awards_once').on(t.scholarshipId, t.studentId, t.termId),
    index('fee_scholarship_awards_student').on(t.studentId, t.termId),
    check('fee_scholarship_awards_amount', sql`amount_paise > 0`),
    check(
      'fee_scholarship_awards_revoked',
      sql`(status = 'revoked') = (revoked_reason is not null)`,
    ),
    tenantPolicy('fee_scholarship_awards'),
  ],
)

// --- what comes back when a course is dropped ------------------------------

/**
 * How much of a charge survives a drop, by the date the drop counts from.
 *
 * One row per bracket: "through the 14th, none of it is kept". The last bracket
 * a drop date falls within decides it, and a drop after every bracket keeps the
 * whole charge -- which is the default a term with no rules at all gets, and the
 * safe direction to be wrong in, because refunding nothing is an argument and
 * refunding wrongly is an audit finding.
 */
export const refundRules = pgTable(
  'fee_refund_rules',
  {
    id: pk(),
    institutionId: tenantId(),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'cascade' }),
    /** Drops effective on or before this date fall in this bracket. */
    throughOn: date('through_on').notNull(),
    /** Basis points of the proratable charge returned. 10000 is all of it. */
    refundBps: integer('refund_bps').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_refund_rules_bracket').on(t.termId, t.throughOn),
    check('fee_refund_rules_bps', sql`refund_bps between 0 and 10000`),
    tenantPolicy('fee_refund_rules'),
  ],
)

/**
 * The credit a dropped course earned, once, per offering.
 *
 * Unique on the offering so that running the proration again after a second
 * drop credits the new one and not the old one -- the bursar's run is a sweep
 * over a term, and a sweep that double-credits is worse than one nobody runs.
 *
 * Posted as a debit against fee income rather than into the waiver account: the
 * institution is not forgiving a charge, it is not earning revenue for teaching
 * it did not do.
 */
export const dropCredits = pgTable(
  'fee_drop_credits',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'cascade' }),
    /** The registration this came from, in the enrollment module. */
    offeringId: uuid('offering_id').notNull(),
    creditsDropped: smallint('credits_dropped').notNull(),
    /** The day the drop counted from, which chose the bracket. */
    effectiveOn: date('effective_on').notNull(),
    refundBps: integer('refund_bps').notNull(),
    amountPaise: paise('amount_paise').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('fee_drop_credits_once').on(t.studentId, t.offeringId),
    index('fee_drop_credits_term').on(t.termId, t.studentId),
    check('fee_drop_credits_amount', sql`amount_paise > 0`),
    tenantPolicy('fee_drop_credits'),
  ],
)

// --- charges for one student -------------------------------------------------

/**
 * A charge on one student rather than a programme: the fee for re-sitting a
 * failed paper, a duplicate admit card. Raised by the office or by another
 * module that owns the reason for it -- examinations books the backlog paper
 * and charges for it here -- and billed with everything else on the next
 * invoice. Cancelled only before it is invoiced: once it is in the books, the
 * way back is a waiver or a refund, which leave their own trail.
 */
export const studentCharges = pgTable(
  'fee_student_charges',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'restrict' }),
    label: text().notNull(),
    amountPaise: paise('amount_paise').notNull(),
    /** Which module raised it, and its own id for the reason: `examinations`, a booking. */
    sourceModule: text('source_module').notNull().default('fees'),
    sourceId: text('source_id'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    /** Set when an invoice first carries it. */
    invoicedAt: timestamp('invoiced_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
  },
  (t) => [
    index('fee_student_charges_student').on(t.studentId, t.termId),
    uniqueIndex('fee_student_charges_source')
      .on(t.sourceModule, t.sourceId)
      .where(sql`source_id is not null and cancelled_at is null`),
    check('fee_student_charges_amount', sql`amount_paise > 0`),
    check('fee_student_charges_label', sql`length(trim(label)) > 0`),
    check(
      'fee_student_charges_cancel',
      sql`(cancelled_at is null) = (cancel_reason is null) and (cancel_reason is null or length(trim(cancel_reason)) >= 5)`,
    ),
    tenantPolicy('fee_student_charges'),
  ],
)

// --- money sent by bank transfer, reported by the student ---------------------

/**
 * An account of the institution's that fees may be paid into, shown to a
 * student before they transfer: whose it is, which bank and branch, the
 * number and IFSC. Retired rather than deleted, because claims name it.
 */
export const bankAccounts = pgTable(
  'fee_bank_accounts',
  {
    id: pk(),
    institutionId: tenantId(),
    /** Who the account is for, as students know it: "School of Computer Engineering". */
    label: text().notNull(),
    accountName: text('account_name').notNull(),
    bankName: text('bank_name').notNull(),
    branch: text().notNull(),
    accountNumber: text('account_number').notNull(),
    ifsc: text().notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    createdAt: createdAt(),
    /** The account's UPI ID (VPA), lower-case; shown to payers as a QR (P1-03c). */
    upiVpa: text('upi_vpa'),
    /** A merchant VPA, whose QR may carry the amount due. */
    upiMerchant: boolean('upi_merchant').notNull().default(false),
  },
  (t) => [
    uniqueIndex('fee_bank_accounts_number').on(t.institutionId, t.accountNumber),
    check('fee_bank_accounts_ifsc', sql`ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'`),
    check('fee_bank_accounts_number_digits', sql`account_number ~ '^[0-9]{6,20}$'`),
    check('fee_bank_accounts_vpa', sql`upi_vpa IS NULL OR upi_vpa ~ '^[a-z0-9][a-z0-9._-]{1,255}@[a-z][a-z0-9.-]{1,63}$'`),
    check('fee_bank_accounts_merchant', sql`NOT upi_merchant OR upi_vpa IS NOT NULL`),
    tenantPolicy('fee_bank_accounts'),
  ],
)

export const transferModeEnum = pgEnum('fee_transfer_mode', ['rtgs', 'neft', 'imps', 'upi', 'cheque'])
export const claimStatusEnum = pgEnum('fee_claim_status', ['pending', 'verified', 'rejected'])

/**
 * "I paid by bank transfer": what a student reports, for the accounts office
 * to find on the bank statement. Verified, it becomes a payment -- receipted,
 * reconciled and in the books in the same act. Rejected, it says why. Either
 * way it is decided once, and a reference already claimed cannot be claimed
 * twice.
 */
export const transferClaims = pgTable(
  'fee_transfer_claims',
  {
    id: pk(),
    institutionId: tenantId(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'restrict' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => bankAccounts.id, { onDelete: 'restrict' }),
    mode: transferModeEnum().notNull(),
    remitterBank: text('remitter_bank').notNull(),
    remitterBranch: text('remitter_branch'),
    remitterIfsc: text('remitter_ifsc'),
    /** The account number printed on a deposited cheque; set exactly for mode 'cheque'. */
    drawerAccount: text('drawer_account'),
    accountHolder: text('account_holder').notNull(),
    contactPhone: text('contact_phone').notNull(),
    transferredOn: date('transferred_on').notNull(),
    amountPaise: paise('amount_paise').notNull(),
    /** The UTR the bank gave for the transfer: what the statement shows. */
    utr: text().notNull(),
    bankReference: text('bank_reference'),
    status: claimStatusEnum().notNull().default('pending'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    paymentId: uuid('payment_id').references(() => feePayments.id, { onDelete: 'restrict' }),
  },
  (t) => [
    index('fee_transfer_claims_student').on(t.studentId, t.termId),
    index('fee_transfer_claims_pending').on(t.institutionId, t.status),
    uniqueIndex('fee_transfer_claims_utr')
      .on(t.institutionId, sql`upper(${t.utr})`)
      .where(sql`status <> 'rejected' AND drawer_account IS NULL`),
    uniqueIndex('fee_transfer_claims_cheque')
      .on(t.institutionId, t.remitterIfsc, t.drawerAccount, t.utr)
      .where(sql`status <> 'rejected' AND drawer_account IS NOT NULL`),
    check('fee_transfer_claims_amount', sql`amount_paise > 0`),
    check('fee_transfer_claims_utr_shape', sql`utr ~ '^[A-Za-z0-9]{6,30}$'`),
    check('fee_transfer_claims_ifsc', sql`remitter_ifsc is null or remitter_ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'`),
    check('fee_transfer_claims_upi_shape', sql`mode::text <> 'upi' OR utr ~ '^[0-9]{12}$'`),
    check(
      'fee_transfer_claims_cheque_shape',
      sql`(mode::text = 'cheque') = (drawer_account IS NOT NULL) AND (mode::text <> 'cheque' OR (utr ~ '^[0-9]{6}$' AND remitter_ifsc IS NOT NULL AND drawer_account ~ '^[0-9A-Z]{6,20}$'))`,
    ),
    check('fee_transfer_claims_phone', sql`contact_phone ~ '^[0-9+() -]{7,20}$'`),
    check(
      'fee_transfer_claims_decided',
      sql`(status = 'pending') = (decided_at is null) and (status = 'verified') = (payment_id is not null)`,
    ),
    tenantPolicy('fee_transfer_claims'),
  ],
)

// --- demand letters ----------------------------------------------------------

/**
 * A letter stating what a student owes for a term, for a bank lending against
 * it or a body paying a scholarship. Numbered and kept, with what it said, so
 * the institution can confirm a letter it is shown.
 */
export const demandLetters = pgTable(
  'fee_demand_letters',
  {
    id: pk(),
    institutionId: tenantId(),
    number: text().notNull(),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'restrict' }),
    /** Who it is for: "The Branch Manager, State Bank of India, Patia". */
    addressee: text().notNull(),
    purpose: text().notNull(),
    /** What it said: the lines, deductions and totals, as printed. */
    content: jsonb().$type<DemandLetterContent>().notNull(),
    payablePaise: paise('payable_paise').notNull(),
    issuedBy: text('issued_by').references(() => users.id, { onDelete: 'set null' }),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('fee_demand_letters_number').on(t.institutionId, t.number),
    index('fee_demand_letters_student').on(t.studentId),
    check('fee_demand_letters_addressee', sql`length(trim(addressee)) >= 3`),
    tenantPolicy('fee_demand_letters'),
  ],
)

export interface DemandLetterContent {
  lines: { label: string; amountPaise: number }[]
  deductions: { label: string; amountPaise: number }[]
  chargedPaise: number
  deductedPaise: number
  payablePaise: number
  paidPaise: number
  balancePaise: number
  student: { name: string; rollNo: string | null; registrationNo: string | null; programme: string | null }
  term: { code: string; name: string; startsOn: string; endsOn: string }
  account: { accountName: string; bankName: string; branch: string; accountNumber: string; ifsc: string; upiVpa?: string | null } | null
}

/** Who signs a demand letter, and what it says around the figures. One row; absent is the default. */
export const letterSettings = pgTable(
  'fee_letter_settings',
  {
    institutionId: uuid('institution_id')
      .primaryKey()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    signatoryName: text('signatory_name').notNull(),
    signatoryTitle: text('signatory_title').notNull(),
    opening: text(),
    closing: text(),
    nextNumber: bigint('next_number', { mode: 'number' }).notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  () => [tenantPolicy('fee_letter_settings')],
)

// --- credit notes and receipt repairs (P1-03f) ---------------------------------

/**
 * Which invoice billed which student charge (decision 1122), written when a
 * positive invoice issue posts. A credit note is attributed through it.
 * Retained and fixed (fees 0014): a link is evidence of what was billed.
 */
export const invoiceStudentCharges = pgTable(
  'fee_invoice_student_charges',
  {
    institutionId: tenantId(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => feeInvoices.id, { onDelete: 'no action' }),
    chargeId: uuid('charge_id')
      .notNull()
      .references(() => studentCharges.id, { onDelete: 'no action' }),
  },
  (t) => [
    primaryKey({ columns: [t.invoiceId, t.chargeId] }),
    index('fee_invoice_student_charges_charge').on(t.institutionId, t.chargeId),
    tenantPolicy('fee_invoice_student_charges'),
  ],
)

/**
 * A noncash correction of one invoiced student charge: Dr fee income, Cr fees
 * receivable, journal ref `charge-credit:<id>` (decisions 1120, 1125). Final
 * once written (decision 1144); `postingDate` is the institution's local day
 * the journal carries, which late fees compare with a student's own cutoff.
 */
export const chargeCreditNotes = pgTable(
  'fee_charge_credit_notes',
  {
    id: pk(),
    institutionId: tenantId(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => feeInvoices.id, { onDelete: 'no action' }),
    chargeId: uuid('charge_id')
      .notNull()
      .references(() => studentCharges.id, { onDelete: 'no action' }),
    studentId: text('student_id')
      .notNull()
      .references(() => users.id, { onDelete: 'no action' }),
    termId: uuid('term_id')
      .notNull()
      .references(() => terms.id, { onDelete: 'no action' }),
    amountPaise: paise('amount_paise').notNull(),
    reason: text().notNull(),
    issuedBy: text('issued_by').references(() => users.id, { onDelete: 'set null' }),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    postingDate: date('posting_date', { mode: 'string' }).notNull(),
    /** Who asked for it when a module credits on its own account (a mess rebate); once per source (NEW-362). */
    sourceRef: text('source_ref'),
  },
  (t) => [
    uniqueIndex('fee_charge_credit_notes_source_ref')
      .on(t.institutionId, t.sourceRef)
      .where(sql`source_ref is not null`),
    foreignKey({ columns: [t.invoiceId, t.chargeId], foreignColumns: [invoiceStudentCharges.invoiceId, invoiceStudentCharges.chargeId] }).onDelete('no action'),
    index('fee_charge_credit_notes_charge').on(t.institutionId, t.chargeId),
    index('fee_charge_credit_notes_term').on(t.institutionId, t.termId, t.studentId, t.postingDate),
    check('fee_charge_credit_notes_amount', sql`amount_paise > 0 AND amount_paise <= 9007199254740991`),
    check('fee_charge_credit_notes_reason', sql`length(btrim(reason)) BETWEEN 5 AND 240`),
    tenantPolicy('fee_charge_credit_notes'),
  ],
)

/**
 * A request to void a receipt whose journal entry was reversed free-hand in
 * Finance before Fees owned that act (NEW-92, decisions 1131-1136). Two
 * administrators: the requester and the decider differ. The apply changes the
 * receipt only; the reversal already in the books is not repeated.
 */
export const receiptRepairs = pgTable(
  'fee_receipt_repairs',
  {
    id: pk(),
    institutionId: tenantId(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => feePayments.id, { onDelete: 'no action' }),
    reversalId: uuid('reversal_id').notNull(),
    requestedBy: text('requested_by').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    requestReason: text('request_reason').notNull(),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionReason: text('decision_reason'),
    decision: text(),
  },
  (t) => [
    uniqueIndex('fee_receipt_repairs_open').on(t.institutionId, t.paymentId).where(sql`decision IS NULL OR decision = 'applied'`),
    uniqueIndex('fee_receipt_repairs_reversal').on(t.institutionId, t.reversalId).where(sql`decision IS NULL OR decision = 'applied'`),
    check('fee_receipt_repairs_request_reason', sql`length(btrim(request_reason)) BETWEEN 5 AND 240`),
    check('fee_receipt_repairs_decision_reason', sql`length(btrim(decision_reason)) BETWEEN 5 AND 240`),
    check('fee_receipt_repairs_decision', sql`decision IN ('applied', 'rejected')`),
    tenantPolicy('fee_receipt_repairs'),
  ],
)

// --- one act per idempotency key ---------------------------------------------

/**
 * Claims on the idempotency keys of payments, refunds and charges (ACC-18,
 * NEW-15). A row is written first in the operation's transaction and commits
 * with what it guards, so a second submission of the same form waits for the
 * first and gets its receipt back rather than a second one. See
 * `withIdempotencyKey` in @campusos/db.
 */
export const feeIdempotencyKeys = idempotencyKeysTable('fee_idempotency_keys')
