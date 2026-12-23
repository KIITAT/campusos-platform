import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { ticked } from '@campusos/module-framework'
import { withTenant } from '@campusos/db'
import { fail, history, idList, need, one, rows, run, tenantOf, writeAudit, type Actor, type Tx } from './core'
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
  active,
  position: z.coerce.number().int().min(0).max(999).default(0),
}).meta({ id: 'PosMenuItem' })
export const variantSchema = z.object({ id: optId, itemId: z.uuid(), name: z.string().trim().min(1).max(30), pricePaise: paise(10_000_000), financeItemId: optId, active }).meta({ id: 'PosVariant' })
export const groupSchema = z.object({ id: optId, name: z.string().trim().min(1).max(40), minSelect: z.coerce.number().int().min(0).max(5).default(0), maxSelect: z.coerce.number().int().min(1).max(10).default(1), active })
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
}).meta({ id: 'PosCombo' })

const LIMIT_ITEMS = 200
const LIMIT_GROUPS = 40

async function must(tx: Tx, table: string, id: string | undefined) {
  if (!id) return
  if (!(await one(tx, sql.raw(`select 1 as x from ${table} where id = '${id}'`)))) fail('no_such_record')
}

export async function saveItem(actor: Actor, input: unknown) {
  return run(actor, itemSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    await must(tx, 'pos_stations', d.stationId)
    if (!(await one(tx, sql`select 1 as x from pos_stations where id = ${d.stationId} and active`))) fail('no_such_record')
    await must(tx, 'finance_tax_templates', d.taxTemplateId)
    await must(tx, 'finance_items', d.financeItemId)
    let id = d.id
    if (id) {
      const cur = await one(tx, sql`select 1 as x from pos_menu_items where id = ${id} for update`)
      if (!cur) fail('no_such_record')
      await tx.execute(sql`update pos_menu_items set code = ${d.code}, name = ${d.name}, category = ${d.category}, price_paise = ${d.pricePaise}, station_id = ${d.stationId},
        tax_template_id = ${d.taxTemplateId ?? null}, hsn_sac = ${d.hsnSac}, finance_item_id = ${d.financeItemId ?? null}, active = ${d.active}, position = ${d.position}, rev = rev + 1 where id = ${id}`)
    } else {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_menu_items`)
      if (n!.n >= LIMIT_ITEMS) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_menu_items (institution_id, outlet_id, code, name, category, price_paise, station_id, tax_template_id, hsn_sac, finance_item_id, active, position)
        values (${tenant}, ${outlet.id}, ${d.code}, ${d.name}, ${d.category}, ${d.pricePaise}, ${d.stationId}, ${d.taxTemplateId ?? null}, ${d.hsnSac}, ${d.financeItemId ?? null}, ${d.active}, ${d.position}) returning id`))!.id
    }
    return revised(tx, actor, outlet.id, 'item', 'pos_menu_items', id!)
  })
}

/** Writes the history row for a saved row and returns what a caller needs. */
async function revised(tx: Tx, actor: Actor, outletId: string, entity: 'item' | 'variant' | 'group' | 'modifier' | 'combo', table: string, id: string, extra: Record<string, unknown> = {}) {
  const row = await one<{ j: Record<string, unknown> }>(tx, sql.raw(`select to_jsonb(t) as j from ${table} t where id = '${id}'`))
  const snap = { ...row!.j, ...extra } as { id: string; rev: number } & Record<string, unknown>
  await history(tx, actor, outletId, entity, snap)
  await writeAudit(tx, actor, 'pos.menu_saved', table, id, null)
  return { id, rev: snap.rev, notice: 'Saved.' }
}

export async function saveVariant(actor: Actor, input: unknown) {
  return run(actor, variantSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    await must(tx, 'pos_menu_items', d.itemId)
    await must(tx, 'finance_items', d.financeItemId)
    let id = d.id
    if (id) await tx.execute(sql`update pos_variants set name = ${d.name}, price_paise = ${d.pricePaise}, finance_item_id = ${d.financeItemId ?? null}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_variants (institution_id, item_id, name, price_paise, finance_item_id, active) values (${tenant}, ${d.itemId}, ${d.name}, ${d.pricePaise}, ${d.financeItemId ?? null}, ${d.active}) returning id`))!.id
    return revised(tx, actor, outlet.id, 'variant', 'pos_variants', id!)
  })
}

