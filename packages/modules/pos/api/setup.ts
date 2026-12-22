import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { hasRole, ticked, type Role } from '@campusos/module-framework'
import { settingsWithin } from '@campusos/module-finance/api'
import { ADMIN, STAFF, capOf, fail, need, one, outletOf, rows, run, tenantOf, writeAudit, type Actor, type Tx } from './core'
import { withTenant } from '@campusos/db'

const optId = z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional())
const optText = (max: number) => z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(max).optional())
const money = (max: number) => z.coerce.number().int().min(0).max(max)

export const outletSchema = z.object({
  id: optId,
  name: z.string().trim().min(1).max(80),
  code: z.string().regex(/^[A-Z0-9]{2,8}$/),
  address: optText(200),
  fsaiNo: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^[0-9]{14}$/).optional()),
  seriesPrefix: z.string().regex(/^[A-Z0-9]{1,2}$/).default('PS'),
  taxTemplateId: z.uuid(),
  warehouseId: optId,
  costCenter: optText(80),
  cashAccountId: optId,
  upiAccountId: optId,
  cardAccountId: optId,
  approvalThresholdPaise: money(1e9).default(0),
  maxDiscountBp: z.coerce.number().int().min(0).max(10000).default(5000),
  billFooter: optText(120),
  taxProfile: z.enum(['regular_5_no_itc', 'regular_18_specified']).default('regular_5_no_itc'),
  loyaltyEnabled: z.preprocess(ticked, z.boolean()).default(false),
  earnPointsPer100Rupees: z.coerce.number().int().min(0).max(100).default(1),
  redeemValuePaise: z.coerce.number().int().min(1).max(10000).default(100),
  minRedeemPoints: z.coerce.number().int().min(1).max(10000).default(10),
  maxRedeemBp: z.coerce.number().int().min(0).max(10000).default(5000),
  pointsExpiryDays: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().int().min(30).max(3650).optional()),
}).meta({ id: 'PosOutlet' })

const LIMITS = { registers: 8, items: 200, groups: 40, tables: 60 }
export { LIMITS }

async function exists(tx: Tx, table: string, column: string, id: string | undefined) {
  if (!id) return
  const r = await one(tx, sql.raw(`select 1 as x from ${table} where ${column} = '${id}'`))
  if (!r) fail('no_such_record')
}

