import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { computeInvoice, fiscalShort, localToday } from '@campusos/module-finance/api'
import { fail, idem, lineList, isManager, need, needAt, one, outletHint, rejectCardNumber, rows, run, sha256, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { consumeApproval } from './approvals'
import { validateTenderReference } from './billing'
import { nextCounter, seriesNumber } from './counters'
import { financeLines } from './snapshot'
import { sessionAt, sessionIdOf } from './sessions'
import { postNow } from './posting'

export const creditSchema = z.object({
  billId: z.uuid(),
  lines: z.preprocess(lineList, z.array(z.object({ billLineId: z.uuid(), qtyMilli: z.coerce.number().int().min(1).max(99_000) })).min(1).max(200)),
  reason: z.string().trim().min(10).max(300),
  approvalId: z.uuid(),
  refundMethod: z.enum(['cash', 'upi', 'card']),
  reference: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(40).optional()),
  // No default: the cashier says whether the food came back (D2363).
  restock: z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean()),
}).meta({ id: 'PosCreditCreate' })
export const settleSchema = z.object({ refundId: z.uuid(), reference: z.string().trim().max(40) }).meta({ id: 'PosRefundSettle' })

type Out = { id: string; creditId: string; number: string; totalPaise: number; refundId: string; creditPostingId: string; refundPostingId: string | null; restockPostingId?: string | null }

export async function createCredit(actor: Actor, input: unknown) {
  const out = await run(actor, creditSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_bills', d.billId)
    rejectCardNumber(d.reason)
    return idem<Out>(tx, actor, 'credit_create', d, () => creditWithin(tx, tenant, actor, outlet, d), async (id) =>
      (await one<Out>(tx, sql`select c.id, c.id as "creditId", c.number, c.total_paise::float8 as "totalPaise", r.id as "refundId", p.id as "creditPostingId",
          (select id from pos_postings where source_kind = 'refund' and source_id = r.id) as "refundPostingId"
        from pos_credit_notes c join pos_refunds r on r.credit_id = c.id join pos_postings p on p.source_kind = 'credit' and p.source_id = c.id where c.id = ${id}`)) ?? undefined)
  })
  if ((out as { replayed?: boolean }).replayed) return out
  try {
    await postNow(actor, out.creditPostingId)
    if (out.refundPostingId) await postNow(actor, out.refundPostingId)
    if (out.restockPostingId) await postNow(actor, out.restockPostingId)
  } catch { /* the queue and the job take it from here */ }
  return out
}

