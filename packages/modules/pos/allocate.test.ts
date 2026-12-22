import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import { computeInvoice, computeTaxes, createParty, templatesWithin } from '@campusos/module-finance/api'
import { allocate, largestRemainder, type AllocationInput } from '@campusos/money/bill'
import { base } from './test-support.test'

const none = { kind: null, bp: 0, amountPaise: 0 } as const
const line = (seq: number, qty: number, unitRatePaise: number, templateId = 't', lineBp = 0) => ({ orderLineId: `l${seq}`, seq, qty, unitRatePaise, lineBp, templateId })
const exclusive = (lines: AllocationInput['lines'], order: AllocationInput['order']) => allocate({ lines, order, inclusive: false, rateBpOf: () => 500, taxOf: (_, t) => Math.round(t / 20) })

test('a fixed discount is exact and shared by largest remainder', () => {
  const a = exclusive([line(1, 3, 10000), line(2, 1, 4750)], { kind: 'fixed', bp: 0, amountPaise: 5000 })
  assert.deepEqual(a.lines.map((l) => l.e), [4317, 683])
  assert.equal(a.discountPaise, 5000)
  assert.equal(a.manualDiscountPaise, 5000)
  assert.deepEqual(largestRemainder(10, [0, 0]), [10, 0])
})

test('a line that does not divide becomes two bill lines', () => {
  const [l] = exclusive([line(1, 3, 1000, 't', 0)], { kind: 'fixed', bp: 0, amountPaise: 2000 }).lines
  assert.equal(l!.taxable, 1000)
  assert.deepEqual(l!.billLines, [{ qty: 2, ratePaise: 333 }, { qty: 1, ratePaise: 334 }])
})

test('line and order discount combine', () => {
  const a = exclusive([line(1, 2, 20000, 't', 1000)], { kind: 'manual', bp: 500, amountPaise: 0 })
  assert.equal(a.lines[0]!.d, 4000)
  assert.equal(a.lines[0]!.e, 1800)
  assert.equal(a.manualDiscountPaise, 5800)
  assert.equal(exclusive([line(1, 2, 20000, 't', 1000)], { kind: 'loyalty', bp: 500, amountPaise: 0 }).manualDiscountPaise, 4000)
  assert.equal(exclusive([line(1, 1, 100)], none).discountPaise, 0)
})

test('inclusive bills pay exactly the menu total', async () => {
  const o = await base()
  const party = (await createParty(o.admin, { code: 'W', name: 'Walk-in', isCustomer: true, stateCode: '29' })) as { id: string }
  await withTenant(o.id, async (tx) => {
    const ids: string[] = []
    for (const name of ['GST 5%', 'GST 18%', 'GST 40%']) ids.push(((await tx.execute(sql`select id from finance_tax_templates where name = ${name}`)).rows[0] as { id: string }).id)
    const templates = await templatesWithin(tx, ids)
    const rateBpOf = (id: string) => templates.get(id)!.components.filter((c) => c.applies !== 'inter').reduce((n, c) => n + c.rateBp, 0)
    const taxOf = (id: string, amount: number) => computeTaxes([{ amount, templateId: id }], templates, true, 'sales').reduce((n, t) => n + t.tax, 0)
    let seed = 22420
    const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
    for (let i = 0; i < 2000; i++) {
      const used = 1 + rnd(3)
      const lines = Array.from({ length: 1 + rnd(100) }, (_, s) => line(s + 1, 1 + rnd(99), (1 + rnd(2000)) * 100, ids[rnd(used)]!, rnd(4) === 0 ? rnd(5000) : 0))
      const kind = [null, 'manual', 'fixed'][rnd(3)] as null | 'manual' | 'fixed'
      const a = allocate({ lines, order: { kind, bp: kind === 'manual' ? rnd(5000) : 0, amountPaise: kind === 'fixed' ? (1 + rnd(500)) * 100 : 0 }, inclusive: true, rateBpOf, taxOf })
      const menu = a.lines.reduce((n, l) => n + l.menuAmount, 0)
      assert.equal(menu % 100, 0)
      const bill = a.lines.flatMap((l) => l.billLines.map((b) => ({ amount: b.qty * b.ratePaise, templateId: lines[l.seq - 1]!.templateId })))
      const net = bill.reduce((n, l) => n + l.amount, 0)
      const tax = computeTaxes(bill, templates, true, 'sales').reduce((n, t) => n + t.tax, 0)
      assert.equal(Math.round((net + tax) / 100) * 100, menu, `bill ${i}`)
      if (i % 200 === 0) {
        const c = await computeInvoice(tx, o.id, { kind: 'sales', partyId: party.id, placeOfSupply: '29', lines: a.lines.flatMap((l) => l.billLines.map((b) => ({ description: 'x', qtyMilli: b.qty * 1000, rateFc: b.ratePaise, taxTemplateId: lines[l.seq - 1]!.templateId }))) })
        assert.equal(Number(c.header.totalPaise) - Number(c.header.roundingFc), net + tax)
      }
    }
  })
})
