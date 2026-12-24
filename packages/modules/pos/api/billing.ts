import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { withTenant } from '@campusos/db'
import { fiscalShort } from '@campusos/module-finance/api'
import { bump, fail, idem, isManager, lockOrder, need, needAt, one, outletHint, rejectCardNumber, rows, run, tenantOf, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { nextCounter, seriesNumber } from './counters'
import { billOrder, buildBill, frozenLines, snapshotHash, type BillDraft } from './snapshot'
import { sessionAt, sessionIdOf } from './sessions'
import { withinFixedLimit } from './discounts'
import { consumeWithin } from './inventory'

const version = z.coerce.number().int().min(1)
export const beginSchema = z.object({ orderId: z.uuid(), expectedVersion: version }).meta({ id: 'PosCheckoutBegin' })
export const abandonSchema = z.object({ checkoutId: z.uuid(), reason: z.string().trim().min(3).max(120) }).meta({ id: 'PosCheckoutAbandon' })
export const tenderSchema = z.object({ method: z.enum(['cash', 'upi', 'card']), amountPaise: z.coerce.number().int().min(1).max(1_000_000_000), changePaise: z.coerce.number().int().min(0).max(1_000_000_000).default(0), reference: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(40).optional()) })
export const issueSchema = z.object({ orderId: z.uuid(), expectedVersion: version, checkoutId: z.uuid(), tenders: z.array(tenderSchema).min(1).max(4) }).meta({ id: 'PosBillIssue' })
const REFERENCE = /^[A-Za-z0-9/_-]{4,40}$/

export function validateTenderReference(reference: string) {
  rejectCardNumber(reference)
  if (!REFERENCE.test(reference)) fail('bad_tender')
}

export async function beginCheckout(actor: Actor, input: unknown) {
  return run(actor, beginSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const session = await sessionAt(tx, actor, outlet.id)
    if (!session) fail('no_session')
    return idem(tx, actor, 'checkout_begin', d, async () => {
      const o = await lockOrder(tx, d.orderId, d.expectedVersion)
      if (o.status !== 'open') fail('bad_state')
      const lines = await frozenLines(tx, d.orderId)
      if (lines.length === 0) fail('empty_order')
      const draft = await buildBill(tx, tenant, outlet, await billOrder(tx, d.orderId), lines, session!.businessDate)
      await checkDiscounts(tx, outlet, o, d.orderId, draft)
      await tx.execute(sql`update pos_orders set status = 'paying' where id = ${d.orderId}`)
      const v = await bump(tx, d.orderId)
      const c = await one<{ id: string }>(tx, sql`insert into pos_checkouts (institution_id, outlet_id, order_id, order_version, session_id, register_id, total_paise, created_by)
        values (${tenant}, ${outlet.id}, ${d.orderId}, ${v}, ${session!.id}, ${session!.registerId}, ${draft.totalPaise}, ${actor.id}) returning id`)
      await writeAudit(tx, actor, 'pos.checkout_begun', 'pos_checkouts', c!.id, null)
      return { id: c!.id, checkoutId: c!.id, totalPaise: draft.totalPaise, taxPaise: draft.taxPaise, version: v }
    }, async (id) => {
      const c = await one<{ total: number; v: number }>(tx, sql`select total_paise::float8 as total, order_version as v from pos_checkouts where id = ${id}`)
      return c ? { id, checkoutId: id, totalPaise: Number(c.total), taxPaise: 0, version: c.v } : undefined
    })
  })
}

export async function abandonCheckout(actor: Actor, input: unknown) {
  return run(actor, abandonSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'cashier', 'pos_checkouts', d.checkoutId)
    rejectCardNumber(d.reason)
    const c = await one<{ orderId: string; status: string }>(tx, sql`select order_id as "orderId", status from pos_checkouts where id = ${d.checkoutId}`)
    if (!c) fail('no_such_record')
    await lockOrder(tx, c!.orderId)
    const fresh = await one<{ status: string }>(tx, sql`select status from pos_checkouts where id = ${d.checkoutId} for update`)
    if (fresh!.status !== 'pending') fail('bad_state')
    await tx.execute(sql`update pos_checkouts set status = 'abandoned', abandon_reason = ${d.reason}, closed_at = now() where id = ${d.checkoutId}`)
    await tx.execute(sql`update pos_orders set status = 'open' where id = ${c!.orderId}`)
    const v = await bump(tx, c!.orderId)
    await writeAudit(tx, actor, 'pos.checkout_abandoned', 'pos_checkouts', d.checkoutId, d.reason)
    return { id: c!.orderId, version: v }
  })
}

