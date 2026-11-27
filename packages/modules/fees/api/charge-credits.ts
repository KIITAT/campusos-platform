import { and, desc, eq, isNull, sql } from 'drizzle-orm'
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
      () => creditWithin(tx, tenant, actor, data),
      async (id) => (await tx.select().from(chargeCreditNotes).where(eq(chargeCreditNotes.id, id)))[0],
    )
    return replayed
      ? { ...value, replayed: true as const, notice: 'Credit note already issued.' }
      : { ...value, notice: 'Credit note issued. No money was refunded.' }
  })
}

const notCreditable = () => new FeeError(409, 'charge_not_creditable', 'This charge cannot be matched to a live invoice.')

async function creditWithin(tx: Tx, tenant: string, actor: Actor, data: { chargeId: string; amount: number; reason: string }): Promise<Note> {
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
  return note!
}

/**
 * A charge invoiced before fees 0014 has no recorded link to an invoice
 * (decision 1123). Credit it only when the history proves one: the live
 * invoice was issued by the charge's first stamp, the charge existed by then,
 * and no invoice for the student and term was voided from that moment on (a
 * void at the stamp is ambiguous). Anything else is refused, never guessed.
 * The proved link is stored with the first credit.
 */
async function proveLegacyLink(tx: Tx, tenant: string, invoice: typeof feeInvoices.$inferSelect, charge: typeof studentCharges.$inferSelect) {
  // In SQL, at the columns' own precision: a JavaScript date drops microseconds.
  const [proof] = (
    await tx.execute(sql`
      select (i.issued_at <= c.invoiced_at and c.created_at <= c.invoiced_at
              and not exists (select 1 from fee_invoices v
                               where v.student_id = c.student_id and v.term_id = c.term_id and v.voided_at >= c.invoiced_at)) as proved
        from fee_invoices i, fee_student_charges c
       where i.id = ${invoice.id}::uuid and c.id = ${charge.id}::uuid`)
  ).rows as { proved: boolean }[]
  if (!proof?.proved) throw notCreditable()
  await tx.insert(invoiceStudentCharges).values({ institutionId: tenant, invoiceId: invoice.id, chargeId: charge.id }).onConflictDoNothing()
}

/** The credit notes of one student for one term, newest first, for their ledger (decision 1141). */
export async function chargeCreditNotesOf(tx: Tx, studentId: string, termId: string) {
  const rows = await tx
    .select({ id: chargeCreditNotes.id, label: studentCharges.label, amountPaise: chargeCreditNotes.amountPaise, issuedAt: chargeCreditNotes.issuedAt, postingDate: chargeCreditNotes.postingDate })
    .from(chargeCreditNotes)
    .innerJoin(studentCharges, eq(studentCharges.id, chargeCreditNotes.chargeId))
    .where(and(eq(chargeCreditNotes.studentId, studentId), eq(chargeCreditNotes.termId, termId)))
    .orderBy(desc(chargeCreditNotes.postingDate), desc(chargeCreditNotes.id))
  return rows.map((r) => ({ id: r.id, chargeLabel: r.label, amountPaise: r.amountPaise, issuedAt: r.issuedAt.toISOString() }))
}
