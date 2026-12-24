import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { withTenant } from '@campusos/db'
import {
  FinanceError, accountFor, localToday, makeReturnWithin, refusal, returnSchema, saveDraftWithin, savePaymentWithin, stockEntryWithin, submitPaymentWithin, submitWithin, paymentSchema,
} from '@campusos/module-finance/api'
import { fail, need, needAt, one, outletById, outletHint, rejectCardNumber, rows, run, tenantOf, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { financeLines } from './snapshot'
import { lockBins, lockStock, restockRows } from './inventory'

/** A test can fail the posting after the invoice is written, to prove nothing is left behind (D1522). */
export const __testHooks: { afterInvoice: () => Promise<void> | void } = { afterInvoice: () => {} }

const money = (paise: number) => `${Math.trunc(paise / 100)}.${String(paise % 100).padStart(2, '0')}`
const clean = (s: string) => s.replace(/\d{9,}/g, '').slice(0, 300)

type Kind = 'bill' | 'credit' | 'refund' | 'consumption' | 'restock' | 'wastage' | 'count'
type Posting = { id: string; sourceKind: Kind; sourceId: string; status: string; attempts: number; override: string | null; invoiceId: string | null }
type Who = { id: string; email: string | null; role: string }

async function userOf(tx: Tx, id: string | null): Promise<Who | null> {
  if (!id) return null
  return (await one<Who>(tx, sql`select id, email, role from users where id = ${id}`)) ?? null
}
const actorOf = (tenant: string, u: Who) => ({ id: u.id, email: u.email, role: u.role as never, institutionId: tenant })

async function tenderAccount(tx: Tx, outlet: Outlet, tenant: string, method: string) {
  const own = method === 'cash' ? outlet.cashAccountId : method === 'upi' ? outlet.upiAccountId : outlet.cardAccountId
  return own ?? (await accountFor(tx, tenant, method === 'cash' ? 'cash' : 'bank'))
}

class Stop extends Error { constructor(readonly code: string, message: string) { super(message) } }

async function postBillWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const bill = (await one<{ id: string; number: string; businessDate: string; placeOfSupply: string; totalPaise: number; taxPaise: number; issuedBy: string; buyerPartyId: string | null }>(sp,
    sql`select id, buyer_party_id as "buyerPartyId", number, business_date::text as "businessDate", place_of_supply as "placeOfSupply", total_paise::float8 as "totalPaise", tax_paise::float8 as "taxPaise", issued_by as "issuedBy" from pos_bills where id = ${p.sourceId}`))!
  const issuer = await userOf(sp, bill.issuedBy)
  if (!issuer) throw new Stop('actor_missing', 'the user who issued the bill cannot be read')
  const lines = await rows<{ seq: number; name: string; detail: string | null; hsnSac: string; qtyMilli: number; ratePaise: number; discountBp: number; taxTemplateId: string | null; financeItemId: string | null }>(sp,
    sql`select seq, name, detail, hsn_sac as "hsnSac", qty_milli as "qtyMilli", rate_paise::float8 as "ratePaise", discount_bp as "discountBp", tax_template_id as "taxTemplateId", finance_item_id as "financeItemId" from pos_bill_lines where bill_id = ${bill.id} order by seq`)
  const tenders = await rows<{ method: string; amountPaise: number; changePaise: number; reference: string | null }>(sp, sql`select method, amount_paise::float8 as "amountPaise", change_paise::float8 as "changePaise", reference from pos_tenders where bill_id = ${bill.id} order by created_at, id`)
  const actor = actorOf(tenant, issuer)
  const invoiceId = await saveDraftWithin(sp, tenant, issuer.id, {
    kind: 'sales', partyId: bill.buyerPartyId ?? outlet.walkinPartyId!, postingDate: date, placeOfSupply: bill.placeOfSupply, updateStock: outlet.warehouseId !== null, warehouseId: outlet.warehouseId,
    memo: `POS ${bill.number}`, sourceModule: 'pos', sourceRef: `bill:${bill.id}`,
    lines: financeLines(lines.map((l) => ({ ...l, ratePaise: Number(l.ratePaise) })), outlet),
  })
  await submitWithin(sp, actor, invoiceId, false, { number: bill.number, expect: { totalPaise: Number(bill.totalPaise), taxPaise: Number(bill.taxPaise) } })
  await __testHooks.afterInvoice()
  const payments: string[] = []
  for (const t of tenders) {
    const r = (await savePaymentWithin(sp, actor, paymentSchema.parse({
      kind: 'receive', partyId: bill.buyerPartyId ?? outlet.walkinPartyId, accountId: await tenderAccount(sp, outlet, tenant, t.method), amount: money(Number(t.amountPaise) - Number(t.changePaise)), mode: t.method,
      reference: `POS ${bill.number}${t.reference ? ` ${t.reference}` : ''}`, postingDate: date, allocations: [{ invoiceId, amount: money(Number(t.amountPaise) - Number(t.changePaise)) }], submit: true,
    }))) as { id: string }
    payments.push(r.id)
  }
  return { invoiceId, payments }
}