type IssueResult = { id: string; billId: string; number: string; totalPaise: number; changePaise: number; postingId: string; consumptionPostingId?: string | null; postingState?: string }

export async function issueBill(actor: Actor, input: unknown) {
  const out = await run(actor, issueSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    return idem<IssueResult>(tx, actor, 'bill_issue', d, () => issueWithin(tx, tenant, actor, outlet, d), async (id) => {
      const b = await one<IssueResult>(tx, sql`select b.id, b.id as "billId", b.number, b.total_paise::float8 as "totalPaise",
          coalesce((select sum(change_paise) from pos_tenders t where t.bill_id = b.id), 0)::float8 as "changePaise", p.id as "postingId", p.status as "postingState"
        from pos_bills b join pos_postings p on p.source_kind = 'bill' and p.source_id = b.id where b.id = ${id}`)
      return b ? { ...b, totalPaise: Number(b.totalPaise), changePaise: Number(b.changePaise) } : undefined
    })
  })
  // After the bill is committed: post it once, in its own transaction. A failure leaves it in the queue.
  if ((out as { replayed?: boolean }).replayed) return out
  try {
    const { postNow } = await import('./posting')
    const state = await postNow(actor, out.postingId)
    // Stock never decides the sale's answer: a shortage waits in the queue (D2362).
    if (state === 'posted' && out.consumptionPostingId) await postNow(actor, out.consumptionPostingId).catch(() => {})
    return { ...out, postingState: state }
  } catch {
    return { ...out, postingState: 'pending' }
  }
}

