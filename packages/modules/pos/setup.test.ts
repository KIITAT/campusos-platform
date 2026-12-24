import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { withTenant } from '@campusos/db'
import * as api from './api'
import { actions, base, pos, since } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
const outletInput = (templateId: string) => ({ name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: templateId })
const tpl = (id: string) => withTenant(id, async (tx) => ((await tx.execute(sql`select id from finance_tax_templates where name = 'GST 5%'`)).rows[0] as { id: string }).id)

test('the first outlet save makes register A and a walk-in party', async () => {
  const b = await base()
  await api.saveOutlet(b.admin, outletInput(await tpl(b.id)))
  const o = await api.getOutlet(b.admin)
  assert.equal(o.registers.length, 1)
  assert.equal(o.registers[0]!.code, 'R1')
  assert.equal(o.registers[0]!.seriesCode, 'A')
  const party = await withTenant(b.id, async (tx) => (await tx.execute(sql`select gst_category, is_customer from finance_parties where code = 'POS-CAFE'`)).rows[0] as { gst_category: string; is_customer: boolean })
  assert.equal(party.gst_category, 'unregistered')
  assert.equal(party.is_customer, true)
})

test('a second outlet is its own, and the first is still edited by id', async () => {
  const o = await pos()
  await api.saveOutlet(o.admin, { ...outletInput(o.templateId), code: 'OTHR', seriesPrefix: 'QQ' })
  assert.equal((await api.listOutlets(o.admin)).length, 2)
  await api.saveOutlet(o.admin, { ...outletInput(o.templateId), id: o.outletId, name: 'Renamed' })
  assert.equal((await api.getOutlet(o.admin, { outletId: o.outletId })).outlet.name, 'Renamed')
})

test('a ninth register is refused', async () => {
  const o = await pos()
  for (let i = 3; i <= 8; i++) await api.saveRegister(o.admin, { code: 'R' + i, name: 'Till ' + i, seriesCode: String(i) })
  await assert.rejects(api.saveRegister(o.admin, { code: 'R9', name: 'Till 9', seriesCode: '9' }), (e) => code(e) === 'limit_reached')
  await assert.rejects(api.saveRegister(o.admin, { code: 'RX', name: 'Dup', seriesCode: 'A' }), (e) => code(e) === 'register_series_taken' || code(e) === 'limit_reached')
})

test('an existing register series is refused before the outlet reaches its register limit', async () => {
  const o = await pos()
  await assert.rejects(
    api.saveRegister(o.admin, { code: 'RX', name: 'Duplicate series', seriesCode: 'A' }),
    (e) => code(e) === 'register_series_taken',
  )
  assert.equal((await api.getOutlet(o.admin)).registers.length, 2)
})

test('only an admin saves setup', async () => {
  const o = await pos()
  for (const who of [o.cashierA, o.managerA]) {
    await assert.rejects(api.saveOutlet(who, outletInput(o.templateId)), (e) => code(e) === 'forbidden')
    await assert.rejects(api.saveTable(who, { floorId: o.floor, code: 'T9' }), (e) => code(e) === 'forbidden')
    await assert.rejects(api.appointStaff(who, { userId: o.cashierB.id, capability: 'cashier' }), (e) => code(e) === 'forbidden')
  }
  await assert.rejects(api.saveOutlet(o.student, outletInput(o.templateId)), (e) => code(e) === 'forbidden')
})

test('a staff member without an appointment is refused everywhere', async () => {
  const o = await pos()
  await assert.rejects(api.getLayout(o.outsider), (e) => code(e) === 'not_appointed')
  await assert.rejects(api.getOutlet(o.outsider), (e) => code(e) === 'not_appointed')
})

test('appointments', async () => {
  const o = await pos()
  await assert.rejects(api.appointStaff(o.admin, { userId: o.student.id, capability: 'cashier' }), (e) => code(e) === 'not_staff')
  await assert.rejects(api.appointStaff(o.admin, { userId: o.admin.id, capability: 'cashier' }), (e) => code(e) === 'appoint_self')
  await api.appointStaff(o.admin, { userId: o.outsider.id, capability: 'cashier' })
  await api.appointStaff(o.admin, { userId: o.outsider.id, capability: 'manager' })
  const n = await withTenant(o.id, async (tx) => (await tx.execute(sql`select capability from pos_staff where user_id = ${o.outsider.id}`)).rows as { capability: string }[])
  assert.deepEqual(n.map((r) => r.capability), ['manager'])
})

test('setup writes audit rows', async () => {
  const b = await base()
  const from = await since()
  await api.saveOutlet(b.admin, outletInput(await tpl(b.id)))
  await api.appointStaff(b.admin, { userId: b.cashierA.id, capability: 'cashier' })
  assert.deepEqual(await actions(b, from), ['pos.outlet_saved', 'pos.staff_appointed'])
})