export async function saveOutlet(actor: Actor, input: unknown) {
  return run(actor, outletSchema, input, async (tx, d, tenant) => {
    if ((await capOf(tx, actor)) !== 'admin') fail('forbidden')
    await exists(tx, 'finance_tax_templates', 'id', d.taxTemplateId)
    await exists(tx, 'finance_warehouses', 'id', d.warehouseId)
    await exists(tx, 'finance_accounts', 'id', d.cashAccountId)
    await exists(tx, 'finance_accounts', 'id', d.upiAccountId)
    await exists(tx, 'finance_accounts', 'id', d.cardAccountId)
    if (d.costCenter) {
      if (!(await one(tx, sql`select 1 as x from finance_cost_centers where code = ${d.costCenter}`))) fail('no_such_record')
    }
    const cur = await one<{ id: string }>(tx, sql`select id from pos_outlets limit 1`)
    let id: string
    if (!cur) {
      const made = await one<{ id: string }>(tx, sql`insert into pos_outlets (institution_id, code, name, address, fssai_no, series_prefix, tax_profile, tax_template_id, warehouse_id, cost_center,
          cash_account_id, upi_account_id, card_account_id, approval_threshold_paise, max_discount_bp, bill_footer, loyalty_enabled, earn_points_per_100_rupees, redeem_value_paise, min_redeem_points, max_redeem_bp, points_expiry_days)
        values (${tenant}, ${d.code}, ${d.name}, ${d.address ?? null}, ${d.fsaiNo ?? null}, ${d.seriesPrefix}, ${d.taxProfile}, ${d.taxTemplateId}, ${d.warehouseId ?? null}, ${d.costCenter ?? null},
          ${d.cashAccountId ?? null}, ${d.upiAccountId ?? null}, ${d.cardAccountId ?? null}, ${d.approvalThresholdPaise}, ${d.maxDiscountBp}, ${d.billFooter ?? null}, ${d.loyaltyEnabled}, ${d.earnPointsPer100Rupees},
          ${d.redeemValuePaise}, ${d.minRedeemPoints}, ${d.maxRedeemBp}, ${d.pointsExpiryDays ?? null}) returning id`)
      id = made!.id
      await tx.execute(sql`insert into pos_registers (institution_id, outlet_id, code, name, series_code) values (${tenant}, ${id}, 'R1', 'Till 1', 'A')`)
      const settings = await settingsWithin(tx, tenant)
      const party = await one<{ id: string }>(tx, sql`insert into finance_parties (institution_id, code, name, is_customer, gst_category, state_code)
        values (${tenant}, ${'POS-' + d.code}, ${d.name + ' walk-in customers'}, true, 'unregistered', ${settings.stateCode ?? null}) returning id`)
      await tx.execute(sql`update pos_outlets set walkin_party_id = ${party!.id} where id = ${id}`)
    } else {
      if (!d.id) fail('outlet_exists')
      if (d.id !== cur.id) fail('no_such_record')
      id = cur.id
      const billed = await one(tx, sql`select 1 as x from pos_bills limit 1`)
      const prefix = await one<{ series_prefix: string }>(tx, sql`select series_prefix from pos_outlets where id = ${id}`)
      if (billed && prefix!.series_prefix !== d.seriesPrefix) fail('bad_state')
      await tx.execute(sql`update pos_outlets set code = ${d.code}, name = ${d.name}, address = ${d.address ?? null}, fssai_no = ${d.fsaiNo ?? null}, series_prefix = ${d.seriesPrefix},
        tax_profile = ${d.taxProfile}, tax_template_id = ${d.taxTemplateId}, warehouse_id = ${d.warehouseId ?? null}, cost_center = ${d.costCenter ?? null},
        cash_account_id = ${d.cashAccountId ?? null}, upi_account_id = ${d.upiAccountId ?? null}, card_account_id = ${d.cardAccountId ?? null},
        approval_threshold_paise = ${d.approvalThresholdPaise}, max_discount_bp = ${d.maxDiscountBp}, bill_footer = ${d.billFooter ?? null}, loyalty_enabled = ${d.loyaltyEnabled},
        earn_points_per_100_rupees = ${d.earnPointsPer100Rupees}, redeem_value_paise = ${d.redeemValuePaise}, min_redeem_points = ${d.minRedeemPoints},
        max_redeem_bp = ${d.maxRedeemBp}, points_expiry_days = ${d.pointsExpiryDays ?? null} where id = ${id}`)
    }
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_outlets', id, null)
    return { id, notice: 'Outlet saved.' }
  })
}

export const registerSchema = z.object({
  registerId: optId,
  code: z.string().regex(/^[A-Z0-9]{1,8}$/),
  name: z.string().trim().min(1).max(40),
  seriesCode: z.string().regex(/^[A-Z0-9]$/),
  active: z.preprocess(ticked, z.boolean()).default(true),
}).meta({ id: 'PosRegister' })

