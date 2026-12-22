import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { fail, resolveScope, rows, run, scopeHint, type Actor, type Tx } from './core'

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
export const rangeSchema = z.object({ from: date, to: date, registerId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...scopeHint }).meta({ id: 'PosReportRange' })
const seriesSchema = z.object({ registerId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...scopeHint })
type Range = z.infer<typeof rangeSchema>
type Row = Record<string, unknown>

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

export async function seriesReport(actor: Actor, input: unknown = {}) {
  return run(actor, seriesSchema, input ?? {}, async (tx, d) => {
    const { outlets } = await resolveScope(tx, actor, d.outletId)
    const counters = await rows<{ outletId: string; registerId: string; register: string; series: string; scope: string; last: number }>(tx, sql`
      select r.outlet_id as "outletId", c.counter_key as "registerId", r.code as register, c.series, c.scope, c.last_value as last from pos_series_counters c join pos_registers r on r.id = c.counter_key
      where r.outlet_id in (${sql.join(outlets.map((o) => sql`${o.id}::uuid`), sql`, `)}) and c.series in ('bill', 'credit') and (${d.registerId ?? null}::uuid is null or c.counter_key = ${d.registerId ?? null}::uuid) order by r.code, c.series, c.scope`)
    const out = []
    for (const c of counters) {
      const gaps = await rows<{ g: number }>(tx, sql`select pos_series_gaps as g from pos_series_gaps(${c.outletId}::uuid, ${c.series}, ${c.scope}, ${c.registerId}::uuid)`)
      out.push({ registerId: c.registerId, register: c.register, series: c.series, scope: c.scope, last: c.last, gaps: gaps.map((g) => Number(g.g)) })
    }
    return out
  })
}

/** Guests and their points are tenant-wide (D2331), so this one is not split by outlet. */
export const loyaltyReport = (actor: Actor, input: unknown) => run(actor, rangeSchema, input, async (tx, d) => {
  await resolveScope(tx, actor, d.outletId)
  checkRange(d)
  const sums = await rows<{ kind: string; points: number }>(tx, sql`select kind, sum(points)::int as points from pos_loyalty_ledger
    where (created_at at time zone coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata'))::date
      between ${d.from}::date and ${d.to}::date group by 1`)
  const by = (k: string) => Number(sums.find((s) => s.kind === k)?.points ?? 0)
  const tot = (await rows<{ outstanding: number; guests: number }>(tx, sql`select coalesce(sum(b), 0)::int as outstanding, count(*) filter (where b > 0)::int as guests from (select sum(points) as b from pos_loyalty_ledger group by guest_id) x`))[0]!
  return { earned: by('earn'), redeemed: -by('redeem'), expired: -by('expire'), reversed: -by('reverse_earn'), restored: by('restore_redeem'), outstandingPoints: Number(tot.outstanding), guestsWithBalance: Number(tot.guests) }
})
