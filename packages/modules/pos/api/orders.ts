import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { withTenant } from '@campusos/db'
import { bump, fail, validGstin, lockOrder, need, needAt, one, outletHint, rejectCardNumber, rows, run, tenantOf, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { consumeApproval } from './approvals'
import { manualWith, netOfLineDiscounts, withinFixedLimit } from './discounts'
import { ticked } from '@campusos/module-framework'
import { allocateOrder, buyerOf, type OrderLine as FrozenOrderLine } from './snapshot'
import { nextCounter } from './counters'
import { expandCombo, priceLine, type GroupRule, type Picked } from './pricing'
import { sessionAt } from './sessions'

const optId = z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional())
const text = (max: number) => z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(max).optional())
const version = z.coerce.number().int().min(1)
const base = { orderId: z.uuid(), expectedVersion: version }

export const openOrderSchema = z.object({
  channel: z.enum(['dine_in', 'takeaway', 'delivery']),
  tableId: optId,
  covers: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(99).optional()),
  guestName: text(60),
  guestPhone: text(15),
  guestAddress: text(200),
  promisedAt: text(40),
  ...outletHint,
}).meta({ id: 'PosOpenOrder' })
export const addLineSchema = z.object({
  ...base,
  itemId: optId, variantId: optId, comboId: optId,
  qty: z.coerce.number().int().min(1).max(99).default(1),
  modifierIds: z.array(z.uuid()).max(20).default([]),
  note: text(80),
}).meta({ id: 'PosAddLine' })
export const updateLineSchema = z.object({ ...base, lineId: z.uuid(), qty: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(99).optional()), note: text(80) }).meta({ id: 'PosUpdateLine' })
export const removeLineSchema = z.object({ ...base, lineId: z.uuid() }).meta({ id: 'PosRemoveLine' })
export const versionOnly = z.object(base).meta({ id: 'PosOrderVersion' })
export const transferSchema = z.object({ ...base, tableId: z.uuid() }).meta({ id: 'PosTransfer' })
export const cancelSchema = z.object({ ...base, reason: z.string().trim().min(3).max(120), approvalId: optId }).meta({ id: 'PosCancelOrder' })
export const deliverySchema = z.object({ ...base, state: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['ready', 'handed_off']).optional()), promisedAt: text(40) }).meta({ id: 'PosDelivery' })
const blank = (v: unknown) => (v === '' ? undefined : v)
export const discountSchema = z.object({ ...base, discountBp: z.preprocess(blank, z.coerce.number().int().min(0).max(10000).optional()), amountPaise: z.preprocess(blank, z.coerce.number().int().min(1).max(10_000_000).optional()), approvalId: optId })
  .refine((d) => (d.discountBp === undefined) !== (d.amountPaise === undefined), 'give either a percentage or an amount').meta({ id: 'PosDiscount' })
export const lineDiscountSchema = z.object({ ...base, lineId: z.uuid(), discountBp: z.coerce.number().int().min(0).max(10000), approvalId: optId }).meta({ id: 'PosLineDiscount' })
export const customerSchema = z.object({ ...base, partyId: optId, gstin: z.preprocess(blank, z.string().trim().toUpperCase().max(15).optional()),
  name: z.preprocess(blank, z.string().trim().min(2).max(200).optional()), address: z.preprocess(blank, z.string().trim().min(1).max(200).optional()), clear: z.preprocess(ticked, z.boolean()).default(false) }).meta({ id: 'PosOrderCustomer' })

const PHONE = /^[0-9+ -]{8,15}$/
const dupTable = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code === '23505'

