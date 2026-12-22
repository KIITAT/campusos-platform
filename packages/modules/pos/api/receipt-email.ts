import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, isManager, needAt, one, rows, run, writeAudit, type Actor, type Tx } from './core'
import { sessionIdOf } from './sessions'

export const emailSchema = z.object({
  billId: z.uuid(),
  address: z.string().trim().toLowerCase().min(3).max(254).refine((a) => /^[^@\s]+@[^@\s]+$/.test(a), 'bad address'),
}).meta({ id: 'PosReceiptEmail' })

/** An optional per-bill request (D1530). The address is cleared 30 days later by the retention hook; the audit trail never holds it. */
export async function queueReceiptEmail(actor: Actor, input: unknown) {
  return run(actor, emailSchema, input, async (tx, d, tenant) => {
    const { cap } = await needAt(tx, actor, 'cashier', 'pos_bills', d.billId)
    const b = await one<{ sessionId: string; registerId: string }>(tx, sql`select session_id as "sessionId", register_id as "registerId" from pos_bills where id = ${d.billId}`)
    if (!b) return fail('no_such_record')
    if (!isManager(cap) && (await sessionIdOf(tx, actor))?.id !== b.sessionId) fail('forbidden')
    const r = await one<{ id: string }>(tx, sql`insert into pos_receipt_emails (institution_id, bill_id, address, requested_by) values (${tenant}, ${d.billId}, ${d.address}, ${actor.id})
      on conflict (institution_id, bill_id) do update set address = excluded.address, status = 'pending', last_error = null, requested_by = excluded.requested_by, created_at = now()
      where pos_receipt_emails.status = 'failed' returning id`)
    if (!r) return fail('receipt_email_already_requested')
    await writeAudit(tx, actor, 'pos.receipt_emailed', 'pos_bills', d.billId, null, { queued: true })
    return { id: r.id, requestId: r.id, registerId: b.registerId }
  })
}

const money = (paise: number) => `Rs ${(paise / 100).toFixed(2)}`

/** The plain-text receipt for a queued request; read by the host's mail route. */
export async function receiptEmailBody(tx: Tx, tenant: string, requestId: string): Promise<{ to: string; subject: string; text: string }> {
  void tenant
  const r = await one<{ address: string | null; billId: string }>(tx, sql`select address, bill_id as "billId" from pos_receipt_emails where id = ${requestId}`)
  if (!r || !r.address) return fail('no_such_record')
  const b = (await one<{ number: string; total: number; name: string; date: string; footer: string | null }>(tx, sql`select number, total_paise::float8 as total, issuer_name as name, business_date::text as date, bill_footer as footer from pos_bills where id = ${r.billId}`))!
  const lines = await rows<{ name: string; qtyMilli: number; amount: number }>(tx, sql`select name, qty_milli as "qtyMilli", taxable_paise::float8 as amount from pos_bill_lines where bill_id = ${r.billId} order by seq`)
  const taxes = await rows<{ component: string; rateBp: number; tax: number }>(tx, sql`select component, rate_bp as "rateBp", tax_paise::float8 as tax from pos_bill_taxes where bill_id = ${r.billId} order by component`)
  const text = [
    b.name, `Bill ${b.number}  ${b.date}`, '',
    ...lines.map((l) => `${Number(l.qtyMilli) / 1000} x ${l.name}  ${money(Number(l.amount))}`),
    '', ...taxes.map((t) => `${t.component} ${t.rateBp / 100}%  ${money(Number(t.tax))}`), `Total  ${money(Number(b.total))}`, '', b.footer ?? 'Thank you.',
  ].join('\n')
  return { to: r.address, subject: `Receipt ${b.number}`, text }
}

export async function markReceiptEmail(tx: Tx, tenant: string, requestId: string, ok: boolean, error?: string) {
  void tenant
  await tx.execute(sql`update pos_receipt_emails set status = ${ok ? 'sent' : 'failed'}, attempts = attempts + 1, sent_at = ${ok ? sql`now()` : null}, last_error = ${ok ? null : (error ?? 'failed').slice(0, 200)} where id = ${requestId} and status = 'pending'`)
}

export const receiptMailer = Object.freeze({ queue: queueReceiptEmail, body: receiptEmailBody, mark: markReceiptEmail })
export type ReceiptMailer = typeof receiptMailer
