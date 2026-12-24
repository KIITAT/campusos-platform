import { test } from 'node:test'
import assert from 'node:assert/strict'
import { billTotals, type Template, type TotalsInput } from './bill.ts'

const gst = (id: string, half: number, treatment: Template['treatment'] = 'taxable'): Template => ({ id, treatment, components: [
  { component: 'cgst', applies: 'intra', rateBp: half }, { component: 'igst', applies: 'inter', rateBp: half * 2 }, { component: 'sgst', applies: 'intra', rateBp: half }] })
const templates = [gst('five', 250), gst('exempt', 250, 'exempt')]
const bill = (lines: [number, number, string?][], over: Partial<TotalsInput> = {}) => billTotals({
  lines: lines.map(([qty, ratePaise, taxTemplateId = 'five']) => ({ qty, ratePaise, taxTemplateId })), discountBp: 0, pricesIncludeTax: false, roundInvoices: false, templates, ...over })

test('2 x 150.00 less 10 percent', () => {
  const t = bill([[2, 15000]], { discountBp: 1000 })
  assert.deepEqual(t.totals, { netPaise: 27000, taxPaise: 1350, roundingPaise: 0, totalPaise: 28350, discountPaise: 3000 })
  assert.deepEqual(t.taxes, [{ templateId: 'five', component: 'cgst', rateBp: 250, taxablePaise: 27000, taxPaise: 675 }, { templateId: 'five', component: 'sgst', rateBp: 250, taxablePaise: 27000, taxPaise: 675 }])
  assert.deepEqual(t.lines, [{ billLines: [{ qty: 2, ratePaise: 13500, taxablePaise: 27000, menuAmountPaise: 27000, discountPaise: 3000 }] }])
})

test('inclusive 2 x 210.00 and 1 x 45.00 pays the menu total exactly', () => {
  const t = bill([[2, 21000], [1, 4500]], { pricesIncludeTax: true, roundInvoices: true })
  assert.equal(t.totals.totalPaise, 46500)
  assert.equal(t.totals.netPaise + t.totals.taxPaise + t.totals.roundingPaise, 46500)
  assert.equal(t.totals.discountPaise, 0)
})

test('a discount that does not divide by the quantity makes two bill lines that add up', () => {
  const [line] = bill([[7, 3333]], { discountBp: 1000 }).lines
  assert.equal(line!.billLines.length, 2)
  const [a, b] = line!.billLines
  assert.equal(a!.qty + b!.qty, 7)
  assert.equal(a!.taxablePaise + b!.taxablePaise, 23331 - 2333)
  for (const l of line!.billLines) assert.equal(l.taxablePaise, l.qty * l.ratePaise)
  assert.deepEqual([b!.menuAmountPaise, b!.discountPaise], [0, 0])
})

test('rounding to the rupee', () => {
  assert.deepEqual(bill([[1, 5000]], { roundInvoices: true }).totals, { netPaise: 5000, taxPaise: 250, roundingPaise: 50, totalPaise: 5300, discountPaise: 0 })
})

test('an exempt template has no tax row, and a tax of nothing is dropped', () => {
  assert.deepEqual(bill([[1, 5000, 'exempt']]).taxes, [])
  assert.deepEqual(bill([[1, 5000, 'exempt']], { pricesIncludeTax: true, roundInvoices: true }).totals.netPaise, 5000)
  assert.deepEqual(bill([[1, 1]]).taxes, [])
})

test('what cannot be billed throws', () => {
  assert.throws(() => bill([[1, 5000]], { pricesIncludeTax: true }), /inclusive_needs_rounding/)
  assert.throws(() => bill([[1, 5000, 'gone']]), /no_such_tax/)
})
