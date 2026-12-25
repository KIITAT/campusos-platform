import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb } from '@campusos/db'
import { createItem } from '@campusos/module-finance/api'
import * as api from './api'
import { fields, forms, untouched } from './forms-support.test'
import { menu, order, pos, sell, till, type Actor } from './test-support.test'

type Opt = { value: string; label: string }
const values = (f: { options?: unknown }) => (f.options as Opt[]).map((o) => o.value)
const labels = (f: { options?: unknown }) => (f.options as Opt[]).map((o) => o.label).join('|')
const col = (f: { columns?: { name: string; options?: unknown }[] }, name: string) => f.columns!.find((c) => c.name === name)!
const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<{ id: string }>(q)).rows[0]!.id
const account = (id: string, code: string) => one(sql`select id from finance_accounts where institution_id = ${id} and code = ${code}`)

test('no form on any page asks for an internal id', async () => {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const b = await sell(o, o.cashierA, await order(o, o.cashierA, [{ itemId: m.tea }]))
  const typed: string[] = []
  for (const [path, query] of [['/setup', ''], ['/menu', ''], ['/orders', ''], ['/bills', `?billId=${b.billId}`], ['/session', ''], ['/approvals', ''], ['/postings', ''], ['/stock', ''], ['/stock', `?targetKind=item&targetId=${m.tea}`], ['/reports', '']] as const) {
    for (const form of await forms(o.admin, path, query)) {
      for (const f of form.fields) {
        if (['text', 'textarea', 'number', undefined].includes(f.kind) && (/(Id|Ids)$/.test(f.name) && f.name !== 'fsaiNo' || f.name === 'costCenter' || f.name === 'lines')) typed.push(`${path} ${form.title}: ${f.name}`)
      }
    }
  }
  assert.deepEqual(typed, [])
})

test('setup offers only usable finance records of the right kind and keeps the saved ones', async () => {
  const o = await pos()
  const other = await pos()
  const cash = await account(o.id, '1000')
  const bank = await account(o.id, '1010')
  const warehouse = await one(sql`insert into finance_warehouses (institution_id, code, name) values (${o.id}, 'KS', 'Kitchen store') returning id`)
  const closed = await one(sql`insert into finance_warehouses (institution_id, code, name, archived_at) values (${o.id}, 'OLD', 'Old store', now()) returning id`)
  await authDb.execute(sql`insert into finance_cost_centers (institution_id, code, name) values (${o.id}, 'CAN', 'Canteen')`)
  const retired = await one(sql`insert into finance_tax_templates (institution_id, name, archived_at) values (${o.id}, 'Retired', now()) returning id`)

  const f = await fields(o.admin, '/setup', 'Save outlet')
  assert.ok(values(f.taxTemplateId!).includes(o.templateId))
  assert.ok(!values(f.taxTemplateId!).includes(retired))
  assert.ok(!values(f.taxTemplateId!).includes(other.templateId))
  assert.deepEqual(values(f.warehouseId!).filter((v) => v === warehouse || v === closed), [warehouse])
  assert.deepEqual(values(f.costCenter!), ['CAN'])
  assert.ok(values(f.cashAccountId!).includes(cash) && !values(f.cashAccountId!).includes(bank))
  for (const name of ['upiAccountId', 'cardAccountId']) assert.ok(values(f[name]!).includes(bank) && !values(f[name]!).includes(cash), name)

  // Every choice saves, and saving again untouched changes nothing.
  await api.saveOutlet(o.admin, { ...untouched(f), warehouseId: warehouse, costCenter: 'CAN', cashAccountId: cash, upiAccountId: bank, cardAccountId: bank })
  const before = (await api.getOutlet(o.admin)).outlet
  await authDb.execute(sql`update finance_warehouses set archived_at = now() where id = ${warehouse}`)
  const again = await fields(o.admin, '/setup', 'Save outlet')
  assert.match(labels(again.warehouseId!), /Kitchen store \(not in use\)/)
  await api.saveOutlet(o.admin, untouched(again))
  assert.deepEqual((await api.getOutlet(o.admin)).outlet, before)
})

