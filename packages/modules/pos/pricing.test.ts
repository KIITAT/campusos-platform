import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expandCombo, priceLine } from './api/pricing'

const code = (e: unknown) => (e as { code?: string }).code
const item = { pricePaise: 15000, hasVariants: false }
const group = { id: 'g1', minSelect: 0, maxSelect: 2, modifierIds: ['m1', 'm2', 'm3'] }
const mod = (id: string, deltaPaise: number) => ({ groupId: 'g1', modifierId: id, name: id, deltaPaise })

test('item plus variant plus two modifiers prices exactly', () => {
  const p = priceLine({ ...item, hasVariants: true }, { id: 'v', pricePaise: 18000 }, [group], [mod('m1', 2000), mod('m2', 1000)], 1)
  assert.equal(p.unitRatePaise, 21000)
  assert.equal(p.modifiers.length, 2)
})
test('a required group with nothing chosen is refused', () => {
  assert.throws(() => priceLine(item, null, [{ ...group, minSelect: 1 }], [], 1), (e) => code(e) === 'modifier_rules')
})
test('max exceeded refused', () => {
  assert.throws(() => priceLine(item, null, [{ ...group, maxSelect: 1 }], [mod('m1', 1), mod('m2', 1)], 1), (e) => code(e) === 'modifier_rules')
})
test('a modifier from an unlinked group refused', () => {
  assert.throws(() => priceLine(item, null, [group], [{ groupId: 'gX', modifierId: 'm1', name: 'x', deltaPaise: 5 }], 1), (e) => code(e) === 'modifier_rules')
  assert.throws(() => priceLine(item, null, [group], [mod('m1', 1), mod('m1', 1)], 1), (e) => code(e) === 'modifier_rules')
})
test('an item with variants needs one', () => {
  assert.throws(() => priceLine({ ...item, hasVariants: true }, null, [], [], 1), (e) => code(e) === 'need_variant')
})
test('a combo splits into components that add back to its price', () => {
  const lines = expandCombo({ pricePaise: 15000 }, [
    { itemId: 'a', variantId: null, qty: 1, sharePaise: 12000, name: 'Burger' },
    { itemId: 'b', variantId: null, qty: 1, sharePaise: 3000, name: 'Cola' },
  ], 2)
  assert.equal(lines.reduce((n, l) => n + l.unitRatePaise * l.qty, 0), 30000)
})
test('a combo whose shares do not add up is refused', () => {
  assert.throws(() => expandCombo({ pricePaise: 15000 }, [{ itemId: 'a', variantId: null, qty: 1, sharePaise: 12000, name: 'Burger' }], 1), (e) => code(e) === 'combo_allocation')
})
