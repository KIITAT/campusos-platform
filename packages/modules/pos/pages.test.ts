import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import { createItem, updateSettings } from '@campusos/module-finance/api'
import * as api from './api'
import { pages } from './pages'
import { specs } from './routes'
import { menu, order, pos, sell, till } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
const req = (path: string) => new Request(`https://cafe.test/m/pos${path}`)

test('every page loads for an admin with the fixture data and returns sections', async () => {
  const o = await pos({ loyaltyEnabled: true })
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  for (const page of pages) {
    const data = await page.load(o.admin, req(page.path + (page.path === '/bills' ? `?billId=${b.billId}` : '')))
    const sections = page.sections(data)
    assert.ok(sections.length > 0, page.path)
    for (const s of sections) {
      if (s.kind === 'table') {
        assert.ok(Array.isArray(data[s.rows]), `${page.path}: ${s.rows} must be loaded`)
        for (const c of s.columns) assert.ok(!/phone|address|guest/i.test(c.key), `${page.path}: ${c.key} is personal`)
      }
      if (s.kind === 'form') for (const f of s.fields) if (typeof f.options === 'string') assert.ok(Array.isArray(data[f.options]), `${page.path}: ${f.options}`)
    }
  }
})

test('every form sends only fields its route takes, and a long move can be ticked (NEW-2817)', async () => {
  const o = await pos()
  const strangers: string[] = []
  let checked = 0
  for (const page of pages) {
    for (const s of page.sections(await page.load(o.admin, req(page.path)))) {
      if (s.kind !== 'form' || (s as { method?: string }).method === 'GET') continue
      const body = specs.find((r) => r.method === 'POST' && r.path === s.path)?.body
      assert.ok(body, `${page.path}: no route ${s.path}`)
      const shape = (body as unknown as { shape?: Record<string, unknown> }).shape
      if (!shape) continue
      checked++
      for (const f of s.fields) if (!(f.name in shape)) strangers.push(`${s.title}: ${f.name}`)
      if (s.path === '/series/move') assert.deepEqual(Object.keys(shape).filter((k) => !s.fields.some((f) => f.name === k)), [], 'the move form lacks a field')
    }
  }
  assert.ok(checked > 10, String(checked))
  assert.deepEqual(strangers, [])
})

test('the bills page shows the credit form only when the bill is posted', async () => {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const page = pages.find((p) => p.path === '/bills')!
  const data = await page.load(o.managerA, req(`/bills?billId=${b.billId}`))
  const titles = (d: Record<string, unknown>) => page.sections(d).filter((s) => s.kind === 'form').map((s) => (s as { title?: string }).title)
  assert.ok(titles(data).includes('Create credit note'))
  assert.ok(!titles({ ...data, posted: false }).includes('Create credit note'))
})

test('a cashier opening the posting queue gets a refusal from the function not an empty page', async () => {
  const o = await pos()
  const page = pages.find((p) => p.path === '/postings')!
  await assert.rejects(page.load(o.cashierA, req('/postings')), (e) => code(e) === 'not_manager' || code(e) === 'forbidden')
  await assert.rejects(page.load(o.outsider, req('/postings')), (e) => code(e) === 'not_appointed')
})

test('inclusive prices are offered only to an outlet that already has them (NEW-1457)', async () => {
  const o = await pos()
  const page = pages.find((p) => p.path === '/setup')!
  const offered = async () => {
    const form = page.sections(await page.load(o.admin, req('/setup'))).find((s) => s.kind === 'form' && s.title === 'Save outlet') as { fields: { name: string }[] }
    return form.fields.some((f) => f.name === 'pricesIncludeTax')
  }
  assert.equal(await offered(), false)
  await authDb.execute(sql`update pos_outlets set prices_include_tax = true where id = ${o.outletId}`)
  assert.equal(await offered(), true)
})

