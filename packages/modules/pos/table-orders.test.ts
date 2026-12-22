import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { authDb, withTenant } from '@campusos/db'
import { updateSettings } from '@campusos/module-finance/api'
import * as api from './api'
import { jobs } from './jobs'
import { menu, order, pos, till } from './test-support.test'

const is = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const q = async <T>(query: ReturnType<typeof sql>) => (await authDb.execute(query)).rows as T[]
const dbCode = (e: unknown) => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as never) if (x.code && /^\d{5}$/.test(x.code)) return x.code
  return undefined
}

async function ready() {
  const o = await pos()
  const m = await menu(o)
  await api.saveOutlet(o.admin, { id: o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: o.templateId, qrOrdering: true })
  const qr = (await api.rotateQr(o.managerA, { tableId: o.tables.T1 })) as { token: string; tableCode: string }
  return { o, m, token: qr.token, tableCode: qr.tableCode }
}
type Ready = Awaited<ReturnType<typeof ready>>
const pub = <T>(r: Ready, fn: (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => Promise<T>) => withTenant(r.o.id, fn)
const menuFor = (r: Ready, token = r.token) => pub(r, (tx) => api.tablePublic.menuFor(tx, token))
const place = (r: Ready, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) => pub(r, (tx) => api.tablePublic.place(tx, r.token, { lines, ...extra }))
const status = (r: Ready, ref: string) => pub(r, (tx) => api.tablePublic.status(tx, ref))
const tea = (r: Ready) => ({ itemId: r.m.tea, variantId: null, modifierIds: [], qty: 1 })
const pending = async (r: Ready) => (await api.listTableOrders(r.o.cashierA, {})) as unknown as { id: string; tableCode: string; guestName: string | null; lines: { name: string; qty: number }[] }[]

test('rotate gives a working token once', async () => {
  const r = await ready()
  assert.match(r.token, /^[A-Za-z0-9_-]{22}$/)
  assert.equal(r.tableCode, 'T1')
  const [t] = await q<{ h: string }>(sql`select qr_token_hash as h from pos_tables where id = ${r.o.tables.T1}`)
  assert.equal(t!.h, createHash('sha256').update(r.token).digest('hex'))
  assert.ok(await menuFor(r))
  await assert.rejects(api.rotateQr(r.o.cashierA, { tableId: r.o.tables.T1 }), is('not_manager'))
  await api.rotateQr(r.o.managerA, { tableId: r.o.tables.T1 })
  assert.equal(await menuFor(r), null)
})

test('QR off hides the menu and refuses an order', async () => {
  const r = await ready()
  await q(sql`update pos_outlets set qr_ordering = false where id = ${r.o.outletId}`)
  assert.equal(await menuFor(r), null)
  await assert.rejects(place(r, [tea(r)]), is('qr_off'))
})

test('the public menu shows only what it should', async () => {
  const r = await ready()
  await api.saveItem(r.o.admin, { id: r.m.tea, code: 'TEA', name: 'Tea', category: 'Drinks', pricePaise: 10000, stationId: r.o.kit, description: 'Masala tea', diet: 'veg' })
  await api.setAvailability(r.o.managerA, { itemId: r.m.cola, available: false })
  const got = (await menuFor(r))!
  assert.deepEqual(Object.keys(got).sort(), ['items', 'name', 'pricesIncludeTax', 'tableCode'])
  assert.deepEqual(got.items.map((i) => i.name).sort(), ['Burger', 'Tea'])
  for (const i of got.items) {
    assert.deepEqual(Object.keys(i).sort(), ['category', 'description', 'diet', 'groups', 'id', 'name', 'pricePaise', 'rev', 'variants'])
    for (const v of i.variants) assert.deepEqual(Object.keys(v).sort(), ['id', 'name', 'pricePaise'])
    for (const g of i.groups) {
      assert.deepEqual(Object.keys(g).sort(), ['id', 'maxSelect', 'minSelect', 'modifiers', 'name'])
      for (const x of g.modifiers) assert.deepEqual(Object.keys(x).sort(), ['deltaPaise', 'id', 'name'])
    }
  }
  const one = got.items.find((i) => i.name === 'Tea')!
  assert.deepEqual([one.description, one.diet], ['Masala tea', 'veg'])
})

test('a guest order waits for staff', async () => {
  const r = await ready()
  const { ref } = await place(r, [tea(r)], { guestName: 'Asha' })
  assert.deepEqual(await status(r, ref), { status: 'pending', rejectReason: null, lineCount: 1 })
  assert.equal(await status(r, 'x'.repeat(22)), null)
  assert.equal((await q(sql`select 1 from pos_orders where institution_id = ${r.o.id}`)).length, 0)
  const [waiting] = await pending(r)
  assert.deepEqual([waiting!.tableCode, waiting!.guestName, waiting!.lines[0]!.name, waiting!.lines[0]!.qty], ['T1', 'Asha', 'Tea', 1])
  await assert.rejects(place(r, [{ ...tea(r), itemId: r.m.burger }]), is('need_variant'))
  await assert.rejects(place(r, [{ ...tea(r), itemId: randomUUID() }]), is('item_unavailable'))
})

test('the fourth pending order of a table is refused', async () => {
  const r = await ready()
  for (let i = 0; i < 3; i++) await place(r, [tea(r)])
  await assert.rejects(place(r, [tea(r)]), is('too_many_pending'))
})

test('accept adds the lines to the table order and sends the ticket', async () => {
  const r = await ready()
  const { ref } = await place(r, [tea(r)])
  const [waiting] = await pending(r)
  await assert.rejects(api.acceptTableOrder(r.o.cashierA, { tableOrderId: waiting!.id }), is('no_session'))
  await till(r.o, r.o.cashierA, r.o.regA)
  const done = (await api.acceptTableOrder(r.o.cashierA, { tableOrderId: waiting!.id })) as { id: string }
  const lines = await q<{ t: string; by: string; sent: boolean }>(sql`select table_order_id as t, created_by as by, kot_sent as sent from pos_order_lines where order_id = ${done.id}`)
  assert.deepEqual(lines, [{ t: waiting!.id, by: r.o.cashierA.id, sent: true }])
  const feed = await api.getKds(r.o.cashierA)
  assert.deepEqual([feed.kots.length, feed.kots[0]!.source], [1, 'qr'])
  assert.equal((await status(r, ref))!.status, 'accepted')
  await assert.rejects(api.acceptTableOrder(r.o.cashierA, { tableOrderId: waiting!.id }), is('bad_state'))
  // A second guest order joins the order the table already has; a held order takes nothing.
  await place(r, [tea(r)])
  const [again] = await pending(r)
  const [row] = await q<{ version: number }>(sql`select version from pos_orders where id = ${done.id}`)
  await api.holdOrder(r.o.cashierA, { orderId: done.id, expectedVersion: row!.version })
  await assert.rejects(api.acceptTableOrder(r.o.cashierA, { tableOrderId: again!.id }), is('bad_state'))
  await api.reopenOrder(r.o.cashierA, { orderId: done.id, expectedVersion: row!.version + 1 })
  const second = (await api.acceptTableOrder(r.o.cashierA, { tableOrderId: again!.id, sendKot: false })) as { id: string }
  assert.equal(second.id, done.id)
  assert.equal((await api.getKds(r.o.cashierA)).kots.length, 1)
})

test('a changed menu blocks accept', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  const burger = { itemId: r.m.burger, variantId: r.m.large, modifierIds: [r.m.cheese], qty: 1 }
  const changes: [Record<string, unknown>, () => Promise<unknown>][] = [
    [tea(r), () => api.saveItem(r.o.admin, { id: r.m.tea, code: 'TEA', name: 'Tea', category: 'Drinks', pricePaise: 11000, stationId: r.o.kit })],
    [burger, () => api.saveVariant(r.o.admin, { id: r.m.large, itemId: r.m.burger, name: 'Large', pricePaise: 19000 })],
    [burger, () => api.saveModifier(r.o.admin, { id: r.m.cheese, groupId: r.m.group, name: 'Cheese', deltaPaise: 2500 })],
    [burger, () => api.saveModifier(r.o.admin, { id: r.m.cheese, groupId: r.m.group, name: 'Cheese', deltaPaise: 2500, active: false })],
    [tea(r), () => api.setAvailability(r.o.managerA, { itemId: r.m.tea, available: false })],
  ]
  for (const [i, [line, change]] of changes.entries()) {
    await place(r, [line])
    const [waiting] = await pending(r)
    await change()
    await assert.rejects(api.acceptTableOrder(r.o.cashierA, { tableOrderId: waiting!.id }), is('menu_changed'), `change ${i}`)
    assert.equal((await pending(r)).length, 1)
    await api.rejectTableOrder(r.o.cashierA, { tableOrderId: waiting!.id, reason: 'menu changed' })
  }
  assert.equal((await q(sql`select 1 from pos_orders where institution_id = ${r.o.id}`)).length, 0)
})

