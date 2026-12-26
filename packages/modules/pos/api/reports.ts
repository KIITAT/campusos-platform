import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, resolveScope, rows, run, scopeHint, type Actor, type Tx } from './core'
import { restockRows, stockRows, saleCancelled } from './inventory'

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
export const rangeSchema = z.object({ from: date, to: date, registerId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...scopeHint }).meta({ id: 'PosReportRange' })
const seriesSchema = z.object({ registerId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...scopeHint })
type Range = z.infer<typeof rangeSchema>
type Row = Record<string, unknown>
/** The institution's clock, for the date of a timestamp. */
const ZONE = sql`coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata')`

/** One outlet's rows, or every outlet's with its code, so a tenant total never mixes two outlets in one line. */
async function scoped(tx: Tx, actor: Actor, outletId: string | undefined, fn: (outlet: string) => Promise<Row[]>): Promise<Row[]> {
  const { all, outlets } = await resolveScope(tx, actor, outletId)
  const out: Row[] = []
  for (const o of outlets) for (const r of await fn(o.id)) out.push(all ? { ...r, outlet: o.code } : r)
  return out
}

const checkRange = (d: { from: string; to: string }) => {
  const days = (Date.parse(d.to) - Date.parse(d.from)) / 86_400_000
  if (!(days >= 0) || days > 365) fail('bad_state')
}

async function report(actor: Actor, input: unknown, fn: (tx: Tx, d: Range, outlet: string) => Promise<Row[]>) {
  return run(actor, rangeSchema, input, async (tx, d) => {
    checkRange(d)
    return scoped(tx, actor, d.outletId, (outlet) => fn(tx, d, outlet))
  })
}

export const salesReport = (actor: Actor, input: unknown) => report(actor, input, async (tx, d, outlet) => {
  const reg = d.registerId ?? null
  const bills = await rows<{ date: string; channel: string; register: string; bills: number; netPaise: number; taxPaise: number; totalPaise: number; discountPaise: number }>(tx, sql`
    select b.business_date::text as date, b.channel, r.code as register, count(*)::int as bills, sum(b.net_paise)::float8 as "netPaise", sum(b.tax_paise)::float8 as "taxPaise",
      sum(b.total_paise)::float8 as "totalPaise", sum(b.discount_paise)::float8 as "discountPaise"
    from pos_bills b join pos_registers r on r.id = b.register_id
    where b.outlet_id = ${outlet} and b.business_date between ${d.from}::date and ${d.to}::date and (${reg}::uuid is null or b.register_id = ${reg}::uuid) group by 1, 2, 3`)
  const credits = await rows<{ date: string; channel: string; register: string; creditPaise: number }>(tx, sql`
    select c.business_date::text as date, b.channel, r.code as register, sum(c.total_paise)::float8 as "creditPaise"
    from pos_credit_notes c join pos_bills b on b.id = c.bill_id join pos_registers r on r.id = c.register_id
    where c.outlet_id = ${outlet} and c.business_date between ${d.from}::date and ${d.to}::date and (${reg}::uuid is null or c.register_id = ${reg}::uuid) group by 1, 2, 3`)
  const key = (x: { date: string; channel: string; register: string }) => `${x.date}|${x.channel}|${x.register}`
  const map = new Map<string, Record<string, unknown>>()
  for (const b of bills) map.set(key(b), { ...b, creditPaise: 0 })
  for (const c of credits) {
    const cur = map.get(key(c)) ?? { date: c.date, channel: c.channel, register: c.register, bills: 0, netPaise: 0, taxPaise: 0, totalPaise: 0, discountPaise: 0 }
    map.set(key(c), { ...cur, creditPaise: c.creditPaise })
  }
  const out = [...map.values()].map((r) => ({ ...r, netOfCreditsPaise: Number(r.totalPaise) - Number(r.creditPaise) }))
  return out.sort((a, b) => key(a as never).localeCompare(key(b as never)))
})