test('saving the prefilled outlet form unchanged changes nothing', async () => {
  const o = await pos()
  await updateSettings(o.admin, { roundInvoices: true })
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, taxProfile: 'regular_18_specified',
    loyaltyEnabled: true, pricesIncludeTax: true, billFooter: 'Bye', kdsWarnMinutes: 7, kdsLateMinutes: 15, pointsExpiryDays: 90, approvalThresholdPaise: 500, maxDiscountBp: 0 })
  const row = async () => (await authDb.execute(sql`select * from pos_outlets where id = ${o.outletId}`)).rows[0]
  const before = await row()
  const page = pages.find((p) => p.path === '/setup')!
  const sections = page.sections(await page.load(o.admin, req('/setup')))
  const form = sections.find((s) => s.kind === 'form' && s.title === 'Save outlet') as { fields: { name: string; kind?: string; value?: string }[] }
  const body = Object.fromEntries(form.fields.flatMap((f) => (f.value === undefined || (f.kind === 'checkbox' && f.value !== 'true') ? [] : [[f.name, f.value]])))
  await api.saveOutlet(o.admin, body)
  assert.deepEqual(await row(), before)
})

test('a saved recipe comes back in its grid, and clearing it has its own button', async () => {
  const o = await pos()
  const m = await menu(o)
  await authDb.execute(sql`insert into finance_warehouses (institution_id, code, name) select ${o.id}, 'KS', 'Kitchen store' where not exists (select 1 from finance_warehouses where institution_id = ${o.id})`)
  await authDb.execute(sql`update pos_outlets set warehouse_id = (select id from finance_warehouses where institution_id = ${o.id} limit 1) where id = ${o.outletId}`)
  const leaf = (await createItem(o.admin, { code: 'LEAF', name: 'Tea leaf', uom: 'Kg', isStock: true })) as { id: string }
  const page = pages.find((p) => p.path === '/stock')!
  const open = async () => {
    const data = await page.load(o.admin, req(`/stock?targetKind=item&targetId=${m.tea}`))
    return { data, form: (title: string) => page.sections(data).find((s) => s.kind === 'form' && s.title === title) as unknown as { fields: { name: string; value?: string }[] } }
  }
  const target = { targetKind: 'item', targetId: m.tea }
  await api.saveRecipe(o.admin, { ...target, lines: [{ financeItemId: leaf.id, qty: '0.005', uom: 'Kg' }] })
  const saved = (await open()).data.recipeRows as unknown[]
  assert.deepEqual(saved, [{ financeItemId: leaf.id, qty: '0.005', uom: 'Kg' }])
  await api.saveRecipe(o.admin, { ...target, lines: saved })
  const clear = (await open()).form('Clear this recipe')
  await api.saveRecipe(o.admin, Object.fromEntries(clear.fields.map((f) => [f.name, f.value])))
  assert.deepEqual((await open()).data.recipeRows, [])
})

test('the offline page renders for a manager, offers the live leases and refuses a non-staff user (P2-24b)', async () => {
  const o = await pos()
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true })
  await till(o, o.cashierA, o.regA)
  const leaseId = crypto.randomUUID()
  await api.armOffline(o.cashierA, { registerId: o.regA, installId: crypto.randomUUID(), leaseId, lastSeq: 0 })
  const page = pages.find((p) => p.path === '/offline')!
  assert.deepEqual([page.title, page.menu], ['Offline billing', 'Offline'])
  const data = await page.load(o.managerA, req('/offline'))
  const sections = page.sections(data)
  assert.deepEqual(sections.flatMap((s) => ('title' in s ? [s.title] : [])), ['Leases', 'Flagged offline bills', 'Release a lost desktop'])
  assert.deepEqual((data.leaseOptions as { value: string }[]).map((x) => x.value), [leaseId])
  await assert.rejects(page.load(o.student, req('/offline')))
  await assert.rejects(page.load(o.cashierA, req('/offline')), (e) => code(e) === 'not_manager' || code(e) === 'forbidden')
})

test('the setup form offers offline billing and saving it unchanged keeps it on (P2-24b)', async () => {
  const o = await pos()
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, offlineEnabled: true })
  const page = pages.find((p) => p.path === '/setup')!
  const form = page.sections(await page.load(o.admin, req('/setup'))).find((s) => s.kind === 'form' && s.title === 'Save outlet') as { fields: { name: string; value?: string; hint?: string }[] }
  const box = form.fields.find((f) => f.name === 'offlineEnabled')!
  assert.equal(box.value, 'true')
  assert.equal(box.hint, 'Ask your accountant first: a lost computer leaves a gap of 500 invoice numbers or more.')
})
