import { fail } from './core'

export interface MenuItem { pricePaise: number; hasVariants: boolean }
export interface MenuVariant { id: string; pricePaise: number }
export interface GroupRule { id: string; minSelect: number; maxSelect: number; modifierIds: string[] }
export interface Picked { groupId: string; modifierId: string; name: string; deltaPaise: number }
export interface ComboComponent { itemId: string; variantId: string | null; qty: number; sharePaise: number; name: string }

/** The unit rate of one line: the variant's price (or the item's) plus the chosen modifiers, after the item's rules. */
export function priceLine(item: MenuItem, variant: MenuVariant | null, groups: GroupRule[], picked: Picked[], qty: number) {
  if (!(qty >= 1)) fail('bad_state')
  if (item.hasVariants && !variant) fail('need_variant')
  const seen = new Set<string>()
  for (const p of picked) {
    const g = groups.find((x) => x.id === p.groupId)
    if (!g || !g.modifierIds.includes(p.modifierId) || seen.has(p.modifierId)) fail('modifier_rules')
    seen.add(p.modifierId)
  }
  for (const g of groups) {
    const n = picked.filter((p) => p.groupId === g.id).length
    if (n < g.minSelect || n > g.maxSelect) fail('modifier_rules')
  }
  const base = variant ? variant.pricePaise : item.pricePaise
  return { unitRatePaise: base + picked.reduce((n, p) => n + p.deltaPaise, 0), modifiers: picked.map((p) => ({ groupId: p.groupId, modifierId: p.modifierId, name: p.name, deltaPaise: p.deltaPaise })) }
}

/** One entry per component with the admin-entered share as its rate; the shares must add up to the combo price (D1507). */
export function expandCombo(combo: { pricePaise: number }, components: ComboComponent[], qty: number) {
  if (components.reduce((n, c) => n + c.sharePaise, 0) !== combo.pricePaise || components.some((c) => c.sharePaise % c.qty !== 0)) fail('combo_allocation')
  return components.map((c) => ({ itemId: c.itemId, variantId: c.variantId, qty: qty * c.qty, unitRatePaise: c.sharePaise / c.qty, name: c.name }))
}
