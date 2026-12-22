import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { closePeriod, createItem, createStockEntry, createWarehouse, gstr1, outstandingOf, stockBalance, trialBalance } from '@campusos/module-finance/api'
import * as api from './api'
import { __testHooks } from './api/posting'
import { menu, order, pos, sell, till, waitingOn } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
async function ready(over: Record<string, unknown> = {}) {
  const o = await pos(over)
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  return { o, m }
}
const q = <T,>(id: string, query: ReturnType<typeof sql>) => withTenant(id, async (tx) => (await tx.execute(query)).rows as T[])

test('a bill posts one invoice with the POS number and one receipt per tender', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]), [{ method: 'cash', amountPaise: 5500 }, { method: 'upi', amountPaise: 5000, reference: 'UTR-5555' }])
  assert.equal(b.postingState, 'posted')
  const inv = (await q<{ id: string; number: string; docstatus: string; source_ref: string }>(o.id, sql`select id, number, docstatus, source_ref from finance_invoices where source_module = 'pos'`))
  assert.equal(inv.length, 1)
  assert.equal(inv[0]!.number, b.number)
  assert.equal(inv[0]!.docstatus, 'submitted')
  assert.equal(inv[0]!.source_ref, `bill:${b.billId}`)
  const pays = await q<{ n: number }>(o.id, sql`select count(*)::int as n from finance_payments where reference like ${'POS ' + b.number + '%'}`)
  assert.equal(pays[0]!.n, 2)
  assert.equal((await withTenant(o.id, (tx) => outstandingOf(tx, inv[0]!.id))).paise, 0)
  const tb = await trialBalance(o.admin, {})
  assert.equal(tb.debitPaise, tb.creditPaise)
  assert.equal(tb.differencePaise, 0)
})

test('GSTR-1 B2CS and Table 12 carry the issued bill amounts', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const day = (await q<{ d: string }>(o.id, sql`select posting_date::text as d from finance_invoices where number = ${b.number}`))[0]!.d
  const r = await gstr1(o.admin, { from: day, to: day })
  const [line] = await q<{ hsn: string; taxable: number }>(o.id, sql`select hsn_sac as hsn, taxable_paise::int as taxable from pos_bill_lines where bill_id = ${b.billId}`)
  const taxes = await q<{ component: string; amount: number }>(o.id, sql`select component, tax_paise::int as amount from pos_bill_taxes where bill_id = ${b.billId}`)
  const tax = Object.fromEntries(taxes.map(({ component, amount }) => [component.toLowerCase(), amount]))
  assert.deepEqual(r.b2cs, [{ placeOfSupply: '29', ratePercent: 5, taxablePaise: line!.taxable, cgstPaise: tax.cgst, sgstPaise: tax.sgst, igstPaise: 0, cessPaise: 0 }])
  assert.deepEqual(r.hsn.map(({ hsnSac, taxablePaise, cgstPaise, sgstPaise }) => ({ hsnSac, taxablePaise, cgstPaise, sgstPaise })),
    [{ hsnSac: line!.hsn, taxablePaise: line!.taxable, cgstPaise: tax.cgst, sgstPaise: tax.sgst }])
})

test('concurrent retries of a failed posting make one invoice and receipt', async () => {
  const { o, m } = await ready()
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
    .finally(() => { __testHooks.afterInvoice = () => {} })
  assert.equal(b.postingState, 'exception')
  let entered!: () => void
  let release!: () => void
  const invoiceWritten = new Promise<void>((resolve) => { entered = resolve })
  const finishPosting = new Promise<void>((resolve) => { release = resolve })
  __testHooks.afterInvoice = () => {
    entered()
    return finishPosting
  }
  const retry = () => withTenant(o.id, (tx) => api.postBill(tx, o.id, b.postingId))
  const first = retry()
  await Promise.race([invoiceWritten, first.then(() => assert.fail('posting never reached the invoice'))])
  const second = retry()
  try {
    await waitingOn('%from pos_postings%for update%')
  } finally {
    release()
    __testHooks.afterInvoice = () => {}
    assert.deepEqual(await Promise.all([first, second]), ['posted', 'posted'])
  }
  assert.equal((await q<{ n: number }>(o.id, sql`select count(*)::int as n from finance_invoices where source_module = 'pos'`))[0]!.n, 1)
  assert.equal((await q<{ n: number }>(o.id, sql`select count(*)::int as n from finance_payments where reference like ${'POS ' + b.number + '%'}`))[0]!.n, 1)
})