export async function saveGroup(actor: Actor, input: unknown) {
  return run(actor, groupSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    let id = d.id
    if (id) await tx.execute(sql`update pos_modifier_groups set name = ${d.name}, min_select = ${d.minSelect}, max_select = ${d.maxSelect}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
    else {
      const n = await one<{ n: number }>(tx, sql`select count(*)::int as n from pos_modifier_groups`)
      if (n!.n >= LIMIT_GROUPS) fail('limit_reached')
      id = (await one<{ id: string }>(tx, sql`insert into pos_modifier_groups (institution_id, outlet_id, name, min_select, max_select, active) values (${tenant}, ${outlet.id}, ${d.name}, ${d.minSelect}, ${d.maxSelect}, ${d.active}) returning id`))!.id
    }
    return revised(tx, actor, outlet.id, 'group', 'pos_modifier_groups', id!)
  })
}

export async function saveModifier(actor: Actor, input: unknown) {
  return run(actor, modifierSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    await must(tx, 'pos_modifier_groups', d.groupId)
    let id = d.id
    if (id) await tx.execute(sql`update pos_modifiers set name = ${d.name}, delta_paise = ${d.deltaPaise}, active = ${d.active}, rev = rev + 1 where id = ${id}`)
    else id = (await one<{ id: string }>(tx, sql`insert into pos_modifiers (institution_id, group_id, name, delta_paise, active) values (${tenant}, ${d.groupId}, ${d.name}, ${d.deltaPaise}, ${d.active}) returning id`))!.id
    return revised(tx, actor, outlet.id, 'modifier', 'pos_modifiers', id!)
  })
}

export async function linkGroups(actor: Actor, input: unknown) {
  return run(actor, linkSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    await must(tx, 'pos_menu_items', d.itemId)
    for (const g of d.groupIds) await must(tx, 'pos_modifier_groups', g)
    await tx.execute(sql`delete from pos_item_groups where item_id = ${d.itemId}`)
    for (const g of new Set(d.groupIds)) await tx.execute(sql`insert into pos_item_groups (institution_id, item_id, group_id) values (${tenant}, ${d.itemId}, ${g})`)
    await tx.execute(sql`update pos_menu_items set rev = rev + 1 where id = ${d.itemId}`)
    return revised(tx, actor, outlet.id, 'item', 'pos_menu_items', d.itemId, { groupIds: d.groupIds })
  })
}

export async function saveCombo(actor: Actor, input: unknown) {
  return run(actor, comboSchema, input, async (tx, d, tenant) => {
    const { outlet } = await need(tx, actor, 'admin')
    expandCombo({ pricePaise: d.pricePaise }, d.components.map((c) => ({ ...c, variantId: c.variantId ?? null, name: '' })), 1)
    for (const c of d.components) {
      await must(tx, 'pos_menu_items', c.itemId)
      await must(tx, 'pos_variants', c.variantId)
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
export async function getMenu(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    await need(tx, actor, 'any')
    const items = await rows<{ id: string; code: string; name: string; category: string; pricePaise: number; stationId: string; rev: number; position: number }>(tx,
      sql`select id, code, name, category, price_paise::float8 as "pricePaise", station_id as "stationId", rev, position from pos_menu_items where active order by position, name`)
    const variants = await rows<{ id: string; itemId: string; name: string; pricePaise: number; rev: number }>(tx, sql`select id, item_id as "itemId", name, price_paise::float8 as "pricePaise", rev from pos_variants where active order by price_paise, name`)
    const groups = await rows<{ id: string; name: string; minSelect: number; maxSelect: number; rev: number; itemId: string }>(tx,
      sql`select g.id, g.name, g.min_select as "minSelect", g.max_select as "maxSelect", g.rev, ig.item_id as "itemId" from pos_modifier_groups g join pos_item_groups ig on ig.group_id = g.id where g.active order by g.name`)
    const mods = await rows<{ id: string; groupId: string; name: string; deltaPaise: number; rev: number }>(tx, sql`select id, group_id as "groupId", name, delta_paise::float8 as "deltaPaise", rev from pos_modifiers where active order by name`)
    const combos = await rows<{ id: string; code: string; name: string; pricePaise: number; rev: number }>(tx, sql`select id, code, name, price_paise::float8 as "pricePaise", rev from pos_combos where active order by name`)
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
export async function listGroups(actor: Actor) {
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { outlet } = await need(tx, actor, 'admin')
    return rows<{ id: string; name: string }>(tx, sql`select id, name from pos_modifier_groups where outlet_id = ${outlet.id} and active order by name`)
  })
}

export const historySchema = z.object({ entity: z.enum(['item', 'variant', 'group', 'modifier', 'combo']).optional(), id: optId })
export async function menuHistory(actor: Actor, input: unknown) {
  return run(actor, historySchema, input, async (tx, d) => {
    await need(tx, actor, 'admin')
    return rows<{ id: string; entity: string; entityId: string; rev: number; snapshot: unknown; changedAt: string }>(tx, sql`select id, entity, entity_id as "entityId", rev, snapshot, changed_at as "changedAt" from pos_menu_history
      where (${d.entity ?? null}::text is null or entity = ${d.entity ?? null}) and (${d.id ?? null}::uuid is null or entity_id = ${d.id ?? null}::uuid)
      order by changed_at desc, id desc limit 50`)
  })
}