test('reject tells the guest why', async () => {
  const r = await ready()
  const { ref } = await place(r, [tea(r)])
  const [waiting] = await pending(r)
  await api.rejectTableOrder(r.o.cashierA, { tableOrderId: waiting!.id, reason: 'kitchen is closed' })
  assert.deepEqual(await status(r, ref), { status: 'rejected', rejectReason: 'kitchen is closed', lineCount: 1 })
})

/** A staging row of a given age, inserted by the owner: the guard forbids changing the time afterwards. */
async function aged(r: Ready, age: string, state: 'pending' | 'rejected' | 'accepted', orderId: string | null = null) {
  const decided = state === 'pending' ? null : r.o.cashierA.id
  const [row] = await q<{ id: string }>(sql`insert into pos_table_orders (institution_id, outlet_id, table_id, status, lines, guest_name, ref_hash, order_id, decided_by, reject_reason, created_at)
    values (${r.o.id}, ${r.o.outletId}, ${r.o.tables.T2}, ${state}, '[{"itemId":"x","qty":1}]'::jsonb, 'Asha', ${createHash('sha256').update(randomUUID()).digest('hex')}, ${orderId}, ${decided},
      ${state === 'rejected' ? 'no stock' : null}, now() - ${age}::interval) returning id`)
  return row!.id
}
const row = async (id: string) => (await q<{ status: string; guest: string | null }>(sql`select status, guest_name as guest from pos_table_orders where id = ${id}`))[0]