export const itemsReport = (actor: Actor, input: unknown) => report(actor, input, async (tx, d, outlet) => rows(tx, sql`
  select l.name, (sum(l.qty_milli) - coalesce(sum(cr.q), 0))::float8 as "qtyMilli", (sum(l.taxable_paise) - coalesce(sum(cr.t), 0))::float8 as "netPaise"
  from pos_bill_lines l join pos_bills b on b.id = l.bill_id
  left join (select bill_line_id, sum(qty_milli) as q, sum(taxable_paise) as t from pos_credit_lines group by 1) cr on cr.bill_line_id = l.id
  where b.outlet_id = ${outlet} and b.business_date between ${d.from}::date and ${d.to}::date and (${d.registerId ?? null}::uuid is null or b.register_id = ${d.registerId ?? null}::uuid)
  group by l.name order by l.name`))

export const tendersReport = (actor: Actor, input: unknown) => run(actor, rangeSchema, input, async (tx, d) => {
  checkRange(d)
  const reg = d.registerId ?? null
  const methods = await scoped(tx, actor, d.outletId, (outlet) => rows(tx, sql`select s.id as "sessionId", r.code as register, s.business_date::text as date, t.method, count(*)::int as count, sum(t.amount_paise)::float8 as "amountPaise",
      sum(t.change_paise)::float8 as "changePaise", count(*) filter (where t.match_state = 'unmatched')::int as unmatched
    from pos_tenders t join pos_sessions s on s.id = t.session_id join pos_registers r on r.id = s.register_id
    where s.outlet_id = ${outlet} and s.business_date between ${d.from}::date and ${d.to}::date and (${reg}::uuid is null or s.register_id = ${reg}::uuid) group by 1, 2, 3, 4 order by 3, 2, 4`))
  const sessions = await scoped(tx, actor, d.outletId, (outlet) => rows(tx, sql`select s.id as "sessionId", r.code as register, s.business_date::text as date, s.status, s.expected_cash_paise::float8 as expected, s.counted_cash_paise::float8 as counted, s.variance_paise::float8 as variance
    from pos_sessions s join pos_registers r on r.id = s.register_id where s.outlet_id = ${outlet} and s.business_date between ${d.from}::date and ${d.to}::date and (${reg}::uuid is null or s.register_id = ${reg}::uuid) and s.status = 'closed' order by 3, 2`))
  return { methods, sessions }
})

export const taxReport = (actor: Actor, input: unknown) => report(actor, input, async (tx, d, outlet) => rows(tx, sql`
  select x.rate_bp as "rateBp", x.component, sum(x.taxable)::float8 as "taxablePaise", sum(x.tax)::float8 as "taxPaise" from (
    select t.rate_bp, t.component, t.taxable_paise as taxable, t.tax_paise as tax from pos_bill_taxes t join pos_bills b on b.id = t.bill_id
      where b.outlet_id = ${outlet} and b.business_date between ${d.from}::date and ${d.to}::date and (${d.registerId ?? null}::uuid is null or b.register_id = ${d.registerId ?? null}::uuid)
    union all
    select t.rate_bp, t.component, -t.taxable_paise, -t.tax_paise from pos_credit_taxes t join pos_credit_notes c on c.id = t.credit_id
      where c.outlet_id = ${outlet} and c.business_date between ${d.from}::date and ${d.to}::date and (${d.registerId ?? null}::uuid is null or c.register_id = ${d.registerId ?? null}::uuid)
  ) x group by 1, 2 order by 1, 2`))

export const discountsReport = (actor: Actor, input: unknown) => run(actor, rangeSchema, input, async (tx, d) => {
  checkRange(d)
  const reg = d.registerId ?? null
  const discounts = await scoped(tx, actor, d.outletId, (outlet) => rows(tx, sql`select coalesce(o.discount_kind, 'none') as kind, count(*)::int as bills, sum(b.discount_paise)::float8 as "discountPaise"
    from pos_bills b join pos_orders o on o.id = b.order_id where b.outlet_id = ${outlet} and b.discount_paise > 0 and b.business_date between ${d.from}::date and ${d.to}::date and (${reg}::uuid is null or b.register_id = ${reg}::uuid) group by 1 order by 1`))
  const refunds = await scoped(tx, actor, d.outletId, (outlet) => rows(tx, sql`select r.method, count(*)::int as count, sum(r.amount_paise)::float8 as "amountPaise" from pos_refunds r join pos_credit_notes c on c.id = r.credit_id
    where c.outlet_id = ${outlet} and c.business_date between ${d.from}::date and ${d.to}::date and (${reg}::uuid is null or c.register_id = ${reg}::uuid) group by 1 order by 1`))
  return { discounts, refunds }
})

