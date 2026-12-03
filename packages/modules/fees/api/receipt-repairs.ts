import { and, desc, eq, sql } from 'drizzle-orm'
import { audit, withTenant } from '@campusos/db'
import { notify } from '@campusos/module-notices/api'
import { feePayments, receiptRepairs } from '../schema'
import { FeeError, requireAdmin, type Actor } from './operations'
import { studentBooksMismatch } from './books'
import { receiptRepairDecisionSchema, receiptRepairRequestSchema } from './schemas'

/**
 * Repair of a receipt whose journal entry was reversed free-hand in Finance
 * before Fees owned that act (NEW-92, P1-03f, decisions 1131-1137). The books
 * already hold the reversal; the receipt still reads live, so the student ledger
 * and the receivable disagree. Two administrators settle it: one requests, a
 * different one, who did not record the receipt, decides. Applying voids the
 * receipt row and nothing else: no second reversal, no new journal entry, and
 * the bank-statement evidence stays as recorded.
 */

const MODULE = 'fees'

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]
type Payment = typeof feePayments.$inferSelect
type Repair = typeof receiptRepairs.$inferSelect
export type ReceiptRepairResult = Repair & { notice: string }
export interface ReceiptRepairView {
  candidate: { paymentId: string; receiptNo: string; originalId: string; reversalId: string } | null
  pending: { id: string; receiptNo: string; requestedAt: Date; requestedBy: string }[]
}

const rupees = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

const ineligible = () => new FeeError(409, 'receipt_repair_ineligible', 'This receipt has no eligible legacy reversal.')
const closed = () => new FeeError(409, 'receipt_repair_closed', 'This repair request is closed.')

interface Evidence {
  originalId: string
  reversalId: string
  /** Who posted the reversal, which the `journal.reverse` audit row must name too. */
  reversalBy: string
}

/**
 * The proof that a live receipt's entry was reversed by a finance-only reversal
 * (decision 1131), or null: one `payment:<id>` entry of Fees, one reversal of
 * it whose lines mirror it exactly, a `journal.reverse` audit row against the
 * original by the reversal's poster, the original a cash-or-bank debit and a
 * fees-receivable credit of the receipt's amount, and no refund against it.
 */
async function legacyReversal(tx: Tx, p: Payment): Promise<Evidence | null> {
  if (p.status !== 'live') return null
  const pairs = (
    await tx.execute(sql`
      select o.id as original_id, r.id as reversal_id, r.posted_by
        from finance_journal_entries o
        join finance_journal_entries r on r.reversal_of = o.id and r.institution_id = o.institution_id
       where o.institution_id = ${p.institutionId}::uuid and o.source_module = 'fees' and o.source_ref = ${'payment:' + p.id}
         and o.reversal_of is null and r.source_module = 'fees' and r.source_ref = 'reversal:' || o.id::text`)
  ).rows as { original_id: string; reversal_id: string; posted_by: string | null }[]
  if (pairs.length !== 1 || !pairs[0]!.posted_by) return null
  const { original_id: originalId, reversal_id: reversalId, posted_by: reversalBy } = pairs[0]!

  const [shape] = (
    await tx.execute(sql`
      select count(*)::int as n,
             count(*) filter (where a.purpose in ('cash', 'bank') and l.debit_paise = ${p.amountPaise} and l.credit_paise = 0)::int as asset,
             count(*) filter (where a.purpose = 'fees_receivable' and l.credit_paise = ${p.amountPaise} and l.debit_paise = 0)::int as receivable
        from finance_journal_lines l join finance_accounts a on a.id = l.account_id
       where l.entry_id = ${originalId}::uuid`)
  ).rows as { n: number; asset: number; receivable: number }[]
  if (shape!.n !== 2 || shape!.asset !== 1 || shape!.receivable !== 1) return null

  // Every line of the reversal is the original's with the sides swapped, and the other way round.
  const [mirror] = (
    await tx.execute(sql`
      select
        (select count(*)::int from (
           select account_id, debit_paise, credit_paise, party_id, fund_id, cost_center, currency, amount_fc, exchange_rate
             from finance_journal_lines where entry_id = ${originalId}::uuid
           except all
           select account_id, credit_paise, debit_paise, party_id, fund_id, cost_center, currency, amount_fc, exchange_rate
             from finance_journal_lines where entry_id = ${reversalId}::uuid) a) as lost,
        (select count(*)::int from (
           select account_id, credit_paise, debit_paise, party_id, fund_id, cost_center, currency, amount_fc, exchange_rate
             from finance_journal_lines where entry_id = ${reversalId}::uuid
           except all
           select account_id, debit_paise, credit_paise, party_id, fund_id, cost_center, currency, amount_fc, exchange_rate
             from finance_journal_lines where entry_id = ${originalId}::uuid) b) as extra`)
  ).rows as { lost: number; extra: number }[]
  if (mirror!.lost !== 0 || mirror!.extra !== 0) return null

  const trail = (
    await tx.execute(sql`
      select actor_id from audit_log
       where institution_id = ${p.institutionId}::uuid and module_id = 'finance' and action = 'journal.reverse'
         and entity = 'finance_journal_entries' and entity_id = ${originalId}`)
  ).rows as { actor_id: string | null }[]
  if (trail.length !== 1 || trail[0]!.actor_id !== reversalBy) return null

  const [refund] = (await tx.execute(sql`select 1 from fee_refunds where payment_id = ${p.id}::uuid limit 1`)).rows
  if (refund) return null
  return { originalId, reversalId, reversalBy: reversalBy! }
}

