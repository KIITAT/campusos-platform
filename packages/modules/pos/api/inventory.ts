import { sql, type SQL } from 'drizzle-orm'
import * as z from 'zod'
import { withTenant } from '@campusos/db'
import { businessDate, fail, idem, need, needAt, one, outletHint, rejectCardNumber, rows, run, tenantOf, writeAudit, type Actor, type Outlet, type Tx } from './core'
import { postNow } from './posting'

// Finance units have no conversions, so these two pairs are the fixed table (D2359).
const CONVERT: Record<string, number> = { 'g>Kg': 0.001, 'Kg>g': 1000, 'ml>Ltr': 0.001, 'Ltr>ml': 1000 }

/** A quantity typed in `uom` as thousandths of the item's own unit, rounded half up. */
export function toStockMilli(qty: string, uom: string | undefined, itemUom: string): number {
  const factor = !uom || uom === itemUom ? 1 : CONVERT[`${uom}>${itemUom}`]
  if (factor === undefined) return fail('unit_mismatch')
  return Math.round(Number(qty) * factor * 1000 + 1e-9)
}

const amount = z.union([z.string(), z.number()]).transform(String).pipe(z.string().trim().regex(/^\d{1,6}(\.\d{1,6})?$/))
const unit = z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().trim().max(12).optional())
const stockLine = z.object({ financeItemId: z.uuid(), qty: amount, uom: unit })
/** A form posts one `financeItemId:qty[:unit]` per line; JSON clients send the array itself. */
const stockLines = (min: number, max: number) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? v.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).map((s) => { const [financeItemId, qty, uom] = s.split(':'); return { financeItemId, qty, uom } }) : v),
    z.array(stockLine).min(min).max(max).refine((l) => new Set(l.map((x) => x.financeItemId)).size === l.length, 'each item once'),
  )

const target = { targetKind: z.enum(['item', 'variant', 'modifier']), targetId: z.uuid() }
export const recipeQuerySchema = z.object(target)
export const recipeSchema = z.object({ ...target, lines: stockLines(0, 30) }).meta({ id: 'PosRecipe' })
export const wastageSchema = z.object({ financeItemId: z.uuid(), qty: amount, uom: unit, reason: z.string().trim().min(3).max(120), ...outletHint }).meta({ id: 'PosWastage' })
export const countSchemaStock = z.object({ lines: stockLines(1, 200), ...outletHint }).meta({ id: 'PosStockCount' })

/** The menu row a recipe hangs on: the table that carries its outlet, and the row there. */
async function parentOf(tx: Tx, kind: 'item' | 'variant' | 'modifier', id: string) {
  if (kind === 'item') return { table: 'pos_menu_items', id }
  const r = kind === 'variant'
    ? await one<{ id: string }>(tx, sql`select item_id as id from pos_variants where id = ${id}`)
    : await one<{ id: string }>(tx, sql`select group_id as id from pos_modifiers where id = ${id}`)
  if (!r) return fail('no_such_record')
  return { table: kind === 'variant' ? 'pos_menu_items' : 'pos_modifier_groups', id: r.id }
}

/**
 * An item sold from stock already leaves the store with its invoice, so it takes no recipe (D2360).
 * The item row is locked, so a save of either side waits for the other.
 */
export async function refuseStockAndRecipe(tx: Tx, itemId: string, variantId?: string) {
  await tx.execute(sql`select 1 from pos_menu_items where id = ${itemId} for update`)
  const stocked = await one(tx, sql`select 1 as x from pos_menu_items where id = ${itemId} and finance_item_id is not null
    union all select 1 from pos_variants where item_id = ${itemId} and finance_item_id is not null and (${variantId ?? null}::uuid is null or id = ${variantId ?? null}::uuid)`)
  if (stocked) fail('recipe_conflict')
}

/** The other side: a menu row that is given a stock item must not have a recipe. */
export async function refuseRecipeForStock(tx: Tx, itemId: string, variantId?: string | null) {
  await tx.execute(sql`select 1 from pos_menu_items where id = ${itemId} for update`)
  const has = await one(tx, variantId === undefined
    ? sql`select 1 as x from pos_recipe_lines where (target_kind = 'item' and target_id = ${itemId}) or (target_kind = 'variant' and target_id in (select id from pos_variants where item_id = ${itemId}))`
    : sql`select 1 as x from pos_recipe_lines where (target_kind = 'item' and target_id = ${itemId}) or (target_kind = 'variant' and target_id = ${variantId}::uuid)`)
  if (has) fail('recipe_conflict')
}

