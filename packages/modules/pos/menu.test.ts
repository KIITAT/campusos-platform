import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import * as api from './api'
import { menu, pos } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code

test('saving an item twice writes revisions 1 and 2 and history rows', async () => {
  const o = await pos()
  const m = await menu(o)
  await api.saveItem(o.admin, { id: m.tea, code: 'TEA', name: 'Tea', category: 'Drinks', pricePaise: 12000, stationId: o.kit })
  const h = await withTenant(o.id, async (tx) => (await tx.execute(sql`select rev from pos_menu_history where entity = 'item' and entity_id = ${m.tea} order by rev`)).rows as { rev: number }[])
  assert.deepEqual(h.map((r) => r.rev), [1, 2])
  const hist = await api.menuHistory(o.admin, { entity: 'item', id: m.tea })
  assert.equal(hist.length, 2)
})

test('only admin saves menu rows', async () => {
  const o = await pos()
  await assert.rejects(api.saveItem(o.managerA, { code: 'X', name: 'X', category: 'X', pricePaise: 1, stationId: o.kit }), (e) => code(e) === 'forbidden')
})

test('a bad station or template is refused', async () => {
  const o = await pos()
  await assert.rejects(api.saveItem(o.admin, { code: 'X', name: 'X', category: 'X', pricePaise: 1, stationId: crypto.randomUUID() }), (e) => code(e) === 'no_such_record')
  await assert.rejects(api.saveItem(o.admin, { code: 'X', name: 'X', category: 'X', pricePaise: 1, stationId: o.kit, taxTemplateId: crypto.randomUUID() }), (e) => code(e) === 'no_such_record')
})

test('getMenu hides inactive rows and shows rev', async () => {
  const o = await pos()
  const m = await menu(o)
  await api.saveItem(o.admin, { id: m.cola, code: 'COLA', name: 'Cola', category: 'Drinks', pricePaise: 5000, stationId: o.bar, active: false })
  const got = await api.getMenu(o.cashierA)
  const names = got.items.map((i: { name: string }) => i.name)
  assert.ok(names.includes('Tea') && !names.includes('Cola'))
  assert.ok(got.items.every((i: { rev: number }) => i.rev >= 1))
  const burger = got.items.find((i: { name: string }) => i.name === 'Burger')!
  assert.equal(burger?.variants.length, 2)
  assert.equal(burger?.groups[0]?.modifiers.length, 2)
})

test('a combo must add up to its price', async () => {
  const o = await pos()
  const m = await menu(o)
  await assert.rejects(api.saveCombo(o.admin, { code: 'BAD', name: 'Bad', pricePaise: 9999, components: [{ itemId: m.tea, qty: 1, sharePaise: 10000 }] }), (e) => code(e) === 'combo_allocation')
})

test('the item limit is enforced', async () => {
  const o = await pos()
  await authDb.execute(sql`insert into pos_menu_items (institution_id, outlet_id, code, name, category, price_paise, station_id)
    select ${o.id}, ${o.outletId}, 'I' || g, 'Item ' || g, 'Bulk', 100, ${o.kit} from generate_series(1, 200) g`)
  await assert.rejects(api.saveItem(o.admin, { code: 'ONE-TOO-MANY', name: 'X', category: 'X', pricePaise: 1, stationId: o.kit }), (e) => code(e) === 'limit_reached')
})