export async function saveRegister(actor: Actor, input: unknown) {
  return run(actor, registerSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    const dup = await one<{ id: string }>(tx, sql`select id from pos_registers where outlet_id = ${outlet.id} and series_code = ${d.seriesCode}`)
    if (dup && dup.id !== d.registerId) fail('register_series_taken')
    const same = await one<{ id: string }>(tx, sql`select id from pos_registers where outlet_id = ${outlet.id} and code = ${d.code}`)
    if (same && same.id !== d.registerId) fail('register_code_taken')
    let id = d.registerId
    if (!id) {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_registers where outlet_id = ${outlet.id}`)
      if (n!.n >= LIMITS.registers) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_registers (institution_id, outlet_id, code, name, series_code) values (${tenant}, ${outlet.id}, ${d.code}, ${d.name}, ${d.seriesCode}) returning id`))!.id
    } else {
      const cur = await one<{ series_code: string }>(tx, sql`select series_code from pos_registers where id = ${id} for update`)
      if (!cur) fail('no_such_record')
      if (cur!.series_code !== d.seriesCode && (await one(tx, sql`select 1 as x from pos_bills where register_id = ${id} limit 1`))) fail('bad_state')
      if (!d.active && (await one(tx, sql`select 1 as x from pos_sessions where register_id = ${id} and status in ('open','counting')`))) fail('bad_state')
      await tx.execute(sql`update pos_registers set code = ${d.code}, name = ${d.name}, series_code = ${d.seriesCode}, active = ${d.active} where id = ${id}`)
    }
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_registers', id!, null)
    return { id, notice: 'Register saved.' }
  })
}

export const appointSchema = z.object({ userId: z.string().min(1).max(64), capability: z.enum(['cashier', 'manager']) }).meta({ id: 'PosAppoint' })
export const removeStaffSchema = z.object({ userId: z.string().min(1).max(64) }).meta({ id: 'PosRemoveStaff' })

export async function appointStaff(actor: Actor, input: unknown) {
  return run(actor, appointSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    if (d.userId === actor.id) fail('appoint_self')
    const u = await one<{ role: string; erased_at: string | null }>(tx, sql`select role, erased_at from users where id = ${d.userId}`)
    if (!u) fail('no_such_record')
    if (u!.erased_at || !hasRole(u!.role as never, STAFF)) fail('not_staff')
    if (hasRole(u!.role as never, ADMIN)) fail('admin_appointment')
    if (await one(tx, sql`select 1 as x from pos_staff where outlet_id = ${outlet.id} and user_id = ${d.userId} and capability = ${d.capability}`)) fail('already_appointed')
    await tx.execute(sql`insert into pos_staff (institution_id, outlet_id, user_id, capability, appointed_by) values (${tenant}, ${outlet.id}, ${d.userId}, ${d.capability}, ${actor.id})
      on conflict (institution_id, outlet_id, user_id) do update set capability = excluded.capability, appointed_by = excluded.appointed_by, appointed_at = now()`)
    await writeAudit(tx, actor, 'pos.staff_appointed', 'pos_staff', d.userId, null, { capability: d.capability })
    return { notice: 'Appointed.' }
  })
}

export async function removeStaff(actor: Actor, input: unknown) {
  return run(actor, removeStaffSchema, input, async (tx, d) => {
    await need(tx, actor, 'admin')
    await tx.execute(sql`delete from pos_staff where user_id = ${d.userId}`)
    await writeAudit(tx, actor, 'pos.staff_removed', 'pos_staff', d.userId, null)
    return { notice: 'Removed.' }
  })
}

export const floorSchema = z.object({ id: optId, name: z.string().trim().min(1).max(40), position: z.coerce.number().int().min(0).max(999).default(0), active: z.preprocess(ticked, z.boolean()).default(true) }).meta({ id: 'PosFloor' })
export const tableSchema = z.object({ id: optId, floorId: z.uuid(), code: z.string().trim().min(1).max(8), seats: z.coerce.number().int().min(1).max(40).default(2), active: z.preprocess(ticked, z.boolean()).default(true) }).meta({ id: 'PosTable' })
export const stationSchema = z.object({ id: optId, code: z.string().regex(/^[A-Z0-9]{1,8}$/), name: z.string().trim().min(1).max(40), active: z.preprocess(ticked, z.boolean()).default(true) }).meta({ id: 'PosStation' })