export async function openOrder(actor: Actor, input: unknown) {
  return run(actor, openOrderSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'cashier', d.outletId)
    const session = await sessionAt(tx, actor, outlet.id)
    if (!session) fail('no_session')
    if (d.channel === 'dine_in') {
      if (!d.tableId) fail('bad_state')
      if (!(await one(tx, sql`select 1 as x from pos_tables where id = ${d.tableId} and outlet_id = ${outlet.id} and active`))) fail('no_such_record')
    } else if (d.tableId) fail('bad_state')
    let promised: string | null = null
    if (d.channel === 'delivery') {
      if (!d.guestName || !d.guestPhone || !PHONE.test(d.guestPhone) || !d.guestAddress || !d.promisedAt) fail('bad_state')
      const t = new Date(d.promisedAt!)
      if (Number.isNaN(t.getTime()) || t.getTime() <= Date.now()) fail('bad_state')
      promised = t.toISOString()
    }
    return insertOrder(tx, actor, tenant, outlet, session!, { ...d, promised })
  })
}

type NewOrder = { channel: string; tableId?: string; covers?: number; guestName?: string; guestPhone?: string; guestAddress?: string; promised?: string | null }

/** The token number and the order row; the table's open-order index refuses a second one. */
export async function insertOrder(tx: Tx, actor: Actor, tenant: string, outlet: Outlet, session: { id: string; businessDate: string }, d: NewOrder) {
  const date = session.businessDate
  const no = await nextCounter(tx, tenant, 'token', outlet.id, date)
  try {
    const made = await tx.transaction((sp) => one<{ id: string }>(sp, sql`insert into pos_orders (institution_id, outlet_id, opened_session_id, channel, table_id, covers, business_date, order_no,
        guest_name, guest_phone, guest_address, promised_at, created_by, prices_include_tax)
      values (${tenant}, ${outlet.id}, ${session.id}, ${d.channel}, ${d.tableId ?? null}, ${d.covers ?? null}, ${date}, ${no},
        ${d.guestName ?? null}, ${d.guestPhone ?? null}, ${d.guestAddress ?? null}, ${d.promised ?? null}, ${actor.id}, ${outlet.pricesIncludeTax}) returning id`))
    return { id: made!.id, orderNo: no, version: 1 }
  } catch (e) {
    if (dupTable(e)) return fail('table_busy')
    throw e
  }
}

type ItemRow = { id: string; name: string; pricePaise: number; stationId: string; taxTemplateId: string | null; hsnSac: string; financeItemId: string | null; rev: number; available: boolean }
type OrderLine = { id: string }

/** One menu item as it sells now: the variant and modifier rules applied, and the unit rate. */
export async function priceMenuLine(tx: Tx, outletId: string, itemId: string, variantId: string | undefined, modifierIds: string[], qty: number) {
  const item = await one<ItemRow>(tx, sql`select id, name, price_paise::float8 as "pricePaise", station_id as "stationId", tax_template_id as "taxTemplateId", hsn_sac as "hsnSac", finance_item_id as "financeItemId", rev, available
    from pos_menu_items where id = ${itemId} and outlet_id = ${outletId} and active`)
  if (!item) return fail('no_such_record')
  if (!item.available) fail('item_unavailable')
  const variants = await rows<{ id: string; name: string; pricePaise: number; financeItemId: string | null }>(tx, sql`select id, name, price_paise::float8 as "pricePaise", finance_item_id as "financeItemId" from pos_variants where item_id = ${itemId} and active`)
  const variant = variantId ? variants.find((v) => v.id === variantId) : undefined
  if (variantId && !variant) fail('no_such_record')
  const groups = await rows<{ id: string; minSelect: number; maxSelect: number }>(tx, sql`select g.id, g.min_select as "minSelect", g.max_select as "maxSelect" from pos_modifier_groups g join pos_item_groups ig on ig.group_id = g.id where ig.item_id = ${itemId} and g.active`)
  const mods = await rows<{ id: string; groupId: string; name: string; deltaPaise: number }>(tx, sql`select m.id, m.group_id as "groupId", m.name, m.delta_paise::float8 as "deltaPaise" from pos_modifiers m where m.active and m.group_id in (select group_id from pos_item_groups where item_id = ${itemId})`)
  const rules: GroupRule[] = groups.map((g) => ({ ...g, modifierIds: mods.filter((m) => m.groupId === g.id).map((m) => m.id) }))
  const picked: Picked[] = modifierIds.map((id) => {
    const m = mods.find((x) => x.id === id)
    return m ? { groupId: m.groupId, modifierId: m.id, name: m.name, deltaPaise: m.deltaPaise } : { groupId: '', modifierId: id, name: '', deltaPaise: 0 }
  })
  return { item, variant, priced: priceLine({ pricePaise: item.pricePaise, hasVariants: variants.length > 0 }, variant ?? null, rules, picked, qty) }
}

