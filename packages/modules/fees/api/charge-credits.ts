import { and, eq, isNull, sql } from 'drizzle-orm'
import { audit, withIdempotencyKey, withTenant } from '@campusos/db'
import { localToday } from '@campusos/module-finance/api'
import { chargeCreditNotes, feeIdempotencyKeys, feeInvoices, invoiceStudentCharges, studentCharges } from '../schema'
import { FeeError, lockTermIssue, requireAdmin, type Actor } from './operations'
import { postedOf, postedSql } from './books'
import { postChargeCredit } from './posting'
import { chargeCreditSchema } from './schemas'

/**
 * A credit note against one invoiced student charge (NEW-102, P1-03f,
 * decisions 1120-1130): a noncash correction of what was billed, posted Dr fee
 * income / Cr fees receivable. It repays nothing: money already paid comes
 * back through the existing refund against its receipt.
 */

const MODULE = 'fees'

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0]
type Note = typeof chargeCreditNotes.$inferSelect
export type ChargeCreditResult = Note & { notice: string; replayed?: true }

export async function issueChargeCredit(actor: Actor, input: unknown): Promise<ChargeCreditResult> {
  const tenant = requireAdmin(actor)
  const parsed = chargeCreditSchema.parse(input)
  const data = { ...parsed, chargeId: parsed.chargeId.toLowerCase() }
  // A form submitted twice, or a request retried, must credit once (decision 1121).
  if (!actor.idempotencyKey) throw new FeeError(400, 'idempotency_key_required', 'A request key is required.')

  return withTenant(tenant, async (tx) => {
    const { value, replayed } = await withIdempotencyKey(
      tx,
      feeIdempotencyKeys,
      { institutionId: tenant, actorId: actor.id, operation: 'charge-credit', key: actor.idempotencyKey, request: data },
      async () => (await creditWithin(tx, tenant, actor, data)).note,
      async (id) => (await tx.select().from(chargeCreditNotes).where(eq(chargeCreditNotes.id, id)))[0],
    )
    return replayed
      ? { ...value, replayed: true as const, notice: 'Credit note already issued.' }
      : { ...value, notice: 'Credit note issued. No money was refunded.' }
  })
}

const notCreditable = () => new FeeError(409, 'charge_not_creditable', 'This charge cannot be matched to a live invoice.')

/**
 * A credit note in the caller's transaction, for another module that credits a charge of its own (a mess rebate,
 * NEW-362). Every check of the administrator's credit stands: the term's issue lock, the live invoice, the charge lock,
 * the proof of a legacy link, the per-charge and per-term limits, and the posting. The caller decides who may ask.
 * Idempotent by `sourceRef`: a second call for the same source returns the first note, marked `existing`.
 */
export async function creditChargeWithin(
  tx: Tx,
  tenant: string,
  actor: Actor,
  c: { chargeId: string; amountPaise: number; reason: string; sourceRef: string },
): Promise<Note & { existing: boolean }> {
  const r = await creditWithin(tx, tenant, actor, { chargeId: c.chargeId.toLowerCase(), amount: c.amountPaise, reason: c.reason }, c.sourceRef)
  return { ...r.note, existing: r.existing }
}