test('a crash after the invoice leaves nothing in the books', async () => {
  const { o, m } = await ready()
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  try {
    const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
    assert.equal(b.postingState, 'exception')
    assert.equal((await q<{ n: number }>(o.id, sql`select count(*)::int as n from finance_invoices where source_module = 'pos'`))[0]!.n, 0)
    const p = (await q<{ status: string; attempts: number }>(o.id, sql`select status, attempts from pos_postings where id = ${b.postingId}`))[0]!
    assert.equal(p.status, 'exception')
    assert.equal(p.attempts, 1)
  } finally { __testHooks.afterInvoice = () => {} }
})

test('a closed period goes to the queue and is not re-dated; an administrator can post on a date', async () => {
  const { o, m } = await ready()
  const t = new Date()
  const prev = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - 1, 10))
  const day = prev.toISOString().slice(0, 10)
  await authDb.execute(sql`update pos_sessions set business_date = ${day} where institution_id = ${o.id}`)
  await closePeriod(o.admin, { year: prev.getUTCFullYear(), month: prev.getUTCMonth() + 1, override: true, overrideReason: 'closing for the POS posting test' })
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  assert.equal(b.postingState, 'exception')
  assert.equal((await q<{ c: string }>(o.id, sql`select exception_code as c from pos_postings where id = ${b.postingId}`))[0]!.c, 'period_closed')
  const again = (await api.retryPosting(o.managerA, { postingId: b.postingId })) as { state: string }
  assert.equal(again.state, 'exception')
  await assert.rejects(api.retryOnDate(o.managerA, { postingId: b.postingId, date: new Date().toISOString().slice(0, 10), reason: 'books reopened by the CA' }), (e) => code(e) === 'forbidden')
  const today = (await q<{ d: string }>(o.id, sql`select (now() at time zone 'Asia/Kolkata')::date::text as d`))[0]!.d
  const earlier = new Date(Date.parse(day) - 15 * 86_400_000).toISOString().slice(0, 10)
  await assert.rejects(api.retryOnDate(o.admin, { postingId: b.postingId, date: earlier, reason: 'earlier open period' }), (e) => code(e) === 'bad_state')
  const r = (await api.retryOnDate(o.admin, { postingId: b.postingId, date: today, reason: 'books reopened by the CA' })) as { state: string }
  assert.equal(r.state, 'posted')
  const inv = (await q<{ d: string }>(o.id, sql`select posting_date::text as d from finance_invoices where number = ${b.number}`))[0]!
  assert.equal(inv.d, today)
  assert.equal((await q<{ d: string }>(o.id, sql`select business_date::text as d from pos_bills where id = ${b.billId}`))[0]!.d, day)
})

test('a changed tax rate after issue is a snapshot mismatch and leaves no residue', async () => {
  const { o, m } = await ready()
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  let b: Awaited<ReturnType<typeof sell>>
  try { b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }])) } finally { __testHooks.afterInvoice = () => {} }
  await authDb.execute(sql`update finance_tax_components set rate_bp = rate_bp * 2 where institution_id = ${o.id} and template_id = ${o.templateId}`)
  const r = (await api.retryPosting(o.managerA, { postingId: b.postingId })) as { state: string }
  assert.equal(r.state, 'exception')
  assert.equal((await q<{ c: string }>(o.id, sql`select exception_code as c from pos_postings where id = ${b.postingId}`))[0]!.c, 'snapshot_mismatch')
  assert.equal((await q<{ n: number }>(o.id, sql`select count(*)::int as n from finance_invoices where source_module = 'pos'`))[0]!.n, 0)
})