async function postCreditWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const credit = (await one<{ id: string; number: string; billId: string; totalPaise: number; taxPaise: number; issuedBy: string; reason: string }>(sp,
    sql`select id, number, bill_id as "billId", total_paise::float8 as "totalPaise", tax_paise::float8 as "taxPaise", issued_by as "issuedBy", reason from pos_credit_notes where id = ${p.sourceId}`))!
  const billPosting = await one<{ status: string; invoiceId: string | null }>(sp, sql`select status, finance_invoice_id as "invoiceId" from pos_postings where source_kind = 'bill' and source_id = ${credit.billId}`)
  if (!billPosting || billPosting.status !== 'posted' || !billPosting.invoiceId) throw new Stop('credit_not_posted', 'the bill has not reached the books yet')
  const issuer = await userOf(sp, credit.issuedBy)
  if (!issuer) throw new Stop('actor_missing', 'the user who issued the credit note cannot be read')
  const picked = await rows<{ seq: number; qtyMilli: number }>(sp, sql`select bl.seq, cl.qty_milli as "qtyMilli" from pos_credit_lines cl join pos_bill_lines bl on bl.id = cl.bill_line_id where cl.credit_id = ${credit.id} order by bl.seq`)
  const fin = await rows<{ id: string; seq: number }>(sp, sql`select id, seq from finance_invoice_lines where invoice_id = ${billPosting.invoiceId}`)
  const data = returnSchema.parse({
    invoiceId: billPosting.invoiceId, postingDate: date, submit: true, memo: `POS credit ${credit.number}`,
    lines: picked.map((l) => ({ lineId: fin.find((f) => Number(f.seq) === Number(l.seq))!.id, qty: String(Number(l.qtyMilli) / 1000) })),
  })
  const out = (await makeReturnWithin(sp, actorOf(tenant, issuer), data, { number: credit.number, expect: { totalPaise: Number(credit.totalPaise), taxPaise: Number(credit.taxPaise) }, sourceModule: 'pos', sourceRef: `credit:${credit.id}` })) as { id: string }
  return { invoiceId: out.id, payments: [] as string[] }
}

