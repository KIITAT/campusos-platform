import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { createTaxTemplate, updateSettings } from '@campusos/module-finance/api'
import { billTotals, expandCombo, type TotalsInput } from '@campusos/money/bill'
import * as api from './api'
import { pos, till } from './test-support.test'

// P2-24b D2388: the till's arithmetic is the server's own, to the paisa. A failure prints the seed that repeats it.
const SEED = Number(process.env.PARITY_SEED ?? randomInt(1, 2147483646))

type Line = { qty: number; ratePaise: number; taxTemplateId: string }

async function ready() {
  const o = await pos()
  await updateSettings(o.admin, { roundInvoices: true })
  const tpl = async (name: string, treatment: string, half: string) => ((await createTaxTemplate(o.admin, { name, treatment, components: [
    { component: 'cgst', applies: 'intra', ratePercent: half }, { component: 'sgst', applies: 'intra', ratePercent: half }, { component: 'igst', applies: 'inter', ratePercent: String(Number(half) * 2) }] })) as { id: string }).id
  const preset = async (name: string) => (await authDb.execute<{ id: string }>(sql`select id from finance_tax_templates where institution_id = ${o.id} and name = ${name}`)).rows[0]!.id
  const ids = {
    five: o.templateId, eighteen: await preset('GST 18%'), twelve: await tpl('GST 12% made', 'taxable', '6'), three: await tpl('GST 3% made', 'taxable', '1.5'),
    exempt: await tpl('Exempt with parts', 'exempt', '2.5'), nil: await tpl('Nil with parts', 'nil_rated', '9'),
  }
  let n = 0
  for (const id of Object.values(ids)) await api.saveItem(o.admin, { code: 'I' + ++n, name: 'Item ' + n, category: 'All', pricePaise: 10000, stationId: o.kit, taxTemplateId: id })
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true })
  await till(o, o.cashierA, o.regA)
  const leaseId = randomUUID()
  await api.armOffline(o.cashierA, { registerId: o.regA, installId: randomUUID(), leaseId, lastSeq: 0 })
  // The templates exactly as a till receives them.
  const { taxTemplates } = await api.offlinePack(o.cashierA, { leaseId })
  assert.equal(taxTemplates.length, 6)
  return { o, ids, templates: taxTemplates }
}
type Ready = Awaited<ReturnType<typeof ready>>

type Mode = { pricesIncludeTax: boolean; roundInvoices: boolean }
type Case = { lines: Line[]; discountBp: number; label: string }

/** Both sides on every case; returns how many split a line. */
async function compare(r: Ready, mode: Mode, cases: Case[]) {
  await updateSettings(r.o.admin, { roundInvoices: mode.roundInvoices })
  let split = 0
  await withTenant(r.o.id, async (tx) => {
    const outlet = (await api.outletById(tx, r.o.outletId))!
    for (const c of cases) {
      const input: TotalsInput = { lines: c.lines, discountBp: c.discountBp, pricesIncludeTax: mode.pricesIncludeTax, roundInvoices: mode.roundInvoices, templates: r.templates }
      const mine = billTotals(input)
      const at = `${c.label} ${JSON.stringify({ seed: SEED, ...mode, discountBp: c.discountBp, lines: c.lines })}`
      const ordered = c.lines.map((l, i) => ({ orderLineId: String(i), seq: i + 1, name: 'x', detail: null, hsnSac: '9963', qty: l.qty, unitRatePaise: l.ratePaise, lineBp: 0, taxTemplateId: l.taxTemplateId, financeItemId: null }))
      const order = { kind: c.discountBp > 0 ? ('manual' as const) : null, bp: c.discountBp, amountPaise: 0, pricesIncludeTax: mode.pricesIncludeTax, buyer: null }
      const theirs = await api.buildBill(tx, r.o.id, outlet, order, ordered, new Date().toISOString().slice(0, 10)).catch((e: { code?: string }) => e)
      if (!('totalPaise' in theirs)) {
        // The only refusal these bills can meet: nothing left to pay. entryProblem refuses it on the till.
        assert.equal((theirs as { code?: string }).code, 'empty_order', at)
        assert.ok(mine.totals.totalPaise < 1, at)
        continue
      }
      assert.deepEqual(mine.totals, { netPaise: theirs.netPaise, taxPaise: theirs.taxPaise, roundingPaise: theirs.roundingPaise, totalPaise: theirs.totalPaise, discountPaise: theirs.discountPaise }, at)
      assert.deepEqual(
        mine.lines.flatMap((l, i) => l.billLines.map((b) => [String(i), b.qty, b.ratePaise, b.taxablePaise, b.menuAmountPaise, b.discountPaise])),
        theirs.lines.map((l) => [l.orderLineId, l.qtyMilli / 1000, l.ratePaise, l.taxablePaise, l.menuAmountPaise, l.discountPaise]), at)
      const rowsOf = (t: { templateId: string; component: string; rateBp: number; taxablePaise: number; taxPaise: number }[]) =>
        t.map((x) => [x.templateId, x.component, x.rateBp, x.taxablePaise, x.taxPaise].join(' ')).sort()
      assert.deepEqual(rowsOf(mine.taxes), rowsOf(theirs.taxes), at)
      if (mine.lines.some((l) => l.billLines.length > 1)) split++
    }
  })
  return split
}

