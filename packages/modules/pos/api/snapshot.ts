import { sql } from 'drizzle-orm'
import { allocate, type AllocationInput } from '@campusos/money/bill'
import { FinanceError, computeInvoice, computeTaxes, settingsWithin, templatesWithin } from '@campusos/module-finance/api'
import { fail, rows, sha256, validGstin, type Outlet, type Tx } from './core'

export interface FrozenLine {
  seq: number
  name: string
  detail: string | null
  hsnSac: string
  qtyMilli: number
  ratePaise: number
  discountBp: number
  taxTemplateId: string | null
  financeItemId: string | null
}

/** The finance line a bill line becomes: one mapping for the preview, the bill and the books (D1520). */
export const financeLines = (lines: FrozenLine[], outlet: Pick<Outlet, 'taxTemplateId' | 'warehouseId'>) =>
  lines.map((l) => ({
    itemId: l.financeItemId,
    description: `${l.name}${l.detail ? ` (${l.detail})` : ''} #${l.seq}`.slice(0, 500),
    hsnSacOverride: l.hsnSac,
    qtyMilli: l.qtyMilli,
    rateFc: l.ratePaise,
    discountBp: l.discountBp,
    taxTemplateId: l.taxTemplateId ?? outlet.taxTemplateId,
    warehouseId: l.financeItemId && outlet.warehouseId ? outlet.warehouseId : null,
  }))

/** The buyer of a B2B bill, as copied onto it (D2342). A named B2C guest is printed, never stored (NEW-1443). */
export interface Buyer { partyId: string; name: string; gstin: string; stateCode: string; address: string | null }
export interface BillOrder { kind: AllocationInput['order']['kind']; bp: number; amountPaise: number; pricesIncludeTax: boolean; buyer: Buyer | null }
/** An order line as frozen for billing, before the discounts are allocated. */
export interface OrderLine { orderLineId: string; seq: number; name: string; detail: string | null; hsnSac: string; qty: number; unitRatePaise: number; lineBp: number; taxTemplateId: string | null; financeItemId: string | null }

export interface BillDraft {
  lines: (FrozenLine & { taxablePaise: number; orderLineId: string; menuAmountPaise: number; discountPaise: number })[]
  manualDiscountPaise: number
  pricesIncludeTax: boolean
  buyer: Buyer | null
  taxes: { templateId: string; component: string; rateBp: number; taxablePaise: number; taxPaise: number }[]
  netPaise: number
  taxPaise: number
  roundingPaise: number
  totalPaise: number
  discountPaise: number
  issuer: { name: string; gstin: string; address: string | null; stateCode: string; fssai: string }
}

/** The order's active lines as frozen bill lines, 1..n by their own order. */
export async function frozenLines(tx: Tx, orderId: string): Promise<OrderLine[]> {
  const ls = await rows<OrderLine>(tx,
    sql`select l.id as "orderLineId", l.name, (select string_agg(m->>'name', ', ') from jsonb_array_elements(l.modifiers) m) as detail, l.hsn_sac as "hsnSac", l.qty, l.unit_rate_paise::float8 as "unitRatePaise", l.discount_bp as "lineBp",
      l.tax_template_id as "taxTemplateId", l.finance_item_id as "financeItemId" from pos_order_lines l where l.order_id = ${orderId} and l.status = 'active' order by l.seq`)
  return ls.map((l, i) => ({ ...l, seq: i + 1, qty: Number(l.qty), unitRatePaise: Number(l.unitRatePaise), lineBp: Number(l.lineBp) }))
}

/** The order's discount, price mode and buyer as the bill needs them. */
export async function billOrder(tx: Tx, orderId: string): Promise<BillOrder> {
  const o = (await rows<{ kind: BillOrder['kind']; bp: number; amountPaise: number; pricesIncludeTax: boolean; buyerPartyId: string | null }>(tx,
    sql`select discount_kind as kind, discount_bp as bp, discount_amount_paise::float8 as "amountPaise", prices_include_tax as "pricesIncludeTax", buyer_party_id as "buyerPartyId" from pos_orders where id = ${orderId}`))[0]!
  return { kind: o.kind, bp: o.bp, amountPaise: Number(o.amountPaise), pricesIncludeTax: o.pricesIncludeTax, buyer: o.buyerPartyId ? await buyerOf(tx, o.buyerPartyId) : null }
}

/** A finance party a till bill may name: a registered, unarchived, base-currency customer with a sound GSTIN (D2342, NEW-1444). */
export async function buyerOf(tx: Tx, partyId: string): Promise<Buyer> {
  const p = (await rows<{ name: string; gstin: string | null; address: string | null; ok: boolean }>(tx,
    sql`select name, gstin, address, (is_customer and archived_at is null and gst_category in ('registered','composition')
        and (currency is null or currency = coalesce((select base_currency from finance_settings limit 1), 'INR'))
        and not exists (select 1 from finance_parties x where upper(x.gstin) = upper(p.gstin) and x.gst_category in ('sez','overseas'))) as ok
      from finance_parties p where id = ${partyId}`))[0]
  const gstin = p?.gstin?.toUpperCase()
  if (!p || !p.ok || !gstin || !validGstin(gstin)) return fail('bad_gstin')
  return { partyId, name: p.name.slice(0, 200), gstin, stateCode: gstin.slice(0, 2), address: p.address?.slice(0, 200) ?? null }
}