async function freezeItem(tx: Tx, tenant: string, outletId: string, orderId: string, seq: number, actor: Actor, itemId: string, variantId: string | undefined, modifierIds: string[], qty: number, note: string | null, comboGroup: string | null, rateOverride?: number, comboId?: string, nameOverride?: string) {
  const { item, variant, priced } = await priceMenuLine(tx, outletId, itemId, variantId, modifierIds, qty)
  const name = nameOverride ?? item.name + (variant ? ` ${variant.name}` : '')
  const made = await one<OrderLine>(tx, sql`insert into pos_order_lines (institution_id, order_id, seq, menu_item_id, variant_id, combo_id, combo_group, name, qty, unit_rate_paise, modifiers, note,
      station_id, tax_template_id, hsn_sac, finance_item_id, item_rev, created_by)
    values (${tenant}, ${orderId}, ${seq}, ${itemId}, ${variant?.id ?? null}, ${comboId ?? null}, ${comboGroup}, ${name}, ${qty}, ${rateOverride ?? priced.unitRatePaise}, ${JSON.stringify(priced.modifiers)}::jsonb, ${note},
      ${item.stationId}, ${item.taxTemplateId}, ${item.hsnSac}, ${variant?.financeItemId ?? item.financeItemId}, ${item.rev}, ${actor.id}) returning id`)
  return made!.id
}

/** A loyalty discount follows the order's lines: never above the value of the points (D1546). */
export async function refreshLoyalty(tx: Tx, orderId: string, outlet: Outlet) {
  const o = await one<{ kind: string | null; points: number }>(tx, sql`select discount_kind as kind, loyalty_points as points from pos_orders where id = ${orderId}`)
  if (!o || o.kind !== 'loyalty') return
  const g = await netOfLineDiscounts(tx, orderId)
  if (g === 0) {
    await tx.execute(sql`update pos_orders set discount_bp = 0, discount_kind = null, loyalty_points = 0 where id = ${orderId}`)
    return
  }
  const bp = Math.min(outlet.maxRedeemBp, Math.floor((o.points * outlet.redeemValuePaise * 10000) / g))
  if (bp <= 0) await tx.execute(sql`update pos_orders set discount_bp = 0, discount_kind = null, loyalty_points = 0 where id = ${orderId}`)
  else await tx.execute(sql`update pos_orders set discount_bp = ${bp} where id = ${orderId}`)
}