async function issueWithin(tx: Tx, tenant: string, actor: Actor, outlet: Awaited<ReturnType<typeof need>>['outlet'], d: z.infer<typeof issueSchema>): Promise<IssueResult> {
  const session = await sessionAt(tx, actor, outlet.id)
  const o = await lockOrder(tx, d.orderId, d.expectedVersion)
  const c = await one<{ id: string; orderId: string; orderVersion: number; sessionId: string; status: string; total: number; registerId: string }>(tx,
    sql`select id, order_id as "orderId", order_version as "orderVersion", session_id as "sessionId", status, total_paise::float8 as total, register_id as "registerId" from pos_checkouts where id = ${d.checkoutId} for update`)
  if (!c || c.orderId !== d.orderId || c.status !== 'pending' || o.status !== 'paying' || c.orderVersion !== d.expectedVersion) fail('bad_state')
  if (!session || c!.sessionId !== session.id) fail('checkout_pending')
  const reg = (await one<{ id: string; seriesCode: string }>(tx, sql`select id, series_code as "seriesCode" from pos_registers where id = ${session!.registerId}`))!
  const draft = await buildBill(tx, tenant, outlet, await billOrder(tx, d.orderId), await frozenLines(tx, d.orderId), session!.businessDate)
  if (draft.totalPaise !== Number(c!.total)) fail('stale_order')

  // Discounts: manual ones above the threshold arrived with their approval; points are consumed under the guest's row lock.
  await checkDiscounts(tx, outlet, o, d.orderId, draft)
  let consumed = 0
  let earned = 0
  if (o.discountKind === 'loyalty' && o.guestId) {
    await tx.execute(sql`select 1 from pos_guests where id = ${o.guestId} for update`)
    consumed = Math.min(o.loyaltyPoints, Math.ceil((draft.discountPaise - draft.manualDiscountPaise) / outlet.redeemValuePaise))
  } else if (o.guestId && outlet.loyaltyEnabled) {
    const g = await one<{ consent: boolean }>(tx, sql`select loyalty_consent as consent from pos_guests where id = ${o.guestId}`)
    if (g?.consent) earned = Math.floor((draft.netPaise * outlet.earnPointsPer100Rupees) / 10000)
  }

  // Tenders (D1513).
  const ts = d.tenders
  ts.forEach((t, i) => {
    if (t.changePaise > 0 && (t.method !== 'cash' || i !== ts.length - 1 || t.changePaise >= t.amountPaise)) fail('bad_tender')
    if (t.method !== 'cash') {
      if (!t.reference) fail('bad_tender')
      validateTenderReference(t.reference!)
    } else if (t.reference) fail('bad_tender')
  })
  if (ts.reduce((n, t) => n + t.amountPaise - t.changePaise, 0) !== draft.totalPaise) fail('tender_mismatch')

  const fy = (await fiscalShort(tx, tenant, session!.businessDate)).short
  const seq = await nextCounter(tx, tenant, 'bill', reg.id, fy)
  const number = seriesNumber(outlet.seriesPrefix, reg.seriesCode, false, fy, seq)
  const tableCode = o.tableId ? (await one<{ code: string }>(tx, sql`select code from pos_tables where id = ${o.tableId}`))?.code ?? null : null
  const bill = (await one<{ id: string }>(tx, sql`insert into pos_bills (institution_id, outlet_id, register_id, session_id, order_id, checkout_id, number, series_scope, seq, business_date, issued_by,
      channel, order_no, table_code, issuer_name, issuer_gstin, issuer_address, issuer_state_code, fssai_no, place_of_supply, discount_bp, discount_paise, net_paise, tax_paise, rounding_paise,
      total_paise, bill_footer, loyalty_points_earned, loyalty_points_redeemed, snapshot_hash, hash_version, prices_include_tax, buyer_party_id, buyer_name, buyer_gstin, buyer_state_code, buyer_address)
    values (${tenant}, ${outlet.id}, ${reg.id}, ${session!.id}, ${d.orderId}, ${d.checkoutId}, ${number}, ${fy}, ${seq}, ${session!.businessDate}, ${actor.id},
      ${o.channel}, ${o.orderNo}, ${tableCode}, ${draft.issuer.name}, ${draft.issuer.gstin}, ${draft.issuer.address}, ${draft.issuer.stateCode}, ${draft.issuer.fssai}, ${draft.issuer.stateCode},
      ${o.discountBp}, ${draft.discountPaise}, ${draft.netPaise}, ${draft.taxPaise}, ${draft.roundingPaise}, ${draft.totalPaise}, ${outlet.billFooter}, ${earned}, ${consumed},
      ${snapshotHash({ number, businessDate: session!.businessDate, draft })}, 2, ${draft.pricesIncludeTax}, ${draft.buyer?.partyId ?? null}, ${draft.buyer?.name ?? null}, ${draft.buyer?.gstin ?? null}, ${draft.buyer?.stateCode ?? null}, ${draft.buyer?.address ?? null}) returning id`))!
  for (const l of draft.lines) {
    await tx.execute(sql`insert into pos_bill_lines (institution_id, bill_id, seq, name, detail, hsn_sac, qty_milli, rate_paise, discount_bp, taxable_paise, tax_template_id, finance_item_id, order_line_id, menu_amount_paise, discount_paise)
      values (${tenant}, ${bill.id}, ${l.seq}, ${l.name}, ${l.detail}, ${l.hsnSac}, ${l.qtyMilli}, ${l.ratePaise}, ${l.discountBp}, ${l.taxablePaise}, ${l.taxTemplateId ?? outlet.taxTemplateId}, ${l.financeItemId}, ${l.orderLineId}, ${l.menuAmountPaise}, ${l.discountPaise})`)
  }
  for (const t of draft.taxes) {
    await tx.execute(sql`insert into pos_bill_taxes (institution_id, bill_id, template_id, component, rate_bp, taxable_paise, tax_paise) values (${tenant}, ${bill.id}, ${t.templateId}, ${t.component}, ${t.rateBp}, ${t.taxablePaise}, ${t.taxPaise})`)
  }
  for (const t of ts) {
    try {
      await tx.transaction((sp) => sp.execute(sql`insert into pos_tenders (institution_id, outlet_id, bill_id, session_id, method, amount_paise, change_paise, reference, recorded_by, match_state)
        values (${tenant}, ${outlet.id}, ${bill.id}, ${session!.id}, ${t.method}, ${t.amountPaise}, ${t.changePaise}, ${t.reference ?? null}, ${actor.id}, ${t.method === 'cash' ? 'na' : 'unmatched'})`))
    } catch (e) {
      if ((e as { cause?: { code?: string } }).cause?.code === '23505') return fail('duplicate_reference')
      throw e
    }
  }
  if (consumed > 0) {
    try {
      await tx.transaction((sp) => sp.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, bill_id, created_by) values (${tenant}, ${o.guestId}, 'redeem', ${-consumed}, ${bill.id}, ${actor.id})`))
    } catch (e) {
      if (/insufficient points/.test(String((e as { cause?: { message?: string } }).cause?.message))) return fail('insufficient_points')
      throw e
    }
  } else if (earned > 0) {
    await tx.execute(sql`insert into pos_loyalty_ledger (institution_id, guest_id, kind, points, bill_id, created_by) values (${tenant}, ${o.guestId}, 'earn', ${earned}, ${bill.id}, ${actor.id})`)
  }
  await tx.execute(sql`update pos_orders set status = 'billed' where id = ${d.orderId}`)
  await tx.execute(sql`update pos_checkouts set status = 'completed', closed_at = now() where id = ${d.checkoutId}`)
  const posting = (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, 'bill', ${bill.id}) returning id`))!
  const consumptionPostingId = await consumeWithin(tx, tenant, outlet.id, bill.id, d.orderId)
  await writeAudit(tx, actor, 'pos.bill_issued', 'pos_bills', bill.id, null, { number, totalPaise: draft.totalPaise, channel: o.channel })
  const change = ts.reduce((n, t) => n + t.changePaise, 0)
  return { id: bill.id, billId: bill.id, number, totalPaise: draft.totalPaise, changePaise: change, postingId: posting.id, consumptionPostingId }
}