async function stockItem(tx: Tx, id: string) {
  const item = (await one<{ uom: string; tracked: boolean }>(tx, sql`select uom, has_batch or has_serial as tracked from finance_items where id = ${id} and is_stock and archived_at is null`)) ?? fail('no_such_record')
  // POS names no batch or serial, so finance would refuse the entry for good.
  return item.tracked ? fail('tracked_item') : item
}

export async function saveRecipe(actor: Actor, input: unknown) {
  return run(actor, recipeSchema, input, async (tx, d, tenant) => {
    const parent = await parentOf(tx, d.targetKind, d.targetId)
    const { outlet } = await needAt(tx, actor, 'manager', parent.table, parent.id)
    if (d.lines.length) {
      if (!outlet.warehouseId) fail('no_warehouse')
      if (d.targetKind !== 'modifier') await refuseStockAndRecipe(tx, parent.id, d.targetKind === 'variant' ? d.targetId : undefined)
    }
    await tx.execute(sql`delete from pos_recipe_lines where target_kind = ${d.targetKind} and target_id = ${d.targetId}`)
    for (const l of d.lines) {
      const milli = toStockMilli(l.qty, l.uom, (await stockItem(tx, l.financeItemId)).uom)
      if (milli < 1 || milli > 100_000_000) fail('bad_state')
      await tx.execute(sql`insert into pos_recipe_lines (institution_id, outlet_id, target_kind, target_id, finance_item_id, qty_milli, created_by)
        values (${tenant}, ${outlet.id}, ${d.targetKind}, ${d.targetId}, ${l.financeItemId}, ${milli}, ${actor.id})`)
    }
    await writeAudit(tx, actor, 'pos.recipe_saved', 'pos_recipe_lines', d.targetId, null, { targetKind: d.targetKind, lines: d.lines.length })
    return { id: d.targetId, notice: 'Recipe saved.' }
  })
}

export async function getRecipe(actor: Actor, input: unknown) {
  return run(actor, recipeQuerySchema, input, async (tx, d) => {
    const parent = await parentOf(tx, d.targetKind, d.targetId)
    await needAt(tx, actor, 'manager', parent.table, parent.id)
    return rows(tx, sql`select r.finance_item_id as "financeItemId", i.code, i.name, i.uom, r.qty_milli::float8 as "qtyMilli" from pos_recipe_lines r join finance_items i on i.id = r.finance_item_id
      where r.target_kind = ${d.targetKind} and r.target_id = ${d.targetId} order by i.code`)
  })
}

/**
 * Freeze what a bill used, as the recipes stand now (D2361): the variant's recipe, else the item's, plus each
 * modifier's. A combo line already names its component's item and variant. Returns the posting to send, if any.
 */
