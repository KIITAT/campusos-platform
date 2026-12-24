/**
 * The arithmetic of a till bill, pure, shared by the POS server and (later) its offline till (NEW-1476).
 * Every amount is integer paise. A broken rule throws `Error(code)`; the caller turns the code into its own refusal.
 */

export interface MenuItem { pricePaise: number; hasVariants: boolean }
export interface MenuVariant { id: string; pricePaise: number }
export interface GroupRule { id: string; minSelect: number; maxSelect: number; modifierIds: string[] }
export interface Picked { groupId: string; modifierId: string; name: string; deltaPaise: number }
export interface ComboComponent { itemId: string; variantId: string | null; qty: number; sharePaise: number; name: string }

/** The unit rate of one line: the variant's price (or the item's) plus the chosen modifiers, after the item's rules. */
export function priceLine(item: MenuItem, variant: MenuVariant | null, groups: GroupRule[], picked: Picked[], qty: number) {
  if (!(qty >= 1)) throw new Error('bad_state')
  if (item.hasVariants && !variant) throw new Error('need_variant')
  const seen = new Set<string>()
  for (const p of picked) {
    const g = groups.find((x) => x.id === p.groupId)
    if (!g || !g.modifierIds.includes(p.modifierId) || seen.has(p.modifierId)) throw new Error('modifier_rules')
    seen.add(p.modifierId)
  }
  for (const g of groups) {
    const n = picked.filter((p) => p.groupId === g.id).length
    if (n < g.minSelect || n > g.maxSelect) throw new Error('modifier_rules')
  }
  const base = variant ? variant.pricePaise : item.pricePaise
  return { unitRatePaise: base + picked.reduce((n, p) => n + p.deltaPaise, 0), modifiers: picked.map((p) => ({ groupId: p.groupId, modifierId: p.modifierId, name: p.name, deltaPaise: p.deltaPaise })) }
}

/** One entry per component with the admin-entered share as its rate; the shares must add up to the combo price (D1507). */
export function expandCombo(combo: { pricePaise: number }, components: ComboComponent[], qty: number) {
  if (components.reduce((n, c) => n + c.sharePaise, 0) !== combo.pricePaise || components.some((c) => c.sharePaise % c.qty !== 0)) throw new Error('combo_allocation')
  return components.map((c) => ({ itemId: c.itemId, variantId: c.variantId, name: c.name, qty: c.qty * qty, unitRatePaise: c.sharePaise / c.qty }))
}

/** `total` shared in proportion to `weights`: floors first, then one each to the largest remainders, ties to the lower index. */
export function largestRemainder(total: number, weights: number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0)
  if (sum === 0) return weights.map((_, i) => (i === 0 ? total : 0))
  const exact = weights.map((w) => BigInt(total) * BigInt(w))
  const out = exact.map((x) => Number(x / BigInt(sum)))
  const left = total - out.reduce((n, x) => n + x, 0)
  const byRemainder = exact.map((x, i) => ({ i, r: Number(x % BigInt(sum)) })).sort((a, b) => b.r - a.r || a.i - b.i)
  for (let k = 0; k < left; k++) out[byRemainder[k]!.i]!++
  return out
}

export interface AllocationInput {
  lines: { orderLineId: string; seq: number; qty: number; unitRatePaise: number; lineBp: number; templateId: string }[]
  order: { kind: null | 'manual' | 'loyalty' | 'fixed'; bp: number; amountPaise: number }
  inclusive: boolean
  /** The sum of a template's intra-state component rates. */
  rateBpOf: (templateId: string) => number
  /** The tax the books will compute on one taxable sum of a template. */
  taxOf: (templateId: string, taxable: number) => number
}

export interface Allocation {
  lines: { orderLineId: string; seq: number; gross: number; d: number; e: number; menuAmount: number; taxable: number; billLines: { qty: number; ratePaise: number }[] }[]
  discountPaise: number
  manualDiscountPaise: number
}

/** The taxable base of a tax-inclusive sum: the one whose tax adds back to it, else the closest. */
function baseOf(total: number, rateBp: number, taxOf: (taxable: number) => number) {
  const t0 = Math.round((total * 10000) / (10000 + rateBp))
  let best = t0
  let miss = Infinity
  for (let t = Math.max(0, t0 - 2); t <= t0 + 2; t++) {
    const m = Math.abs(t + taxOf(t) - total)
    if (m < miss) { best = t; miss = m }
  }
  return best
}

/** One allocation for preview, checkout and issue (D2336). Inclusive discounts stay in whole rupees. */
export function allocate(input: AllocationInput): Allocation {
  const unit = input.inclusive ? 100 : 1
  const floorTo = (x: number) => Math.floor(x / unit) * unit
  const gross = input.lines.map((l) => l.qty * l.unitRatePaise)
  const d = input.lines.map((l, i) => floorTo(Math.floor((gross[i]! * l.lineBp) / 10000)))
  const a = gross.map((g, i) => g - d[i]!)
  const sum = a.reduce((n, x) => n + x, 0)
  const { kind, bp, amountPaise } = input.order
  const D = floorTo(kind === 'fixed' ? Math.min(amountPaise, sum) : kind ? Math.floor((sum * bp) / 10000) : 0)
  const e = D ? largestRemainder(D / unit, a).map((x) => x * unit) : a.map(() => 0)
  const menu = a.map((x, i) => x - e[i]!)

  const taxable = [...menu]
  if (input.inclusive) {
    for (const t of new Set(input.lines.map((l) => l.templateId))) {
      const at = input.lines.flatMap((l, i) => (l.templateId === t ? [i] : []))
      const weights = at.map((i) => menu[i]!)
      const base = baseOf(weights.reduce((n, x) => n + x, 0), input.rateBpOf(t), (x) => input.taxOf(t, x))
      largestRemainder(base, weights).forEach((x, k) => { taxable[at[k]!] = x })
    }
  }

  const lines = input.lines.map((l, i) => {
    const t = taxable[i]!
    const each = Math.floor(t / l.qty)
    const billLines = t % l.qty === 0 ? [{ qty: l.qty, ratePaise: each }] : [{ qty: l.qty - 1, ratePaise: each }, { qty: 1, ratePaise: t - (l.qty - 1) * each }]
    return { orderLineId: l.orderLineId, seq: l.seq, gross: gross[i]!, d: d[i]!, e: e[i]!, menuAmount: menu[i]!, taxable: t, billLines }
  })
  const lineTotal = d.reduce((n, x) => n + x, 0)
  return { lines, discountPaise: lineTotal + D, manualDiscountPaise: lineTotal + (kind === 'manual' || kind === 'fixed' ? D : 0) }
}

