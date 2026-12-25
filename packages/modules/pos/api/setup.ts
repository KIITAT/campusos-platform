import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { hasRole, ticked, type Role } from '@campusos/module-framework'
import { settingsWithin } from '@campusos/module-finance/api'
import { ADMIN, STAFF, fail, gate, need, needAt, one, outletHint, outletIdOf, outletsOf, rows, run, sha256, tenantOf, writeAudit, type Actor, type Tx } from './core'
import { newToken } from './table-orders'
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
  active: z.preprocess(ticked, z.boolean()).default(true),
  pricesIncludeTax: z.preprocess(ticked, z.boolean()).default(false),
  kdsWarnMinutes: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(120).default(10)),
  kdsLateMinutes: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(2).max(240).default(20)),
  qrOrdering: z.preprocess(ticked, z.boolean()).default(false),
  // Left out, it stays as it is (NEW-2182): an API caller that does not know of it must not switch offline billing off.
  offlineEnabled: z.preprocess(ticked, z.boolean()).optional(),
  cogsAccountId: optId,
  wastageAccountId: optId,
}).refine((d) => d.kdsLateMinutes > d.kdsWarnMinutes, 'late must be after warn').meta({ id: 'PosOutlet' })

const LIMITS = { outlets: 20, registers: 8, items: 200, groups: 40, tables: 60 }
export { LIMITS }

async function exists(tx: Tx, table: string, column: string, id: string | undefined) {
  if (!id) return
  const r = await one(tx, sql.raw(`select 1 as x from ${table} where ${column} = '${id}'`))
  if (!r) fail('no_such_record')
}