async function postRefundWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const r = (await one<{ id: string; creditId: string; method: string; amountPaise: number; recordedBy: string; number: string; billId: string; buyerPartyId: string | null }>(sp,
    sql`select (select b.buyer_party_id from pos_bills b where b.id = c.bill_id) as "buyerPartyId", r.id, r.credit_id as "creditId", r.method, r.amount_paise::float8 as "amountPaise", r.recorded_by as "recordedBy", c.number, c.bill_id as "billId" from pos_refunds r join pos_credit_notes c on c.id = r.credit_id where r.id = ${p.sourceId}`))!
  const credit = await one<{ status: string; invoiceId: string | null }>(sp, sql`select status, finance_invoice_id as "invoiceId" from pos_postings where source_kind = 'credit' and source_id = ${r.creditId}`)
  if (!credit || credit.status !== 'posted' || !credit.invoiceId) throw new Stop('credit_not_posted', 'the credit note has not reached the books yet')
  const approver = await one<{ decidedBy: string }>(sp, sql`select a.decided_by as "decidedBy" from pos_credit_notes c join pos_approvals a on a.id = c.approval_id where c.id = ${r.creditId}`)
  const creator = await userOf(sp, r.recordedBy)
  const submitter = await userOf(sp, approver?.decidedBy ?? null)
  if (!creator || !submitter) throw new Stop('actor_missing', 'the cashier or the approving manager cannot be read')
  const made = (await savePaymentWithin(sp, actorOf(tenant, creator), paymentSchema.parse({
    kind: 'pay', side: 'receivable', partyId: r.buyerPartyId ?? outlet.walkinPartyId, accountId: await tenderAccount(sp, outlet, tenant, r.method), amount: money(Number(r.amountPaise)), mode: r.method,
    reference: `POS ${r.number}`, postingDate: date, allocations: [{ invoiceId: credit.invoiceId, amount: money(Number(r.amountPaise)) }], submit: false,
  }))) as { id: string }
  await submitPaymentWithin(sp, actorOf(tenant, submitter), made.id, { posRefundCreditId: credit.invoiceId })
  return { invoiceId: null as string | null, payments: [made.id] }
}

type StockLine = { itemId: string; qtyMilli: number; rate?: string }
type StockMove = { kind: 'issue' | 'receipt' | 'reconciliation'; memo: string; by: string; accountId?: string | null; itemExpense?: boolean; lines: StockLine[] }
const units = (milli: number) => (milli / 1000).toFixed(3)

/**
 * One stock entry in the outlet's store. Finance posts an item in date order, so it is dated on the source's day or
 * the day an item last moved there, whichever is later; never past today (NEW-1435).
 */
async function moveStore(sp: Tx, tenant: string, outlet: Outlet, date: string, m: StockMove) {
  if (m.lines.length === 0) return { invoiceId: null, payments: [] as string[], stockEntryId: null as string | null }
  const store = outlet.warehouseId
  // Finance would fall back to its default store, which is not ours to move.
  if (!store) throw new Stop('no_warehouse', 'give the outlet a store in POS setup first')
  const who = await userOf(sp, m.by)
  if (!who) throw new Stop('actor_missing', 'the user who recorded this cannot be read')
  const ids = m.lines.map((l) => l.itemId)
  await lockBins(sp, store, ids)
  const bins = await rows<{ d: string | null }>(sp, sql`select last_posting_date::text as d from finance_stock_bins where warehouse_id = ${store}
    and item_id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`)
  const postingDate = bins.reduce((max, b) => (b.d && b.d > max ? b.d : max), date)
  if (postingDate > (await localToday(sp, tenant))) throw new Stop('stock_date_ahead', `an item in this store last moved on ${postingDate}`)
  const made = await stockEntryWithin(sp, actorOf(tenant, who), {
    kind: m.kind, postingDate, memo: m.memo, accountId: m.accountId ?? undefined,
    lines: m.lines.map((l) => ({ itemId: l.itemId, qty: units(l.qtyMilli), rate: l.rate, ...(m.kind === 'issue' ? { fromWarehouseId: store } : { toWarehouseId: store }) })),
  }, { trustedStores: true, itemExpense: m.itemExpense })
  return { invoiceId: null, payments: [] as string[], stockEntryId: made.id as string | null }
}