/** The outlet's limit on a fixed amount, and D2340: the manual total over the threshold needs a used approval that covers it. */
async function checkDiscounts(tx: Tx, outlet: Outlet, o: { discountKind: string | null; discountApprovalId: string | null }, orderId: string, draft: BillDraft) {
  if (o.discountKind === 'fixed') await withinFixedLimit(tx, outlet, orderId)
  if (draft.manualDiscountPaise <= outlet.approvalThresholdPaise) return
  const approved = await one(tx, sql`select id from pos_approvals where id = ${o.discountApprovalId}
    and kind = 'discount' and target_id = ${orderId} and status = 'used' and amount_paise >= ${draft.manualDiscountPaise}`)
  if (!approved) fail('approval_needed')
}

export const listBillsSchema = z.object({
  q: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(40).regex(/^[A-Za-z0-9-]+$/).optional()),
  from: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
  to: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()),
  registerId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()),
  channel: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['dine_in', 'takeaway', 'delivery']).optional()),
  before: z.preprocess((v) => (v === '' ? undefined : v), z.string().max(80).optional()),
  ...outletHint,
})

/** Managers, administrators and the accounts office see all bills; a cashier sees the bills of their own open session. */
export async function listBills(actor: Actor, input: unknown = {}) {
  return run(actor, listBillsSchema, input ?? {}, async (tx, d) => {
    const { cap, outlet } = await need(tx, actor, 'any', d.outletId)
    const own = !(isManager(cap) || cap === 'office') ? ((await sessionIdOf(tx, actor))?.id ?? '00000000-0000-0000-0000-000000000000') : null
    const cursor = d.before ? d.before.split('|') : null
    const page = await rows(tx, sql`select b.id, b.number, b.business_date::text as "businessDate", b.issued_at as "issuedAt", b.channel, b.order_no as "orderNo", b.total_paise::float8 as "totalPaise", r.code as "registerCode",
        p.status as "postingStatus", coalesce((select sum(c.total_paise) from pos_credit_notes c where c.bill_id = b.id), 0)::float8 as "creditedPaise"
      from pos_bills b join pos_registers r on r.id = b.register_id left join pos_postings p on p.source_kind = 'bill' and p.source_id = b.id
      where b.outlet_id = ${outlet.id} and (${own}::uuid is null or b.session_id = ${own}::uuid)
        and (${d.q ?? null}::text is null or b.number like ${(d.q ?? '') + '%'} or b.order_no::text = ${d.q ?? ''})
        and (${d.from ?? null}::date is null or b.business_date >= ${d.from ?? null}::date) and (${d.to ?? null}::date is null or b.business_date <= ${d.to ?? null}::date)
        and (${d.registerId ?? null}::uuid is null or b.register_id = ${d.registerId ?? null}::uuid) and (${d.channel ?? null}::text is null or b.channel = ${d.channel ?? null})
        and (${cursor?.[0] ?? null}::timestamptz is null or (b.issued_at, b.id) < (${cursor?.[0] ?? null}::timestamptz, ${cursor?.[1] ?? null}::uuid))
      order by b.issued_at desc, b.id desc limit 26`)
    const more = page.length > 25
    const items = page.slice(0, 25)
    const last = items[items.length - 1]
    return { items, next: more && last ? `${new Date(last.issuedAt).toISOString()}|${last.id}` : null }
  })
}