test('the first outlet can be saved from the form before any outlet exists', async () => {
  const { base } = await import('./test-support.test')
  const b = await base()
  const f = await fields(b.admin, '/setup', 'Save outlet')
  const gst5 = (f.taxTemplateId!.options as Opt[]).find((x) => x.label === 'GST 5%')!
  await api.saveOutlet(b.admin, { name: 'New', code: 'NEW', taxTemplateId: gst5.value })
})

test('appointments are chosen from staff, and removal from those appointed', async () => {
  const o = await pos()
  const other = await pos()
  const appoint = await fields(o.admin, '/setup', 'Appoint staff')
  const offered = values(appoint.userId!)
  assert.ok(offered.includes(o.outsider.id) && offered.includes(o.accounts.id))
  for (const no of [o.admin, o.student, other.outsider]) assert.ok(!offered.includes(no.id), no.email)
  const remove = await fields(o.admin, '/setup', 'Remove appointment')
  assert.deepEqual(values(remove.userId!).sort(), [o.cashierA, o.cashierB, o.managerA, o.managerB].map((a: Actor) => a.id).sort())
})

test('menu forms list items, groups (linked or not), templates and finance items', async () => {
  const o = await pos()
  const m = await menu(o)
  const spare = ((await api.saveGroup(o.admin, { name: 'Sauces' })) as { id: string }).id
  const { id: item } = await createItem(o.accounts, { code: 'BUN', name: 'Bun', uom: 'Nos', hsnSac: '1905' })
  const modifier = await fields(o.admin, '/menu', 'Save modifier')
  assert.deepEqual(values(modifier.groupId!).sort(), [m.group, spare].sort())
  const save = await fields(o.admin, '/menu', 'Save item')
  assert.ok(values(save.taxTemplateId!).includes(o.templateId))
  assert.deepEqual(values(save.financeItemId!), [item])

  // Only for an opened item: a free item select with unticked boxes would wipe that item's groups.
  assert.ok(!(await forms(o.admin, '/menu')).some((x) => x.title === 'Link groups to an item'))
  const link = await fields(o.admin, '/menu', 'Link groups to an item', `?itemId=${m.burger}`)
  assert.equal(link.itemId!.value, m.burger)
  assert.deepEqual(values(link.groupIds!).sort(), [m.group, spare, 'none'].sort())
  assert.equal(link.groupIds!.value, m.group)
  assert.ok(!values(modifier.groupId!).includes('none'))
  const linked = async () => (await api.getMenu(o.admin)).items.find((i) => i.id === m.burger)!.groups.length
  // A missing or misspelt list is refused, never read as empty.
  for (const body of [{ itemId: m.burger }, { itemId: m.burger, groupId: [m.group] }, untouched({ ...link, groupIds: { ...link.groupIds!, value: '' } })]) {
    await assert.rejects(api.linkGroups(o.admin, body), (e) => (e as Error).name === 'ZodError')
  }
  assert.equal(await linked(), 1)
  // Clearing is said out loud: the form's "None of them" box, or an empty list from a JSON client.
  await api.linkGroups(o.admin, { itemId: m.burger, groupIds: ['none'] })
  assert.equal(await linked(), 0)
  await api.linkGroups(o.admin, { itemId: m.burger, groupIds: [m.group] })
  await api.linkGroups(o.admin, { itemId: m.burger, groupIds: [] })
  assert.equal(await linked(), 0)
})