export async function saveFloor(actor: Actor, input: unknown) {
  return run(actor, floorSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    let id = d.id
    if (id) await tx.execute(sql`update pos_floors set name = ${d.name}, position = ${d.position}, active = ${d.active} where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_floors (institution_id, outlet_id, name, position, active) values (${tenant}, ${outlet.id}, ${d.name}, ${d.position}, ${d.active}) returning id`))!.id
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_floors', id!, null)
    return { id, notice: 'Floor saved.' }
  })
}

export async function saveTable(actor: Actor, input: unknown) {
  return run(actor, tableSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    await exists(tx, 'pos_floors', 'id', d.floorId)
    let id = d.id
    if (id) await tx.execute(sql`update pos_tables set floor_id = ${d.floorId}, code = ${d.code}, seats = ${d.seats}, active = ${d.active} where id = ${id}`)
    else {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_tables`)
      if (n!.n >= LIMITS.tables) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_tables (institution_id, outlet_id, floor_id, code, seats, active) values (${tenant}, ${outlet.id}, ${d.floorId}, ${d.code}, ${d.seats}, ${d.active}) returning id`))!.id
    }
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_tables', id!, null)
    return { id, notice: 'Table saved.' }
  })
}

export async function saveStation(actor: Actor, input: unknown) {
  return run(actor, stationSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    let id = d.id
    if (id) await tx.execute(sql`update pos_stations set code = ${d.code}, name = ${d.name}, active = ${d.active} where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_stations (institution_id, outlet_id, code, name, active) values (${tenant}, ${outlet.id}, ${d.code}, ${d.name}, ${d.active}) returning id`))!.id
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_stations', id!, null)
    return { id, notice: 'Station saved.' }
  })
}

/** Who can be appointed: staff of the institution who are not administrators. */
export async function staffChoices(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    if ((await capOf(tx, actor)) !== 'admin') fail('forbidden')
    const people = await rows<{ id: string; name: string | null; email: string | null; role: Role }>(tx,
      sql`select id, name, email, role from users where institution_id = ${tenant} and erased_at is null order by name, email`)
    return people.filter((p) => hasRole(p.role, STAFF) && !hasRole(p.role, ADMIN))
  })
}

/** The outlet, its registers and what the caller is. Any appointed user or the accounts office. */
export async function getOutlet(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const cap = await capOf(tx, actor)
    if (!cap) fail(hasRole(actor.role, STAFF) ? 'not_appointed' : 'forbidden')
    const outlet = await outletOf(tx)
    if (!outlet) return fail('no_outlet')
    const registers = await rows<{ id: string; code: string; name: string; seriesCode: string; active: boolean }>(tx, sql`select id, code, name, series_code as "seriesCode", active from pos_registers order by code`)
    const settings = await settingsWithin(tx, tenant)
    return { outlet, registers, myCapability: cap, timeZone: settings.timeZone ?? 'Asia/Kolkata', smtp: false }
  })
}

export async function getLayout(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await need(tx, actor, 'any')
    const floors = await rows(tx, sql`select id, name, position, active from pos_floors order by position, name`)
    const tables = await rows(tx, sql`select t.id, t.code, t.seats, t.active, t.floor_id as "floorId",
        case when o.id is null then null else jsonb_build_object('orderId', o.id, 'orderNo', o.order_no, 'status', o.status, 'registerCode', r.code) end as occupied
      from pos_tables t
      left join pos_orders o on o.table_id = t.id and o.status in ('open','held','paying')
      left join pos_sessions s on s.id = o.opened_session_id left join pos_registers r on r.id = s.register_id
      order by t.code`)
    const stations = await rows(tx, sql`select id, code, name, active from pos_stations order by code`)
    return { floors, tables, stations }
  })
}

export async function listStaff(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await need(tx, actor, 'admin')
    return rows(tx, sql`select s.user_id as "userId", u.name, u.email, s.capability, s.appointed_at as "appointedAt" from pos_staff s join users u on u.id = s.user_id order by u.name`)
  })
}