export async function pendingPostingReport(actor: Actor, input: unknown = {}) {
  return run(actor, z.object(scopeHint), input ?? {}, async (tx, d) =>
    scoped(tx, actor, d.outletId, (outlet) => rows(tx, sql`select id, source_kind as "sourceKind", status, exception_code as "exceptionCode", attempts, extract(epoch from now() - created_at)::int as "ageSeconds" from pos_postings where outlet_id = ${outlet} and status <> 'posted' order by created_at, id`)))
}

type SeriesRange = { from: number; to: number; what: string; date: string | null; person: string | null; reason: string | null }

export async function seriesReport(actor: Actor, input: unknown = {}) {
  return run(actor, seriesSchema, input ?? {}, async (tx, d) => {
    const { outlets } = await resolveScope(tx, actor, d.outletId)
    const counters = await rows<{ outletId: string; outlet: string; registerId: string; register: string; series: string; scope: string; last: number }>(tx, sql`
      select r.outlet_id as "outletId", o.name as outlet, c.counter_key as "registerId", r.code as register, c.series, c.scope, c.last_value as last from pos_series_counters c join pos_registers r on r.id = c.counter_key join pos_outlets o on o.id = r.outlet_id
      where r.outlet_id in (${sql.join(outlets.map((o) => sql`${o.id}::uuid`), sql`, `)}) and c.series in ('bill', 'credit') and (${d.registerId ?? null}::uuid is null or c.counter_key = ${d.registerId ?? null}::uuid) order by o.name, r.code, c.series, c.scope`)
    const out = []
    for (const c of counters) {
      const gaps = await rows<{ g: number }>(tx, sql`select pos_series_gaps as g from pos_series_gaps(${c.outletId}::uuid, ${c.series}, ${c.scope}, ${c.registerId}::uuid)`)
      // Numbers a release set aside (D2395) are explained: they are not gaps, and each leaves the list when its late bill arrives.
      const lost = c.series !== 'bill' ? [] : (await rows<{ seq: number }>(tx, sql`select l.seq from pos_offline_lost l left join pos_bills b on b.register_id = l.register_id and b.series_scope = l.series_scope and b.seq = l.seq
        where l.register_id = ${c.registerId} and l.series_scope = ${c.scope} and b.id is null order by l.seq`)).map((l) => Number(l.seq))
      // Who set them aside or passed them over, when and why, as ranges a person can read (NEW-2715).
      const day = (at: ReturnType<typeof sql>) => sql`(${at} at time zone ${ZONE})::date::text`
      const aside = c.series !== 'bill' ? [] : await rows<SeriesRange>(tx, sql`select min(x.seq) as "from", max(x.seq) as "to", 'set aside for offline billing' as what, ${day(sql`x.declared_at`)} as date, u.name as person, x.reason
        from (select l.seq, l.declared_at, l.declared_by, l.reason, l.seq - row_number() over (partition by l.declared_at, l.declared_by, l.reason order by l.seq) as run
          from pos_offline_lost l left join pos_bills b on b.register_id = l.register_id and b.series_scope = l.series_scope and b.seq = l.seq
          where l.register_id = ${c.registerId} and l.series_scope = ${c.scope} and b.id is null) x
        join users u on u.id = x.declared_by group by x.declared_at, u.name, x.reason, x.run`)
      const skipped = await rows<SeriesRange>(tx, sql`select s.from_seq as "from", s.to_seq as "to", 'moved forward after a restore' as what, ${day(sql`s.declared_at`)} as date, u.name as person, s.reason
        from pos_series_skips s join users u on u.id = s.declared_by where s.register_id = ${c.registerId} and s.series = ${c.series} and s.series_scope = ${c.scope}`)
      const explained = new Set(lost)
      for (const s of skipped) for (let n = s.from; n <= s.to; n++) explained.add(n)
      const unexplained = gaps.map((g) => Number(g.g)).filter((g) => !explained.has(g))
      const ranges = [...aside, ...skipped]
      for (const n of unexplained) {
        const at = ranges.at(-1)
        if (at?.what === 'missing, not explained' && at.to === n - 1) at.to = n
        else ranges.push({ from: n, to: n, what: 'missing, not explained', date: null, person: null, reason: null })
      }
      ranges.sort((a, b) => a.from - b.from)
      out.push({ outlet: c.outlet, registerId: c.registerId, register: c.register, series: c.series, scope: c.scope, last: c.last, gaps: unexplained, lost, ranges })
    }
    return out
  })
}