// What the offline till needs to total a bill on its own (P2-24b D2388). `divRound`, `bpOf` and `computeTaxes` below
// are finance's sales-side arithmetic, the only code repeated here; a platform parity test holds the two equal.

export interface Template {
  id: string
  treatment: 'taxable' | 'exempt' | 'nil_rated' | 'non_gst'
  components: { component: string; applies: 'intra' | 'inter' | 'always'; rateBp: number }[]
}
export interface TotalsInput {
  lines: { qty: number; ratePaise: number; taxTemplateId: string }[]
  discountBp: number
  pricesIncludeTax: boolean
  roundInvoices: boolean
  templates: Template[]
}
export interface BillLinePart { qty: number; ratePaise: number; taxablePaise: number; menuAmountPaise: number; discountPaise: number }
export interface Totals { netPaise: number; taxPaise: number; roundingPaise: number; totalPaise: number; discountPaise: number }
export interface TaxLine { templateId: string; component: string; rateBp: number; taxablePaise: number; taxPaise: number }

/** a / b to the nearest integer, halves away from zero. */
function divRound(a: bigint, b: bigint): bigint {
  const neg = a < 0n !== b < 0n
  const x = a < 0n ? -a : a
  const y = b < 0n ? -b : b
  const q = (x * 2n + y) / (y * 2n)
  return neg ? -q : q
}
const bpOf = (amount: number, bp: number) => Number(divRound(BigInt(amount) * BigInt(bp), 10_000n))

/** The components that apply inside the state: a till sells across its own counter. */
const applying = (t: Template) => (t.treatment === 'taxable' ? t.components.filter((c) => c.applies !== 'inter') : [])

/** Tax once per component on the sum of each template's lines, as finance computes it; rows of 0 are dropped. */
function computeTaxes(lines: { amount: number; templateId: string }[], templates: Map<string, Template>): TaxLine[] {
  const sums = new Map<string, number>()
  for (const l of lines) sums.set(l.templateId, (sums.get(l.templateId) ?? 0) + l.amount)
  return [...sums].flatMap(([templateId, taxablePaise]) => applying(templates.get(templateId)!)
    .map((c) => ({ templateId, component: c.component, rateBp: c.rateBp, taxablePaise, taxPaise: bpOf(taxablePaise, c.rateBp) }))
    .filter((row) => row.taxPaise !== 0))
}

/** The bill of a counter sale with one percentage discount, as the server's `buildBill` makes it. */
export function billTotals(input: TotalsInput): { lines: { billLines: BillLinePart[] }[]; taxes: TaxLine[]; totals: Totals } {
  const templates = new Map(input.templates.map((t) => [t.id, t]))
  if (input.lines.some((l) => !templates.has(l.taxTemplateId))) throw new Error('no_such_tax')
  if (input.pricesIncludeTax && !input.roundInvoices) throw new Error('inclusive_needs_rounding')
  const rates = (id: string) => applying(templates.get(id)!)
  const a = allocate({
    lines: input.lines.map((l, i) => ({ orderLineId: String(i), seq: i + 1, qty: l.qty, unitRatePaise: l.ratePaise, lineBp: 0, templateId: l.taxTemplateId })),
    order: { kind: input.discountBp > 0 ? 'manual' : null, bp: input.discountBp, amountPaise: 0 },
    inclusive: input.pricesIncludeTax,
    rateBpOf: (id) => rates(id).reduce((n, c) => n + c.rateBp, 0),
    taxOf: (id, taxable) => rates(id).reduce((n, c) => n + bpOf(taxable, c.rateBp), 0),
  })
  const lines = a.lines.map((l) => ({ billLines: l.billLines.map((b, k) => ({ qty: b.qty, ratePaise: b.ratePaise, taxablePaise: b.qty * b.ratePaise, menuAmountPaise: k === 0 ? l.menuAmount : 0, discountPaise: k === 0 ? l.d + l.e : 0 })) }))
  const flat = lines.flatMap((l, i) => l.billLines.map((b) => ({ amount: b.taxablePaise, templateId: input.lines[i]!.taxTemplateId })))
  const taxes = computeTaxes(flat, templates)
  const netPaise = flat.reduce((n, l) => n + l.amount, 0)
  const taxPaise = taxes.reduce((n, t) => n + t.taxPaise, 0)
  const roundingPaise = input.roundInvoices ? Number(divRound(BigInt(netPaise + taxPaise), 100n)) * 100 - (netPaise + taxPaise) : 0
  return { lines, taxes, totals: { netPaise, taxPaise, roundingPaise, totalPaise: netPaise + taxPaise + roundingPaise, discountPaise: a.discountPaise } }
}