test('posting a stocked item moves stock and cost, and insufficient stock leaves no finance invoice', async () => {
  const { o } = await ready()
  const { id: warehouseId } = await createWarehouse(o.admin, { code: 'POS', name: 'Cafe stock' })
  const { id: financeItemId } = await createItem(o.accounts, { code: 'TEA', name: 'Tea', uom: 'Nos', hsnSac: '0902' })
  await createStockEntry(o.accounts, { kind: 'receipt', lines: [{ itemId: financeItemId, toWarehouseId: warehouseId, qty: '10', rate: '15' }], submit: true })
  await api.saveOutlet(o.admin, { id: o.outletId, code: 'CAFE', name: 'Test Cafe', fsaiNo: '12345678901234', taxTemplateId: o.templateId, warehouseId })
  const { id: itemId } = await api.saveItem(o.admin, { code: 'PKT', name: 'Tea packet', category: 'Drinks', pricePaise: 10000, stationId: o.kit, financeItemId, hsnSac: '996331' }) as { id: string }

  const good = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId, qty: 2 }]))
  assert.equal(good.postingState, 'posted')
  const [book] = await q<{ hsn: string; date: string }>(o.id, sql`
    select l.hsn_sac as hsn, i.posting_date::text as date from finance_invoice_lines l join finance_invoices i on i.id = l.invoice_id
    where i.number = ${good.number}`)
  const receipt = await api.printReceipt(o.cashierA, { billId: good.billId }) as { lines: { hsnSac?: string }[] }
  const gst = await gstr1(o.admin, { from: book!.date, to: book!.date })
  assert.deepEqual([receipt.lines[0]?.hsnSac, book!.hsn, ...gst.hsn.map((l) => l.hsnSac)], ['996331', '996331', '996331'])
  const stock = async () => (await stockBalance(o.admin, { itemId: financeItemId, warehouseId }))[0]?.qtyMilli
  assert.equal(await stock(), 8000)
  const cogs = () => trialBalance(o.admin).then((tb) => tb.rows.find((row) => row.code === '5410')?.balancePaise)
  assert.equal(await cogs(), 3000)

  const short = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId, qty: 20 }]))
  assert.equal(short.postingState, 'exception')
  const [exception] = await q<{ code: string }>(o.id, sql`select exception_code as code from pos_postings where id = ${short.postingId}`)
  assert.equal(exception?.code, 'finance_stock_negative')
  assert.deepEqual(await q(o.id, sql`select id from finance_invoices where source_module = 'pos' and source_ref = ${'bill:' + short.billId}`), [])
  assert.equal(await stock(), 8000)
  assert.equal(await cogs(), 3000)
})

test('retry is for admin, office and managers; a cashier is refused', async () => {
  const { o, m } = await ready()
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  await assert.rejects(api.retryPosting(o.cashierA, { postingId: b.postingId }), (e) => code(e) === 'forbidden' || code(e) === 'not_manager')
  const r = (await api.retryPosting(o.managerA, { postingId: b.postingId })) as { state: string }
  assert.equal(r.state, 'posted')
})

test('the job posts due rows and skips an exception with a future next try', async () => {
  const { o, m } = await ready()
  __testHooks.afterInvoice = () => { throw new Error('power cut') }
  let first: Awaited<ReturnType<typeof sell>>, second: Awaited<ReturnType<typeof sell>>
  try {
    first = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
    second = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  } finally { __testHooks.afterInvoice = () => {} }
  await authDb.execute(sql`update pos_postings set next_try_at = now() - interval '1 minute' where id = ${first.postingId}`)
  const n = await withTenant(o.id, (tx) => api.postPending(tx, o.id))
  assert.equal(n, 1)
  assert.equal((await q<{ status: string }>(o.id, sql`select status from pos_postings where id = ${second.postingId}`))[0]!.status, 'exception')
})

test('a posting that has failed 31 times or more stops neither the queue nor a manual retry (NEW-1452)', async () => {
  const { o, m } = await ready()
  const failing = () => { throw new Error('books unavailable') }
  __testHooks.afterInvoice = failing
  try {
    const sale = async () => sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
    const stuck = await sale()
    const next = await sale()
    const wear = (attempts: number) => authDb.execute(sql`update pos_postings set attempts = ${attempts}, next_try_at = now() - interval '1 minute' where id = ${stuck.postingId}`)
    const row = async (id: string) => (await q<{ status: string; attempts: number; minutes: number }>(o.id, sql`select status, attempts, round(extract(epoch from next_try_at - now()) / 60)::int as minutes from pos_postings where id = ${id}`))[0]!

    // The scheduled run: the worn-out row fails once more, the one behind it goes through.
    await wear(31)
    await authDb.execute(sql`update pos_postings set next_try_at = now() - interval '1 minute' where id = ${next.postingId}`)
    let calls = 0
    __testHooks.afterInvoice = () => { if (++calls === 1) failing() }
    assert.equal(await withTenant(o.id, (tx) => api.postPending(tx, o.id)), 1)
    assert.equal((await row(next.postingId)).status, 'posted')
    assert.deepEqual(await row(stuck.postingId), { status: 'exception', attempts: 32, minutes: 60 })

    __testHooks.afterInvoice = failing
    await wear(40)
    assert.equal(((await api.retryPosting(o.managerA, { postingId: stuck.postingId })) as { state: string }).state, 'exception')
    __testHooks.afterInvoice = () => {}
    assert.equal(((await api.retryPosting(o.managerA, { postingId: stuck.postingId })) as { state: string }).state, 'posted')
  } finally {
    __testHooks.afterInvoice = () => {}
  }
})