/** Guests and their points are tenant-wide (D2331), so this one is not split by outlet. */
export const loyaltyReport = (actor: Actor, input: unknown) => run(actor, rangeSchema, input, async (tx, d) => {
  await resolveScope(tx, actor, d.outletId)
  checkRange(d)
  const sums = await rows<{ kind: string; points: number }>(tx, sql`select kind, sum(points)::int as points from pos_loyalty_ledger
    where (created_at at time zone ${ZONE})::date
      between ${d.from}::date and ${d.to}::date group by 1`)
  const by = (k: string) => Number(sums.find((s) => s.kind === k)?.points ?? 0)
  const tot = (await rows<{ outstanding: number; guests: number }>(tx, sql`select coalesce(sum(b), 0)::int as outstanding, count(*) filter (where b > 0)::int as guests from (select sum(points) as b from pos_loyalty_ledger group by guest_id) x`))[0]!
  return { earned: by('earn'), redeemed: -by('redeem'), expired: -by('expire'), reversed: -by('reverse_earn'), restored: by('restore_redeem'), outstandingPoints: Number(tot.outstanding), guestsWithBalance: Number(tot.guests) }
})

const pct = (value: number, net: number) => (net === 0 ? null : Math.round((value * 1000) / net) / 10)

export const stockReport = (actor: Actor, input: unknown = {}) => run(actor, z.object(scopeHint), input ?? {}, async (tx, d) =>
  scoped(tx, actor, d.outletId, (outlet) => stockRows(tx, outlet)))

export const wastageReport = (actor: Actor, input: unknown) => report(actor, input, async (tx, d, outlet) => rows(tx, sql`
  select w.business_date::text as date, i.code, i.name, i.uom, w.qty_milli::float8 as "qtyMilli", w.reason, p.status,
    (select -sum(l.value_change_paise) from finance_stock_ledger l where l.voucher_type = 'stock_entry' and l.voucher_id = p.finance_stock_entry_id)::float8 as "valuePaise"
  from pos_wastage w join finance_items i on i.id = w.finance_item_id join pos_postings p on p.source_kind = 'wastage' and p.source_id = w.id
  where w.outlet_id = ${outlet} and w.business_date between ${d.from}::date and ${d.to}::date order by w.business_date, w.created_at`))

/**
 * What the stock ledger says each order line used, less what its credits put back, for the bills of the range.
 * A stock entry is per bill and item, so its value is shared over the lines by quantity, the parts adding up exactly.
 */
