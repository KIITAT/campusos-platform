import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { fail, history, idList, need, needAt, one, outletHint, outletIdOf, rows, run, tenantOf, writeAudit, type Actor, type Tx } from './core'
import { hasPaise } from './setup'
import { refuseRecipeForStock } from './inventory'
import { expandCombo } from './pricing'

const optId = z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional())
const active = z.preprocess(ticked, z.boolean()).default(true)
const paise = (max: number) => z.coerce.number().int().min(0).max(max)

export const itemSchema = z.object({
  id: optId,
  code: z.string().regex(/^[A-Z0-9-]{1,12}$/),
  name: z.string().trim().min(1).max(60),
  category: z.string().trim().min(1).max(30),
  pricePaise: paise(10_000_000),
  stationId: z.uuid(),
  taxTemplateId: optId,
  hsnSac: z.string().regex(/^[0-9]{4,8}$/).default('9963'),
  financeItemId: optId,
  description: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.string().trim().max(200).optional()),
  diet: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.enum(['veg', 'non_veg', 'egg']).optional()),
  active,
  position: z.coerce.number().int().min(0).max(999).default(0),
  ...outletHint,
}).meta({ id: 'PosMenuItem' })
export const variantSchema = z.object({ id: optId, itemId: z.uuid(), name: z.string().trim().min(1).max(30), pricePaise: paise(10_000_000), financeItemId: optId, active }).meta({ id: 'PosVariant' })
export const groupSchema = z.object({ id: optId, name: z.string().trim().min(1).max(40), minSelect: z.coerce.number().int().min(0).max(5).default(0), maxSelect: z.coerce.number().int().min(1).max(10).default(1), active, ...outletHint })
  .refine((g) => g.minSelect <= g.maxSelect, { message: 'min is more than max' }).meta({ id: 'PosModifierGroup' })
export const modifierSchema = z.object({ id: optId, groupId: z.uuid(), name: z.string().trim().min(1).max(30), deltaPaise: paise(1_000_000).default(0), active }).meta({ id: 'PosModifier' })
// A missing list is refused, not read as empty. A form cannot post an empty list, so its `none` box stands for one.
export const linkSchema = z.object({ itemId: z.uuid(), groupIds: z.preprocess((v) => (Array.isArray(v) && v.length === 1 && v[0] === 'none' ? [] : idList(v)), z.array(z.uuid()).max(10)) }).meta({ id: 'PosLinkGroups' })
export const comboSchema = z.object({
  id: optId,
  code: z.string().regex(/^[A-Z0-9-]{1,12}$/),
  name: z.string().trim().min(1).max(60),
  pricePaise: paise(10_000_000),
  active,
  components: z.array(z.object({ itemId: z.uuid(), variantId: optId, qty: z.coerce.number().int().min(1).max(20), sharePaise: paise(10_000_000) })).min(1).max(12),
  ...outletHint,
}).meta({ id: 'PosCombo' })

const LIMIT_ITEMS = 200
const LIMIT_GROUPS = 40

async function must(tx: Tx, table: string, id: string | undefined) {
  if (!id) return
  if (!(await one(tx, sql.raw(`select 1 as x from ${table} where id = '${id}'`)))) fail('no_such_record')
}

/** While prices include GST a menu price is a whole number of rupees (D2335). */
const wholeRupees = (outlet: { pricesIncludeTax: boolean }, ...paise: number[]) => {
  if (outlet.pricesIncludeTax && paise.some((p) => p % 100 !== 0)) fail('whole_rupees')
}