/** The payment locked, as a void or a refund locks it (decision 1134); null for one not in this institution. */
async function lockedPayment(tx: Tx, paymentId: string): Promise<Payment | null> {
  const [p] = await tx.select().from(feePayments).where(eq(feePayments.id, paymentId)).for('update')
  return p ?? null
}

/**
 * The repair candidate for one exact receipt number, and the requests waiting
 * for a decision: all of those for that receipt, or else the newest 50
 * (decision 1140). Read-only.
 */
export async function receiptRepairView(actor: Actor, receiptNo?: string): Promise<ReceiptRepairView> {
  const tenant = requireAdmin(actor)
  const no = receiptNo?.trim()
  if (no !== undefined && (no.length === 0 || no.length > 64)) throw new FeeError(400, 'bad_receipt_number', 'Give the whole receipt number.')

  return withTenant(tenant, async (tx) => {
    let candidate: ReceiptRepairView['candidate'] = null
    if (no !== undefined) {
      // The folded key finds the row through the index; the stored number must match exactly.
      const [p] = await tx
        .select()
        .from(feePayments)
        .where(and(eq(feePayments.institutionId, tenant), sql`receipt_no_key = lower(${no})`, eq(feePayments.receiptNo, no)))
      if (p) {
        const e = await legacyReversal(tx, p)
        const [open] = (
          await tx.execute(sql`select 1 from fee_receipt_repairs where payment_id = ${p.id}::uuid and (decision is null or decision = 'applied')`)
        ).rows
        if (e && !open) candidate = { paymentId: p.id, receiptNo: p.receiptNo, originalId: e.originalId, reversalId: e.reversalId }
      }
    }
    const rows = await tx
      .select({ id: receiptRepairs.id, receiptNo: feePayments.receiptNo, requestedAt: receiptRepairs.requestedAt, requestedBy: receiptRepairs.requestedBy })
      .from(receiptRepairs)
      .innerJoin(feePayments, eq(feePayments.id, receiptRepairs.paymentId))
      .where(and(sql`${receiptRepairs.decision} is null`, no !== undefined ? eq(feePayments.receiptNo, no) : undefined))
      .orderBy(desc(receiptRepairs.requestedAt), desc(receiptRepairs.id))
      .limit(50)
    return { candidate, pending: rows }
  })
}

/** Ask for a repair of one receipt. The request changes nothing else. */
export async function requestReceiptRepair(actor: Actor, input: unknown): Promise<ReceiptRepairResult> {
  const tenant = requireAdmin(actor)
  const data = receiptRepairRequestSchema.parse(input)
  const paymentId = data.paymentId.toLowerCase()

  return withTenant(tenant, async (tx) => {
    // Payment first, then the repair row, as every other writer of a receipt does.
    const p = await lockedPayment(tx, paymentId)
    if (!p) throw ineligible()
    const [open] = await tx
      .select()
      .from(receiptRepairs)
      .where(and(eq(receiptRepairs.paymentId, p.id), sql`(${receiptRepairs.decision} is null or ${receiptRepairs.decision} = 'applied')`))
      .for('update')
    if (open) {
      // The same request again, by the same person, is the same request.
      if (open.decision === null && open.requestedBy === actor.id && open.requestReason === data.reason) {
        return { ...open, notice: 'Repair requested.' }
      }
      throw closed()
    }
    const e = await legacyReversal(tx, p)
    if (!e) throw ineligible()

    const [row] = await tx
      .insert(receiptRepairs)
      .values({ institutionId: tenant, paymentId: p.id, reversalId: e.reversalId, requestedBy: actor.id, requestReason: data.reason })
      .returning()
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'fee.receipt_repair_requested',
      entity: 'fee_receipt_repairs',
      entityId: row!.id,
      reason: data.reason,
      detail: { paymentId: p.id, receiptNo: p.receiptNo, originalId: e.originalId, reversalId: e.reversalId, requestedBy: actor.id, state: 'requested' },
    })
    return { ...row!, notice: 'Repair requested.' }
  })
}

/**
 * Apply or reject a request. A different administrator from the requester,
 * and, to apply, one who did not record the receipt either (decision 1132);
 * single-officer settings do not relax either rule. Everything is re-proved
 * under the locks before the receipt changes.
 */