async function consumptionValues(tx: Tx, d: Range, outlet: string) {
  const billed = sql`select id from pos_bills where outlet_id = ${outlet} and business_date between ${d.from}::date and ${d.to}::date
    and (${d.registerId ?? null}::uuid is null or register_id = ${d.registerId ?? null}::uuid)`
  const value = new Map<string, number>()
  const share = (parts: { orderLineId: string; qtyMilli: number }[], total: number) => {
    const all = parts.reduce((s, p) => s + Number(p.qtyMilli), 0)
    let seen = 0
    let done = 0
    for (const p of parts) {
      seen += Number(p.qtyMilli)
      const upTo = all === 0 ? 0 : Math.round((total * seen) / all)
      value.set(p.orderLineId, (value.get(p.orderLineId) ?? 0) + upTo - done)
      done = upTo
    }
  }
  // A fixed number of queries, however many bills the range holds.
  const posted = (kind: 'consumption' | 'restock') => sql`from pos_postings p left join pos_credit_notes c on p.source_kind = 'restock' and c.id = p.source_id
    where p.source_kind = ${kind} and p.status = 'posted' and p.finance_stock_entry_id is not null and coalesce(c.bill_id, p.source_id) in (${billed})
    and not ${saleCancelled(sql`c.bill_id`)}`
  const consumed = await rows<{ sourceId: string; orderLineId: string; itemId: string; qtyMilli: number }>(tx, sql`
    select bill_id as "sourceId", order_line_id as "orderLineId", finance_item_id as "itemId", qty_milli::float8 as "qtyMilli"
    from pos_bill_consumption where bill_id in (${billed}) order by bill_id, order_line_id`)
  const restocked = (await restockRows(tx, sql`select p.source_id ${posted('restock')}`)).map((r) => ({ ...r, sourceId: r.creditId }))
  const used = new Map<string, { orderLineId: string; qtyMilli: number }[]>()
  for (const r of [...consumed, ...restocked]) {
    const key = `${r.sourceId}|${r.itemId}`
    used.set(key, [...(used.get(key) ?? []), r])
  }
  for (const kind of ['consumption', 'restock'] as const) {
    const moved = await rows<{ sourceId: string; itemId: string; paise: number }>(tx, sql`
      select p.source_id as "sourceId", l.item_id as "itemId", sum(l.value_change_paise)::float8 as paise
      from finance_stock_ledger l join (select p.source_id, p.finance_stock_entry_id ${posted(kind)}) p on l.voucher_type = 'stock_entry' and l.voucher_id = p.finance_stock_entry_id
      group by 1, 2`)
    for (const m of moved) share(used.get(`${m.sourceId}|${m.itemId}`) ?? [], -Number(m.paise))
  }
  return value
}

export async function foodCostReport(actor: Actor, input: unknown) {
  return run(actor, rangeSchema, input, async (tx, d) => {
    checkRange(d)
    const items = await scoped(tx, actor, d.outletId, async (outlet) => {
      const values = await consumptionValues(tx, d, outlet)
      const lines = await rows<{ orderLineId: string; itemId: string; name: string; netPaise: number }>(tx, sql`
        select o.id as "orderLineId", o.menu_item_id as "itemId", m.name,
          (sum(l.taxable_paise) - coalesce(sum((select sum(taxable_paise) from pos_credit_lines cl where cl.bill_line_id = l.id)), 0))::float8 as "netPaise"
        from pos_bill_lines l join pos_bills b on b.id = l.bill_id join pos_order_lines o on o.id = l.order_line_id join pos_menu_items m on m.id = o.menu_item_id
        where b.outlet_id = ${outlet} and b.business_date between ${d.from}::date and ${d.to}::date and (${d.registerId ?? null}::uuid is null or b.register_id = ${d.registerId ?? null}::uuid)
        group by o.id, o.menu_item_id, m.name order by m.name`)
      const by = new Map<string, { name: string; netSalesPaise: number; consumptionPaise: number }>()
      for (const l of lines) {
        const cur = by.get(l.itemId) ?? { name: l.name, netSalesPaise: 0, consumptionPaise: 0 }
        cur.netSalesPaise += Number(l.netPaise)
        cur.consumptionPaise += values.get(l.orderLineId) ?? 0
        by.set(l.itemId, cur)
      }
      return [...by.values()].map((r) => ({ ...r, foodCostPct: pct(r.consumptionPaise, r.netSalesPaise) }))
    })
    const net = items.reduce((s, r) => s + Number(r.netSalesPaise), 0)
    const used = items.reduce((s, r) => s + Number(r.consumptionPaise), 0)
    return { items, total: { netSalesPaise: net, consumptionPaise: used, foodCostPct: pct(used, net) } }
  })
}