export async function saveItem(actor: Actor, input: unknown) {
  return run(actor, itemSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.id ? await needAt(tx, actor, 'admin', 'pos_menu_items', d.id) : await need(tx, actor, 'admin', d.outletId ?? (await outletIdOf(tx, 'pos_stations', d.stationId)))
    wholeRupees(outlet, d.pricePaise)
    if (!(await one(tx, sql`select 1 as x from pos_stations where id = ${d.stationId} and outlet_id = ${outlet.id} and active`))) fail('no_such_record')
    await must(tx, 'finance_tax_templates', d.taxTemplateId)
    await must(tx, 'finance_items', d.financeItemId)
    let id = d.id
    if (id) {
      const cur = await one(tx, sql`select 1 as x from pos_menu_items where id = ${id} for update`)
      if (!cur) fail('no_such_record')
      if (d.financeItemId) await refuseRecipeForStock(tx, id)
      await tx.execute(sql`update pos_menu_items set code = ${d.code}, name = ${d.name}, category = ${d.category}, price_paise = ${d.pricePaise}, station_id = ${d.stationId},
        tax_template_id = ${d.taxTemplateId ?? null}, hsn_sac = ${d.hsnSac}, finance_item_id = ${d.financeItemId ?? null}, description = ${d.description ?? null}, diet = ${d.diet ?? null}, active = ${d.active}, position = ${d.position}, rev = rev + 1 where id = ${id}`)
    } else {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_menu_items where outlet_id = ${outlet.id}`)
      if (n!.n >= LIMIT_ITEMS) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_menu_items (institution_id, outlet_id, code, name, category, price_paise, station_id, tax_template_id, hsn_sac, finance_item_id, active, position, description, diet)
        values (${tenant}, ${outlet.id}, ${d.code}, ${d.name}, ${d.category}, ${d.pricePaise}, ${d.stationId}, ${d.taxTemplateId ?? null}, ${d.hsnSac}, ${d.financeItemId ?? null}, ${d.active}, ${d.position}, ${d.description ?? null}, ${d.diet ?? null}) returning id`))!.id
    }
    return revised(tx, actor, outlet.id, 'item', 'pos_menu_items', id!)
  })
}

/** Writes the history row for a saved row and returns what a caller needs. */
async function revised(tx: Tx, actor: Actor, outletId: string, entity: 'item' | 'variant' | 'group' | 'modifier' | 'combo', table: string, id: string, extra: Record<string, unknown> = {}, audited = true) {
  const row = await one<{ j: Record<string, unknown> }>(tx, sql.raw(`select to_jsonb(t) as j from ${table} t where id = '${id}'`))
  const snap = { ...row!.j, ...extra } as { id: string; rev: number } & Record<string, unknown>
  await history(tx, actor, outletId, entity, snap)
  if (audited) await writeAudit(tx, actor, 'pos.menu_saved', table, id, null)
  return { id, rev: snap.rev, notice: 'Saved.' }
}

export async function saveVariant(actor: Actor, input: unknown) {
  return run(actor, variantSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'admin', 'pos_menu_items', d.itemId)
    wholeRupees(outlet, d.pricePaise)
    await must(tx, 'finance_items', d.financeItemId)
    let id = d.id
    if (id && !(await one(tx, sql`select 1 as x from pos_variants where id = ${id} and item_id = ${d.itemId}`))) fail('no_such_record')
    if (d.financeItemId) await refuseRecipeForStock(tx, d.itemId, id ?? null)
    if (id) await tx.execute(sql`update pos_variants set name = ${d.name}, price_paise = ${d.pricePaise}, finance_item_id = ${d.financeItemId ?? null}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_variants (institution_id, item_id, name, price_paise, finance_item_id, active) values (${tenant}, ${d.itemId}, ${d.name}, ${d.pricePaise}, ${d.financeItemId ?? null}, ${d.active}) returning id`))!.id
    return revised(tx, actor, outlet.id, 'variant', 'pos_variants', id!)
  })
}

