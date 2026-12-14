import { sql } from 'drizzle-orm'
import { FinanceError, computeInvoice, settingsWithin } from '@campusos/module-finance/api'
import { fail, rows, sha256, type Outlet, type Tx } from './core'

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

export interface BillDraft {
  lines: (FrozenLine & { taxablePaise: number })[]
  taxes: { templateId: string; component: string; rateBp: number; taxablePaise: number; taxPaise: number }[]
  netPaise: number
  taxPaise: number
  roundingPaise: number
  totalPaise: number
  discountPaise: number
  issuer: { name: string; gstin: string; address: string | null; stateCode: string; fssai: string }
}

/** The order's active lines as frozen bill lines, 1..n by their own order. */
export async function frozenLines(tx: Tx, orderId: string, discountBp: number): Promise<FrozenLine[]> {
  const ls = await rows<{ name: string; detail: string | null; hsnSac: string; qty: number; rate: number; taxTemplateId: string | null; financeItemId: string | null }>(tx,
    sql`select l.name, (select string_agg(m->>'name', ', ') from jsonb_array_elements(l.modifiers) m) as detail, l.hsn_sac as "hsnSac", l.qty, l.unit_rate_paise::float8 as rate,
      l.tax_template_id as "taxTemplateId", l.finance_item_id as "financeItemId" from pos_order_lines l where l.order_id = ${orderId} and l.status = 'active' order by l.seq`)
  return ls.map((l, i) => ({ seq: i + 1, name: l.name, detail: l.detail, hsnSac: l.hsnSac, qtyMilli: Number(l.qty) * 1000, ratePaise: Number(l.rate), discountBp, taxTemplateId: l.taxTemplateId, financeItemId: l.financeItemId }))
}

/** Tax computed by finance's own calculator, so the till, the books and the GST returns agree. */
export async function buildBill(tx: Tx, tenant: string, outlet: Outlet, lines: FrozenLine[], businessDate: string): Promise<BillDraft> {
  const settings = await settingsWithin(tx, tenant)
  const gstin = settings.gstin, stateCode = settings.stateCode, fssai = outlet.fssaiNo
  if (!gstin || !stateCode || !fssai || !outlet.taxTemplateId || !outlet.walkinPartyId) return fail('outlet_not_ready')
  if (lines.length === 0) fail('empty_order')
  let c
  try {
    c = await computeInvoice(tx, tenant, {
      kind: 'sales',
      partyId: outlet.walkinPartyId!,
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
  const gross = lines.reduce((n, l) => n + (l.qtyMilli * l.ratePaise) / 1000, 0)
  const net = c.lines.reduce((n, l) => n + Number(l.amountPaise), 0)
  return {
    lines: lines.map((l, i) => ({ ...l, taxablePaise: Number(c.lines[i]!.amountPaise) })),
    taxes,
    netPaise: net,
    taxPaise: taxes.reduce((n, t) => n + t.taxPaise, 0),
    roundingPaise: Number(c.header.roundingFc),
    totalPaise: total,
    discountPaise: Math.round(gross - net),
    issuer: { name: settings.legalName ?? outlet.name, gstin, address: settings.address ?? null, stateCode, fssai },
  }
}

/** SHA-256 of the bill as it was issued, keys in exactly this order (D1515). */
export function snapshotHash(b: { number: string; businessDate: string; draft: BillDraft }): string {
  const d = b.draft
  return sha256(JSON.stringify({
    number: b.number,
    businessDate: b.businessDate,
    issuer: { name: d.issuer.name, gstin: d.issuer.gstin, fssai: d.issuer.fssai, stateCode: d.issuer.stateCode },
    lines: d.lines.map((l) => ({ seq: l.seq, name: l.name, hsnSac: l.hsnSac, qtyMilli: l.qtyMilli, ratePaise: l.ratePaise, discountBp: l.discountBp, taxablePaise: l.taxablePaise, templateId: l.taxTemplateId })),
    taxes: d.taxes.map((t) => ({ templateId: t.templateId, component: t.component, rateBp: t.rateBp, taxablePaise: t.taxablePaise, taxPaise: t.taxPaise })),
    netPaise: d.netPaise,
    taxPaise: d.taxPaise,
    roundingPaise: d.roundingPaise,
    totalPaise: d.totalPaise,
  }))
}