export async function getBill(actor: Actor, billId: string) {
  const tenant = tenantOf(actor)
  if (!z.uuid().safeParse(billId).success) fail('no_such_record')
  return withTenant(tenant, async (tx) => {
    const { cap } = await needAt(tx, actor, 'any', 'pos_bills', billId)
    const bill = await one<Record<string, unknown>>(tx, sql`select b.id, b.number, b.business_date::text as "businessDate", b.issued_at as "issuedAt", b.channel, b.order_no as "orderNo", b.table_code as "tableCode",
        b.buyer_name as "buyerName", b.buyer_gstin as "buyerGstin", b.buyer_address as "buyerAddress", b.prices_include_tax as "pricesIncludeTax", b.issuer_name as "issuerName", b.issuer_gstin as "issuerGstin", b.issuer_address as "issuerAddress", b.fssai_no as "fssaiNo", b.discount_bp as "discountBp", b.discount_paise::float8 as "discountPaise",
        b.net_paise::float8 as "netPaise", b.tax_paise::float8 as "taxPaise", b.rounding_paise::float8 as "roundingPaise", b.total_paise::float8 as "totalPaise", b.session_id as "sessionId", r.code as "registerCode",
        p.status as "postingStatus", p.exception_code as "exceptionCode"
      from pos_bills b join pos_registers r on r.id = b.register_id left join pos_postings p on p.source_kind = 'bill' and p.source_id = b.id where b.id = ${billId}`)
    if (!bill) return fail('no_such_record')
    if (!(isManager(cap) || cap === 'office')) {
      const s = await sessionIdOf(tx, actor)
      if (!s || s.id !== bill.sessionId) fail('forbidden')
    }
    const lines = await rows(tx, sql`select id, seq, name, detail, hsn_sac as "hsnSac", qty_milli as "qtyMilli", rate_paise::float8 as "ratePaise", taxable_paise::float8 as "taxablePaise" from pos_bill_lines where bill_id = ${billId} order by seq`)
    const taxes = await rows(tx, sql`select component, rate_bp as "rateBp", taxable_paise::float8 as "taxablePaise", tax_paise::float8 as "taxPaise" from pos_bill_taxes where bill_id = ${billId} order by component`)
    const tenders = await rows(tx, sql`select id, method, amount_paise::float8 as "amountPaise", change_paise::float8 as "changePaise", match_state as "matchState" from pos_tenders where bill_id = ${billId} order by created_at, id`)
    const credits = await rows(tx, sql`select c.id, c.number, c.total_paise::float8 as "totalPaise", c.reason, p.status as "postingStatus" from pos_credit_notes c left join pos_postings p on p.source_kind = 'credit' and p.source_id = c.id where c.bill_id = ${billId} order by c.issued_at`)
    return { bill, lines, taxes, tenders, credits }
  })
}
