import { randomBytes } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { bump, fail, lockOrder, need, needAt, one, outletHint, PosError, rejectCardNumber, rows, run, sha256, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { addLineWithin, insertOrder, priceMenuLine } from './orders'
import { sendKotsWithin } from './kots'
import { sessionAt } from './sessions'

/** A table token and a guest's order reference are both 16 random bytes, base64url; only the hash is stored (D2351, D2353). */
export const newToken = () => randomBytes(16).toString('base64url')
const TOKEN = /^[A-Za-z0-9_-]{22}$/
const PENDING_PER_TABLE = 3

/** A guest's text is printed on kitchen tickets: a control character could command the printer (NEW-1459). */
const guestText = (max: number) => z.string().trim().max(max).regex(/^[^\p{Cc}\p{Cs}]*$/u, 'no control characters')

export const placeSchema = z.object({
  lines: z.array(z.object({
    itemId: z.uuid(), variantId: z.uuid().nullish(), modifierIds: z.array(z.uuid()).max(10).default([]),
    qty: z.number().int().min(1).max(20), note: guestText(80).nullish(),
  })).min(1).max(20),
  guestName: z.preprocess((v) => (v === '' || v === null ? undefined : v), guestText(60).min(1).optional()),
}).meta({ id: 'PosTablePlace' })

type StagedLine = { itemId: string; variantId: string | null; modifierIds: string[]; qty: number; note: string | null; itemRev: number; unitRatePaise: number }

/** The table a sticker's token names, only while its outlet takes QR orders. */
async function tableOf(tx: Tx, token: string) {
  if (!TOKEN.test(token)) return null
  return (await one<{ id: string; code: string; outletId: string; name: string; pricesIncludeTax: boolean }>(tx, sql`select t.id, t.code, t.outlet_id as "outletId", o.name, o.prices_include_tax as "pricesIncludeTax"
    from pos_tables t join pos_outlets o on o.id = t.outlet_id where t.qr_token_hash = ${sha256(token)} and t.active and o.active and o.qr_ordering`)) ?? null
}

/** What a guest sees: nothing about cost, stock, stations or staff (D2356). Combos are not offered. */
async function menuFor(tx: Tx, token: string) {
  const t = await tableOf(tx, token)
  if (!t) return null
  const items = await rows<{ id: string; name: string; description: string | null; diet: string | null; category: string; pricePaise: number; rev: number }>(tx,
    sql`select id, name, description, diet, category, price_paise::float8 as "pricePaise", rev from pos_menu_items where outlet_id = ${t.outletId} and active and available order by position, name`)
  const variants = await rows<{ id: string; itemId: string; name: string; pricePaise: number }>(tx, sql`select v.id, v.item_id as "itemId", v.name, v.price_paise::float8 as "pricePaise" from pos_variants v join pos_menu_items i on i.id = v.item_id
    where v.active and i.outlet_id = ${t.outletId} order by v.price_paise, v.name`)
  const groups = await rows<{ id: string; itemId: string; name: string; minSelect: number; maxSelect: number }>(tx, sql`select g.id, ig.item_id as "itemId", g.name, g.min_select as "minSelect", g.max_select as "maxSelect"
    from pos_modifier_groups g join pos_item_groups ig on ig.group_id = g.id where g.outlet_id = ${t.outletId} and g.active order by g.name`)
  const mods = await rows<{ id: string; groupId: string; name: string; deltaPaise: number }>(tx, sql`select m.id, m.group_id as "groupId", m.name, m.delta_paise::float8 as "deltaPaise" from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id
    where m.active and g.outlet_id = ${t.outletId} order by m.name`)
  return {
    name: t.name,
    pricesIncludeTax: t.pricesIncludeTax,
    tableCode: t.code,
    items: items.map((i) => ({
      ...i,
      variants: variants.filter((v) => v.itemId === i.id).map(({ id, name, pricePaise }) => ({ id, name, pricePaise })),
      groups: groups.filter((g) => g.itemId === i.id).map((g) => ({ id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect,
        modifiers: mods.filter((m) => m.groupId === g.id).map(({ id, name, deltaPaise }) => ({ id, name, deltaPaise })) })),
    })),
  }
}

/** A guest's order goes to the staging table; a person accepts it before the kitchen sees it (D2353). */
async function place(tx: Tx, token: string, input: unknown): Promise<{ ref: string }> {
  const d = placeSchema.parse(input)
  const t = await tableOf(tx, token)
  if (!t) return fail('qr_off')
  rejectCardNumber(d.guestName)
  // A save of the price mode waits for this order, and then sees it (NEW-1474).
  await tx.execute(sql`select 1 from pos_outlets where id = ${t.outletId} for share`)
  // One guest order at a time per table, so the cap cannot be passed by two phones at once.
  await tx.execute(sql`select 1 from pos_tables where id = ${t.id} for update`)
  const waiting = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_table_orders where table_id = ${t.id} and status = 'pending'`)
  if (waiting!.n >= PENDING_PER_TABLE) fail('too_many_pending')
  const lines: StagedLine[] = []
  for (const l of d.lines) {
    rejectCardNumber(l.note ?? undefined)
    try {
      const { item, priced } = await priceMenuLine(tx, t.outletId, l.itemId, l.variantId ?? undefined, l.modifierIds, l.qty)
      lines.push({ itemId: l.itemId, variantId: l.variantId ?? null, modifierIds: l.modifierIds, qty: l.qty, note: l.note || null, itemRev: item.rev, unitRatePaise: priced.unitRatePaise })
    } catch (e) {
      if (e instanceof PosError && e.code === 'no_such_record') fail('item_unavailable')
      throw e
    }
  }
  const ref = newToken()
  await tx.execute(sql`insert into pos_table_orders (institution_id, outlet_id, table_id, lines, guest_name, ref_hash)
    select institution_id, outlet_id, id, ${JSON.stringify(lines)}::jsonb, ${d.guestName ?? null}, ${sha256(ref)} from pos_tables where id = ${t.id}`)
  return { ref }
}

async function status(tx: Tx, ref: string) {
  if (!TOKEN.test(ref)) return null
  return (await one<{ status: string; rejectReason: string | null; lineCount: number }>(tx, sql`select status, reject_reason as "rejectReason", jsonb_array_length(lines) as "lineCount" from pos_table_orders where ref_hash = ${sha256(ref)}`)) ?? null
}

/** The seam the web host calls on its public routes, each inside `withTenant(tenantFromHost)` (D2355). */
export const tablePublic = { menuFor, place, status }
export type TablePublic = typeof tablePublic

const listSchema = z.object({ status: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['pending', 'accepted', 'rejected', 'expired']).default('pending')), ...outletHint })
export async function listTableOrders(actor: Actor, input: unknown = {}) {
  return run(actor, listSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'cashier', d.outletId)
    return rows(tx, sql`select o.id, o.status, t.code as "tableCode", o.guest_name as "guestName", extract(epoch from now() - o.created_at)::int as "ageSeconds",
        (select jsonb_agg(jsonb_build_object('name', coalesce(i.name, '') || coalesce(' ' || v.name, ''), 'qty', (x.l->>'qty')::int, 'note', x.l->>'note',
            'modifiers', (select coalesce(jsonb_agg(m.name order by m.name), '[]'::jsonb) from pos_modifiers m where (x.l->'modifierIds') ? m.id::text)) order by x.n)
          from jsonb_array_elements(o.lines) with ordinality as x(l, n)
          left join pos_menu_items i on i.id::text = x.l->>'itemId' left join pos_variants v on v.id::text = x.l->>'variantId') as lines
      from pos_table_orders o join pos_tables t on t.id = o.table_id
      where o.outlet_id = ${outlet.id} and o.status = ${d.status}
      ${d.status === 'pending' ? sql`order by o.created_at` : sql`order by o.created_at desc limit 50`}`)
  })
}

export const acceptSchema = z.object({ tableOrderId: z.uuid(), sendKot: z.preprocess((v) => (v === undefined ? true : ticked(v)), z.boolean()) }).meta({ id: 'PosTableOrderAccept' })
export const rejectSchema = z.object({ tableOrderId: z.uuid(), reason: z.string().trim().min(3).max(120) }).meta({ id: 'PosTableOrderReject' })

async function lockStaged(tx: Tx, id: string) {
  const s = await one<{ status: string; tableId: string; lines: StagedLine[] }>(tx, sql`select status, table_id as "tableId", lines from pos_table_orders where id = ${id} for update`)
  if (!s) return fail('no_such_record')
  if (s.status !== 'pending') return fail('bad_state')
  return s
}

/** The guest was shown a price: nothing is accepted unless every line still sells at it (D2354). */
async function stillSells(tx: Tx, outlet: Outlet, l: StagedLine) {
  try {
    const { item, priced } = await priceMenuLine(tx, outlet.id, l.itemId, l.variantId ?? undefined, l.modifierIds, l.qty)
    if (item.rev !== l.itemRev || priced.unitRatePaise !== l.unitRatePaise) fail('menu_changed')
  } catch (e) {
    if (e instanceof PosError) fail('menu_changed')
    throw e
  }
}

export async function acceptTableOrder(actor: Actor, input: unknown) {
  return run(actor, acceptSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_table_orders', d.tableOrderId)
    const s = await lockStaged(tx, d.tableOrderId)
    const session = await sessionAt(tx, actor, outlet.id)
    if (!session) return fail('no_session')
    if (!(await one(tx, sql`select 1 as x from pos_tables where id = ${s.tableId} and active`))) fail('bad_state')
    for (const l of s.lines) await stillSells(tx, outlet, l)
    const have = await one<{ id: string }>(tx, sql`select id from pos_orders where table_id = ${s.tableId} and status in ('open','held','paying')`)
    const orderId = have?.id ?? (await insertOrder(tx, actor, tenant, outlet, session, { channel: 'dine_in', tableId: s.tableId, covers: 1 })).id
    const o = await lockOrder(tx, orderId)
    for (const l of s.lines) {
      await addLineWithin(tx, actor, outlet, o, { itemId: l.itemId, variantId: l.variantId ?? undefined, modifierIds: l.modifierIds, qty: l.qty, note: l.note ?? undefined }, d.tableOrderId)
    }
    let version = await bump(tx, orderId)
    let kots: unknown[] = []
    if (d.sendKot) ({ version, kots } = await sendKotsWithin(tx, actor, outlet, { ...o, version }))
    await tx.execute(sql`update pos_table_orders set status = 'accepted', order_id = ${orderId}, decided_by = ${actor.id}, decided_at = now() where id = ${d.tableOrderId}`)
    await writeAudit(tx, actor, 'pos.table_order_accepted', 'pos_table_orders', d.tableOrderId, null, { orderId })
    return { id: orderId, version, kots, notice: 'Accepted.' }
  })
}

export async function rejectTableOrder(actor: Actor, input: unknown) {
  return run(actor, rejectSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'cashier', 'pos_table_orders', d.tableOrderId)
    rejectCardNumber(d.reason)
    await lockStaged(tx, d.tableOrderId)
    await tx.execute(sql`update pos_table_orders set status = 'rejected', reject_reason = ${d.reason}, decided_by = ${actor.id}, decided_at = now() where id = ${d.tableOrderId}`)
    await writeAudit(tx, actor, 'pos.table_order_rejected', 'pos_table_orders', d.tableOrderId, d.reason)
    return { notice: 'Rejected.' }
  })
}

/** An order nobody answered in 30 minutes leaves the queue (D2353). */
export async function expireTableOrders(tx: Tx, tenant: string) {
  const r = await tx.execute(sql`update pos_table_orders set status = 'expired' where institution_id = ${tenant} and status = 'pending' and created_at < now() - interval '30 minutes'`)
  return r.rowCount ?? 0
}