/** The allocation of an order's lines and discounts, taxed by finance's own calculator. */
export async function allocateOrder(tx: Tx, outlet: Pick<Outlet, 'taxTemplateId'>, order: Omit<BillOrder, 'buyer'>, lines: OrderLine[]) {
  const templateOf = (l: OrderLine) => (l.taxTemplateId ?? outlet.taxTemplateId)!
  const templates = await templatesWithin(tx, [...new Set(lines.map(templateOf))])
  return allocate({
    lines: lines.map((l) => ({ orderLineId: l.orderLineId, seq: l.seq, qty: l.qty, unitRatePaise: l.unitRatePaise, lineBp: l.lineBp, templateId: templateOf(l) })),
    order,
    inclusive: order.pricesIncludeTax,
    // A template that is not taxable adds no tax, whatever components it carries (NEW-2094).
    rateBpOf: (id) => templates.get(id)!.treatment !== 'taxable' ? 0 : templates.get(id)!.components.filter((c) => c.applies !== 'inter').reduce((n, c) => n + c.rateBp, 0),
    taxOf: (id, amount) => computeTaxes([{ amount, templateId: id }], templates, true, 'sales').reduce((n, t) => n + t.tax, 0),
  })
}

/** Tax computed by finance's own calculator, so the till, the books and the GST returns agree. */
export async function buildBill(tx: Tx, tenant: string, outlet: Outlet, order: BillOrder, ordered: OrderLine[], businessDate: string): Promise<BillDraft> {
  const settings = await settingsWithin(tx, tenant)
  const gstin = settings.gstin, stateCode = settings.stateCode, fssai = outlet.fssaiNo
  if (!gstin || !stateCode || !fssai || !outlet.taxTemplateId || !outlet.walkinPartyId) return fail('outlet_not_ready')
  if (ordered.length === 0) fail('empty_order')
  if (order.pricesIncludeTax && !settings.roundInvoices) fail('inclusive_needs_rounding')
  const a = await allocateOrder(tx, outlet, order, ordered)
  // The discounts are inside the rates, so the books get no discount of their own.
  const lines = a.lines.flatMap((l, i) => {
    const o = ordered[i]!
    return l.billLines.map((b, k) => ({ name: o.name, detail: o.detail, hsnSac: o.hsnSac, qtyMilli: b.qty * 1000, ratePaise: b.ratePaise, discountBp: 0, taxTemplateId: o.taxTemplateId, financeItemId: o.financeItemId,
      orderLineId: o.orderLineId, menuAmountPaise: k === 0 ? l.menuAmount : 0, discountPaise: k === 0 ? l.d + l.e : 0 }))
  }).map((l, i) => ({ ...l, seq: i + 1 }))
  let c
  try {
    c = await computeInvoice(tx, tenant, {
      kind: 'sales',
      partyId: order.buyer?.partyId ?? outlet.walkinPartyId!,
      postingDate: businessDate,
      placeOfSupply: stateCode,
      updateStock: outlet.warehouseId !== null,
      warehouseId: outlet.warehouseId,
      lines: financeLines(lines, outlet),
    })
  } catch (e) {
    if (e instanceof FinanceError && e.code === 'composition_no_tax') return fail('tax_profile_blocked')
    throw e
  }
  const total = Number(c.header.totalPaise ?? 0)
  if (total > 100_000_000) fail('bill_too_large')
  if (total < 1) fail('empty_order')
  const taxes = c.taxes.map((t) => ({ templateId: t.templateId as string, component: t.component, rateBp: t.rateBp, taxablePaise: Number(t.taxableFc), taxPaise: Number(t.taxPaise) }))
  const net = c.lines.reduce((n, l) => n + Number(l.amountPaise), 0)
  return {
    lines: lines.map((l, i) => ({ ...l, taxablePaise: Number(c.lines[i]!.amountPaise) })),
    taxes,
    netPaise: net,
    taxPaise: taxes.reduce((n, t) => n + t.taxPaise, 0),
    roundingPaise: Number(c.header.roundingFc),
    totalPaise: total,
    discountPaise: a.discountPaise,
    manualDiscountPaise: a.manualDiscountPaise,
    pricesIncludeTax: order.pricesIncludeTax,
    buyer: order.buyer,
    issuer: { name: settings.legalName ?? outlet.name, gstin, address: settings.address ?? null, stateCode, fssai },
  }
}

/** SHA-256 of the bill as it was issued, keys in exactly this order (D1515; version 2 adds keys, D2326). */
export function snapshotHash(b: { number: string; businessDate: string; draft: BillDraft }, version: 1 | 2 = 2): string {
  const d = b.draft
  return sha256(JSON.stringify({
    number: b.number,
    businessDate: b.businessDate,
    issuer: { name: d.issuer.name, gstin: d.issuer.gstin, fssai: d.issuer.fssai, stateCode: d.issuer.stateCode },
    lines: d.lines.map((l) => ({ seq: l.seq, name: l.name, hsnSac: l.hsnSac, qtyMilli: l.qtyMilli, ratePaise: l.ratePaise, discountBp: l.discountBp, taxablePaise: l.taxablePaise, templateId: l.taxTemplateId, ...(version === 2 ? { orderLineId: l.orderLineId, menuAmountPaise: l.menuAmountPaise, discountPaise: l.discountPaise } : {}) })),
    taxes: d.taxes.map((t) => ({ templateId: t.templateId, component: t.component, rateBp: t.rateBp, taxablePaise: t.taxablePaise, taxPaise: t.taxPaise })),
    netPaise: d.netPaise,
    taxPaise: d.taxPaise,
    roundingPaise: d.roundingPaise,
    totalPaise: d.totalPaise,
    ...(version === 2 ? { pricesIncludeTax: d.pricesIncludeTax, buyer: d.buyer ? { partyId: d.buyer.partyId, name: d.buyer.name, gstin: d.buyer.gstin, stateCode: d.buyer.stateCode } : null } : {}),
  }))
}