export async function saveGroup(actor: Actor, input: unknown) {
  return run(actor, groupSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.id ? await needAt(tx, actor, 'admin', 'pos_modifier_groups', d.id) : await need(tx, actor, 'admin', d.outletId)
    let id = d.id
    if (id) await tx.execute(sql`update pos_modifier_groups set name = ${d.name}, min_select = ${d.minSelect}, max_select = ${d.maxSelect}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
    else {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_modifier_groups where outlet_id = ${outlet.id}`)
      if (n!.n >= LIMIT_GROUPS) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_modifier_groups (institution_id, outlet_id, name, min_select, max_select, active) values (${tenant}, ${outlet.id}, ${d.name}, ${d.minSelect}, ${d.maxSelect}, ${d.active}) returning id`))!.id
    }
    return revised(tx, actor, outlet.id, 'group', 'pos_modifier_groups', id!)
  })
}

export async function saveModifier(actor: Actor, input: unknown) {
  return run(actor, modifierSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'admin', 'pos_modifier_groups', d.groupId)
    wholeRupees(outlet, d.deltaPaise)
    let id = d.id
    if (id && !(await one(tx, sql`select 1 as x from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id where m.id = ${id} and g.outlet_id = ${outlet.id}`))) fail('no_such_record')
    if (id) await tx.execute(sql`update pos_modifiers set name = ${d.name}, delta_paise = ${d.deltaPaise}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_modifiers (institution_id, group_id, name, delta_paise, active) values (${tenant}, ${d.groupId}, ${d.name}, ${d.deltaPaise}, ${d.active}) returning id`))!.id
    return revised(tx, actor, outlet.id, 'modifier', 'pos_modifiers', id!)
  })
}

export async function linkGroups(actor: Actor, input: unknown) {
  return run(actor, linkSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'admin', 'pos_menu_items', d.itemId)
    for (const g of d.groupIds) if ((await outletIdOf(tx, 'pos_modifier_groups', g)) !== outlet.id) fail('no_such_record')
    await tx.execute(sql`delete from pos_item_groups where item_id = ${d.itemId}`)
    for (const g of new Set(d.groupIds)) await tx.execute(sql`insert into pos_item_groups (institution_id, item_id, group_id) values (${tenant}, ${d.itemId}, ${g})`)
    await tx.execute(sql`update pos_menu_items set rev = rev + 1 where id = ${d.itemId}`)
    return revised(tx, actor, outlet.id, 'item', 'pos_menu_items', d.itemId, { groupIds: d.groupIds })
  })
}

export async function saveCombo(actor: Actor, input: unknown) {
  return run(actor, comboSchema, input, async (tx, d, tenant) => {
    const { outlet } = d.id ? await needAt(tx, actor, 'admin', 'pos_combos', d.id) : await need(tx, actor, 'admin', d.outletId ?? (await outletIdOf(tx, 'pos_menu_items', d.components[0]!.itemId)))
    wholeRupees(outlet, d.pricePaise, ...d.components.map((c) => c.sharePaise))
    expandCombo({ pricePaise: d.pricePaise }, d.components.map((c) => ({ ...c, variantId: c.variantId ?? null, name: '' })), 1)
    for (const c of d.components) {
      if ((await outletIdOf(tx, 'pos_menu_items', c.itemId)) !== outlet.id) fail('no_such_record')
      if (c.variantId && !(await one(tx, sql`select 1 as x from pos_variants where id = ${c.variantId} and item_id = ${c.itemId}`))) fail('no_such_record')
    }
    let id = d.id
    if (id) {
      await tx.execute(sql`update pos_combos set code = ${d.code}, name = ${d.name}, price_paise = ${d.pricePaise}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
      await tx.execute(sql`delete from pos_combo_components where combo_id = ${id}`)
    } else id = (await one<{ id: string }>(tx, sql`insert into pos_combos (institution_id, outlet_id, code, name, price_paise, active) values (${tenant}, ${outlet.id}, ${d.code}, ${d.name}, ${d.pricePaise}, ${d.active}) returning id`))!.id
    for (const c of d.components) {
      await tx.execute(sql`insert into pos_combo_components (institution_id, combo_id, item_id, variant_id, qty, share_paise) values (${tenant}, ${id}, ${c.itemId}, ${c.variantId ?? null}, ${c.qty}, ${c.sharePaise})`)
    }
    return revised(tx, actor, outlet.id, 'combo', 'pos_combos', id!, { components: d.components })
  })
}

/** The active menu for the till: items with their variants and modifier groups, and combos. */
export async function getMenu(actor: Actor, input: unknown = {}) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { outlet } = await need(tx, actor, 'any', z.object(outletHint).parse(input ?? {}).outletId)
    const items = await rows<{ available: boolean; id: string; code: string; name: string; category: string; pricePaise: number; stationId: string; rev: number; position: number }>(tx,
      sql`select available, id, code, name, category, price_paise::float8 as "pricePaise", station_id as "stationId", rev, position from pos_menu_items where outlet_id = ${outlet.id} and active order by position, name`)
    const variants = await rows<{ id: string; itemId: string; name: string; pricePaise: number; rev: number }>(tx, sql`select id, item_id as "itemId", name, price_paise::float8 as "pricePaise", rev from pos_variants where active and item_id in (select id from pos_menu_items where outlet_id = ${outlet.id}) order by price_paise, name`)
    const groups = await rows<{ id: string; name: string; minSelect: number; maxSelect: number; rev: number; itemId: string }>(tx,
      sql`select g.id, g.name, g.min_select as "minSelect", g.max_select as "maxSelect", g.rev, ig.item_id as "itemId" from pos_modifier_groups g join pos_item_groups ig on ig.group_id = g.id where g.outlet_id = ${outlet.id} and g.active order by g.name`)
    const mods = await rows<{ id: string; groupId: string; name: string; deltaPaise: number; rev: number }>(tx, sql`select id, group_id as "groupId", name, delta_paise::float8 as "deltaPaise", rev from pos_modifiers where active and group_id in (select id from pos_modifier_groups where outlet_id = ${outlet.id}) order by name`)
    const combos = await rows<{ id: string; code: string; name: string; pricePaise: number; rev: number }>(tx, sql`select id, code, name, price_paise::float8 as "pricePaise", rev from pos_combos where outlet_id = ${outlet.id} and active order by name`)
    return {
      items: items.map((i) => ({
        ...i,
        variants: variants.filter((v) => v.itemId === i.id),
        groups: groups.filter((g) => g.itemId === i.id).map((g) => ({ id: g.id, name: g.name, minSelect: g.minSelect, maxSelect: g.maxSelect, rev: g.rev, modifiers: mods.filter((m) => m.groupId === g.id) })),
      })),
      combos,
      categories: [...new Set(items.map((i) => i.category))],
    }
  })
}