export async function saveOutlet(actor: Actor, input: unknown) {
  return run(actor, outletSchema, input, async (tx, d, tenant) => {
    if (!hasRole(actor.role, ADMIN)) fail('forbidden')
    await exists(tx, 'finance_tax_templates', 'id', d.taxTemplateId)
    await exists(tx, 'finance_warehouses', 'id', d.warehouseId)
    await exists(tx, 'finance_accounts', 'id', d.cashAccountId)
    await exists(tx, 'finance_accounts', 'id', d.upiAccountId)
    await exists(tx, 'finance_accounts', 'id', d.cardAccountId)
    await exists(tx, 'finance_accounts', 'id', d.cogsAccountId)
    await exists(tx, 'finance_accounts', 'id', d.wastageAccountId)
    if (d.costCenter) {
      if (!(await one(tx, sql`select 1 as x from finance_cost_centers where code = ${d.costCenter}`))) fail('no_such_record')
    }
    // One writer at a time, so two saves cannot pass the limit or the prefix check together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'pos-outlet:' + tenant}, 0))`)
    if (d.id && !(await one(tx, sql`select 1 as x from pos_outlets where id = ${d.id}`))) fail('no_such_record')
    const self = d.id ?? '00000000-0000-0000-0000-000000000000'
    if (await one(tx, sql`select 1 as x from pos_outlets where series_prefix = ${d.seriesPrefix} and id <> ${self}`)) fail('prefix_taken')
    if (await one(tx, sql`select 1 as x from pos_outlets where code = ${d.code} and id <> ${self}`)) fail('code_taken')
    if (d.active && !(await one(tx, sql`select 1 as x from pos_outlets where id = ${self} and active`))) {
      if ((await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_outlets where active`))!.n >= LIMITS.outlets) fail('limit_reached')
    }
    // D2335: the price mode changes only between orders, and turning it on needs rounded invoices and whole-rupee prices.
    const was = d.id ? (await one<{ incl: boolean }>(tx, sql`select prices_include_tax as incl from pos_outlets where id = ${d.id} for update`))!.incl : false
    if (d.id && was !== d.pricesIncludeTax && (await one(tx, sql`select 1 as x from pos_orders where outlet_id = ${d.id} and status in ('open','held','paying')
      union all select 1 from pos_table_orders where outlet_id = ${d.id} and status = 'pending' limit 1`))) fail('bad_state')
    if (d.pricesIncludeTax && !was) {
      if (!(await settingsWithin(tx, tenant)).roundInvoices) fail('inclusive_needs_rounding')
      if (d.id && (await hasPaise(tx, d.id))) fail('whole_rupees')
    }
    let id: string
    if (!d.id) {
      const made = await one<{ id: string }>(tx, sql`insert into pos_outlets (institution_id, code, name, address, fssai_no, series_prefix, tax_profile, tax_template_id, warehouse_id, cost_center,
          cash_account_id, upi_account_id, card_account_id, approval_threshold_paise, max_discount_bp, bill_footer, loyalty_enabled, earn_points_per_100_rupees, redeem_value_paise, min_redeem_points, max_redeem_bp, points_expiry_days, active, prices_include_tax, kds_warn_minutes, kds_late_minutes, qr_ordering, offline_enabled, cogs_account_id, wastage_account_id)
        values (${tenant}, ${d.code}, ${d.name}, ${d.address ?? null}, ${d.fsaiNo ?? null}, ${d.seriesPrefix}, ${d.taxProfile}, ${d.taxTemplateId}, ${d.warehouseId ?? null}, ${d.costCenter ?? null},
          ${d.cashAccountId ?? null}, ${d.upiAccountId ?? null}, ${d.cardAccountId ?? null}, ${d.approvalThresholdPaise}, ${d.maxDiscountBp}, ${d.billFooter ?? null}, ${d.loyaltyEnabled}, ${d.earnPointsPer100Rupees},
          ${d.redeemValuePaise}, ${d.minRedeemPoints}, ${d.maxRedeemBp}, ${d.pointsExpiryDays ?? null}, ${d.active}, ${d.pricesIncludeTax}, ${d.kdsWarnMinutes}, ${d.kdsLateMinutes}, ${d.qrOrdering}, ${d.offlineEnabled ?? false}, ${d.cogsAccountId ?? null}, ${d.wastageAccountId ?? null}) returning id`)
      id = made!.id
      await tx.execute(sql`insert into pos_registers (institution_id, outlet_id, code, name, series_code) values (${tenant}, ${id}, 'R1', 'Till 1', 'A')`)
      const settings = await settingsWithin(tx, tenant)
      const party = await one<{ id: string }>(tx, sql`insert into finance_parties (institution_id, code, name, is_customer, gst_category, state_code)
        values (${tenant}, ${'POS-' + d.code}, ${d.name + ' walk-in customers'}, true, 'unregistered', ${settings.stateCode ?? null}) returning id`)
      await tx.execute(sql`update pos_outlets set walkin_party_id = ${party!.id} where id = ${id}`)
    } else {
      id = d.id
      if (!d.active && (await one(tx, sql`select 1 as x from pos_sessions where outlet_id = ${id} and status in ('open','counting') limit 1`))) fail('bad_state')
      // A lease too: the server does not know of the bills a desktop has not sent yet, and their number is built from these (NEW-2090).
      const billed = await one(tx, sql`select 1 as x where exists (select 1 from pos_bills where outlet_id = ${id}) or exists (select 1 from pos_offline_leases where outlet_id = ${id})`)
      const prefix = await one<{ series_prefix: string }>(tx, sql`select series_prefix from pos_outlets where id = ${id}`)
      if (billed && prefix!.series_prefix !== d.seriesPrefix) fail('bad_state')
      await tx.execute(sql`update pos_outlets set code = ${d.code}, name = ${d.name}, address = ${d.address ?? null}, fssai_no = ${d.fsaiNo ?? null}, series_prefix = ${d.seriesPrefix},
        tax_profile = ${d.taxProfile}, tax_template_id = ${d.taxTemplateId}, warehouse_id = ${d.warehouseId ?? null}, cost_center = ${d.costCenter ?? null},
        cash_account_id = ${d.cashAccountId ?? null}, upi_account_id = ${d.upiAccountId ?? null}, card_account_id = ${d.cardAccountId ?? null},
        approval_threshold_paise = ${d.approvalThresholdPaise}, max_discount_bp = ${d.maxDiscountBp}, bill_footer = ${d.billFooter ?? null}, loyalty_enabled = ${d.loyaltyEnabled},
        earn_points_per_100_rupees = ${d.earnPointsPer100Rupees}, redeem_value_paise = ${d.redeemValuePaise}, min_redeem_points = ${d.minRedeemPoints},
        max_redeem_bp = ${d.maxRedeemBp}, points_expiry_days = ${d.pointsExpiryDays ?? null}, active = ${d.active}, prices_include_tax = ${d.pricesIncludeTax}, kds_warn_minutes = ${d.kdsWarnMinutes}, kds_late_minutes = ${d.kdsLateMinutes}, qr_ordering = ${d.qrOrdering}, offline_enabled = coalesce(${d.offlineEnabled ?? null}::boolean, offline_enabled), cogs_account_id = ${d.cogsAccountId ?? null}, wastage_account_id = ${d.wastageAccountId ?? null} where id = ${id}`)
    }
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_outlets', id, null)
    return { id, notice: 'Outlet saved.' }
  })
}

/** Whether any active price of an outlet's menu is not a whole number of rupees. */
export async function hasPaise(tx: Tx, outletId: string) {
  return !!(await one(tx, sql`select 1 as x where exists (select 1 from pos_menu_items where outlet_id = ${outletId} and active and price_paise % 100 <> 0)
    or exists (select 1 from pos_variants v join pos_menu_items i on i.id = v.item_id where i.outlet_id = ${outletId} and v.active and v.price_paise % 100 <> 0)
    or exists (select 1 from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id where g.outlet_id = ${outletId} and m.active and m.delta_paise % 100 <> 0)
    or exists (select 1 from pos_combos c where c.outlet_id = ${outletId} and c.active and (c.price_paise % 100 <> 0
      or exists (select 1 from pos_combo_components p where p.combo_id = c.id and p.share_paise % 100 <> 0)))`))
}

export const registerSchema = z.object({
  registerId: optId,
  code: z.string().regex(/^[A-Z0-9]{1,8}$/),
  name: z.string().trim().min(1).max(40),
  seriesCode: z.string().regex(/^[A-Z0-9]$/),
  active: z.preprocess(ticked, z.boolean()).default(true),
  ...outletHint,
}).meta({ id: 'PosRegister' })

export async function saveRegister(actor: Actor, input: unknown) {
  return run(actor, registerSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.registerId ? await needAt(tx, actor, 'admin', 'pos_registers', d.registerId) : await need(tx, actor, 'admin', d.outletId)
    // C and E are kept for credit notes and the offline series, or numbers collide across outlets (NEW-1440).
    if (d.seriesCode === 'C' || d.seriesCode === 'E') {
      const kept = d.registerId ? await one(tx, sql`select 1 as x from pos_registers where id = ${d.registerId} and series_code = ${d.seriesCode}`) : null
      if (!kept) fail('bad_state')
    }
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
      if (cur!.series_code !== d.seriesCode && (await one(tx, sql`select 1 as x where exists (select 1 from pos_bills where register_id = ${id}) or exists (select 1 from pos_offline_leases where register_id = ${id})`))) fail('bad_state')
      if (!d.active && (await one(tx, sql`select 1 as x from pos_sessions where register_id = ${id} and status in ('open','counting')`))) fail('bad_state')
      await tx.execute(sql`update pos_registers set code = ${d.code}, name = ${d.name}, series_code = ${d.seriesCode}, active = ${d.active} where id = ${id}`)
    }
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_registers', id!, null)
    return { id, notice: 'Register saved.' }
  })
}

export const appointSchema = z.object({ userId: z.string().min(1).max(64), capability: z.enum(['cashier', 'manager', 'kitchen']), ...outletHint }).meta({ id: 'PosAppoint' })
export const removeStaffSchema = z.object({ userId: z.string().min(1).max(64), ...outletHint }).meta({ id: 'PosRemoveStaff' })

export async function appointStaff(actor: Actor, input: unknown) {
  return run(actor, appointSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin', d.outletId)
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
    const { outlet } = await need(tx, actor, 'admin', d.outletId)
    await tx.execute(sql`delete from pos_staff where user_id = ${d.userId} and outlet_id = ${outlet.id}`)
    await writeAudit(tx, actor, 'pos.staff_removed', 'pos_staff', d.userId, null)
    return { notice: 'Removed.' }
  })
}

export const floorSchema = z.object({ id: optId, name: z.string().trim().min(1).max(40), position: z.coerce.number().int().min(0).max(999).default(0), active: z.preprocess(ticked, z.boolean()).default(true), ...outletHint }).meta({ id: 'PosFloor' })
export const tableSchema = z.object({ id: optId, floorId: z.uuid(), code: z.string().trim().min(1).max(8), seats: z.coerce.number().int().min(1).max(40).default(2), active: z.preprocess(ticked, z.boolean()).default(true), ...outletHint }).meta({ id: 'PosTable' })
export const stationSchema = z.object({ id: optId, code: z.string().regex(/^[A-Z0-9]{1,8}$/), name: z.string().trim().min(1).max(40), active: z.preprocess(ticked, z.boolean()).default(true), ...outletHint }).meta({ id: 'PosStation' })

export async function saveFloor(actor: Actor, input: unknown) {
  return run(actor, floorSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.id ? await needAt(tx, actor, 'admin', 'pos_floors', d.id) : await need(tx, actor, 'admin', d.outletId)
    let id = d.id
    if (id) await tx.execute(sql`update pos_floors set name = ${d.name}, position = ${d.position}, active = ${d.active} where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_floors (institution_id, outlet_id, name, position, active) values (${tenant}, ${outlet.id}, ${d.name}, ${d.position}, ${d.active}) returning id`))!.id
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_floors', id!, null)
    return { id, notice: 'Floor saved.' }
  })
}

export async function saveTable(actor: Actor, input: unknown) {
  return run(actor, tableSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.id ? await needAt(tx, actor, 'admin', 'pos_tables', d.id) : await need(tx, actor, 'admin', d.outletId ?? (await outletIdOf(tx, 'pos_floors', d.floorId)))
    if ((await outletIdOf(tx, 'pos_floors', d.floorId)) !== outlet.id) fail('no_such_record')
    let id = d.id
    if (id) await tx.execute(sql`update pos_tables set floor_id = ${d.floorId}, code = ${d.code}, seats = ${d.seats}, active = ${d.active} where id = ${id}`)
    else {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_tables where outlet_id = ${outlet.id}`)
      if (n!.n >= LIMITS.tables) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_tables (institution_id, outlet_id, floor_id, code, seats, active) values (${tenant}, ${outlet.id}, ${d.floorId}, ${d.code}, ${d.seats}, ${d.active}) returning id`))!.id
    }
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_tables', id!, null)
    return { id, notice: 'Table saved.' }
  })
}

export async function saveStation(actor: Actor, input: unknown) {
  return run(actor, stationSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.id ? await needAt(tx, actor, 'admin', 'pos_stations', d.id) : await need(tx, actor, 'admin', d.outletId)
    let id = d.id
    if (id) await tx.execute(sql`update pos_stations set code = ${d.code}, name = ${d.name}, active = ${d.active} where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_stations (institution_id, outlet_id, code, name, active) values (${tenant}, ${outlet.id}, ${d.code}, ${d.name}, ${d.active}) returning id`))!.id
    await writeAudit(tx, actor, 'pos.outlet_saved', 'pos_stations', id!, null)
    return { id, notice: 'Station saved.' }
  })
}

export const rotateQrSchema = z.object({ tableId: z.uuid() }).meta({ id: 'PosTableQr' })

/** A new sticker token: shown once, and the old one stops working at once (D2351). */
export async function rotateQr(actor: Actor, input: unknown) {
  return run(actor, rotateQrSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'manager', 'pos_tables', d.tableId)
    const token = newToken()
    const t = await one<{ code: string }>(tx, sql`update pos_tables set qr_token_hash = ${sha256(token)}, qr_rotated_at = now() where id = ${d.tableId} returning code`)
    await writeAudit(tx, actor, 'pos.table_qr_rotated', 'pos_tables', d.tableId, null)
    return { token, tableCode: t!.code }
  })
}

/** Who can be appointed: staff of the institution who are not administrators. */
export async function staffChoices(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    if (!hasRole(actor.role, ADMIN)) fail('forbidden')
    const people = await rows<{ id: string; name: string | null; email: string | null; role: Role }>(tx,
      sql`select id, name, email, role from users where institution_id = ${tenant} and erased_at is null order by name, email`)
    return people.filter((p) => hasRole(p.role, STAFF) && !hasRole(p.role, ADMIN))
  })
}

/** The outlet, its registers and what the caller is. Any appointed user or the accounts office. */
const hintOnly = z.object(outletHint)

export async function getOutlet(actor: Actor, input: unknown = {}) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { cap, outlet } = await need(tx, actor, 'any', hintOnly.parse(input ?? {}).outletId)
    const registers = await rows<{ id: string; code: string; name: string; seriesCode: string; active: boolean }>(tx, sql`select id, code, name, series_code as "seriesCode", active from pos_registers where outlet_id = ${outlet.id} order by code`)
    const settings = await settingsWithin(tx, tenant)
    return { outlet, registers, myCapability: cap, timeZone: settings.timeZone ?? 'Asia/Kolkata', smtp: false }
  })
}

/** The outlets the actor may act at, for the outlet picker (D2333). */
export async function listOutlets(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await gate(tx, actor)
    return outletsOf(tx, actor)
  })
}

export async function getLayout(actor: Actor, input: unknown = {}) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { outlet } = await need(tx, actor, 'any', hintOnly.parse(input ?? {}).outletId)
    const floors = await rows(tx, sql`select id, name, position, active from pos_floors where outlet_id = ${outlet.id} order by position, name`)
    const tables = await rows(tx, sql`select t.id, t.code, t.seats, t.active, t.floor_id as "floorId",
        case when o.id is null then null else jsonb_build_object('orderId', o.id, 'orderNo', o.order_no, 'status', o.status, 'registerCode', r.code) end as occupied
      from pos_tables t
      left join pos_orders o on o.table_id = t.id and o.status in ('open','held','paying')
      left join pos_sessions s on s.id = o.opened_session_id left join pos_registers r on r.id = s.register_id
      where t.outlet_id = ${outlet.id}
      order by t.code`)
    const stations = await rows(tx, sql`select id, code, name, active from pos_stations where outlet_id = ${outlet.id} order by code`)
    return { floors, tables, stations }
  })
}

export async function listStaff(actor: Actor, input: unknown = {}) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { outlet } = await need(tx, actor, 'admin', hintOnly.parse(input ?? {}).outletId)
    return rows(tx, sql`select s.user_id as "userId", u.name, u.email, s.capability, s.appointed_at as "appointedAt" from pos_staff s join users u on u.id = s.user_id where s.outlet_id = ${outlet.id} order by u.name`)
  })
}