async function creditWithin(
  tx: Tx,
  tenant: string,
  actor: Actor,
  data: { chargeId: string; amount: number; reason: string },
  sourceRef?: string,
): Promise<{ note: Note; existing: boolean }> {
  const [seen] = await tx.select({ termId: studentCharges.termId }).from(studentCharges).where(eq(studentCharges.id, data.chargeId))
  if (!seen) throw new FeeError(404, 'no_such_charge', 'No such student charge.')

  // The term's issue lock first, then the live invoice, then the charge (decision 1124):
  // an issue run, an invoice void and a credit take turns.
  await lockTermIssue(tx, seen.termId)
  const [charge0] = await tx.select().from(studentCharges).where(eq(studentCharges.id, data.chargeId))
  if (!charge0) throw new FeeError(404, 'no_such_charge', 'No such student charge.')
  const [invoice] = await tx
    .select()
    .from(feeInvoices)
    .where(and(eq(feeInvoices.studentId, charge0.studentId), eq(feeInvoices.termId, charge0.termId), isNull(feeInvoices.voidedAt)))
    .for('update')
  const [charge] = await tx.select().from(studentCharges).where(eq(studentCharges.id, data.chargeId)).for('update')
  if (!charge || charge.cancelledAt || !charge.invoicedAt || !invoice || charge.studentId !== charge0.studentId || charge.termId !== charge0.termId) {
    throw notCreditable()
  }

  if (sourceRef) {
    const [was] = await tx.select().from(chargeCreditNotes).where(and(eq(chargeCreditNotes.institutionId, tenant), eq(chargeCreditNotes.sourceRef, sourceRef)))
    if (was) return { note: was, existing: true }
  }

  const [link] = await tx
    .select({ invoiceId: invoiceStudentCharges.invoiceId })
    .from(invoiceStudentCharges)
    .where(and(eq(invoiceStudentCharges.invoiceId, invoice.id), eq(invoiceStudentCharges.chargeId, charge.id)))
  if (!link) await proveLegacyLink(tx, tenant, invoice, charge)

  const [done] = (await tx.execute(
    sql`select coalesce(sum(amount_paise), 0)::bigint as noted from fee_charge_credit_notes where charge_id = ${charge.id}::uuid`,
  )).rows as { noted: string | number }[]
  const [row] = (await tx.execute(sql`select * from (${postedSql({ termId: charge.termId, studentId: charge.studentId })}) p`)).rows
  const posted = postedOf(row as Record<string, unknown> | undefined)
  // The charge's face, and what the term still asks for once waivers and credits are out; payments and refunds do not count.
  const termLeft = posted.invoicedPaise - posted.waivedPaise - posted.creditedPaise
  if (Number(done?.noted ?? 0) + data.amount > charge.amountPaise || data.amount > termLeft) {
    throw new FeeError(409, 'charge_credit_exceeds_limit', 'The credit exceeds the remaining amount.')
  }

  const postingDate = await localToday(tx, tenant)
  const [note] = await tx
    .insert(chargeCreditNotes)
    .values({
      institutionId: tenant,
      invoiceId: invoice.id,
      chargeId: charge.id,
      studentId: charge.studentId,
      termId: charge.termId,
      amountPaise: data.amount,
      reason: data.reason,
      issuedBy: actor.id,
      postingDate,
      sourceRef: sourceRef ?? null,
    })
    .returning()
  await audit(tx, {
    institutionId: tenant,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: MODULE,
    action: 'fee.charge_credit_issued',
    entity: 'fee_charge_credit_notes',
    entityId: note!.id,
    reason: data.reason,
    detail: {
      studentId: charge.studentId,
      termId: charge.termId,
      invoiceId: invoice.id,
      chargeId: charge.id,
      amountPaise: data.amount,
      label: charge.label,
      postingDate,
    },
  })
  await postChargeCredit(tx, tenant, actor.id, { id: note!.id, amountPaise: data.amount }, postingDate)
  return { note: note!, existing: false }
}

/**
 * A charge invoiced before fees 0014 has no recorded link to an invoice
 * (decision 1123). Credit it only when the history proves one: the live
 * invoice was issued by the charge's first stamp, the charge existed by then,
 * no invoice for the student and term was voided from that moment on (a
 * void at the stamp is ambiguous), and the invoice's entry in the books was
 * posted after the charge existed (a charge stamped but never priced was not billed). Anything else is refused, never guessed.
 * The proved link is stored with the first credit.
 */
async function proveLegacyLink(tx: Tx, tenant: string, invoice: typeof feeInvoices.$inferSelect, charge: typeof studentCharges.$inferSelect) {
  // In SQL, at the columns' own precision: a JavaScript date drops microseconds.
  const [proof] = (
    await tx.execute(sql`
      select (i.issued_at <= c.invoiced_at and c.created_at <= c.invoiced_at
              and not exists (select 1 from fee_invoices v
                               where v.student_id = c.student_id and v.term_id = c.term_id and v.voided_at >= c.invoiced_at)
              -- Before NEW-91 a charge raised while the issue priced was stamped without being billed: the invoice's books entry (any version) must postdate the charge.
              and exists (select 1 from finance_journal_entries e
                           where e.institution_id = i.institution_id and e.source_module = 'fees'
                             and e.source_ref like 'invoice:' || i.id || ':v%' and e.created_at >= c.created_at)) as proved
        from fee_invoices i, fee_student_charges c
       where i.id = ${invoice.id}::uuid and c.id = ${charge.id}::uuid`)
  ).rows as { proved: boolean }[]
  if (!proof?.proved) throw notCreditable()
  await tx.insert(invoiceStudentCharges).values({ institutionId: tenant, invoiceId: invoice.id, chargeId: charge.id }).onConflictDoNothing()
}

/**
 * One charge as the credit form shows it: its label, what it billed, what has
 * been credited, and whether it can be credited at all (billed, not cancelled).
 * Null for a charge that is not in this institution.
 */
export async function chargeForCredit(actor: Actor, chargeId: string) {
  const tenant = requireAdmin(actor)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(chargeId)) return null
  return withTenant(tenant, async (tx) => {
    const [c] = await tx.select().from(studentCharges).where(eq(studentCharges.id, chargeId.toLowerCase()))
    if (!c) return null
    const [done] = (await tx.execute(
      sql`select coalesce(sum(amount_paise), 0)::bigint as noted from fee_charge_credit_notes where charge_id = ${c.id}::uuid`,
    )).rows as { noted: string | number }[]
    return {
      id: c.id,
      studentId: c.studentId,
      termId: c.termId,
      label: c.label,
      amountPaise: c.amountPaise,
      creditedPaise: Number(done?.noted ?? 0),
      creditable: c.invoicedAt !== null && c.cancelledAt === null,
    }
  })
}