/** Every active modifier group, including those no item uses yet (the menu lists only linked ones). */
export async function listGroups(actor: Actor, input: unknown = {}) {
  const { outletId } = z.object(outletHint).parse(input ?? {})
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { outlet } = await need(tx, actor, 'admin', outletId)
    return rows<{ id: string; name: string }>(tx, sql`select id, name from pos_modifier_groups where outlet_id = ${outlet.id} and active order by name`)
  })
}

export const historySchema = z.object({ entity: z.enum(['item', 'variant', 'group', 'modifier', 'combo']).optional(), id: optId, ...outletHint })
export async function menuHistory(actor: Actor, input: unknown) {
  return run(actor, historySchema, input, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'admin', d.outletId)
    return rows<{ id: string; entity: string; entityId: string; rev: number; snapshot: unknown; changedAt: string }>(tx, sql`select id, entity, entity_id as "entityId", rev, snapshot, changed_at as "changedAt" from pos_menu_history
      where outlet_id = ${outlet.id} and (${d.entity ?? null}::text is null or entity = ${d.entity ?? null}) and (${d.id ?? null}::uuid is null or entity_id = ${d.id ?? null}::uuid)
      order by changed_at desc, id desc limit 50`)
  })
}

export const availabilitySchema = z.object({ itemId: z.uuid(), available: z.preprocess(ticked, z.boolean()) }).meta({ id: 'PosItemAvailability' })

/** "86": the item stops selling now, without a new revision or a history row (D2349). */
export async function setAvailability(actor: Actor, input: unknown) {
  return run(actor, availabilitySchema, input, async (tx, d) => {
    await needAt(tx, actor, 'kitchen', 'pos_menu_items', d.itemId)
    await tx.execute(sql`update pos_menu_items set available = ${d.available} where id = ${d.itemId}`)
    await writeAudit(tx, actor, 'pos.item_availability', 'pos_menu_items', d.itemId, null, { available: d.available })
    return { notice: d.available ? 'Item available.' : 'Item unavailable.' }
  })
}

export const copyMenuSchema = z.object({ fromOutletId: z.uuid(), toOutletId: z.uuid() }).meta({ id: 'PosMenuCopy' })