async function postConsumptionWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const bill = (await one<{ number: string; issuedBy: string; status: string | null }>(sp, sql`select b.number, b.issued_by as "issuedBy",
    (select status from pos_postings where source_kind = 'bill' and source_id = b.id) as status from pos_bills b where b.id = ${p.sourceId}`))!
  if (bill.status !== 'posted') throw new Stop('bill_not_posted', 'the bill has not reached the books yet')
  const lines = await rows<StockLine>(sp, sql`select finance_item_id as "itemId", sum(qty_milli)::float8 as "qtyMilli" from pos_bill_consumption where bill_id = ${p.sourceId} group by 1 order by 1`)
  return moveStore(sp, tenant, outlet, date, { kind: 'issue', memo: `POS consumption ${bill.number}`, by: bill.issuedBy, accountId: outlet.cogsAccountId, lines })
}

/** Back into the store at the rate it left at, credited to the account it was charged to (D2363). */
async function postRestockWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const credit = (await one<{ number: string; issuedBy: string; entry: string | null }>(sp, sql`select c.number, c.issued_by as "issuedBy",
    (select finance_stock_entry_id from pos_postings where source_kind = 'consumption' and source_id = c.bill_id and status = 'posted') as entry from pos_credit_notes c where c.id = ${p.sourceId}`))!
  if (!credit.entry) throw new Stop('consumption_not_posted', 'the bill has not left the stores yet')
  const sale = (await one<{ docstatus: string; accountId: string | null; debits: string[] }>(sp, sql`select e.docstatus, e.account_id as "accountId",
    array(select distinct l.account_id::text from finance_journal_lines l where l.entry_id = e.entry_id and l.debit_paise > 0) as debits
    from finance_stock_entries e where e.id = ${credit.entry}`))!
  // Finance cancelled the sale's entry, so the goods are already back (NEW-1462).
  if (sale.docstatus === 'cancelled') return { invoiceId: null, payments: [] as string[], stockEntryId: null }
  const back = new Map<string, number>()
  for (const r of await restockRows(sp, sql`select ${p.sourceId}::uuid`)) back.set(r.itemId, (back.get(r.itemId) ?? 0) + Number(r.qtyMilli))
  const left = await rows<{ itemId: string; qtyMilli: number; valuePaise: number }>(sp, sql`select item_id as "itemId", (-sum(qty_change_milli))::float8 as "qtyMilli", (-sum(value_change_paise))::float8 as "valuePaise"
    from finance_stock_ledger where voucher_type = 'stock_entry' and voucher_id = ${credit.entry} group by 1 order by 1`)
  const lines = left.filter((l) => back.get(l.itemId)).map((l) => ({ itemId: l.itemId, qtyMilli: back.get(l.itemId)!, rate: money(Math.round((Number(l.valuePaise) * 1000) / Number(l.qtyMilli))) }))
  // The account the sale's entry named or, with none, the one expense account its journal debited, whatever the
  // outlet or the item says now.
  // shortcut: a sale that debited several accounts is credited to each item's current one; finance keeps no account per item.
  const accountId = sale.accountId ?? (sale.debits.length === 1 ? sale.debits[0] : null)
  return moveStore(sp, tenant, outlet, date, { kind: 'receipt', memo: `POS restock ${credit.number}`, by: credit.issuedBy, accountId, itemExpense: true, lines })
}

async function postWastageWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const w = (await one<{ itemId: string; qtyMilli: number; reason: string; by: string }>(sp, sql`select finance_item_id as "itemId", qty_milli::float8 as "qtyMilli", reason, recorded_by as by from pos_wastage where id = ${p.sourceId}`))!
  return moveStore(sp, tenant, outlet, date, { kind: 'issue', memo: `POS wastage ${w.reason.slice(0, 40)}`, by: w.by, accountId: outlet.wastageAccountId, lines: [w] })
}