async function creditWithin(tx: Tx, tenant: string, actor: Actor, outlet: Outlet, d: z.infer<typeof creditSchema>): Promise<Out> {
  if (d.reference !== undefined) validateTenderReference(d.reference)
  const bill = await one<{ id: string; registerId: string; netPaise: number; orderId: string; earned: number; redeemed: number; discountBp: number; buyerPartyId: string | null; placeOfSupply: string }>(tx,
    sql`select id, buyer_party_id as "buyerPartyId", place_of_supply as "placeOfSupply", register_id as "registerId", net_paise::float8 as "netPaise", order_id as "orderId", loyalty_points_earned as earned, loyalty_points_redeemed as redeemed, discount_bp as "discountBp" from pos_bills where id = ${d.billId} for update`)
  if (!bill) return fail('no_such_record')
  const posting = await one<{ status: string; invoiceId: string | null }>(tx, sql`select status, finance_invoice_id as "invoiceId" from pos_postings where source_kind = 'bill' and source_id = ${d.billId}`)
  if (!posting || posting.status !== 'posted' || !posting.invoiceId) return fail('bill_not_posted')
  await consumeApproval(tx, actor, d.approvalId, { kind: 'credit', targetId: d.billId, lines: d.lines })
  const methods = (await rows<{ method: string }>(tx, sql`select distinct method from pos_tenders where bill_id = ${d.billId}`)).map((r) => r.method)
  if (!methods.includes(d.refundMethod)) return fail('refund_method')
  const session = await sessionAt(tx, actor, outlet.id)
  if (d.refundMethod === 'cash' && !session) return fail('no_session')
  const date = session?.businessDate ?? (await localToday(tx, tenant))

  const frozen = await rows<{ id: string; seq: number; name: string; detail: string | null; hsnSac: string; qtyMilli: number; ratePaise: number; discountBp: number; taxTemplateId: string | null; financeItemId: string | null }>(tx,
    sql`select id, seq, name, detail, hsn_sac as "hsnSac", qty_milli as "qtyMilli", rate_paise::float8 as "ratePaise", discount_bp as "discountBp", tax_template_id as "taxTemplateId", finance_item_id as "financeItemId" from pos_bill_lines where bill_id = ${d.billId} order by seq`)
  const wanted = d.lines.map((l) => {
    const f = frozen.find((x) => x.id === l.billLineId)
    if (!f) return fail('no_such_record') as never
    return { f, qtyMilli: l.qtyMilli }
  })
  // Goods sold straight from stock come back with finance's return, whatever was chosen, so "no" is refused (NEW-1455).
  if (!d.restock && (await one(tx, sql`select 1 as x from finance_invoices v, pos_bill_lines l join finance_items i on i.id = l.finance_item_id and i.is_stock
      where v.id = ${posting.invoiceId} and v.update_stock and l.id in (${sql.join(d.lines.map((l) => sql`${l.billLineId}::uuid`), sql`, `)}) limit 1`))) return fail('restock_required')
  const calc = await computeInvoice(tx, tenant, {
    kind: 'sales', isReturn: true, returnAgainst: posting.invoiceId, partyId: bill.buyerPartyId ?? outlet.walkinPartyId!, placeOfSupply: bill.placeOfSupply, postingDate: date,
    updateStock: outlet.warehouseId !== null, warehouseId: outlet.warehouseId,
    lines: financeLines(wanted.map((w) => ({ seq: Number(w.f.seq), name: w.f.name, detail: w.f.detail, hsnSac: w.f.hsnSac, qtyMilli: w.qtyMilli, ratePaise: Number(w.f.ratePaise), discountBp: Number(w.f.discountBp), taxTemplateId: w.f.taxTemplateId, financeItemId: w.f.financeItemId })), outlet),
  })
  const net = calc.lines.reduce((n, l) => n + Number(l.amountPaise), 0)
  const taxes = calc.taxes.map((t) => ({ templateId: t.templateId as string, component: t.component, rateBp: t.rateBp, taxablePaise: Number(t.taxableFc), taxPaise: Number(t.taxPaise) }))
  const tax = taxes.reduce((n, t) => n + t.taxPaise, 0)
  const rounding = Number(calc.header.roundingFc)
  const total = Number(calc.header.totalPaise)

  const fy = (await fiscalShort(tx, tenant, date)).short
  const reg = (await one<{ seriesCode: string }>(tx, sql`select series_code as "seriesCode" from pos_registers where id = ${bill.registerId}`))!
  const seq = await nextCounter(tx, tenant, 'credit', bill.registerId, fy)
  const number = seriesNumber(outlet.seriesPrefix, reg.seriesCode, true, fy, seq)
  let creditId: string
  try {
    creditId = await tx.transaction(async (sp) => {
      const c = (await one<{ id: string }>(sp, sql`insert into pos_credit_notes (institution_id, outlet_id, bill_id, register_id, session_id, number, series_scope, seq, business_date, issued_by, approval_id, reason,
          net_paise, tax_paise, rounding_paise, total_paise, snapshot_hash, restock)
        values (${tenant}, ${outlet.id}, ${d.billId}, ${bill.registerId}, ${session?.id ?? null}, ${number}, ${fy}, ${seq}, ${date}, ${actor.id}, ${d.approvalId}, ${d.reason},
          ${net}, ${tax}, ${rounding}, ${total}, ${sha256(JSON.stringify({ number, date, net, tax, rounding, total, lines: d.lines }))}, ${d.restock}) returning id`))!
      for (const w of wanted) {
        const lineNet = Number(calc.lines[wanted.indexOf(w)]!.amountPaise)
        await sp.execute(sql`insert into pos_credit_lines (institution_id, credit_id, bill_line_id, qty_milli, taxable_paise) values (${tenant}, ${c.id}, ${w.f.id}, ${w.qtyMilli}, ${lineNet})`)
      }
      for (const t of taxes) await sp.execute(sql`insert into pos_credit_taxes (institution_id, credit_id, template_id, component, rate_bp, taxable_paise, tax_paise) values (${tenant}, ${c.id}, ${t.templateId}, ${t.component}, ${t.rateBp}, ${t.taxablePaise}, ${t.taxPaise})`)
      return c.id
    })
  } catch (e) {
    if ((e as { cause?: { code?: string } }).cause?.code === '23514') return fail('credit_exceeds')
    throw e
  }
  const cash = d.refundMethod === 'cash'
  const refund = (await one<{ id: string }>(tx, sql`insert into pos_refunds (institution_id, outlet_id, credit_id, session_id, method, amount_paise, status, reference, recorded_by, paid_by, paid_at)
    values (${tenant}, ${outlet.id}, ${creditId}, ${session?.id ?? null}, ${d.refundMethod}, ${total}, ${cash ? 'paid' : 'pending_external'}, ${d.reference ?? null}, ${actor.id}, ${cash ? actor.id : null}, ${cash ? sql`now()` : null}) returning id`))!

  // Loyalty follows the credited share of the bill's net (D1546).
  const guest = (await one<{ guestId: string | null }>(tx, sql`select guest_id as "guestId" from pos_orders where id = ${bill.orderId}`))?.guestId
  if (guest && (bill.earned > 0 || bill.redeemed > 0)) {
    const cum = Number((await one<{ n: number }>(tx, sql`select coalesce(sum(net_paise), 0)::float8 as n from pos_credit_notes where bill_id = ${d.billId}`))!.n)
    const done = async (kind: string) => Number((await one<{ n: number }>(tx, sql`select coalesce(sum(abs(points)), 0)::int as n from pos_loyalty_ledger where bill_id = ${d.billId} and kind = ${kind}`))!.n)
    const revTarget = Math.floor((bill.earned * cum) / Number(bill.netPaise))
    const rev = revTarget - (await done('reverse_earn'))
    if (bill.earned > 0 && rev > 0) await tx.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, bill_id, credit_id, created_by) values (${tenant}, ${guest}, 'reverse_earn', ${-rev}, ${d.billId}, ${creditId}, ${actor.id})`)
    const resTarget = Math.floor((bill.redeemed * cum) / Number(bill.netPaise))
    const res = resTarget - (await done('restore_redeem'))
    if (bill.redeemed > 0 && res > 0) await tx.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, bill_id, credit_id, created_by) values (${tenant}, ${guest}, 'restore_redeem', ${res}, ${d.billId}, ${creditId}, ${actor.id})`)
  }
  const cp = (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, 'credit', ${creditId}) returning id`))!
  const rp = cash ? (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, 'refund', ${refund.id}) returning id`))!.id : null
  const used = d.restock ? await one(tx, sql`select 1 as x from pos_bill_consumption where bill_id = ${d.billId} limit 1`) : null
  const restockPostingId = used ? (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, 'restock', ${creditId}) returning id`))!.id : null
  await writeAudit(tx, actor, 'pos.credit_issued', 'pos_credit_notes', creditId, d.reason, { number, totalPaise: total })
  return { id: creditId, creditId, number, totalPaise: total, refundId: refund.id, creditPostingId: cp.id, refundPostingId: rp, restockPostingId }
}

export async function settleRefund(actor: Actor, input: unknown) {
  const out = await run(actor, settleSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'manager', 'pos_refunds', d.refundId)
    validateTenderReference(d.reference)
    const r = await one<{ status: string; approver: string }>(tx, sql`select r.status, a.decided_by as approver
      from pos_refunds r join pos_credit_notes c on c.id = r.credit_id join pos_approvals a on a.id = c.approval_id
      where r.id = ${d.refundId} for update of r`)
    if (!r) fail('no_such_record')
    if (r!.status !== 'pending_external') fail('bad_state')
    if (r!.approver === actor.id) fail('same_person')
    await tx.execute(sql`update pos_refunds set status = 'paid', reference = ${d.reference}, paid_by = ${actor.id}, paid_at = now() where id = ${d.refundId}`)
    const p = (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, 'refund', ${d.refundId}) returning id`))!
    await writeAudit(tx, actor, 'pos.refund_settled', 'pos_refunds', d.refundId, null)
    return { id: d.refundId, postingId: p.id, notice: 'Refund recorded.' }
  })
  try { await postNow(actor, out.postingId) } catch { /* queued */ }
  return out
}

export const listCreditsSchema = z.object({ billId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...outletHint })
export async function listCredits(actor: Actor, input: unknown = {}) {
  return run(actor, listCreditsSchema, input ?? {}, async (tx, d) => {
    const { cap, outlet } = await need(tx, actor, 'any', d.outletId)
    const own = !(isManager(cap) || cap === 'office') ? ((await sessionIdOf(tx, actor))?.id ?? '00000000-0000-0000-0000-000000000000') : null
    return rows(tx, sql`select c.id, c.number, c.bill_id as "billId", c.total_paise::float8 as "totalPaise", c.reason, c.issued_at as "issuedAt", r.status as "refundStatus", r.method as "refundMethod", r.id as "refundId", p.status as "postingStatus"
      from pos_credit_notes c join pos_bills b on b.id = c.bill_id left join pos_refunds r on r.credit_id = c.id left join pos_postings p on p.source_kind = 'credit' and p.source_id = c.id
      where c.outlet_id = ${outlet.id} and (${own}::uuid is null or b.session_id = ${own}::uuid) and (${d.billId ?? null}::uuid is null or c.bill_id = ${d.billId ?? null}::uuid) order by c.issued_at desc limit 100`)
  })
}
