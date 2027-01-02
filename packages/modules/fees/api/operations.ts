import { and, asc, desc, eq, inArray, isNotNull, isNull, notLike, sql } from 'drizzle-orm'
import { audit, auditLog, users, withIdempotencyKey, withTenant } from '@campusos/db'
import * as wf from '@campusos/db/workflow'
import {
  assertCanAccessStudent,
  cursorColumn,
  finishPage,
  keyset,
  orderKeys,
  readPage,
  searchAny,
  viewsOnBehalf,
  type Role,
  type SortSpec,
  type ViewerScope,
} from '@campusos/module-framework'
import { programs, terms } from '@campusos/module-academic/schema'
import {
  feeIdempotencyKeys,
  feeInvoices,
  feeItems,
  feePayments,
  feeRefunds,
  chargeCreditNotes,
  feeWaivers,
  invoiceStudentCharges,
  receiptCounters,
  receiptSeries,
  studentCharges,
} from '../schema'
import {
  createFeeItemSchema,
  grantWaiverSchema,
  issueInvoicesSchema,
  recordPaymentSchema,
  reconcilePaymentSchema,
  refundPaymentSchema,
  revokeWaiverSchema,
  type DuesReport,
  type StudentLedger,
} from './schemas'
import { overdueSql, postedOf, postedSql, receivableReport } from './books'
import { postInvoice, postPayment, postRefund, postWaiverChange } from './posting'
import { notEnrolled, priceListSql, termRoster } from './enrolment'
import { checkOtherPerson, fiscalShort, localToday, settingsWithin } from '@campusos/module-finance/api'
import { notify } from '@campusos/module-notices/api'

const MODULE = 'fees'

const rupees = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/**
 * Methods whose reference names one transfer in the whole banking system -- a
 * UTR, a UPI reference -- and so is receipted once (ACC-18). A cheque number
 * does not: two banks' cheques can both be 000123.
 */
export const ONE_RECEIPT_PER_REFERENCE = ['bank_transfer', 'upi'] as const
const onePerReference = (m: string) => (ONE_RECEIPT_PER_REFERENCE as readonly string[]).includes(m)

/** The constraint a drizzle error carries, down its cause chain. */
const constraintOf = (e: unknown): string | undefined => {
  for (let x: unknown = e; x instanceof Error; x = (x as { cause?: unknown }).cause) {
    const c = (x as { constraint?: string }).constraint
    if (c) return c
  }
  return undefined
}

export interface Actor extends ViewerScope {
  id: string
  email?: string | null
  role: Role
  institutionId: string | null
  /** The caller's idempotency key, from the host (ACC-18). */
  idempotencyKey?: string | null
}

export class FeeError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export const tenantOf = (actor: Actor): string => {
  if (!actor.institutionId) {
    throw new FeeError(400, 'no_institution', 'no institution for this session')
  }
  return actor.institutionId
}

/** The finance desk, plus the administrators above it. */
const isFinance = (r: Role) =>
  r === 'accounts_staff' || r === 'institution_admin' || r === 'super_admin'

/** Waiving money and defining charges is a decision, not a clerk's task. */
const canWaive = (r: Role) => r === 'institution_admin' || r === 'super_admin'

export const requireFinance = (actor: Actor) => {
  const tenant = tenantOf(actor)
  if (!isFinance(actor.role)) throw new FeeError(403, 'forbidden', 'not permitted')
  return tenant
}

/**
 * Issuing charges and giving money back are decisions, not counter work -- the
 * same line waivers already sit on the far side of.
 */
export const requireAdmin = (actor: Actor) => {
  const tenant = tenantOf(actor)
  if (!canWaive(actor.role)) throw new FeeError(403, 'forbidden', 'not permitted')
  return tenant
}

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]

/** The calendar day of a moment, in the institution's own zone. */
export async function localDayOf(tx: Tx, tenant: string, at: Date): Promise<string> {
  const s = await settingsWithin(tx, tenant)
  const res = await tx.execute(sql`select (${at.toISOString()}::timestamptz at time zone ${s.timeZone})::date::text as day`)
  return String((res.rows[0] as { day: string }).day)
}

/**
 * The term's issue lock: issuing, voiding an invoice, granting and revoking a
 * waiver all take it before they read what they are about to change, so each
 * sees the others' committed work (one lock, so no order to get wrong).
 */
