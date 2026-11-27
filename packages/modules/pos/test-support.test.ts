import { after } from 'node:test'
import { randomUUID } from 'node:crypto'
import { inArray, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import type { PluginActor, Role } from '@campusos/module-framework'
import { loadIndiaPreset, updateSettings } from '@campusos/module-finance/api'

export type Actor = PluginActor & { institutionId: string; email: string; role: Role }
export type Base = Awaited<ReturnType<typeof base>>

const created: string[] = []
after(async () => { if (created.length) await authDb.delete(institutions).where(inArray(institutions.id, created)) })

/**
 * An institution with finance set up for a regular-GST cafe and one actor per
 * part: an administrator, the accounts office, two cashiers, two managers (the
 * POS appointments are made by `pos()` in setup-support, not here), an
 * unappointed colleague and a student.
 */
export async function base() {
  const slug = `pos-test-${randomUUID()}`
  const [institution] = await authDb.insert(institutions).values({ slug, name: 'POS test cafe', allowedEmailDomains: [`${slug}.test`] }).returning()
  const id = institution!.id
  created.push(id)
  const roles = ['institution_admin', 'accounts_staff', 'faculty', 'faculty', 'faculty', 'faculty', 'faculty', 'student'] as const
  const names = ['Admin', 'Accounts', 'CashierA', 'CashierB', 'ManagerA', 'ManagerB', 'Outsider', 'Student']
  const people = await authDb.insert(users).values(roles.map((role, i) => ({ role, institutionId: id, email: `${names[i]!.toLowerCase()}@${slug}.test`, name: names[i] }))).returning()
  const actor = (i: number): Actor => ({ id: people[i]!.id, role: roles[i]!, institutionId: id, email: people[i]!.email ?? '' })
  const [admin, accounts, cashierA, cashierB, managerA, managerB, outsider, student] = [0, 1, 2, 3, 4, 5, 6, 7].map(actor) as [Actor, Actor, Actor, Actor, Actor, Actor, Actor, Actor]
  await loadIndiaPreset(admin)
  await updateSettings(admin, { gstin: '29AABCU9603R1ZM', stateCode: '29', legalName: 'Test Cafe Pvt Ltd', address: '1 Test Road' })
  return { id, admin, accounts, cashierA, cashierB, managerA, managerB, outsider, student }
}

/** Until `n` sessions are waiting on a lock in a statement that matches. */
export async function waitingOn(pattern: string, n = 1) {
  const deadline = Date.now() + 10_000
  for (;;) {
    const r = await authDb.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where wait_event_type = 'Lock' and query ilike ${pattern}`)
    if (r.rows[0]!.n >= n) return
    if (Date.now() > deadline) throw new Error(`nobody is waiting on ${pattern}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** The database's clock, as text, for `actions`. */
export async function since() {
  const r = await authDb.execute<{ at: string }>(sql`select clock_timestamp()::text as at`)
  return r.rows[0]!.at
}

/** The module's audit actions from a moment on, in order. */
export async function actions(o: { id: string }, from: string) {
  const r = await authDb.execute<{ action: string }>(sql`
    select action from audit_log
     where institution_id = ${o.id} and module_id = 'pos' and at >= ${from}::timestamptz
     order by at, id`)
  return r.rows.map((x) => x.action)
}

/** Run as the application role for one tenant (RLS and triggers apply). */
export const as = <T>(id: string, fn: Parameters<typeof withTenant<T>>[1]) => withTenant(id, fn)

/** One raw row set for the schema tests: the owner connection, so no module code is involved. */
export async function rawOutlet(institutionId: string, userId: string) {
  const code = 'T' + randomUUID().slice(0, 6).toUpperCase().replace(/[^A-Z0-9]/g, '0')
  const one = async (q: ReturnType<typeof sql>) => (await authDb.execute<{ id: string }>(q)).rows[0]!.id
  const outlet = await one(sql`insert into pos_outlets (institution_id, code, name, series_prefix) values (${institutionId}, ${code}, 'Raw', ${code.slice(1, 3)}) returning id`)
  const register = await one(sql`insert into pos_registers (institution_id, outlet_id, code, name, series_code) values (${institutionId}, ${outlet}, 'R1', 'Till 1', 'A') returning id`)
  const register2 = await one(sql`insert into pos_registers (institution_id, outlet_id, code, name, series_code) values (${institutionId}, ${outlet}, 'R2', 'Till 2', 'B') returning id`)
  const floor = await one(sql`insert into pos_floors (institution_id, outlet_id, name) values (${institutionId}, ${outlet}, 'Main') returning id`)
  const table = await one(sql`insert into pos_tables (institution_id, outlet_id, floor_id, code) values (${institutionId}, ${outlet}, ${floor}, 'T1') returning id`)
  const station = await one(sql`insert into pos_stations (institution_id, outlet_id, code, name) values (${institutionId}, ${outlet}, 'KIT', 'Kitchen') returning id`)
  const session = await one(sql`insert into pos_sessions (institution_id, outlet_id, register_id, opened_by, business_date, opening_float_paise) values (${institutionId}, ${outlet}, ${register}, ${userId}, current_date, 0) returning id`)
  return { outlet, register, register2, floor, table, station, session }
}

export type Pos = Awaited<ReturnType<typeof pos>>

/** `base()` plus an outlet with two registers (A and B), appointments, a floor with tables T1 to T4 and stations KIT and BAR. */
export async function pos(over: Record<string, unknown> = {}) {
  const b = await base()
  const api = await import('./api')
  const templateId = await withTenant(b.id, async (tx) => ((await tx.execute(sql`select id from finance_tax_templates where name = 'GST 5%'`)).rows[0] as { id: string }).id)
  await api.saveOutlet(b.admin, { name: 'Test Cafe', code: 'CAFE', address: '1 Test Road', fsaiNo: '12345678901234', taxTemplateId: templateId, ...over })
  const registerB = (await api.saveRegister(b.admin, { code: 'R2', name: 'Till 2', seriesCode: 'B' })) as { id: string }
  for (const [u, capability] of [[b.cashierA, 'cashier'], [b.cashierB, 'cashier'], [b.managerA, 'manager'], [b.managerB, 'manager']] as const) {
    await api.appointStaff(b.admin, { userId: u.id, capability })
  }
  const floor = (await api.saveFloor(b.admin, { name: 'Main' })) as { id: string }
  const tables: Record<string, string> = {}
  for (const code of ['T1', 'T2', 'T3', 'T4']) tables[code] = ((await api.saveTable(b.admin, { floorId: floor.id, code })) as { id: string }).id
  const kit = ((await api.saveStation(b.admin, { code: 'KIT', name: 'Kitchen' })) as { id: string }).id
  const bar = ((await api.saveStation(b.admin, { code: 'BAR', name: 'Bar' })) as { id: string }).id
  const outlet = (await api.getOutlet(b.admin)).outlet
  const registers = (await api.getOutlet(b.admin)).registers
  const regA = registers.find((r) => r.code === 'R1')!.id
  return { ...b, templateId, outletId: outlet.id, regA, regB: registerB.id, floor: floor.id, tables, kit, bar }
}

export type Menu = Awaited<ReturnType<typeof menu>>

/** The fixture menu: Tea (plain, 10000), Burger with variants Small and Large and a Cheese modifier group, a Cola on the bar, and a combo of Burger Large and Cola. All GST 5%. */
export async function menu(o: Pos) {
  const api = await import('./api')
  const id = async (p: Promise<unknown>) => ((await p) as { id: string }).id
  const tea = await id(api.saveItem(o.admin, { code: 'TEA', name: 'Tea', category: 'Drinks', pricePaise: 10000, stationId: o.kit }))
  const cola = await id(api.saveItem(o.admin, { code: 'COLA', name: 'Cola', category: 'Drinks', pricePaise: 5000, stationId: o.bar }))
  const burger = await id(api.saveItem(o.admin, { code: 'BRG', name: 'Burger', category: 'Mains', pricePaise: 15000, stationId: o.kit }))
  const small = await id(api.saveVariant(o.admin, { itemId: burger, name: 'Small', pricePaise: 15000 }))
  const large = await id(api.saveVariant(o.admin, { itemId: burger, name: 'Large', pricePaise: 18000 }))
  const group = await id(api.saveGroup(o.admin, { name: 'Extras', minSelect: 0, maxSelect: 2 }))
  const cheese = await id(api.saveModifier(o.admin, { groupId: group, name: 'Cheese', deltaPaise: 2000 }))
  const egg = await id(api.saveModifier(o.admin, { groupId: group, name: 'Egg', deltaPaise: 1000 }))
  await api.linkGroups(o.admin, { itemId: burger, groupIds: [group] })
  const combo = await id(api.saveCombo(o.admin, { code: 'MEAL', name: 'Burger meal', pricePaise: 20000, components: [
    { itemId: burger, variantId: large, qty: 1, sharePaise: 16000 }, { itemId: cola, qty: 1, sharePaise: 4000 }] }))
  return { tea, cola, burger, small, large, group, cheese, egg, combo }
}

/** Open a register for an actor. */
export async function till(o: Pos, who: Actor, registerId: string, float = 0) {
  const api = await import('./api')
  return (await api.openSession(who, { registerId, openingFloatPaise: float })) as { id: string }
}

/** A takeaway order with the given items added; returns its id and latest version. */
export async function order(o: Pos, who: Actor, items: { itemId?: string; variantId?: string; comboId?: string; qty?: number; modifierIds?: string[] }[], channel: 'takeaway' | 'dine_in' = 'takeaway', tableId?: string) {
  const api = await import('./api')
  const made = (await api.openOrder(who, { channel, tableId })) as { id: string; version: number }
  let version = made.version
  for (const it of items) version = ((await api.addLine(who, { orderId: made.id, expectedVersion: version, qty: 1, ...it })) as { version: number }).version
  return { id: made.id, version }
}

/** A raw issued bill (owner connection) in a session, for tests of cash and counting that do not need the billing code. */
export async function rawBill(o: Pos, sessionId: string, registerId: string, v: { total: number; cash?: number; change?: number; method?: 'cash' | 'upi' }) {
  const n = Math.floor(Math.random() * 900000) + 100000
  const net = Math.round(v.total / 1.05)
  const id = crypto.randomUUID()
  const orderId = crypto.randomUUID()
  const checkoutId = crypto.randomUUID()
  const method = v.method ?? 'cash'
  await authDb.transaction(async (tx) => {
    await tx.execute(sql`insert into pos_orders (id, institution_id, outlet_id, channel, status, business_date, order_no, created_by, opened_session_id)
      values (${orderId}, ${o.id}, ${o.outletId}, 'takeaway', 'billed', current_date, ${n}, ${o.admin.id}, ${sessionId})`)
    await tx.execute(sql`insert into pos_checkouts (id, institution_id, outlet_id, order_id, order_version, session_id, register_id, total_paise, status, created_by, closed_at)
      values (${checkoutId}, ${o.id}, ${o.outletId}, ${orderId}, 2, ${sessionId}, ${registerId}, ${v.total}, 'completed', ${o.admin.id}, now())`)
    await tx.execute(sql`insert into pos_bills (id, institution_id, outlet_id, register_id, session_id, order_id, checkout_id, number, series_scope, seq, business_date, issued_by,
        channel, order_no, issuer_name, issuer_gstin, issuer_state_code, fssai_no, place_of_supply, net_paise, tax_paise, rounding_paise, total_paise, snapshot_hash)
      values (${id}, ${o.id}, ${o.outletId}, ${registerId}, ${sessionId}, ${orderId}, ${checkoutId}, ${'RAW-' + n}, 'x', ${n}, current_date, ${o.admin.id},
        'takeaway', ${n}, 'Raw', '29AABCU9603R1ZM', '29', '12345678901234', '29', ${net}, ${v.total - net}, 0, ${v.total}, ${'a'.repeat(64)})`)
    await tx.execute(sql`insert into pos_tenders (institution_id, outlet_id, bill_id, session_id, method, amount_paise, change_paise, reference, recorded_by, match_state)
      values (${o.id}, ${o.outletId}, ${id}, ${sessionId}, ${method}, ${v.cash ?? v.total}, ${v.change ?? 0}, ${method === 'cash' ? null : 'UPI' + n}, ${o.admin.id}, ${method === 'cash' ? 'na' : 'unmatched'})`)
  })
  return id
}

/** Begin checkout and issue the bill of an order with one tender set; defaults to paying the total in cash. */
export async function sell(o: Pos, who: Actor, ord: { id: string; version: number }, tenders?: { method: 'cash' | 'upi' | 'card'; amountPaise?: number; changePaise?: number; reference?: string }[]) {
  const api = await import('./api')
  const begun = (await api.beginCheckout(who, { orderId: ord.id, expectedVersion: ord.version })) as { checkoutId: string; totalPaise: number; version: number }
  const list = (tenders ?? [{ method: 'cash' as const }]).map((t) => ({ ...t, amountPaise: t.amountPaise ?? begun.totalPaise }))
  const bill = (await api.issueBill(who, { orderId: ord.id, expectedVersion: begun.version, checkoutId: begun.checkoutId, tenders: list })) as { billId: string; number: string; totalPaise: number; postingId: string; postingState?: string }
  return { ...bill, checkoutId: begun.checkoutId, version: begun.version }
}