test('the job expires an order nobody answered for 30 minutes', async () => {
  const r = await ready()
  const old = await aged(r, '31 minutes', 'pending')
  const fresh = await aged(r, '29 minutes', 'pending')
  const job = jobs.find((j) => j.kind === 'pos.table-orders-expire')!
  await withTenant(r.o.id, (tx) => job.run(r.o.admin, tx, {}))
  assert.deepEqual([(await row(old))!.status, (await row(fresh))!.status], ['expired', 'pending'])
})

test('purge clears the guest name after 30 days and deletes unaccepted rows after 90', async () => {
  const r = await ready()
  await till(r.o, r.o.cashierA, r.o.regA)
  const ord = await order(r.o, r.o.cashierA, [{ itemId: r.m.tea }])
  const named = await aged(r, '31 days', 'rejected')
  const gone = await aged(r, '91 days', 'rejected')
  const kept = await aged(r, '91 days', 'accepted', ord.id)
  await q(sql`update pos_order_lines set table_order_id = ${kept} where order_id = ${ord.id}`)
  const result = (await q<{ j: Record<string, number> }>(sql`select dpdp_retention.purge_pos(${r.o.id}::uuid) as j`))[0]!.j
  assert.ok(Number(result.pos_table_orders) >= 3)
  assert.equal((await row(named))!.guest, null)
  assert.equal(await row(gone), undefined)
  assert.equal((await row(kept))!.guest, null)
})

test('the staging row cannot be rewritten', async () => {
  const r = await ready()
  await place(r, [tea(r)])
  await assert.rejects(pub(r, (tx) => tx.execute(sql`update pos_table_orders set lines = '[{}]'::jsonb`)), (e) => dbCode(e) === '23514')
  await assert.rejects(pub(r, (tx) => tx.execute(sql`delete from pos_table_orders`)), (e) => dbCode(e) === '23514')
})

test('another tenant sees neither the rows nor the table of a token', async () => {
  const r = await ready()
  await place(r, [tea(r)])
  const other = await pos()
  assert.equal(await withTenant(other.id, (tx) => api.tablePublic.menuFor(tx, r.token)), null)
  assert.equal((await withTenant(other.id, (tx) => tx.execute(sql`select 1 from pos_table_orders`))).rows.length, 0)
  assert.equal((await api.listTableOrders(other.admin, {}) as unknown[]).length, 0)
})

test('the price mode cannot change while a guest order waits (NEW-1458)', async () => {
  const r = await ready()
  await place(r, [tea(r)])
  const save = () => api.saveOutlet(r.o.admin, { id: r.o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: r.o.templateId, qrOrdering: true, pricesIncludeTax: true })
  await assert.rejects(save(), is('bad_state'))
  const [waiting] = await pending(r)
  await api.rejectTableOrder(r.o.cashierA, { tableOrderId: waiting!.id, reason: 'kitchen is closed' })
  await save()
})

test('control characters in guest text are refused (NEW-1459)', async () => {
  const r = await ready()
  for (const bad of ['a\u0000b', '\u001b@cut', '\u001dV0', 'two\nlines', 'del\u007f', 'a\ud800b']) {
    const invalid = (e: unknown) => (e as Error).name === 'ZodError'
    await assert.rejects(place(r, [tea(r)], { guestName: bad }), invalid, `name ${JSON.stringify(bad)}`)
    await assert.rejects(place(r, [{ ...tea(r), note: bad }]), invalid, `note ${JSON.stringify(bad)}`)
  }
})

test('guest text in any script is kept (NEW-1459)', async () => {
  const r = await ready()
  await place(r, [{ ...tea(r), note: 'कम चीनी 🌶' }], { guestName: 'आशा 😀' })
})

test('a guest order under way holds back a change of the price mode (NEW-1474)', async () => {
  const r = await ready()
  await updateSettings(r.o.admin, { roundInvoices: true })
  let placed = () => {}
  let release = () => {}
  const isPlaced = new Promise<void>((done) => { placed = done })
  const held = new Promise<void>((done) => { release = done })
  const guest = pub(r, async (tx) => {
    await api.tablePublic.place(tx, r.token, { lines: [tea(r)] })
    placed()
    await held
  })
  await isPlaced
  const save = api.saveOutlet(r.o.admin, { id: r.o.outletId, name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: r.o.templateId, qrOrdering: true, pricesIncludeTax: true })
  save.catch(() => {})
  await new Promise((done) => setTimeout(done, 500))
  release()
  await guest
  await assert.rejects(save, is('bad_state'))
})

test('every waiting guest order is listed, oldest first (NEW-1460)', async () => {
  const r = await ready()
  const made: string[] = []
  for (let i = 54; i > 0; i--) made.push(await aged(r, `${i * 20} seconds`, 'pending'))
  assert.deepEqual((await pending(r)).map((x) => x.id), made)
})