export const lockTermIssue = (tx: Tx, termId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'fees.issue:' + termId}, 0))`)

/** Whether this student's charges for this term have been issued yet. */
async function invoiceFor(tx: Tx, studentId: string, termId: string) {
  const [row] = await tx
    .select()
    .from(feeInvoices)
    .where(and(eq(feeInvoices.studentId, studentId), eq(feeInvoices.termId, termId), isNull(feeInvoices.voidedAt)))
  return row ?? null
}

/** For a journal memo, which a human reads and an account number does not help. */
async function nameOf(tx: Tx, userId: string): Promise<string | null> {
  const [row] = await tx.select({ name: users.name }).from(users).where(eq(users.id, userId))
  return row?.name ?? null
}

// --- charges ---------------------------------------------------------------

export async function createFeeItem(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!canWaive(actor.role)) throw new FeeError(403, 'forbidden', 'not permitted')
  const data = createFeeItemSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(feeItems)
      .values({
        institutionId: tenant,
        programId: data.programId,
        termId: data.termId,
        label: data.label,
        amountPaise: data.amount,
        proratable: data.proratable,
        dueOn: data.dueOn ? new Date(data.dueOn) : null,
        admissionYear: data.admissionYear ?? null,
        category: data.category ?? null,
      })
      .onConflictDoNothing()
      .returning()
    if (!row) {
      throw new FeeError(409, 'exists', `a "${data.label}" charge already exists for that term`)
    }
    return row
  })
}

export async function listFeeItems(actor: Actor, termId?: string) {
  const tenant = requireFinance(actor)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        id: feeItems.id,
        label: feeItems.label,
        amountPaise: feeItems.amountPaise,
        dueOn: feeItems.dueOn,
        admissionYear: feeItems.admissionYear,
        category: feeItems.category,
        programCode: programs.code,
        programId: feeItems.programId,
        termCode: terms.code,
        termId: feeItems.termId,
      })
      .from(feeItems)
      .innerJoin(programs, eq(programs.id, feeItems.programId))
      .innerJoin(terms, eq(terms.id, feeItems.termId))
      .where(termId ? eq(feeItems.termId, termId) : undefined)
      .orderBy(
        asc(programs.code),
        asc(terms.code),
        asc(feeItems.label),
        sql`${feeItems.admissionYear} nulls first`,
        sql`${feeItems.category} nulls first`,
      ),
  )
}

// --- waivers ---------------------------------------------------------------

export function workflowRefusal(e: unknown): never {
  throw e instanceof wf.WorkflowError ? new FeeError(e.status, e.code, e.message) : e
}

/** A scholarship or waiver, audited with its mandatory reason. */
export async function grantWaiver(actor: Actor, input: unknown): Promise<
  { id: string; requested?: never } | { id?: never; requested: true; requestId: string; notice: string }
> {
  const tenant = tenantOf(actor)
  if (!canWaive(actor.role)) throw new FeeError(403, 'forbidden', 'not permitted')
  const data = grantWaiverSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    const [item] = await tx
      .select({
        amountPaise: feeItems.amountPaise,
        label: feeItems.label,
        termId: feeItems.termId,
        programId: feeItems.programId,
      })
      .from(feeItems)
      .where(eq(feeItems.id, data.feeItemId))
    if (!item) throw new FeeError(404, 'no_such_item', 'no such charge')
    await lockTermIssue(tx, item.termId)

    // Only a charge the student actually has (ACC-22): an item of a programme
    // they are enrolled in for its term, by the rule that bills them. Anything
    // else would post waiver expense against a debt that was never raised.
    if (!(await itemsCharged(tx, data.studentId, item.termId)).includes(data.feeItemId)) {
      throw new FeeError(
        400,
        'item_not_charged',
        `the ${item.label} charge does not apply to this student in that term`,
      )
    }

    // A waiver larger than the charge would make the balance negative, which
    // is a refund owed rather than a fee forgiven -- a different thing that
    // nobody asked for here.
    if (data.amount > item.amountPaise) {
      throw new FeeError(
        400,
        'waiver_exceeds_charge',
        `a waiver cannot exceed the ${item.label} charge itself`,
      )
    }

    // A rule can ask for another person's approval first (P2-01, decision 546).
    const g = await wf.gate(tx, tenant, actor, {
      docType: 'fee_waiver', docId: `${data.studentId}:${data.feeItemId}`, amountPaise: data.amount,
      payload: { studentId: data.studentId, feeItemId: data.feeItemId, amount: data.amount, reason: data.reason },
      title: `Fee waiver on ${item.label}`, link: '/m/fees/waivers',
    }).catch(workflowRefusal)
    if (!g.go) {
      return { requested: true, requestId: g.requestId, notice: 'Waiver requested. It needs approval before it applies.' }
    }

    const [existing] = await tx
      .select({
        id: feeWaivers.id,
        amountPaise: feeWaivers.amountPaise,
        postedPaise: feeWaivers.postedPaise,
        postings: feeWaivers.postings,
      })
      .from(feeWaivers)
      .where(
        and(eq(feeWaivers.studentId, data.studentId), eq(feeWaivers.feeItemId, data.feeItemId)),
      )

    const [row] = await tx
      .insert(feeWaivers)
      .values({
        institutionId: tenant,
        studentId: data.studentId,
        feeItemId: data.feeItemId,
        amountPaise: data.amount,
        reason: data.reason,
        grantedBy: actor.id,
      })
      .onConflictDoUpdate({
        target: [feeWaivers.studentId, feeWaivers.feeItemId],
        set: { amountPaise: data.amount, reason: data.reason, grantedBy: actor.id },
      })
      .returning({ id: feeWaivers.id })

    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: existing ? 'fee.waiver_revised' : 'fee.waiver_granted',
      entity: 'fee_waivers',
      entityId: row!.id,
      reason: data.reason,
      detail: {
        studentId: data.studentId,
        label: item.label,
        fromPaise: existing?.amountPaise ?? 0,
        toPaise: data.amount,
        ...(g.requestId ? { requestId: g.requestId } : {}),
      },
    })

    // If the charges have already gone out, forgiving part of them is an event
    // in the books and posts the difference. If they have not, this waiver is
    // simply part of what will be issued, and posting it now would forgive it
    // twice.
    if (await invoiceFor(tx, data.studentId, item.termId)) {
      const posting = (existing?.postings ?? 0) + 1
      await tx
        .update(feeWaivers)
        .set({ postedPaise: data.amount, postings: posting })
        .where(eq(feeWaivers.id, row!.id))

      await postWaiverChange(tx, tenant, actor.id, {
        waiverId: row!.id,
        posting,
        deltaPaise: data.amount - (existing?.postedPaise ?? 0),
        label: item.label,
        studentName: await nameOf(tx, data.studentId),
      })
      await noteWaiver(tx, data.studentId, data.feeItemId, data.amount - (existing?.postedPaise ?? 0))
    }

    if (g.requestId) await wf.markDone(tx, g.requestId).catch(workflowRefusal)
    return row!
  })
}

/**
 * Notes on each live invoice of these students what it asks for, per due date
 * and net of the waivers posted against the term (P1-03d): late fees judge an
 * instalment on what had been scheduled up to its day as at that day, not on
 * what is owed today. The student's late fees are not instalments and stay out,
 * as they do in the late-fee run. Read from the price list as it stands, so only
 * for an issue, where the price list and the invoice agree; a waiver change
 * goes through noteWaiver.
 */
export async function noteOwed(tx: Tx, termId: string, studentIds: string[]) {
  if (studentIds.length === 0) return
  // The price list's estimate passes PostgreSQL's limit for compiling, which takes far longer than this runs (NEW-2925).
  await tx.execute(sql`select set_config('jit', 'off', true)`)
  await tx.execute(sql`
    update fee_invoices i
       set owed_at = array_append(i.owed_at, now()),
           owed_dues = array_append(i.owed_dues, coalesce(
             (select jsonb_object_agg(x.k, x.net)
                from (select coalesce(l.due_on::text, 'undated') as k, sum(l.charged - l.waived)::bigint as net
                        from (${priceListSql(termId, studentIds)}) l
                        left join fee_student_charges c on c.id = l.student_charge_id
                       where l.student_id = i.student_id
                         and (c.id is null or not (c.source_module = 'fees' and c.source_id like 'late:%'))
                       group by 1) x), '{}'::jsonb))
     where i.term_id = ${termId}::uuid and i.voided_at is null
       and i.student_id = any(array[${sql.join(studentIds.map((s) => sql`${s}`), sql`, `)}]::text[])`)
}

/**
 * A waiver granted, revised or revoked moves one line of what the invoice asks
 * for: the line's due-date key falls by the amount newly posted (negative when
 * a waiver is taken back), and nothing else changes. The key is not floored at
 * zero: a waiver above what the invoice asks at that date (a corrected line not
 * yet issued) leaves it negative, which is what the books say, so that a
 * revoke restores it exactly (fix verification 5 HIGH 1). Not read from the price
 * list: a category or batch correction that has not been issued is not owed yet,
 * whatever a waiver on the corrected line does (fix verification 4 HIGH 1).
 */
async function noteWaiver(tx: Tx, studentId: string, feeItemId: string, deltaPaise: number) {
  await tx.execute(sql`
    with k as (select coalesce((f.due_on at time zone 'UTC')::date::text, 'undated') as key from fee_items f where f.id = ${feeItemId}::uuid)
    update fee_invoices i
       set owed_at = array_append(i.owed_at, now()),
           owed_dues = array_append(i.owed_dues, coalesce(i.owed_dues[cardinality(i.owed_dues)], '{}'::jsonb)
             || jsonb_build_object(k.key, coalesce((i.owed_dues[cardinality(i.owed_dues)] ->> k.key)::bigint, 0) - ${deltaPaise}::bigint))
      from k
     where i.student_id = ${studentId} and i.voided_at is null
       and i.term_id = (select f.term_id from fee_items f where f.id = ${feeItemId}::uuid)`)
}

export async function revokeWaiver(actor: Actor, input: unknown) {
  const tenant = tenantOf(actor)
  if (!canWaive(actor.role)) throw new FeeError(403, 'forbidden', 'not permitted')
  const data = revokeWaiverSchema.parse(input)

  await withTenant(tenant, async (tx) => {
    const [at] = await tx
      .select({ termId: feeItems.termId })
      .from(feeWaivers)
      .innerJoin(feeItems, eq(feeItems.id, feeWaivers.feeItemId))
      .where(eq(feeWaivers.id, data.waiverId))
    if (!at) throw new FeeError(404, 'no_such_waiver', 'no such waiver')
    await lockTermIssue(tx, at.termId)
    // Read again under the lock: a void that held it has since changed posted_paise.
    const [row] = await tx
      .select()
      .from(feeWaivers)
      .where(eq(feeWaivers.id, data.waiverId))
    if (!row) throw new FeeError(404, 'no_such_waiver', 'no such waiver')

    // Audited before the delete: afterwards there is no row to describe.
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'fee.waiver_revoked',
      entity: 'fee_waivers',
      entityId: row.id,
      reason: data.reason,
      detail: {
        studentId: row.studentId,
        feeItemId: row.feeItemId,
        wasPaise: row.amountPaise,
        originalReason: row.reason,
      },
    })

    // Whatever the books were told is forgiven, they are now told otherwise.
    if (row.postedPaise > 0) {
      const [item] = await tx
        .select({ label: feeItems.label })
        .from(feeItems)
        .where(eq(feeItems.id, row.feeItemId))

      await postWaiverChange(tx, tenant, actor.id, {
        waiverId: row.id,
        posting: row.postings + 1,
        deltaPaise: -row.postedPaise,
        label: item?.label ?? 'a charge',
        studentName: await nameOf(tx, row.studentId),
      })
    }

    await tx.delete(feeWaivers).where(eq(feeWaivers.id, data.waiverId))
    if (row.postedPaise > 0) await noteWaiver(tx, row.studentId, row.feeItemId, -row.postedPaise)
  })
}

// --- payments -------------------------------------------------------------

/**
 * Next receipt number: one gap-free series per institution and fiscal year
 * (ACC-30, D15), <prefix>/<fy>/<n>, such as R/2627/000001. The year is that of
 * the money's date in the institution's zone, which is the year the journal
 * posts it in. A series row updated in the same transaction, not a count of
 * payments: two clerks taking money at once must not be handed the same
 * number, and the row lock makes that impossible. The prefix is still the old
 * counter's; its own count is no longer used. Receipts issued before keep
 * their R-000001 numbers.
 */
async function nextReceiptNo(tx: Tx, tenant: string, day: string): Promise<string> {
  const [counter] = await tx
    .select({ prefix: receiptCounters.prefix })
    .from(receiptCounters)
    .where(eq(receiptCounters.institutionId, tenant))
  const prefix = counter?.prefix ?? 'R'
  const { short } = await fiscalShort(tx, tenant, day)

  await tx.insert(receiptSeries).values({ institutionId: tenant, fiscalYear: short }).onConflictDoNothing()
  const [row] = await tx
    .update(receiptSeries)
    .set({ next: sql`${receiptSeries.next} + 1` })
    .where(and(eq(receiptSeries.institutionId, tenant), eq(receiptSeries.fiscalYear, short)))
    .returning({ next: receiptSeries.next })

  // `next` comes back already incremented, so the number issued is one less.
  return `${prefix}/${short}/${String(row!.next - 1).padStart(6, '0')}`
}

/** A browser's clock may run a little ahead; five minutes is allowed (D18). */
const FUTURE_SKEW_MS = 300_000

/**
 * Taking more than is due for the term needs saying so (LOW-03, D19). Due is
 * the balance plus what today's price list has not yet invoiced, so a school
 * may take fees before issuing the term. A check, not a lock: two payments at
 * once may together go past it.
 */
export async function dueWithin(tx: Tx, studentId: string, termId: string): Promise<number> {
  const [row] = (await tx.execute(sql`select * from (${postedSql({ termId, studentId })}) p`)).rows
  const p = postedOf(row as Record<string, unknown> | undefined)
  const [l] = (
    await tx.execute(sql`
      select coalesce(sum(charged), 0)::bigint as listed, coalesce(sum(unposted_waived), 0)::bigint as unposted
        from (${priceListSql(termId, [studentId])}) l`)
  ).rows as { listed: string | number; unposted: string | number }[]
  const notYet = Math.max(0, Number(l?.listed ?? 0) - Number(l?.unposted ?? 0) - p.invoicedPaise)
  return Math.max(0, p.balancePaise + notYet)
}

async function assertWithinDue(tx: Tx, studentId: string, termId: string, amountPaise: number) {
  const due = await dueWithin(tx, studentId, termId)
  if (amountPaise > due) {
    throw new FeeError(
      409,
      'exceeds_outstanding',
      `${rupees(amountPaise)} is more than the ${rupees(due)} due for this term. Tick "Record the excess as an advance" to record it anyway.`,
    )
  }
}

/**
 * Money received at the counter, once per idempotency key (ACC-18).
 *
 * The key is claimed before anything else is written -- before the receipt
 * number above all -- so a form submitted twice waits for the first
 * submission and is answered with its receipt, and the series keeps no gap.
 */
/**
 * What a payment key is hashed on. allowAdvance joined the request after keys
 * were being kept, so an unticked box stays out of the hash: a retry of a
 * payment recorded before the upgrade must still match its stored fingerprint.
 */
const fingerprint = (d: ReturnType<typeof recordPaymentSchema.parse>) => (d.allowAdvance ? d : { ...d, allowAdvance: undefined })

export async function recordPayment(actor: Actor, input: unknown) {
  const tenant = requireFinance(actor)
  const data = recordPaymentSchema.parse(input)
  return withTenant(tenant, async (tx) => {
    const { value, replayed } = await withIdempotencyKey(
      tx,
      feeIdempotencyKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'payment', key: actor.idempotencyKey, request: fingerprint(data) },
      async () => {
        // Before the due amount is compared, so that a slip already receipted is what gets named.
        if (data.offlineRef) {
          const [prior] = await tx.select({ receiptNo: feePayments.receiptNo }).from(feePayments)
            .where(and(eq(feePayments.offlineRef, data.offlineRef), eq(feePayments.status, 'live')))
          if (prior) throw new FeeError(409, 'slip_already_receipted', `slip ${data.offlineRef} is already receipted as ${prior.receiptNo}`)
        }
        // With a void, an issue run and an award: nothing is paid or credited while one reads.
        await lockTermIssue(tx, data.termId)
        if (!data.allowAdvance) await assertWithinDue(tx, data.studentId, data.termId, data.amount)
        return recordPaymentWithin(tx, tenant, actor, {
          studentId: data.studentId,
          termId: data.termId,
          amountPaise: data.amount,
          method: data.method,
          reference: data.reference ?? null,
          receivedAt: data.receivedOn ? await momentOn(tx, tenant, data.receivedOn) : data.receivedAt ? new Date(data.receivedAt) : new Date(),
          offlineRef: data.offlineRef ?? null,
          offlineCapturedAt: data.capturedAt ? new Date(data.capturedAt) : null,
          notes: data.notes ?? null,
          drawerIfsc: data.drawerIfsc ?? null,
          drawerAccount: data.drawerAccount ?? null,
        })
      },
      async (id) => (await tx.select().from(feePayments).where(eq(feePayments.id, id)))[0],
    )
    return replayed
      ? { ...value, replayed: true, notice: `Already recorded as receipt ${value.receiptNo}. Nothing was recorded twice.` }
      : value
  })
}

/** A day typed by hand, as a moment on that day in the institution's zone: now for today, else noon. */
async function momentOn(tx: Tx, tenant: string, day: string): Promise<Date> {
  if (day === (await localToday(tx, tenant))) return new Date()
  const { timeZone } = await settingsWithin(tx, tenant)
  const [r] = (await tx.execute(sql`select (${day}::text || ' 12:00')::timestamp at time zone ${timeZone} as at`)).rows as { at: string | Date }[]
  return new Date(r!.at)
}

export interface PaymentInput {
  studentId: string
  termId: string
  amountPaise: number
  method: (typeof feePayments.$inferInsert)['method']
  reference: string | null
  receivedAt: Date
  notes: string | null
  /** A cheque's drawer, as printed on it (D16). */
  drawerIfsc?: string | null
  drawerAccount?: string | null
  /** The provisional slip and when the device saved it (P2-34). */
  offlineRef?: string | null
  offlineCapturedAt?: Date | null
  /** A gateway's money: the account it sits in until settled. Never taken from a request body. */
  clearingAccountId?: string | null
  /** The day to post on, when the day it was received is closed (D2624). */
  postingDay?: string
}

/**
 * Record money received, in the caller's transaction: the receipt number, the
 * audit row and the journal entry land together or not at all.
 */
/** `actor.id` is null when a gateway, not a person, confirms the money (NEW-1708). */
export async function recordPaymentWithin(tx: Tx, tenant: string, actor: { id: string | null; email?: string | null }, data: PaymentInput) {
  // The student must be visible in this tenant, which RLS decides, and must
  // actually be a student.
  const [student] = await tx
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, data.studentId))
  if (!student) throw new FeeError(404, 'no_such_student', 'no such student')
  if (student.role !== 'student') {
    throw new FeeError(400, 'not_a_student', 'fees are recorded against students')
  }

  // No receipt for money that has not arrived yet (LOW-03, D18).
  if (Math.max(data.receivedAt.getTime(), data.offlineCapturedAt?.getTime() ?? 0) > Date.now() + FUTURE_SKEW_MS) {
    throw new FeeError(400, 'future_receipt', 'a receipt cannot be dated in the future')
  }

  // A cheque's drawer, both or neither, and only on a cheque (D16).
  const ifsc = data.drawerIfsc ?? null
  const account = data.drawerAccount ?? null
  if ((ifsc === null) !== (account === null)) {
    throw new FeeError(400, 'drawer_incomplete', 'give both the IFSC and the account number, or neither')
  }
  if (ifsc !== null && data.method !== 'cheque') {
    throw new FeeError(400, 'drawer_not_cheque', 'drawer details belong to a cheque')
  }

  // A UTR already receipted -- typed twice, or typed once and now arriving as
  // the student's verified claim -- is refused before it takes a receipt
  // number. The unique index is what holds when two requests race past this.
  // A voided receipt no longer holds its UTR (D17).
  const reference = data.reference?.trim() || null
  if (reference && onePerReference(data.method)) {
    const [prior] = await tx
      .select({ receiptNo: feePayments.receiptNo })
      .from(feePayments)
      .where(
        and(
          eq(feePayments.status, 'live'),
          inArray(feePayments.method, [...ONE_RECEIPT_PER_REFERENCE]),
          sql`${feePayments.reference} is not null and btrim(${feePayments.reference}) <> ''`,
          sql`upper(btrim(${feePayments.reference})) = upper(${reference})`,
        ),
      )
    if (prior) {
      throw new FeeError(409, 'duplicate_reference', `${reference} is already receipted as ${prior.receiptNo}`)
    }
  }

  // A cheque is receipted once per drawer IFSC, account and number while it
  // is live; a returned cheque presented again can be receipted again (D16).
  if (reference && ifsc && account && data.method === 'cheque') {
    const [prior] = await tx
      .select({ receiptNo: feePayments.receiptNo })
      .from(feePayments)
      .where(
        and(
          eq(feePayments.status, 'live'),
          eq(feePayments.method, 'cheque'),
          eq(feePayments.drawerIfsc, ifsc),
          eq(feePayments.drawerAccount, account),
          sql`upper(btrim(${feePayments.reference})) = upper(${reference})`,
        ),
      )
    if (prior) {
      throw new FeeError(409, 'duplicate_cheque', `cheque ${reference} on ${ifsc} ${account} is already receipted as ${prior.receiptNo}`)
    }
  }

  // The accounting day, worked out once: the receipt's year, the day it prints and
  // the journal's posting day all come from it, whatever the zone does meanwhile.
  const day = data.postingDay ?? (await localDayOf(tx, tenant, data.receivedAt))
  const receiptNo = await nextReceiptNo(tx, tenant, day)

  // The fee heads as they stand now, printed on the receipt and kept (ACC-30, D20).
  const breakup = {
    heads: (await chargesFor(tx, data.studentId, data.termId)).map((h) => ({
      label: h.label,
      chargedPaise: h.chargedPaise,
      waivedPaise: h.waivedPaise ?? 0,
    })),
  }

  let row: typeof feePayments.$inferSelect | undefined
  try {
    ;[row] = await tx
      .insert(feePayments)
      .values({
        institutionId: tenant,
        studentId: data.studentId,
        termId: data.termId,
        amountPaise: data.amountPaise,
        method: data.method,
        reference,
        receivedAt: data.receivedAt,
        recordedBy: actor.id,
        receiptNo,
        notes: data.notes,
        drawerIfsc: ifsc,
        drawerAccount: account,
        breakup,
        offlineRef: data.offlineRef ?? null,
        offlineCapturedAt: data.offlineCapturedAt ?? null,
        clearingAccountId: data.clearingAccountId ?? null,
      })
      .returning()
  } catch (e) {
    if (constraintOf(e) === 'fee_payments_reference' || constraintOf(e) === 'fee_payments_clearing_reference') {
      throw new FeeError(409, 'duplicate_reference', `${reference} has just been receipted by another request`)
    }
    if (constraintOf(e) === 'fee_payments_offline_ref') {
      throw new FeeError(409, 'slip_already_receipted', `slip ${data.offlineRef} has just been receipted by another request`)
    }
    if (constraintOf(e) === 'fee_payments_cheque') {
      throw new FeeError(409, 'duplicate_cheque', `cheque ${reference} has just been receipted by another request`)
    }
    throw e
  }

  // Recording is not itself a discretionary act, but it moves money, so it
  // is on the trail without needing a typed reason.
  await audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action: 'fee.payment_recorded',
    entity: 'fee_payments',
    entityId: row!.id,
    reason: `receipt ${receiptNo} for ${data.method}`,
    detail: {
      ...(data.offlineRef && { offlineRef: data.offlineRef, offlineCapturedAt: data.offlineCapturedAt ?? null }),
      studentId: data.studentId,
      amountPaise: data.amountPaise,
      method: data.method,
      reference,
      drawerIfsc: ifsc,
      drawerAccount: account,
      ...(data.clearingAccountId && { clearingAccountId: data.clearingAccountId }),
      ...(data.postingDay && { postingDay: data.postingDay }),
    },
  })

  // Same transaction, deliberately: money recorded and books that never
  // heard about it is the one failure this module cannot have.
  //
  // Posted at recording rather than at reconciliation. Reconciling is the
  // accounts office matching a claim against the bank statement -- useful,
  // and not an accounting event: the entry the student's receipt describes
  // happened when the money changed hands. A cheque that bounces is a
  // reversing entry, which is what the journal is for.
  await postPayment(tx, tenant, actor.id, row!, day)

  return row!
}

/** Students per transaction when a term is issued (REL-09, decision 528). */
export const ISSUE_CHUNK = 500

export interface IssuedInvoice {
  studentId: string
  studentName: string | null
  invoiceId: string
  version: number
  chargedPaise: number
  waivedPaise: number
}

/**
 * Issue a term's charges, turning a price list into money owed.
 *
 * Per term rather than per student: issuing one at a time is how half a cohort
 * ends up uninvoiced and unchased. Re-running it is safe, and is how a charge
 * added late reaches the books -- the invoice keeps what was issued, and only
 * the difference is posted.
 *
 * No audit row. Issuing is not a discretionary act with a reason behind it,
 * and the journal entry it writes is already append-only evidence of what was
 * issued and when.
 */
export async function issueInvoices(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = issueInvoicesSchema.parse(input)

  // Enrolled in the term, by programme declaration (ACC-19): not every
  // section member, who may have left, or be there for an elective.
  const { term, roster } = await withTenant(tenant, async (tx) => {
    const [term] = await tx
      .select({ code: terms.code })
      .from(terms)
      .where(eq(terms.id, data.termId))
    if (!term) throw new FeeError(404, 'no_such_term', 'no such term')
    return { term, roster: await termRoster(tx, data.termId, data.studentId) }
  })

  const issued: IssuedInvoice[] = []
  let unchanged = 0
  let chunks = 0
  // ponytail: the whole term runs inside the request; move the loop into a job per chunk if a proxy ever cuts a long request.
  for (let i = 0; i < roster.length; i += ISSUE_CHUNK) {
    const r = await withTenant(tenant, (tx) =>
      issueChunk(tx, tenant, actor, data.termId, term.code, roster.slice(i, i + ISSUE_CHUNK)),
    )
    issued.push(...r.issued)
    unchanged += r.unchanged
    chunks++
  }

  // Sitting in a section, never declared: not billed, and named, so a
  // forgotten declaration is fixed rather than quietly going unbilled.
  const missing = await withTenant(tenant, (tx) => notEnrolled(tx, data.termId, data.studentId))
  const named = missing.slice(0, 10).map((m) => `${m.studentName ?? m.studentEmail} (${m.programCode})`)
  const notice =
    `Invoiced ${issued.length} for ${term.code}; ${unchanged} unchanged.` +
    (missing.length > 0
      ? ` Not invoiced, because they are in a section but not enrolled in its programme: ${named.join(', ')}${missing.length > named.length ? ` and ${missing.length - named.length} more` : ''}.`
      : '')

  return { termCode: term.code, issued, unchanged, notEnrolled: missing, notice, chunks }
}

/**
 * One chunk of a term, in its own transaction. The term lock makes two runs of
 * the same term take their chunks in turn, so the second sees the first's
 * invoices and reports them unchanged instead of failing on a unique key.
 */
async function issueChunk(
  tx: Tx,
  tenant: string,
  actor: Actor,
  termId: string,
  termCode: string,
  students: { studentId: string; studentName: string | null }[],
) {
  await lockTermIssue(tx, termId)

  const ids = students.map((s) => s.studentId)
  const lines = (await tx.execute(priceListSql(termId, ids))).rows as Record<string, unknown>[]
  const priced = new Map<string, { listed: number; unposted: number; freshWaivers: string[]; chargeIds: string[] }>()
  for (const l of lines) {
    const g = priced.get(String(l.student_id)) ?? { listed: 0, unposted: 0, freshWaivers: [], chargeIds: [] }
    g.listed += Number(l.charged)
    g.unposted += Number(l.unposted_waived)
    if (l.waiver_id && Number(l.unposted_waived) > 0) g.freshWaivers.push(String(l.waiver_id))
    if (l.student_charge_id != null) g.chargeIds.push(String(l.student_charge_id))
    priced.set(String(l.student_id), g)
  }

  const existing = new Map(
    (
      await tx
        .select({
          id: feeInvoices.id,
          studentId: feeInvoices.studentId,
          chargedPaise: feeInvoices.chargedPaise,
          version: feeInvoices.version,
        })
        .from(feeInvoices)
        .where(and(eq(feeInvoices.termId, termId), inArray(feeInvoices.studentId, ids), isNull(feeInvoices.voidedAt)))
    ).map((i) => [i.studentId, i]),
  )

  const issued: IssuedInvoice[] = []
  let unchanged = 0
  const freshWaiverIds: string[] = []
  for (const s of students) {
    const group = priced.get(s.studentId)
    const listed = group?.listed ?? 0
    if (!group || listed === 0) continue

    const invoice = existing.get(s.studentId)
    const delta = listed - (invoice?.chargedPaise ?? 0)
    if (delta <= 0) {
      unchanged++
      continue
    }

    const version = (invoice?.version ?? 0) + 1
    const id =
      invoice?.id ??
      (
        await tx
          .insert(feeInvoices)
          .values({
            institutionId: tenant,
            studentId: s.studentId,
            termId,
            chargedPaise: listed,
            issuedBy: actor.id,
          })
          .returning({ id: feeInvoices.id })
      )[0]!.id

    if (invoice) {
      await tx
        .update(feeInvoices)
        .set({ chargedPaise: listed, version, versionsIssuedAt: sql`array_append(${feeInvoices.versionsIssuedAt}, now())` })
        .where(eq(feeInvoices.id, invoice.id))
    }

    // Waivers the books have not been told about: everything granted before
    // this student was ever invoiced, plus anything against a charge added
    // since. Both ride along in this entry.
    await postInvoice(tx, tenant, actor.id, {
      id,
      version,
      studentName: s.studentName,
      termCode,
      chargedPaise: delta,
      waivedPaise: group.unposted,
    })
    freshWaiverIds.push(...group.freshWaivers)
    issued.push({
      studentId: s.studentId,
      studentName: s.studentName,
      invoiceId: id,
      version,
      chargedPaise: delta,
      waivedPaise: group.unposted,
    })
  }

  if (freshWaiverIds.length > 0) {
    await tx
      .update(feeWaivers)
      .set({ postedPaise: sql`${feeWaivers.amountPaise}` })
      .where(inArray(feeWaivers.id, freshWaiverIds))
  }

  if (issued.length > 0) {
    const issuedIds = issued.map((i) => i.studentId)
    await noteOwed(tx, termId, issuedIds)
    // The student's own charges this run priced are in the books now: from
    // here they are waived or refunded, not cancelled. Only those (NEW-91): a
    // charge raised while the chunk ran was not billed and stays cancellable.
    const chargeIds = issuedIds.flatMap((s) => priced.get(s)?.chargeIds ?? [])
    if (chargeIds.length > 0) {
      await tx
        .update(studentCharges)
        .set({ invoicedAt: new Date() })
        .where(
          and(
            inArray(studentCharges.id, chargeIds),
            isNull(studentCharges.cancelledAt),
            isNull(studentCharges.invoicedAt),
          ),
        )
    }
    await linkInvoiceChargesWithin(tx, tenant, issued, priced)
    await notify(tx, tenant, {
      userIds: issuedIds,
      moduleId: 'fees',
      title: `Fees invoiced for ${termCode}`,
      body: `Fees for ${termCode} have been invoiced. See your fee account for what is due.`,
      link: '/m/fees/me',
      alsoGuardians: { link: '/m/parents' },
    })
  }

  return { issued, unchanged }
}

/**
 * Which invoice billed which of the student's own charges (P1-03f, decision
 * 1122): one row per charge each issued invoice priced, older stamped charges
 * carried again included. A credit note is attributed through it. Only charges
 * that now carry the stamp and are not cancelled are linked: one cancelled
 * while the chunk ran was not billed (NEW-91), and the table refuses it.
 */
export async function linkInvoiceChargesWithin(
  tx: Tx,
  tenant: string,
  issued: IssuedInvoice[],
  priced: ReadonlyMap<string, { chargeIds: string[] }>,
): Promise<void> {
  const pairs = issued.flatMap((i) => (priced.get(i.studentId)?.chargeIds ?? []).map((chargeId) => ({ invoiceId: i.invoiceId, chargeId })))
  if (pairs.length === 0) return
  const billed = new Set(
    (
      await tx
        .select({ id: studentCharges.id })
        .from(studentCharges)
        .where(and(inArray(studentCharges.id, [...new Set(pairs.map((p) => p.chargeId))]), isNotNull(studentCharges.invoicedAt), isNull(studentCharges.cancelledAt)))
    ).map((r) => r.id),
  )
  const rows = pairs.filter((p) => billed.has(p.chargeId)).map((p) => ({ institutionId: tenant, ...p }))
  if (rows.length > 0) await tx.insert(invoiceStudentCharges).values(rows).onConflictDoNothing()
}

/**
 * One student's charges for one term, issued in the caller's transaction
 * (P1-12a): an admission and its fee invoice commit together or not at all.
 * The same chunk as a term run, under the same term lock, so a later run
 * sees this invoice and posts only a difference. Null when nothing new is owed.
 */
export async function issueStudentWithin(tx: Tx, actor: Actor, termId: string, studentId: string): Promise<IssuedInvoice | null> {
  const tenant = requireAdmin(actor)
  const [term] = await tx.select({ code: terms.code }).from(terms).where(eq(terms.id, termId))
  if (!term) throw new FeeError(404, 'no_such_term', 'no such term')
  const roster = await termRoster(tx, termId, studentId)
  const { issued } = await issueChunk(tx, tenant, actor, termId, term.code, roster)
  return issued[0] ?? null
}

/** The live invoices of a term, and nothing else about them. */
const liveInvoices = async (tx: Tx, termId: string): Promise<number> => {
  const [count] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(feeInvoices)
    .where(and(eq(feeInvoices.termId, termId), isNull(feeInvoices.voidedAt)))
  return Number(count!.n)
}

/** How many invoices a term has, without reading the list (NEW-2876). */
export async function invoiceCount(actor: Actor, termId: string): Promise<number> {
  const tenant = requireFinance(actor)
  return withTenant(tenant, (tx) => liveInvoices(tx, termId))
}

export async function listInvoices(actor: Actor, termId: string, page = invoicePage(new Request('https://x/'), '')) {
  const tenant = requireFinance(actor)
  return withTenant(tenant, async (tx) => {
    const keys = INVOICE_SORTS[page.sort]!.keys
    const rows = await tx
      .select({
        id: feeInvoices.id,
        studentId: feeInvoices.studentId,
        studentName: users.name,
        studentEmail: users.email,
        chargedPaise: feeInvoices.chargedPaise,
        version: feeInvoices.version,
        issuedAt: feeInvoices.issuedAt,
        _cursor: cursorColumn(keys),
      })
      .from(feeInvoices)
      .innerJoin(users, eq(users.id, feeInvoices.studentId))
      .where(and(eq(feeInvoices.termId, termId), isNull(feeInvoices.voidedAt), keyset(keys, page)))
      .orderBy(...orderKeys(keys, page.dir))
      .limit(page.limit + 1)
    return finishPage(rows, page, await liveInvoices(tx, termId))
  })
}

/**
 * Money back out, against the payment it came in on.
 *
 * Never a deletion of the payment: the money did arrive, and a ledger that
 * erased it would answer a different question from the one the student's
 * receipt asks. The database refuses a refund larger than its payment too, so
 * that the check surviving is not a matter of remembering to call it.
 *
 * Once per idempotency key, as a payment is (NEW-15): a refund form submitted
 * twice pays out once.
 */
export async function refundPayment(actor: Actor, input: unknown) {
  const tenant = requireAdmin(actor)
  const data = refundPaymentSchema.parse(input)

  return withTenant(tenant, async (tx) => {
    const { value, replayed } = await withIdempotencyKey(
      tx,
      feeIdempotencyKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'refund', key: actor.idempotencyKey, request: data },
      () => refundWithin(tx, tenant, actor, data),
      async (id) => (await tx.select().from(feeRefunds).where(eq(feeRefunds.id, id)))[0],
    )
    return replayed ? { ...value, replayed: true, notice: 'Already refunded. Nothing was refunded twice.' } : value
  })
}

type RefundInput = ReturnType<typeof refundPaymentSchema.parse>

async function refundWithin(tx: Tx, tenant: string, actor: Actor, data: RefundInput) {
  // The term's issue lock first, as a payment and a credit take it: two refunds of one student's credit, against two receipts, take turns.
  const [seen] = await tx.select({ termId: feePayments.termId }).from(feePayments).where(eq(feePayments.id, data.paymentId))
  if (seen) await lockTermIssue(tx, seen.termId)
  // Locked: a refund and a void of one receipt take turns (D7).
  const [payment] = await tx
    .select()
    .from(feePayments)
    .where(eq(feePayments.id, data.paymentId))
    .for('update')
  if (!payment) throw new FeeError(404, 'no_such_payment', 'no such payment')
  if (payment.status !== 'live') {
    throw new FeeError(409, 'payment_not_live', `receipt ${payment.receiptNo} is void or returned unpaid`)
  }
  if ((await checkOtherPerson(tx, actor, tenant, { creatorId: payment.recordedBy, act: 'refund', moduleId: MODULE, entity: 'fee_payments', entityId: payment.id })) === 'refused') {
    throw new FeeError(403, 'separation_of_duties', 'you recorded this payment, so someone else must refund it')
  }

  // A gateway's money goes back the way it came, under the gateway's own refund id, once.
  const clearing = payment.clearingAccountId
  if (clearing) {
    if ((data.method ?? payment.method) !== payment.method) {
      throw new FeeError(400, 'refund_method', `receipt ${payment.receiptNo} was paid by ${payment.method} through the gateway and is refunded the same way`)
    }
    if (!data.reference) throw new FeeError(400, 'refund_reference_required', "give the gateway's refund id as the reference")
    // Printable ASCII without spaces (NEW-1877): an invisible or foreign character would make the same id count as new.
    if (!/^[!-~]+$/.test(data.reference)) {
      throw new FeeError(400, 'refund_reference_characters', "give the gateway's refund id as the gateway shows it: no spaces or other characters")
    }
    const [seenRefund] = await tx
      .select({ receiptNo: feePayments.receiptNo })
      .from(feeRefunds)
      .innerJoin(feePayments, eq(feePayments.id, feeRefunds.paymentId))
      .where(and(eq(feeRefunds.clearingAccountId, clearing), sql`upper(btrim(${feeRefunds.reference})) = upper(btrim(${data.reference}))`))
    if (seenRefund) throw new FeeError(409, 'duplicate_refund_reference', `refund ${data.reference} is already recorded against receipt ${seenRefund.receiptNo}`)
  }

  const [sums] = await tx
    .select({ back: sql<number>`coalesce(sum(${feeRefunds.amountPaise}), 0)::bigint` })
    .from(feeRefunds)
    .where(eq(feeRefunds.paymentId, payment.id))
  const already = Number(sums?.back ?? 0)

  if (already + data.amount > payment.amountPaise) {
    throw new FeeError(
      400,
      'refund_exceeds_payment',
      `receipt ${payment.receiptNo} has ${payment.amountPaise - already} paise left to refund`,
    )
  }

  // Where the term carries a credit note (P1-03f review), money goes back only as far as the student holds credit: the note
  // leaves an overpayment, and that overpayment is not refunded twice, whichever receipt it is refunded against. A refund of
  // a receipt in a term with no note keeps its old rule (the debt comes back on), which the office relies on.
  const [noted] = (await tx.execute(sql`select 1 from fee_charge_credit_notes where student_id = ${payment.studentId} and term_id = ${payment.termId}::uuid limit 1`)).rows
  // The gateway has already paid its refund out, so it is recorded whatever credit the term holds.
  if (noted && !clearing) {
    const [posted] = (await tx.execute(sql`select * from (${postedSql({ termId: payment.termId, studentId: payment.studentId })}) p`)).rows
    const held = Math.max(0, -postedOf(posted as Record<string, unknown> | undefined).balancePaise)
    if (data.amount > held) {
      throw new FeeError(409, 'refund_exceeds_credit', `the student holds ${rupees(held)} of credit for this term, which is all that can be refunded`)
    }
  }

  let row: typeof feeRefunds.$inferSelect | undefined
  try {
    ;[row] = await tx
      .insert(feeRefunds)
      .values({
        institutionId: tenant,
        paymentId: payment.id,
        amountPaise: data.amount,
        method: data.method ?? payment.method,
        reference: data.reference ?? null,
        reason: data.reason,
        refundedBy: actor.id,
      })
      .returning()
  } catch (e) {
    // The same id against another receipt, at the same moment.
    if (constraintOf(e) === 'fee_refunds_clearing_reference') {
      throw new FeeError(409, 'duplicate_refund_reference', `refund ${data.reference} has just been recorded by another request`)
    }
    throw e
  }

  await audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action: 'fee.refunded',
    entity: 'fee_refunds',
    entityId: row!.id,
    reason: data.reason,
    detail: {
      studentId: payment.studentId,
      receiptNo: payment.receiptNo,
      amountPaise: data.amount,
      ofPaise: payment.amountPaise,
      method: row!.method,
    },
  })

  await postRefund(tx, tenant, actor.id, {
    id: row!.id,
    receiptNo: payment.receiptNo,
    amountPaise: row!.amountPaise,
    method: row!.method,
    refundedAt: row!.refundedAt,
    clearingAccountId: clearing,
  })

  return row!
}

/**
 * Manual reconciliation: the accounts office confirming this payment against
 * the bank. Audited with a mandatory reason, per the spec, because it is the
 * assertion that turns a claim into cleared funds.
 */
export async function reconcilePayment(actor: Actor, input: unknown) {
  const tenant = requireFinance(actor)
  const data = reconcilePaymentSchema.parse(input)

  await withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select()
      .from(feePayments)
      .where(eq(feePayments.id, data.paymentId))
      .for('update')
    if (!row) throw new FeeError(404, 'no_such_payment', 'no such payment')
    if (row.status !== 'live') {
      throw new FeeError(409, 'payment_not_live', `receipt ${row.receiptNo} is void or returned unpaid`)
    }
    if (row.reconciledAt) {
      throw new FeeError(409, 'already_reconciled', 'that payment is already reconciled')
    }
    if ((await checkOtherPerson(tx, actor, tenant, { creatorId: row.recordedBy, act: 'reconcile', moduleId: MODULE, entity: 'fee_payments', entityId: row.id })) === 'refused') {
      throw new FeeError(403, 'separation_of_duties', 'you recorded this payment, so someone else must confirm it')
    }

    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'fee.payment_reconciled',
      entity: 'fee_payments',
      entityId: row.id,
      reason: data.reason,
      detail: {
        receiptNo: row.receiptNo,
        amountPaise: row.amountPaise,
        method: row.method,
        reference: row.reference,
        // LOW-05: refused unless single-officer mode is on (P0-07).
        recordedBy: row.recordedBy,
        selfReconciled: row.recordedBy === actor.id,
      },
    })

    await tx
      .update(feePayments)
      .set({ reconciledAt: new Date(), reconciledBy: actor.id })
      .where(eq(feePayments.id, data.paymentId))
  })
}

export async function paymentTrail(actor: Actor, paymentId: string) {
  const tenant = requireFinance(actor)
  return withTenant(tenant, (tx) =>
    tx
      .select({
        at: auditLog.at,
        action: auditLog.action,
        reason: auditLog.reason,
        actorEmail: auditLog.actorEmail,
      })
      .from(auditLog)
      .where(and(eq(auditLog.entity, 'fee_payments'), eq(auditLog.entityId, paymentId), notLike(auditLog.action, 'sod.%')))
      .orderBy(asc(auditLog.at)),
  )
}

// --- reads ----------------------------------------------------------------

/** The fee items one student is charged for in a term: the price list's pick (ACC-21). */
async function itemsCharged(tx: Tx, studentId: string, termId: string): Promise<string[]> {
  const rows = (
    await tx.execute(sql`select fee_item_id from (${priceListSql(termId, [studentId])}) l where fee_item_id is not null`)
  ).rows as { fee_item_id: string }[]
  return rows.map((r) => String(r.fee_item_id))
}

/**
 * Charges applying to one student in one term: the fee items the price list
 * picks for them (the programmes they are enrolled in, ACC-19; the most
 * specific line of each label, ACC-21), and their own charges.
 */
export async function chargesFor(tx: Tx, studentId: string, termId: string) {
  const ids = await itemsCharged(tx, studentId, termId)

  // Charges on this student alone -- a backlog paper -- whatever programme
  // they read, billed beside the programme's own lines.
  const own = (
    await tx
      .select({ id: studentCharges.id, label: studentCharges.label, chargedPaise: studentCharges.amountPaise })
      .from(studentCharges)
      .where(
        and(
          eq(studentCharges.studentId, studentId),
          eq(studentCharges.termId, termId),
          isNull(studentCharges.cancelledAt),
        ),
      )
      .orderBy(asc(studentCharges.createdAt), asc(studentCharges.id))
  ).map((c) => ({
    feeItemId: null as string | null,
    studentChargeId: c.id as string | null,
    label: c.label,
    chargedPaise: c.chargedPaise,
    waiverId: null as string | null,
    waivedPaise: null as number | null,
    waiverReason: null as string | null,
    postedPaise: null as number | null,
    dueOn: null as string | null,
  }))

  if (ids.length === 0) return own

  const items = await tx
    .select({
      feeItemId: feeItems.id,
      label: feeItems.label,
      chargedPaise: feeItems.amountPaise,
      dueOn: feeItems.dueOn,
      waiverId: feeWaivers.id,
      waivedPaise: feeWaivers.amountPaise,
      waiverReason: feeWaivers.reason,
      postedPaise: feeWaivers.postedPaise,
    })
    .from(feeItems)
    .leftJoin(
      feeWaivers,
      and(eq(feeWaivers.feeItemId, feeItems.id), eq(feeWaivers.studentId, studentId)),
    )
    .where(inArray(feeItems.id, ids))
    .orderBy(asc(feeItems.label))
  return [
    ...items.map((i) => ({
      ...i,
      feeItemId: i.feeItemId as string | null,
      studentChargeId: null as string | null,
      dueOn: i.dueOn ? i.dueOn.toISOString().slice(0, 10) : (null as string | null),
    })),
    ...own,
  ]
}

/** The credit notes of one student for one term, newest first, for their ledger (decision 1141): no reason, no approver. */
async function chargeCreditNotesOf(tx: Tx, studentId: string, termId: string) {
  const rows = await tx
    .select({ id: chargeCreditNotes.id, label: studentCharges.label, amountPaise: chargeCreditNotes.amountPaise, issuedAt: chargeCreditNotes.issuedAt })
    .from(chargeCreditNotes)
    .innerJoin(studentCharges, eq(studentCharges.id, chargeCreditNotes.chargeId))
    .where(and(eq(chargeCreditNotes.studentId, studentId), eq(chargeCreditNotes.termId, termId)))
    .orderBy(desc(chargeCreditNotes.postingDate), desc(chargeCreditNotes.id))
  return rows.map((r) => ({ id: r.id, chargeLabel: r.label, amountPaise: r.amountPaise, issuedAt: r.issuedAt.toISOString() }))
}

export async function studentLedger(
  actor: Actor,
  studentId: string,
  termId: string,
): Promise<StudentLedger> {
  const tenant = tenantOf(actor)

  return withTenant(tenant, async (tx): Promise<StudentLedger> => {
    // The student, a verified guardian, the accounts office, and the HoD of the
    // student's department only (SEC-07).
    await assertCanAccessStudent(tx, actor, studentId, 'fee_ledger')
    const [student] = await tx
      .select({ name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, studentId))
    if (!student) throw new FeeError(404, 'no_such_student', 'no such student')

    const [term] = await tx
      .select({ code: terms.code, name: terms.name })
      .from(terms)
      .where(eq(terms.id, termId))
    if (!term) throw new FeeError(404, 'no_such_term', 'no such term')

    const charges = await chargesFor(tx, studentId, termId)
    const payments = await tx
      .select()
      .from(feePayments)
      .where(and(eq(feePayments.studentId, studentId), eq(feePayments.termId, termId)))
      .orderBy(asc(feePayments.receivedAt))
    const invoice = await invoiceFor(tx, studentId, termId)

    const [row] = (await tx.execute(sql`select * from (${postedSql({ termId, studentId })}) p`)).rows
    const p = postedOf(row as Record<string, unknown> | undefined)
    const listed = charges.reduce((n, c) => n + c.chargedPaise, 0)
    const unposted = charges.reduce((n, c) => n + Math.max(0, (c.waivedPaise ?? 0) - (c.postedPaise ?? 0)), 0)
    const payablePaise = p.invoicedPaise - p.waivedPaise - p.creditedPaise
    const today = await localToday(tx, tenant)
    const [od] = (await tx.execute(overdueSql(termId, studentId, today))).rows as { overdue_paise: string | number }[]

    return {
      studentId,
      studentName: student.name,
      studentEmail: student.email,
      termCode: term.code,
      termName: term.name,
      lines: charges.map((c) => ({
        feeItemId: c.feeItemId,
        label: c.label,
        chargedPaise: c.chargedPaise,
        waivedPaise: c.waivedPaise ?? 0,
        waiverId: c.waiverId,
        waiverReason: c.waiverReason,
        dueOn: c.dueOn,
      })),
      payments: payments.map((p) => ({
        id: p.id,
        receiptNo: p.receiptNo,
        amountPaise: p.amountPaise,
        method: p.method,
        reference: p.reference,
        receivedAt: p.receivedAt.toISOString(),
        reconciledAt: p.reconciledAt?.toISOString() ?? null,
        status: p.status,
      })),
      chargedPaise: p.invoicedPaise,
      waivedPaise: p.waivedPaise,
      creditedPaise: p.creditedPaise,
      payablePaise,
      paidPaise: p.paidPaise - p.refundedPaise,
      refundedPaise: p.refundedPaise,
      unreconciledPaise: p.unreconciledPaise,
      balancePaise: p.balancePaise,
      outstandingPaise: Math.max(0, p.balancePaise),
      overpaidPaise: Math.max(0, -p.balancePaise),
      notYetInvoicedPaise: Math.max(0, listed - unposted - p.invoicedPaise),
      overduePaise: Number(od?.overdue_paise ?? 0),
      invoicedAt: invoice?.issuedAt.toISOString() ?? null,
      creditNotes: await chargeCreditNotesOf(tx, studentId, termId),
    }
  })
}

const DUES_SORTS: SortSpec = {
  outstanding: { dir: 'desc', keys: [{ sql: sql`d.outstanding_paise`, type: 'bigint' }, { sql: sql`d.student_id`, type: 'text' }] },
  name: { dir: 'asc', keys: [{ sql: sql`coalesce(u.name, u.email, '')`, type: 'text' }, { sql: sql`d.student_id`, type: 'text' }] },
}
export const duesPage = (req: Request, prefix: string) => readPage(req, prefix, DUES_SORTS, 'outstanding', 50)

const INVOICE_SORTS: SortSpec = {
  email: { dir: 'asc', keys: [{ sql: sql`coalesce(${users.email}, '')`, type: 'text' }, { sql: sql`${feeInvoices.id}`, type: 'uuid' }] },
}
export const invoicePage = (req: Request, prefix: string) => readPage(req, prefix, INVOICE_SORTS, 'email', 50)

/**
 * Balances for a term from the books, worst first, a page at a time (REL-09,
 * decision 529). Every student the books or today's price list know for the
 * term, so one who left owing stays on it and one not yet invoiced shows what
 * is coming. One statement: the college is added up once, and the page and the
 * totals are both read from that (NEW-2648).
 */
export async function duesReport(
  actor: Actor,
  termId: string,
  page = duesPage(new Request('https://x/'), ''),
): Promise<DuesReport> {
  const tenant = requireFinance(actor)

  return withTenant(tenant, async (tx): Promise<DuesReport> => {
    const [term] = await tx
      .select({ code: terms.code })
      .from(terms)
      .where(eq(terms.id, termId))
    if (!term) throw new FeeError(404, 'no_such_term', 'no such term')
    const today = await localToday(tx, tenant)

    const cte = sql`
      with posted as (${postedSql({ termId })}),
      listed as (select student_id, sum(charged)::bigint as listed_paise, sum(unposted_waived)::bigint as unposted_paise,
                     coalesce(sum(charged - waived) filter (where due_on is null or due_on < ${today}::date), 0)::bigint as scheduled_paise
                   from (${priceListSql(termId, null)}) l group by student_id),
      d as materialized (
        select coalesce(p.student_id, l.student_id) as student_id,
               coalesce(p.credited_paise, 0) as credited_paise,
               coalesce(p.invoiced_paise, 0) - coalesce(p.waived_paise, 0) - coalesce(p.credited_paise, 0) as payable_paise,
               coalesce(p.paid_paise, 0) - coalesce(p.refunded_paise, 0) as paid_paise,
               coalesce(p.refunded_paise, 0) as refunded_paise,
               coalesce(p.unreconciled_paise, 0) as unreconciled_paise,
               greatest(coalesce(p.balance_paise, 0), 0) as outstanding_paise,
               greatest(-coalesce(p.balance_paise, 0), 0) as overpaid_paise,
               greatest(coalesce(l.listed_paise, 0) - coalesce(l.unposted_paise, 0) - coalesce(p.invoiced_paise, 0), 0) as not_yet_invoiced_paise,
               -- overdueSql's arithmetic on the scheduled amount already priced above, not a second pass over the price list.
               greatest(0, least(coalesce(p.invoiced_paise, 0) - coalesce(p.waived_paise, 0), coalesce(l.scheduled_paise, 0))
                           - coalesce(p.credited_paise, 0) - (coalesce(p.paid_paise, 0) - coalesce(p.refunded_paise, 0)))::bigint as overdue_paise
          from posted p full join listed l on l.student_id = p.student_id)`
    const shown = sql`(d.payable_paise <> 0 or d.paid_paise <> 0 or d.not_yet_invoiced_paise <> 0)`
    const search = searchAny(page.q, [sql`u.name`, sql`u.email`])
    const where = search ? sql`${shown} and ${search}` : shown
    const keys = DUES_SORTS[page.sort]!.keys
    const after = keyset(keys, page)
    const order = sql.join(orderKeys(keys, page.dir), sql`, `)
    // The totals take no notice of the cursor, and come back even when the page is empty: then one row without a
    // student carries them. The programme codes are read with one query for the whole page, never once a row
    // (NEW-2900: once a row is once through every declaration of the college).
    const result = (await tx.execute(sql`${cte},
      totals as (
        select count(*)::int as total,
               coalesce(sum(d.outstanding_paise), 0)::bigint as outstanding,
               count(*) filter (where d.outstanding_paise > 0)::int as defaulters,
               coalesce(sum(d.not_yet_invoiced_paise), 0)::bigint as nyi,
               count(*) filter (where d.not_yet_invoiced_paise > 0)::int as nyi_count,
               coalesce(sum(d.overdue_paise), 0)::bigint as overdue,
               count(*) filter (where d.overdue_paise > 0)::int as overdue_count
          from d join users u on u.id = d.student_id
         where ${where}),
      page as materialized (
        select d.*, u.name as student_name, u.email as student_email, ${cursorColumn(keys)} as _cursor,
               row_number() over (order by ${order}) as place
          from d join users u on u.id = d.student_id
         where ${where}${after ? sql` and ${after}` : sql``}
         order by ${order}
         limit ${page.limit + 1}),
      codes as (
        select sp.student_id, string_agg(distinct pr.code, ', ' order by pr.code) as program_code
          from academic_student_programs sp
          join academic_programs pr on pr.id = sp.program_id
          join academic_terms t on t.id = ${termId}::uuid
         where sp.student_id in (select student_id from page) and sp.declared_on <= t.ends_on
           and (sp.ended_on is null or sp.ended_on > t.starts_on)
           and (sp.ended_on is null or sp.ended_on > sp.declared_on)
         group by sp.student_id)
      select totals.*, page.*, coalesce(codes.program_code, '—') as program_code
        from totals left join page on true
        left join codes on codes.student_id = page.student_id
       order by page.place`)).rows as Record<string, unknown>[]
    const sum = result[0]!
    const rows = result.filter((r) => r.student_id !== null)

    const mapped = rows.map((r) => ({
      studentId: String(r.student_id),
      studentName: (r.student_name as string | null) ?? null,
      studentEmail: (r.student_email as string | null) ?? null,
      programCode: String(r.program_code),
      creditedPaise: Number(r.credited_paise),
      payablePaise: Number(r.payable_paise),
      paidPaise: Number(r.paid_paise),
      refundedPaise: Number(r.refunded_paise),
      unreconciledPaise: Number(r.unreconciled_paise),
      outstandingPaise: Number(r.outstanding_paise),
      overpaidPaise: Number(r.overpaid_paise),
      notYetInvoicedPaise: Number(r.not_yet_invoiced_paise),
      overduePaise: Number(r.overdue_paise),
      _cursor: r._cursor as string[],
    }))
    return {
      termCode: term.code,
      totalOutstandingPaise: Number(sum.outstanding),
      defaulterCount: Number(sum.defaulters),
      notYetInvoicedPaise: Number(sum.nyi),
      notYetInvoicedCount: Number(sum.nyi_count),
      totalOverduePaise: Number(sum.overdue),
      overdueCount: Number(sum.overdue_count),
      ...finishPage(mapped, page, Number(sum.total)),
    }
  })
}

export async function paymentForReceipt(actor: Actor, paymentId: string) {
  const tenant = tenantOf(actor)

  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({
        id: feePayments.id,
        receiptNo: feePayments.receiptNo,
        amountPaise: feePayments.amountPaise,
        method: feePayments.method,
        reference: feePayments.reference,
        receivedAt: feePayments.receivedAt,
        reconciledAt: feePayments.reconciledAt,
        status: feePayments.status,
        voidedAt: feePayments.voidedAt,
        bouncedOn: feePayments.bouncedOn,
        voidReason: feePayments.voidReason,
        breakup: feePayments.breakup,
        offlineRef: feePayments.offlineRef,
        offlineCapturedAt: feePayments.offlineCapturedAt,
        clearingAccountId: feePayments.clearingAccountId,
        studentId: feePayments.studentId,
        studentName: users.name,
        studentEmail: users.email,
        receivedOn: sql<string | null>`(select e.posting_date::text from finance_journal_entries e where e.source_module = 'fees' and e.source_ref = 'payment:' || fee_payments.id)`,
        voidedOn: sql<string | null>`(select r.posting_date::text from finance_journal_entries r join finance_journal_entries e on e.id = r.reversal_of where e.source_module = 'fees' and e.source_ref = 'payment:' || fee_payments.id)`,
        termCode: terms.code,
        termName: terms.name,
      })
      .from(feePayments)
      .innerJoin(users, eq(users.id, feePayments.studentId))
      .innerJoin(terms, eq(terms.id, feePayments.termId))
      .where(eq(feePayments.id, paymentId))
    if (!row) throw new FeeError(404, 'no_such_payment', 'no such payment')

    // A student may fetch only their own receipt.
    if (!viewsOnBehalf(actor, row.studentId)) {
      if (actor.role === 'student' && row.studentId !== actor.id) {
        throw new FeeError(403, 'forbidden', 'not permitted')
      }
      if (actor.role !== 'student' && !isFinance(actor.role)) {
        throw new FeeError(403, 'forbidden', 'not permitted')
      }
    }
    // The institution's identity for the receipt's head (ACC-30, D21).
    const s = await settingsWithin(tx, tenant)
    const slipDay = row.offlineCapturedAt ? await localDayOf(tx, tenant, row.offlineCapturedAt) : null
    // A gateway receipt may be posted on a later day than the money came (D2624); it prints the day it came.
    if (row.clearingAccountId) row.receivedOn = await localDayOf(tx, tenant, row.receivedAt)
    return { ...row, slipDay, legalName: s.legalName, address: s.address, pan: s.pan }
  })
}

/** The receipts of a term that no one may void. The caller has already read the student's ledger. */
export async function gatewayReceiptIds(actor: Actor, studentId: string, termId: string): Promise<Set<string>> {
  return withTenant(tenantOf(actor), async (tx) => {
    const rows = await tx
      .select({ id: feePayments.id })
      .from(feePayments)
      .where(and(eq(feePayments.studentId, studentId), eq(feePayments.termId, termId), isNotNull(feePayments.clearingAccountId)))
    return new Set(rows.map((r) => r.id))
  })
}

export async function reconciliation(actor: Actor) {
  const tenant = requireFinance(actor)
  return withTenant(tenant, (tx) => receivableReport(tx))
}

/** The nightly check (decision 531): silent when the books agree. */
export async function checkReceivable(actor: Actor, tx: Tx) {
  const tenant = tenantOf(actor)
  const r = await receivableReport(tx)
  // The students too, not only the totals: one too high and another as much too low cancel out (NEW-2877).
  if (r.differencePaise !== 0 || r.mismatchCount > 0) {
    // Where the totals agree there is no amount to name, so the students are counted instead.
    const amount = r.differencePaise !== 0 ? rupees(Math.abs(r.differencePaise)) : null
    const who = `${r.mismatchCount} ${r.mismatchCount === 1 ? 'student' : 'students'}`
    const detail = { booksPaise: r.booksPaise, ledgerPaise: r.ledgerPaise, differencePaise: r.differencePaise, unattributedPaise: r.unattributedPaise, mismatchCount: r.mismatchCount }
    await audit(tx, { institutionId: tenant, actorId: actor.id, actorEmail: actor.email ?? null, moduleId: MODULE, action: 'fee.receivable_mismatch', entity: 'fees_receivable', entityId: tenant, reason: amount ? `the fee ledger and the books differ by ${amount}` : `the fee ledger and the books disagree for ${who}, though the totals agree`, detail })
    const office = await tx.select({ id: users.id }).from(users)
      .where(and(eq(users.institutionId, tenant), inArray(users.role, ['institution_admin', 'accounts_staff']), isNull(users.erasedAt)))
    if (office.length > 0) {
      await notify(tx, tenant, { userIds: office.map((u) => u.id), moduleId: 'fees', title: 'Fee ledger and books disagree', body: amount
        ? `The student ledgers and the fees receivable account differ by ${amount}. See the reconciliation page.`
        : `The totals of the student ledgers and the fees receivable account agree, but not for ${who}. See the reconciliation page.`, link: '/m/fees/reconciliation' })
    }
  }
  return { differencePaise: r.differencePaise, mismatchCount: r.mismatchCount }
}