/** A second outlet starts from the first one's menu: once, into an empty menu (D2334). */
export async function copyMenu(actor: Actor, input: unknown) {
  return run(actor, copyMenuSchema, input, async (tx, d, tenant) => {
    const { outlet: from } = await need(tx, actor, 'admin', d.fromOutletId)
    const { outlet: to } = await need(tx, actor, 'admin', d.toOutletId)
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'pos-menu:' + to.id}, 0))`)
    if (to.pricesIncludeTax && (await hasPaise(tx, from.id))) fail('whole_rupees')
    if (from.id === to.id || (await one(tx, sql`select 1 as x from pos_menu_items where outlet_id = ${to.id} limit 1`))) fail('bad_state')
    const ids = new Map<string, string>()
    const add = async (entity: 'item' | 'variant' | 'group' | 'modifier' | 'combo', table: string, oldId: string, insert: ReturnType<typeof sql>, extra: Record<string, unknown> = {}) => {
      const id = (await one<{ id: string }>(tx, insert))!.id
      ids.set(oldId, id)
      await revised(tx, actor, to.id, entity, table, id, extra, false)
    }
    for (const s of await rows<{ id: string; code: string; name: string; active: boolean }>(tx, sql`select id, code, name, active from pos_stations where outlet_id = ${from.id}`)) {
      const have = await one<{ id: string }>(tx, sql`select id from pos_stations where outlet_id = ${to.id} and code = ${s.code}`)
      ids.set(s.id, (have ?? (await one<{ id: string }>(tx, sql`insert into pos_stations (institution_id, outlet_id, code, name, active) values (${tenant}, ${to.id}, ${s.code}, ${s.name}, ${s.active}) returning id`))!).id)
    }
    for (const i of await rows<{ id: string; stationId: string }>(tx, sql`select id, station_id as "stationId" from pos_menu_items where outlet_id = ${from.id} order by position, name`)) {
      await add('item', 'pos_menu_items', i.id, sql`insert into pos_menu_items (institution_id, outlet_id, code, name, category, price_paise, station_id, tax_template_id, hsn_sac, finance_item_id, active, position, description, diet)
        select institution_id, ${to.id}, code, name, category, price_paise, ${ids.get(i.stationId)!}, tax_template_id, hsn_sac, finance_item_id, active, position, description, diet from pos_menu_items where id = ${i.id} returning id`)
    }
    for (const v of await rows<{ id: string; itemId: string }>(tx, sql`select v.id, v.item_id as "itemId" from pos_variants v join pos_menu_items i on i.id = v.item_id where i.outlet_id = ${from.id}`)) {
      await add('variant', 'pos_variants', v.id, sql`insert into pos_variants (institution_id, item_id, name, price_paise, finance_item_id, active)
        select institution_id, ${ids.get(v.itemId)!}, name, price_paise, finance_item_id, active from pos_variants where id = ${v.id} returning id`)
    }
    for (const g of await rows<{ id: string }>(tx, sql`select id from pos_modifier_groups where outlet_id = ${from.id}`)) {
      await add('group', 'pos_modifier_groups', g.id, sql`insert into pos_modifier_groups (institution_id, outlet_id, name, min_select, max_select, active)
        select institution_id, ${to.id}, name, min_select, max_select, active from pos_modifier_groups where id = ${g.id} returning id`)
    }
    for (const m of await rows<{ id: string; groupId: string }>(tx, sql`select m.id, m.group_id as "groupId" from pos_modifiers m join pos_modifier_groups g on g.id = m.group_id where g.outlet_id = ${from.id}`)) {
      await add('modifier', 'pos_modifiers', m.id, sql`insert into pos_modifiers (institution_id, group_id, name, delta_paise, active)
        select institution_id, ${ids.get(m.groupId)!}, name, delta_paise, active from pos_modifiers where id = ${m.id} returning id`)
    }
    for (const l of await rows<{ itemId: string; groupId: string }>(tx, sql`select ig.item_id as "itemId", ig.group_id as "groupId" from pos_item_groups ig join pos_menu_items i on i.id = ig.item_id where i.outlet_id = ${from.id}`)) {
      await tx.execute(sql`insert into pos_item_groups (institution_id, item_id, group_id) values (${tenant}, ${ids.get(l.itemId)!}, ${ids.get(l.groupId)!})`)
    }
    for (const c of await rows<{ id: string }>(tx, sql`select id from pos_combos where outlet_id = ${from.id}`)) {
      const parts = await rows<{ itemId: string; variantId: string | null; qty: number; sharePaise: number }>(tx, sql`select item_id as "itemId", variant_id as "variantId", qty, share_paise::float8 as "sharePaise" from pos_combo_components where combo_id = ${c.id}`)
      const components = parts.map((p) => ({ ...p, itemId: ids.get(p.itemId)!, variantId: p.variantId ? ids.get(p.variantId)! : null }))
      const id = (await one<{ id: string }>(tx, sql`insert into pos_combos (institution_id, outlet_id, code, name, price_paise, active)
        select institution_id, ${to.id}, code, name, price_paise, active from pos_combos where id = ${c.id} returning id`))!.id
      for (const p of components) await tx.execute(sql`insert into pos_combo_components (institution_id, combo_id, item_id, variant_id, qty, share_paise) values (${tenant}, ${id}, ${p.itemId}, ${p.variantId}, ${p.qty}, ${p.sharePaise})`)
      await revised(tx, actor, to.id, 'combo', 'pos_combos', id, { components }, false)
    }
    for (const r of await rows<{ id: string; targetId: string }>(tx, sql`select id, target_id as "targetId" from pos_recipe_lines where outlet_id = ${from.id}`)) {
      const at = ids.get(r.targetId)
      if (at) await tx.execute(sql`insert into pos_recipe_lines (institution_id, outlet_id, target_kind, target_id, finance_item_id, qty_milli, created_by)
        select institution_id, ${to.id}, target_kind, ${at}, finance_item_id, qty_milli, ${actor.id} from pos_recipe_lines where id = ${r.id}`)
    }
    await writeAudit(tx, actor, 'pos.menu_copied', 'pos_outlets', to.id, null, { fromOutletId: from.id })
    return { id: to.id, notice: 'Menu copied.' }
  })
}