const nextSeq = async (tx: Tx, orderId: string) => Number((await one<{ n: number }>(tx, sql`select coalesce(max(seq), 0) + 1 as n from pos_order_lines where order_id = ${orderId}`))!.n)
const activeCount = async (tx: Tx, orderId: string) => Number((await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_order_lines where order_id = ${orderId} and status = 'active'`))!.n)

export async function addLine(actor: Actor, input: unknown) {
  return run(actor, addLineSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    const ids = await addLineWithin(tx, actor, outlet, o, d)
    const v = await bump(tx, d.orderId)
    return { id: d.orderId, lineIds: ids, version: v }
  })
}

type NewLine = { itemId?: string; variantId?: string; comboId?: string; qty: number; modifierIds: string[]; note?: string }

/** The lines of one add on a locked order; the till and an accepted guest order share it. The caller bumps the version. */
export async function addLineWithin(tx: Tx, actor: Actor, outlet: Outlet, o: { id: string; status: string }, d: NewLine, tableOrderId?: string) {
  const tenant = tenantOf(actor)
  rejectCardNumber(d.note)
  if (o.status !== 'open') fail('bad_state')
  if (!!d.itemId === !!d.comboId) fail('bad_state')
  let seq = await nextSeq(tx, o.id)
  const count = await activeCount(tx, o.id)
  const ids: string[] = []
  if (d.comboId) {
    const c = await one<{ id: string; name: string; pricePaise: number }>(tx, sql`select id, name, price_paise::float8 as "pricePaise" from pos_combos where id = ${d.comboId} and outlet_id = ${outlet.id} and active`)
    if (!c) fail('no_such_record')
    const comps = await rows<{ itemId: string; variantId: string | null; qty: number; sharePaise: number; name: string }>(tx, sql`select cc.item_id as "itemId", cc.variant_id as "variantId", cc.qty, cc.share_paise::float8 as "sharePaise", i.name
      from pos_combo_components cc join pos_menu_items i on i.id = cc.item_id where cc.combo_id = ${d.comboId} order by cc.id`)
    const parts = expandCombo({ pricePaise: c!.pricePaise }, comps, d.qty)
    if (count + parts.length > 100) fail('limit_reached')
    const group = crypto.randomUUID()
    for (const p of parts) ids.push(await freezeItem(tx, tenant, outlet.id, o.id, seq++, actor, p.itemId, p.variantId ?? undefined, [], p.qty, d.note ?? null, group, p.unitRatePaise, d.comboId, `${c!.name}: ${p.name}`))
  } else {
    if (count >= 100) fail('limit_reached')
    ids.push(await freezeItem(tx, tenant, outlet.id, o.id, seq, actor, d.itemId!, d.variantId, d.modifierIds, d.qty, d.note ?? null, null))
  }
  if (tableOrderId) for (const id of ids) await tx.execute(sql`update pos_order_lines set table_order_id = ${tableOrderId} where id = ${id}`)
  await refreshLoyalty(tx, o.id, outlet)
  return ids
}

export async function updateLine(actor: Actor, input: unknown) {
  return run(actor, updateLineSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    rejectCardNumber(d.note)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    const l = await one<{ kotSent: boolean; status: string }>(tx, sql`select kot_sent as "kotSent", status from pos_order_lines where id = ${d.lineId} and order_id = ${d.orderId} for update`)
    if (!l || l.status !== 'active') fail('no_such_record')
    if (l!.kotSent) fail('kot_sent')
    await tx.execute(sql`update pos_order_lines set qty = coalesce(${d.qty ?? null}::int, qty), note = ${d.note === undefined ? sql`note` : sql`${d.note}`} where id = ${d.lineId}`)
    await refreshLoyalty(tx, d.orderId, outlet)
    return { id: d.orderId, version: await bump(tx, d.orderId) }
  })
}

export async function removeLine(actor: Actor, input: unknown) {
  return run(actor, removeLineSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    const l = await one<{ kotSent: boolean; status: string }>(tx, sql`select kot_sent as "kotSent", status from pos_order_lines where id = ${d.lineId} and order_id = ${d.orderId} for update`)
    if (!l || l.status !== 'active') fail('no_such_record')
    if (l!.kotSent) await tx.execute(sql`update pos_order_lines set status = 'void' where id = ${d.lineId}`)
    else await tx.execute(sql`delete from pos_order_lines where id = ${d.lineId}`)
    await refreshLoyalty(tx, d.orderId, outlet)
    return { id: d.orderId, version: await bump(tx, d.orderId) }
  })
}

async function move(actor: Actor, input: unknown, from: string[], to: string) {
  return run(actor, versionOnly, input, async (tx, d) => {
    await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (!from.includes(o.status)) fail('bad_state')
    await tx.execute(sql`update pos_orders set status = ${to} where id = ${d.orderId}`)
    return { id: d.orderId, version: await bump(tx, d.orderId) }
  })
}
export const holdOrder = (actor: Actor, input: unknown) => move(actor, input, ['open'], 'held')
export const reopenOrder = (actor: Actor, input: unknown) => move(actor, input, ['held'], 'open')

export async function transferOrder(actor: Actor, input: unknown) {
  return run(actor, transferSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (!['open', 'held'].includes(o.status) || o.channel !== 'dine_in') fail('bad_state')
    if (!(await one(tx, sql`select 1 as x from pos_tables where id = ${d.tableId} and outlet_id = ${outlet.id} and active`))) fail('no_such_record')
    try {
      await tx.transaction((sp) => sp.execute(sql`update pos_orders set table_id = ${d.tableId} where id = ${d.orderId}`))
    } catch (e) {
      if (dupTable(e)) return fail('table_busy')
      throw e
    }
    return { id: d.orderId, version: await bump(tx, d.orderId) }
  })
}

export async function cancelOrder(actor: Actor, input: unknown) {
  return run(actor, cancelSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    rejectCardNumber(d.reason)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (!['open', 'held'].includes(o.status)) fail('bad_state')
    const sent = await one(tx, sql`select 1 as x from pos_order_lines where order_id = ${d.orderId} and kot_sent limit 1`)
    if (sent) {
      if (!d.approvalId) fail('approval_needed')
      await consumeApproval(tx, actor, d.approvalId!, { kind: 'cancel', targetId: d.orderId })
    }
    await tx.execute(sql`delete from pos_order_lines where order_id = ${d.orderId} and not kot_sent`)
    await tx.execute(sql`update pos_order_lines set status = 'void' where order_id = ${d.orderId} and kot_sent`)
    const v = await bump(tx, d.orderId)
    await tx.execute(sql`update pos_orders set status = 'cancelled', cancel_reason = ${d.reason}, cancelled_by = ${actor.id}, cancelled_at = now() where id = ${d.orderId}`)
    await writeAudit(tx, actor, 'pos.order_cancelled', 'pos_orders', d.orderId, d.reason)
    return { id: d.orderId, version: v }
  })
}

export async function applyDiscount(actor: Actor, input: unknown) {
  return run(actor, discountSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    if (d.discountBp === 0) {
      const left = await manualWith(tx, outlet, d.orderId, { order: { kind: null, bp: 0, amountPaise: 0 } })
      await tx.execute(sql`update pos_orders set discount_bp = 0, discount_amount_paise = 0, discount_kind = null, loyalty_points = 0 where id = ${d.orderId}`)
      await keepApproval(tx, d.orderId, null, left)
    } else {
      const next = d.amountPaise ? { kind: 'fixed' as const, bp: 0, amountPaise: d.amountPaise } : { kind: 'manual' as const, bp: d.discountBp!, amountPaise: 0 }
      if (d.amountPaise) await withinFixedLimit(tx, outlet, d.orderId, d.amountPaise)
      else if (d.discountBp! > outlet.maxDiscountBp) fail('bad_state')
      const total = await manualWith(tx, outlet, d.orderId, { order: next })
      const needed = total > outlet.approvalThresholdPaise
      if (needed) {
        if (!d.approvalId) fail('approval_needed')
        await consumeApproval(tx, actor, d.approvalId!, { kind: 'discount', targetId: d.orderId, discountBp: d.discountBp, amountPaise: d.amountPaise }, total)
      }
      await tx.execute(sql`update pos_orders set discount_bp = ${next.bp}, discount_amount_paise = ${next.amountPaise}, discount_kind = ${next.kind}, loyalty_points = 0 where id = ${d.orderId}`)
      await keepApproval(tx, d.orderId, needed ? d.approvalId! : null, total)
    }
    const v = await bump(tx, d.orderId)
    await writeAudit(tx, actor, 'pos.discount_applied', 'pos_orders', d.orderId, null, { discountBp: d.discountBp, amountPaise: d.amountPaise })
    return { id: d.orderId, version: v }
  })
}

/** D2338: a discount on one line, sent or not; D2340: the whole manual total decides whether a manager must approve. */
export async function discountLine(actor: Actor, input: unknown) {
  return run(actor, lineDiscountSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    const l = await one<{ status: string }>(tx, sql`select status from pos_order_lines where id = ${d.lineId} and order_id = ${d.orderId}`)
    if (!l) fail('no_such_record')
    if (l!.status !== 'active') fail('bad_state')
    if (d.discountBp > outlet.maxDiscountBp) fail('discount_too_large')
    const total = await manualWith(tx, outlet, d.orderId, { line: { id: d.lineId, bp: d.discountBp } })
    const needed = d.discountBp > 0 && total > outlet.approvalThresholdPaise
    if (needed) {
      if (!d.approvalId) fail('approval_needed')
      await consumeApproval(tx, actor, d.approvalId!, { kind: 'discount', targetId: d.orderId, discountBp: d.discountBp, lineId: d.lineId }, total)
    }
    await tx.execute(sql`update pos_order_lines set discount_bp = ${d.discountBp} where id = ${d.lineId}`)
    await keepApproval(tx, d.orderId, needed ? d.approvalId! : null, total)
    await refreshLoyalty(tx, d.orderId, outlet)
    const v = await bump(tx, d.orderId)
    await writeAudit(tx, actor, 'pos.line_discounted', 'pos_order_lines', d.lineId, null, { discountBp: d.discountBp })
    return { id: d.orderId, version: v }
  })
}

/** The order keeps the latest approval while any manual discount remains (NEW-1430). */
async function keepApproval(tx: Tx, orderId: string, approvalId: string | null, manualPaise: number) {
  await tx.execute(sql`update pos_orders set discount_approval_id = coalesce(${approvalId}::uuid, case when ${manualPaise > 0} then discount_approval_id end) where id = ${orderId}`)
}

/** D2342: the buyer of a B2B bill, an existing party or one made from the GSTIN. */
export async function setCustomer(actor: Actor, input: unknown) {
  return run(actor, customerSchema, input, async (tx, d, tenant) => {
    await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.status !== 'open') fail('bad_state')
    let partyId: string | null = null
    if (!d.clear) {
      if (d.partyId) partyId = d.partyId
      else {
        rejectCardNumber(d.name)
        rejectCardNumber(d.address)
        if (!d.gstin || !validGstin(d.gstin)) fail('bad_gstin')
        const find = async () => (await one<{ id: string }>(tx, sql`select id from finance_parties where upper(gstin) = ${d.gstin} and is_customer and archived_at is null order by created_at, id limit 1`))?.id
        partyId = (await find()) ?? null
        if (!partyId) {
          if (!d.name || !d.address) fail('bad_gstin')
          await tx.execute(sql`insert into finance_parties (institution_id, code, name, is_customer, gstin, gst_category, state_code, address)
            values (${tenant}, ${'POSB-' + d.gstin}, ${d.name}, true, ${d.gstin}, 'registered', ${d.gstin!.slice(0, 2)}, ${d.address}) on conflict do nothing`)
          partyId = (await find()) ?? fail('bad_gstin')
        }
      }
      await buyerOf(tx, partyId!)
    }
    await tx.execute(sql`update pos_orders set buyer_party_id = ${partyId} where id = ${d.orderId}`)
    const v = await bump(tx, d.orderId)
    await writeAudit(tx, actor, 'pos.customer_set', 'pos_orders', d.orderId, null, { partyId })
    return { id: d.orderId, version: v }
  })
}

export async function setDelivery(actor: Actor, input: unknown) {
  return run(actor, deliverySchema, input, async (tx, d) => {
    await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
    if (o.channel !== 'delivery') fail('bad_state')
    if (d.state === 'handed_off' && o.status !== 'billed') fail('bad_state')
    if (d.promisedAt) {
      const t = new Date(d.promisedAt)
      if (Number.isNaN(t.getTime()) || t.getTime() <= Date.now()) fail('bad_state')
      await tx.execute(sql`update pos_orders set promised_at = ${t.toISOString()} where id = ${d.orderId}`)
    }
    if (d.state) await tx.execute(sql`update pos_orders set delivery_state = ${d.state}, updated_at = now() where id = ${d.orderId}`)
    // A billed order is closed: only its delivery state and contact change, so its version stays.
    const v = o.status === 'billed' ? o.version : await bump(tx, d.orderId)
    return { id: d.orderId, version: v }
  })
}

const listSchema = z.object({ status: z.enum(['open', 'held', 'paying']).optional(), registerId: optId, ...outletHint })
export async function listOrders(actor: Actor, input: unknown = {}) {
  return run(actor, listSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'cashier', d.outletId)
    const list = await rows(tx, sql`select o.id, o.order_no as "orderNo", o.status, o.channel, o.version, t.code as "tableCode", o.discount_bp as "discountBp",
        o.discount_kind as "discountKind", o.discount_amount_paise::float8 as "discountAmountPaise", o.prices_include_tax as "pricesIncludeTax",
        (select count(*)::int from pos_order_lines l where l.order_id = o.id and l.status = 'active') as "lineCount",
        r.code as "registerCode", cr.code as "checkoutRegisterCode",
        coalesce(c.created_at < now() - interval '15 minutes', false) as "paymentUnknown"
      from pos_orders o left join pos_tables t on t.id = o.table_id
      left join pos_sessions s on s.id = o.opened_session_id left join pos_registers r on r.id = s.register_id
      left join pos_checkouts c on c.order_id = o.id and c.status = 'pending' left join pos_registers cr on cr.id = c.register_id
      where o.outlet_id = ${outlet.id} and o.status in ('open','held','paying') and (${d.status ?? null}::text is null or o.status = ${d.status ?? null})
        and (${d.registerId ?? null}::uuid is null or s.register_id = ${d.registerId ?? null}::uuid)
      order by o.created_at desc limit 200`)
    if (list.length === 0) return []
    const lines = await rows<FrozenOrderLine & { orderId: string }>(tx, sql`select order_id as "orderId", id as "orderLineId", seq, qty, unit_rate_paise::float8 as "unitRatePaise", discount_bp as "lineBp", tax_template_id as "taxTemplateId"
      from pos_order_lines where status = 'active' and order_id in (${sql.join(list.map((o) => sql`${o.id}::uuid`), sql`, `)}) order by seq`)
    const out: typeof list = []
    // What the guest is asked for: menu amounts after discounts, before any tax added on top (NEW-1448).
    for (const o of list) {
      const own = lines.filter((l) => l.orderId === o.id)
      const a = own.length ? await allocateOrder(tx, outlet, { kind: o.discountKind, bp: o.discountBp, amountPaise: Number(o.discountAmountPaise), pricesIncludeTax: o.pricesIncludeTax }, own) : null
      out.push({ ...o, previewPaise: a ? a.lines.reduce((n, l) => n + l.menuAmount, 0) : 0 })
    }
    return out
  })
}

export async function getOrder(actor: Actor, orderId: string) {
  const tenant = tenantOf(actor)
  if (!z.uuid().safeParse(orderId).success) fail('no_such_record')
  return withTenant(tenant, async (tx) => {
    await needAt(tx, actor, 'cashier', 'pos_orders', orderId)
    const order = await one<Record<string, unknown>>(tx, sql`select o.id, o.order_no as "orderNo", o.status, o.channel, o.version, o.table_id as "tableId", t.code as "tableCode", o.discount_bp as "discountBp",
        o.discount_kind as "discountKind", o.discount_amount_paise::float8 as "discountAmountPaise", o.prices_include_tax as "pricesIncludeTax", o.buyer_party_id as "buyerPartyId", o.loyalty_points as "loyaltyPoints", o.business_date::text as "businessDate", o.delivery_state as "deliveryState", o.promised_at as "promisedAt",
        g.name as "guestProfileName", o.guest_id as "guestId", o.guest_name as "guestName"
      from pos_orders o left join pos_tables t on t.id = o.table_id left join pos_guests g on g.id = o.guest_id where o.id = ${orderId}`)
    if (!order) return fail('no_such_record')
    const lines = await rows(tx, sql`select id, seq, name, qty, unit_rate_paise::float8 as "unitRatePaise", modifiers, note, status, discount_bp as "discountBp", kot_sent as "kotSent", combo_group as "comboGroup", item_rev as "itemRev"
      from pos_order_lines where order_id = ${orderId} order by seq`)
    return { order, lines, version: order.version }
  })
}