export async function decideReceiptRepair(actor: Actor, input: unknown): Promise<ReceiptRepairResult> {
  const tenant = requireAdmin(actor)
  const data = receiptRepairDecisionSchema.parse(input)
  const repairId = data.repairId.toLowerCase()
  const notice = (d: string) => (d === 'applied' ? 'Receipt repair applied.' : 'Receipt repair rejected.')

  return withTenant(tenant, async (tx) => {
    const [seen] = await tx.select({ paymentId: receiptRepairs.paymentId }).from(receiptRepairs).where(eq(receiptRepairs.id, repairId))
    if (!seen) throw new FeeError(404, 'no_such_receipt_repair', 'No such receipt repair.')
    const p = await lockedPayment(tx, seen.paymentId)
    const [repair] = await tx.select().from(receiptRepairs).where(eq(receiptRepairs.id, repairId)).for('update')
    if (!p || !repair) throw new FeeError(404, 'no_such_receipt_repair', 'No such receipt repair.')

    if (repair.decision !== null) {
      // The same decider repeating the same final decision gets it back; anything else finds it closed.
      if (repair.decision === data.decision && repair.decidedBy === actor.id && repair.decisionReason === data.reason) {
        return { ...repair, notice: notice(repair.decision) }
      }
      throw closed()
    }
    if (repair.requestedBy === actor.id) {
      throw new FeeError(403, 'separation_of_duties', 'A different administrator must decide this repair.')
    }

    if (data.decision === 'rejected') {
      await audit(tx, {
        institutionId: tenant,
        actorId: actor.id,
        actorEmail: actor.email ?? null,
        moduleId: MODULE,
        action: 'fee.receipt_repair_rejected',
        entity: 'fee_receipt_repairs',
        entityId: repair.id,
        reason: data.reason,
        detail: { paymentId: p.id, receiptNo: p.receiptNo, reversalId: repair.reversalId, requestedBy: repair.requestedBy, decidedBy: actor.id, state: 'rejected' },
      })
      const [row] = await tx
        .update(receiptRepairs)
        .set({ decision: 'rejected', decidedBy: actor.id, decidedAt: new Date(), decisionReason: data.reason })
        .where(eq(receiptRepairs.id, repair.id))
        .returning()
      return { ...row!, notice: notice('rejected') }
    }

    // Applying: the recorder is known and is not the decider, and the evidence still holds.
    if (!p.recordedBy) throw ineligible()
    if (p.recordedBy === actor.id) {
      throw new FeeError(403, 'separation_of_duties', 'A different administrator must decide this repair.')
    }
    const e = await legacyReversal(tx, p)
    if (!e || e.reversalId !== repair.reversalId) throw ineligible()
    // The books must still differ from the ledger by at least what is left to repair for this student: this receipt, and
    // any other live receipt of theirs with a proved legacy reversal. Less (a later entry that put the same money back, say)
    // means voiding would open a gap the other way. More is allowed: a legacy receipt that was refunded cannot be repaired,
    // and its gap must not block the others.
    const others = await tx.select().from(feePayments).where(and(eq(feePayments.studentId, p.studentId), eq(feePayments.status, 'live')))
    let expected = 0
    for (const o of others) if (o.id === p.id || (await legacyReversal(tx, o))) expected += o.amountPaise
    if ((await studentBooksMismatch(tx, p.studentId)) < expected) throw ineligible()

    // The audit row carries the approval reason and satisfies the amend guard on a recorded payment (fees 0013).
    await audit(tx, {
      institutionId: tenant,
      actorId: actor.id,
      actorEmail: actor.email ?? null,
      moduleId: MODULE,
      action: 'fee.receipt_repair_applied',
      entity: 'fee_receipt_repairs',
      entityId: repair.id,
      reason: data.reason,
      detail: {
        paymentId: p.id,
        receiptNo: p.receiptNo,
        amountPaise: p.amountPaise,
        originalId: e.originalId,
        reversalId: e.reversalId,
        requestedBy: repair.requestedBy,
        decidedBy: actor.id,
        recordedBy: p.recordedBy,
        state: 'applied',
      },
    })
    await tx
      .update(feePayments)
      .set({ status: 'voided', voidedAt: new Date(), voidedBy: actor.id, voidReason: data.reason })
      .where(eq(feePayments.id, p.id))
    const [row] = await tx
      .update(receiptRepairs)
      .set({ decision: 'applied', decidedBy: actor.id, decidedAt: new Date(), decisionReason: data.reason })
      .where(eq(receiptRepairs.id, repair.id))
      .returning()

    // As voidPayment tells them: the family's balance rises by the receipt amount (decision 1135).
    await notify(tx, tenant, {
      userIds: [p.studentId],
      moduleId: MODULE,
      title: 'Receipt cancelled',
      body: `Receipt ${p.receiptNo} for ${rupees(p.amountPaise)} has been cancelled by the accounts office. Ask the office if you did not expect this.`,
      link: '/m/fees/me',
      alsoGuardians: { link: '/m/parents' },
    })
    return { ...row!, notice: notice('applied') }
  })
}