async function postCountWithin(sp: Tx, tenant: string, outlet: Outlet, p: Posting, date: string) {
  const c = (await one<{ by: string }>(sp, sql`select counted_by as by from pos_stock_counts where id = ${p.sourceId}`))!
  const diffs = await rows<{ itemId: string; diffMilli: number }>(sp, sql`select finance_item_id as "itemId", diff_milli::float8 as "diffMilli" from pos_stock_count_lines where count_id = ${p.sourceId} order by finance_item_id`)
  // The store moves by the difference frozen at the count, so what posted or sold since is kept (NEW-1453).
  await lockBins(sp, outlet.warehouseId, diffs.map((d) => d.itemId))
  const lines: StockLine[] = []
  for (const d of diffs) {
    const held = Number((await one<{ q: string }>(sp, sql`select qty_milli as q from finance_stock_bins where item_id = ${d.itemId} and warehouse_id = ${outlet.warehouseId}`))?.q ?? 0)
    const qtyMilli = held + Number(d.diffMilli)
    if (qtyMilli < 0) throw new Stop('count_waits', 'earlier stock movements of this outlet must post first')
    lines.push({ itemId: d.itemId, qtyMilli })
  }
  return moveStore(sp, tenant, outlet, date, { kind: 'reconciliation', memo: 'POS stock count', by: c.by, lines })
}

const POSTERS = {
  bill: postBillWithin, credit: postCreditWithin, refund: postRefundWithin,
  consumption: postConsumptionWithin, restock: postRestockWithin, wastage: postWastageWithin, count: postCountWithin,
}

/** One posting, once: the row lock makes a second caller wait and then see `posted` (D1522). */
export async function postBill(tx: Tx, tenant: string, postingId: string, opts: { onDate?: string } = {}): Promise<string> {
  const p = await one<Posting & { override: string | null; outletId: string }>(tx, sql`select outlet_id as "outletId", id, source_kind as "sourceKind", source_id as "sourceId", status, attempts, post_date_override::text as override, finance_invoice_id as "invoiceId" from pos_postings where id = ${postingId} for update`)
  if (!p) return fail('no_such_record')
  if (p.status === 'posted') return 'posted'
  await lockStock(tx, tenant)
  const outlet = (await outletById(tx, p.outletId))!
  const businessDate = (await one<{ d: string }>(tx, sql`select (case ${p.sourceKind}
      when 'bill' then (select business_date from pos_bills where id = ${p.sourceId}) when 'credit' then (select business_date from pos_credit_notes where id = ${p.sourceId})
      when 'consumption' then (select business_date from pos_bills where id = ${p.sourceId}) when 'restock' then (select business_date from pos_credit_notes where id = ${p.sourceId})
      when 'wastage' then (select business_date from pos_wastage where id = ${p.sourceId}) when 'count' then (select business_date from pos_stock_counts where id = ${p.sourceId})
      else (select c.business_date from pos_refunds r join pos_credit_notes c on c.id = r.credit_id where r.id = ${p.sourceId}) end)::text as d`))!.d
  if (opts.onDate && opts.onDate < businessDate) return fail('bad_state')
  const date = opts.onDate ?? p.override ?? businessDate
  try {
    await tx.transaction(async (sp) => {
      const r: { invoiceId: string | null; payments: string[]; stockEntryId?: string | null } = await POSTERS[p.sourceKind](sp, tenant, outlet, p, date)
      await sp.execute(sql`update pos_postings set status = 'posted', finance_invoice_id = ${r.invoiceId}, finance_payment_ids = ${`{${r.payments.join(',')}}`}::uuid[], finance_stock_entry_id = ${r.stockEntryId ?? null}, posted_at = now(), updated_at = now(), exception_code = null, exception_message = null where id = ${postingId}`)
    })
    return 'posted'
  } catch (e) {
    const failure = e instanceof Error ? refusal(e) : e
    const code = failure instanceof Stop ? failure.code : failure instanceof FinanceError ? (failure.code === 'needs_approval' ? 'finance_approval_required' : failure.code) : 'unknown'
    const message = clean(failure instanceof Error ? failure.message : String(failure))
    await tx.execute(sql`update pos_postings set status = 'exception', exception_code = ${code}, exception_message = ${message}, attempts = attempts + 1,
      next_try_at = now() + make_interval(mins => least(power(2, least(attempts, 6))::int, 60)), updated_at = now() where id = ${postingId}`)
    return 'exception'
  }
}