test('tickets, bill lines, approvals, refunds, payments and registers are chosen from lists', async () => {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const ord = await order(o, o.cashierA, [{ itemId: m.tea }])
  await api.sendKots(o.cashierA, { orderId: ord.id, expectedVersion: ord.version })
  const kot = await fields(o.cashierA, '/orders', 'Set ticket status')
  assert.equal(values(kot.kotId!).length, 1)

  const paid = await order(o, o.cashierA, [{ itemId: m.tea }])
  const b = await sell(o, o.cashierA, paid, [{ method: 'upi', reference: 'UPI-' + randomUUID().slice(0, 8) }])
  const match = await fields(o.managerA, '/session', 'Match a digital payment')
  assert.equal(values(match.tenderId!).length, 1)
  assert.match(labels(match.tenderId!), new RegExp(b.number))
  await fields(o.cashierA, '/session', 'Match a digital payment')

  const asked = await fields(o.cashierA, '/bills', 'Request credit approval', `?billId=${b.billId}`)
  const line = values(col(asked.lines!, 'billLineId'))
  assert.equal(line.length, 1)
  const lines = [{ billLineId: line[0], qtyMilli: '1000' }]
  const { approvalId } = (await api.requestApproval(o.cashierA, { kind: 'credit', targetId: b.billId, reason: 'wrong item served', lines })) as { approvalId: string }
  const pending = await fields(o.managerA, '/approvals', 'Approve')
  assert.deepEqual(values(pending.approvalId!), [approvalId])
  assert.deepEqual(values((await fields(o.managerA, '/approvals', 'Reject')).approvalId!), [approvalId])
  await api.decideApproval(o.managerA, { approvalId, decision: 'approve' })
  const credit = await fields(o.cashierA, '/bills', 'Create credit note', `?billId=${b.billId}`)
  assert.deepEqual(values(credit.approvalId!), [approvalId])
  await api.createCredit(o.cashierA, { billId: b.billId, lines, reason: 'wrong item was served', approvalId, refundMethod: 'upi', restock: 'false' })
  const refund = await fields(o.managerB, '/bills', 'Record a digital refund', `?billId=${b.billId}`)
  assert.equal(values(refund.refundId!).length, 1)
  await api.settleRefund(o.managerB, { refundId: values(refund.refundId!)[0], reference: 'REF-1' })
  // The accounts office reads bills but holds no till capability for approvals.
  await fields(o.accounts, '/bills', 'Request credit approval', `?billId=${b.billId}`)

  const range = await fields(o.admin, '/reports', 'Date range', `?registerId=${o.regB}`)
  assert.equal(range.registerId!.value, o.regB)
  assert.deepEqual(values(range.registerId!).sort(), [o.regA, o.regB].sort())

  await authDb.execute(sql`update pos_postings set status = 'exception', posted_at = null where institution_id = ${o.id}`)
  for (const title of ['Retry', 'Retry on a date']) assert.ok(values((await fields(o.admin, '/postings', title)).postingId!).length > 0, title)
})

test('a price typed in rupees by mistake is corrected from the menu page, and nothing else on the row changes (NEW-1631)', async () => {
  const o = await pos()
  const m = await menu(o)
  const finance = await createItem(o.admin, { code: 'MILK', name: 'Milk tea', uom: 'Nos' }) as { id: string }
  const item = await api.saveItem(o.admin, { code: 'CHAI', name: 'Chai', category: 'Drinks', pricePaise: 120, stationId: o.kit, hsnSac: '996331', taxTemplateId: o.templateId, financeItemId: finance.id, position: 7, description: 'Masala chai', diet: 'veg' })
  const variant = await api.saveVariant(o.admin, { itemId: item.id, name: 'Large', pricePaise: 150, financeItemId: finance.id })
  const modifier = await api.saveModifier(o.admin, { groupId: m.group, name: 'Ginger', deltaPaise: 5 })
  const cases = [
    ['pos_menu_items', item.id, 'itemId', 'Correct item', 'pricePaise', 'price_paise', api.saveItem],
    ['pos_variants', variant.id, 'variantId', 'Correct variant', 'pricePaise', 'price_paise', api.saveVariant],
    ['pos_modifiers', modifier.id, 'modifierId', 'Correct modifier', 'deltaPaise', 'delta_paise', api.saveModifier],
  ] as const
  for (const [table, id, key, title, name, column, save] of cases) {
    const row = async () => (await authDb.execute<Record<string, unknown>>(sql.raw(`select * from ${table} where id = '${id}'`))).rows[0]!
    const before = await row()
    const f = await fields(o.admin, '/menu', title, `?${key}=${id}`)
    await save(o.admin, untouched(f))
    assert.deepEqual(await row(), { ...before, rev: Number(before.rev) + 1 }, `${title}: untouched`)
    await save(o.admin, { ...untouched(f), [name]: '12000' })
    assert.deepEqual(await row(), { ...before, rev: Number(before.rev) + 2, [column]: '12000' }, title)
  }
  assert.ok(!(await forms(o.admin, '/menu')).some((x) => x.title.startsWith('Correct ')))
})