const MODES: Mode[] = [{ pricesIncludeTax: false, roundInvoices: true }, { pricesIncludeTax: false, roundInvoices: false }, { pricesIncludeTax: true, roundInvoices: true }]

test('billTotals equals buildBill on the fixed cases', async () => {
  const r = await ready()
  const line = (qty: number, ratePaise: number, taxTemplateId: string): Line => ({ qty, ratePaise, taxTemplateId })
  const { five, eighteen, twelve, exempt, nil } = r.ids
  const combo = expandCombo({ pricePaise: 20000 }, [{ itemId: 'a', variantId: null, qty: 1, sharePaise: 16000, name: 'a' }, { itemId: 'b', variantId: null, qty: 2, sharePaise: 4000, name: 'b' }], 3)
    .map((p) => line(p.qty, p.unitRatePaise, five))
  const shapes: Line[][] = [
    [line(1, 10000, five)], [line(3, 10000, five)], [line(1, 10000, eighteen)], [line(3, 17500, eighteen), line(1, 4700, five)],
    [line(1, 10000, twelve), line(3, 10000, five), line(2, 25000, eighteen)], combo,
    [line(1, 21000, exempt)], [line(1, 2677000, exempt), line(2, 9900, five)], [line(2, 33300, nil), line(1, 100, five)], [line(7, 3300, five)], [line(7, 3300, five), line(3, 1100, eighteen)],
  ]
  for (const mode of MODES) {
    const split = await compare(r, mode, shapes.flatMap((lines, i) => [0, 1000, 333].map((discountBp) => ({ lines, discountBp, label: `shape ${i}` }))))
    assert.ok(split > 0, 'a discount that does not divide by the quantity was covered')
  }
})

test('billTotals equals buildBill on 2,000 random bills', async (t) => {
  t.diagnostic(`PARITY_SEED=${SEED}`)
  console.log(`offline parity: PARITY_SEED=${SEED}`)
  const r = await ready()
  const all = Object.values(r.ids)
  let seed = SEED
  const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
  // Inclusive menu prices are whole rupees (D2335); exclusive ones may carry paise.
  const bills = (count: number, inclusive: boolean, from: number): Case[] => Array.from({ length: count }, (_, i) => {
    const used = Array.from({ length: 1 + rnd(3) }, () => all[rnd(all.length)]!)
    const lines = Array.from({ length: 1 + rnd(rnd(10) === 0 ? 60 : 8) }, () => ({ qty: 1 + rnd(rnd(5) === 0 ? 99 : 6), ratePaise: inclusive ? (1 + rnd(150)) * 100 : 1 + rnd(15000), taxTemplateId: used[rnd(used.length)]! }))
    return { lines, discountBp: rnd(3) === 0 ? 0 : rnd(4) === 0 ? 1000 : rnd(10001), label: `bill ${from + i}` }
  })
  let split = 0
  split += await compare(r, MODES[0]!, bills(500, false, 0))
  split += await compare(r, MODES[1]!, bills(500, false, 500))
  split += await compare(r, MODES[2]!, bills(1000, true, 1000))
  t.diagnostic(`${split} bills split a line`)
  assert.ok(split > 500)
})