/** After the bill commits: its own transaction, so a failure here never undoes the sale. */
export async function postNow(actor: Actor, postingId: string): Promise<string> {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const state = await postBill(tx, tenant, postingId)
    await writeAudit(tx, actor, state === 'posted' ? 'pos.posting_posted' : 'pos.posting_exception', 'pos_postings', postingId, null)
    return state
  })
}

/** Sales first, each in the order made, so a bill posts before its credit and a queue of short stock never starves a bill (NEW-1447). */
export async function postPending(tx: Tx, tenant: string, limit = 20): Promise<number> {
  const due = await rows<{ id: string }>(tx, sql`select id from pos_postings where status = 'pending' or (status = 'exception' and next_try_at <= now()) order by (source_kind in ('bill','credit','refund')) desc, created_at, id limit ${limit} for update skip locked`)
  let n = 0
  for (const d of due) if ((await postBill(tx, tenant, d.id)) === 'posted') n++
  return n
}

export const retrySchema = z.object({ postingId: z.uuid() }).meta({ id: 'PosPostingRetry' })
export const redateSchema = z.object({ postingId: z.uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().trim().min(10).max(300) }).meta({ id: 'PosPostingRedate' })

export async function retryPosting(actor: Actor, input: unknown) {
  return run(actor, retrySchema, input, async (tx, d, tenant) => {
    await needAt(tx, actor, 'read', 'pos_postings', d.postingId)
    const state = await postBill(tx, tenant, d.postingId)
    await writeAudit(tx, actor, 'pos.posting_retried', 'pos_postings', d.postingId, null, { state })
    return { id: d.postingId, state, notice: state === 'posted' ? 'Posted.' : 'Still waiting; see the exception.' }
  })
}

export async function retryOnDate(actor: Actor, input: unknown) {
  return run(actor, redateSchema, input, async (tx, d, tenant) => {
    await needAt(tx, actor, 'admin', 'pos_postings', d.postingId)
    rejectCardNumber(d.reason)
    const today = (await one<{ d: string }>(tx, sql`select (now() at time zone coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata'))::date::text as d`))!.d
    if (d.date > today) fail('bad_state')
    await tx.execute(sql`update pos_postings set post_date_override = ${d.date}, override_by = ${actor.id}, override_reason = ${d.reason} where id = ${d.postingId} and status <> 'posted'`)
    const state = await postBill(tx, tenant, d.postingId, { onDate: d.date })
    await writeAudit(tx, actor, 'pos.posting_redated', 'pos_postings', d.postingId, d.reason, { state })
    return { id: d.postingId, state, notice: state === 'posted' ? 'Posted on that date.' : 'Still waiting; see the exception.' }
  })
}

export const listPostingsSchema = z.object({ status: z.enum(['pending', 'exception']).optional(), ...outletHint })
export async function listPostings(actor: Actor, input: unknown = {}) {
  return run(actor, listPostingsSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'read', d.outletId)
    return rows(tx, sql`select p.id, p.source_kind as "sourceKind", p.status, p.exception_code as "exceptionCode", p.exception_message as "exceptionMessage", p.attempts, p.next_try_at as "nextTryAt",
        extract(epoch from now() - p.created_at)::int as "ageSeconds",
        coalesce(b.number, c.number, rc.number, initcap(p.source_kind)) as number
      from pos_postings p left join pos_bills b on p.source_kind in ('bill','consumption') and b.id = p.source_id left join pos_credit_notes c on p.source_kind in ('credit','restock') and c.id = p.source_id
        left join pos_refunds r on p.source_kind = 'refund' and r.id = p.source_id left join pos_credit_notes rc on rc.id = r.credit_id
      where p.outlet_id = ${outlet.id} and p.status <> 'posted' and (${d.status ?? null}::text is null or p.status = ${d.status ?? null}) order by p.created_at, p.id limit 200`)
  })
}