export async function consumeWithin(tx: Tx, tenant: string, outletId: string, billId: string, orderId: string): Promise<string | null> {
  const made = await tx.execute(sql`insert into pos_bill_consumption (institution_id, bill_id, order_line_id, finance_item_id, qty_milli)
    select ${tenant}, ${billId}, l.id, r.finance_item_id, sum(r.qty_milli) * l.qty
    from pos_order_lines l join pos_recipe_lines r on r.outlet_id = ${outletId} and (
      (r.target_kind = 'variant' and r.target_id = l.variant_id)
      or (r.target_kind = 'item' and r.target_id = l.menu_item_id and not exists (select 1 from pos_recipe_lines v where v.target_kind = 'variant' and v.target_id = l.variant_id))
      or (r.target_kind = 'modifier' and r.target_id::text in (select m->>'modifierId' from jsonb_array_elements(l.modifiers) m)))
    where l.order_id = ${orderId} and l.status = 'active'
    group by l.id, r.finance_item_id`)
  if (!made.rowCount) return null
  return (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outletId}, 'consumption', ${billId}) returning id`))!.id
}

/** What a credit note puts back, per order line and item: the credited share of what that line used (D2363). */
export async function restockRows(tx: Tx, creditIds: SQL) {
  return rows<{ creditId: string; orderLineId: string; itemId: string; qtyMilli: number }>(tx, sql`with cr as (select id, bill_id from pos_credit_notes where id in (${creditIds})),
    billed as (select order_line_id, sum(qty_milli) as q from pos_bill_lines where bill_id in (select bill_id from cr) group by 1),
    back as (select cr.id as credit_id, cr.bill_id, bl.order_line_id, sum(cl.qty_milli) as q from cr join pos_credit_lines cl on cl.credit_id = cr.id join pos_bill_lines bl on bl.id = cl.bill_line_id group by 1, 2, 3)
    select back.credit_id as "creditId", c.order_line_id as "orderLineId", c.finance_item_id as "itemId", (c.qty_milli * back.q::bigint / billed.q::bigint)::float8 as "qtyMilli"
    from back join pos_bill_consumption c on c.bill_id = back.bill_id and c.order_line_id = back.order_line_id join billed on billed.order_line_id = back.order_line_id
    order by 1, 2`)
}

/** Lock a store's rows for these items, in the order every posting takes them. */
export const lockBins = (tx: Tx, store: string | null, itemIds: string[]) => tx.execute(sql`select 1 from finance_stock_bins where warehouse_id = ${store}
  and item_id in (${sql.join(itemIds.map((id) => sql`${id}::uuid`), sql`, `)}) order by item_id for update`)

/** What the unposted postings will still move in a store, per item, in thousandths (NEW-1453). */
async function queuedMoves(tx: Tx, store: string) {
  const queued = (kind: string) => sql`select p.source_id from pos_postings p join pos_outlets o on o.id = p.outlet_id
    where p.status <> 'posted' and p.source_kind = ${kind} and o.warehouse_id = ${store}`
  const moves = await rows<{ itemId: string; qtyMilli: number }>(tx, sql`
    select finance_item_id as "itemId", -qty_milli::float8 as "qtyMilli" from pos_bill_lines where finance_item_id is not null and bill_id in (${queued('bill')})
    union all select l.finance_item_id, c.qty_milli::float8 from pos_credit_lines c join pos_bill_lines l on l.id = c.bill_line_id where l.finance_item_id is not null and c.credit_id in (${queued('credit')})
    union all select finance_item_id, -qty_milli::float8 from pos_bill_consumption where bill_id in (${queued('consumption')})
    union all select finance_item_id, -qty_milli::float8 from pos_wastage where id in (${queued('wastage')})
    union all select finance_item_id, diff_milli::float8 from pos_stock_count_lines where count_id in (${queued('count')})`)
  const total = new Map<string, number>()
  for (const m of [...moves, ...(await restockRows(tx, queued('restock')))]) total.set(m.itemId, (total.get(m.itemId) ?? 0) + Number(m.qtyMilli))
  return total
}

/** After the record commits: post it once, as a bill does; a failure leaves it in the queue. */
async function send<T extends { postingId: string; replayed?: boolean }>(actor: Actor, out: T) {
  // A repeat of the same Idempotency-Key: the first call sent it, and the job takes it from there.
  if (out.replayed) return out
  try { return { ...out, postingState: await postNow(actor, out.postingId) } } catch { return { ...out, postingState: 'pending' } }
}

type Recorded = { id: string; postingId: string; notice: string; replayed?: boolean }
/** What a repeated call reads back: the record the first one made (NEW-1456). */
const recorded = (tx: Tx, kind: 'wastage' | 'count', notice: string) => async (id: string): Promise<Recorded | undefined> => {
  const p = await one<{ id: string }>(tx, sql`select id from pos_postings where source_kind = ${kind} and source_id = ${id}`)
  return p && { id, postingId: p.id, notice }
}

const queue = async (tx: Tx, tenant: string, outlet: Outlet, kind: 'wastage' | 'count', id: string) =>
  (await one<{ id: string }>(tx, sql`insert into pos_postings (institution_id, outlet_id, source_kind, source_id) values (${tenant}, ${outlet.id}, ${kind}, ${id}) returning id`))!.id

export async function recordWastage(actor: Actor, input: unknown) {
  return send(actor, await run(actor, wastageSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'manager', d.outletId)
    if (!outlet.warehouseId) fail('no_warehouse')
    rejectCardNumber(d.reason)
    return idem<Recorded>(tx, actor, 'wastage_record', d, async () => {
      const milli = toStockMilli(d.qty, d.uom, (await stockItem(tx, d.financeItemId)).uom)
      if (milli < 1) fail('bad_state')
      const id = (await one<{ id: string }>(tx, sql`insert into pos_wastage (institution_id, outlet_id, finance_item_id, qty_milli, reason, business_date, recorded_by)
        values (${tenant}, ${outlet.id}, ${d.financeItemId}, ${milli}, ${d.reason}, ${await businessDate(tx, tenant)}, ${actor.id}) returning id`))!.id
      const postingId = await queue(tx, tenant, outlet, 'wastage', id)
      await writeAudit(tx, actor, 'pos.wastage_recorded', 'pos_wastage', id, d.reason)
      return { id, postingId, notice: 'Wastage recorded.' }
    }, recorded(tx, 'wastage', 'Wastage recorded.'))
  }))
}

export async function countStock(actor: Actor, input: unknown) {
  return send(actor, await run(actor, countSchemaStock, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'manager', d.outletId)
    if (!outlet.warehouseId) fail('no_warehouse')
    return idem<Recorded>(tx, actor, 'stock_count', d, async () => {
      const id = (await one<{ id: string }>(tx, sql`insert into pos_stock_counts (institution_id, outlet_id, business_date, counted_by)
        values (${tenant}, ${outlet.id}, ${await businessDate(tx, tenant)}, ${actor.id}) returning id`))!.id
      // Locked first: a posting under way finishes, and the next one waits until the difference is frozen.
      const store = outlet.warehouseId!
      await lockBins(tx, store, d.lines.map((l) => l.financeItemId))
      const waiting = await queuedMoves(tx, store)
      for (const l of d.lines) {
        const milli = toStockMilli(l.qty, l.uom, (await stockItem(tx, l.financeItemId)).uom)
        const held = Number((await one<{ q: string }>(tx, sql`select qty_milli as q from finance_stock_bins where item_id = ${l.financeItemId} and warehouse_id = ${store}`))?.q ?? 0)
        await tx.execute(sql`insert into pos_stock_count_lines (institution_id, count_id, finance_item_id, qty_milli, diff_milli)
          values (${tenant}, ${id}, ${l.financeItemId}, ${milli}, ${milli - held - (waiting.get(l.financeItemId) ?? 0)})`)
      }
      const postingId = await queue(tx, tenant, outlet, 'count', id)
      await writeAudit(tx, actor, 'pos.stock_counted', 'pos_stock_counts', id, null, { lines: d.lines.length })
      return { id, postingId, notice: 'Count recorded.' }
    }, recorded(tx, 'count', 'Count recorded.'))
  }))
}

export type StockRow = { itemId: string; code: string; name: string; uom: string; qtyMilli: number; valuePaise: number; reorderLevelMilli: number | null; low: boolean }

/** What the recipe, wastage and count forms choose from. */
export async function stockChoices(actor: Actor, outletId?: string) {
  return withTenant(tenantOf(actor), async (tx) => {
    const { outlet } = await need(tx, actor, 'manager', outletId)
    const items = await rows<{ id: string; label: string }>(tx, sql`select id, name || ' (' || code || ', ' || uom || ')' as label from finance_items where is_stock and not has_batch and not has_serial and archived_at is null order by code`)
    const targets = await rows<{ kind: string; id: string; name: string; lines: number }>(tx, sql`select t.kind, t.id, t.name, (select count(*) from pos_recipe_lines r where r.target_kind = t.kind and r.target_id = t.id)::int as lines from (
        select 'item' as kind, id, name from pos_menu_items where outlet_id = ${outlet.id}
        union all select 'variant', v.id, i.name || ': ' || v.name from pos_variants v join pos_menu_items i on i.id = v.item_id where i.outlet_id = ${outlet.id}
        union all select 'modifier', m.id, g.name || ': ' || m.name from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id where g.outlet_id = ${outlet.id}) t order by t.name`)
    return { items, targets }
  })
}

/** The items of an outlet's store: those that have moved there, and those its recipes name. */
export async function stockRows(tx: Tx, outletId: string) {
  return rows<StockRow>(tx, sql`select i.id as "itemId", i.code, i.name, i.uom, coalesce(b.qty_milli, 0)::float8 as "qtyMilli", coalesce(b.value_paise, 0)::float8 as "valuePaise",
      i.reorder_level_milli::float8 as "reorderLevelMilli", coalesce(coalesce(b.qty_milli, 0) <= i.reorder_level_milli, false) as low
    from pos_outlets o join finance_items i on i.institution_id = o.institution_id and i.is_stock and i.archived_at is null
      left join finance_stock_bins b on b.item_id = i.id and b.warehouse_id = o.warehouse_id
    where o.id = ${outletId} and o.warehouse_id is not null and (b.item_id is not null or exists (select 1 from pos_recipe_lines r where r.outlet_id = o.id and r.finance_item_id = i.id))
    order by i.code`)
}

export async function lowStock(actor: Actor, input: unknown = {}) {
  const { outletId } = z.object(outletHint).parse(input ?? {})
  return withTenant(tenantOf(actor), async (tx) => {
    const { outlet } = await need(tx, actor, 'kitchen', outletId)
    return (await stockRows(tx, outlet.id)).filter((r) => r.low)
  })
}
