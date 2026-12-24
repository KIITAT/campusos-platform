import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { bump, fail, lockOrder, need, needAt, one, outletHint, rows, run, writeAudit, tenantOf, type Actor, type Outlet, type Tx } from './core'
import { nextCounter } from './counters'
import { sessionAt } from './sessions'

const version = z.coerce.number().int().min(1)
export const sendSchema = z.object({ orderId: z.uuid(), expectedVersion: version }).meta({ id: 'PosSendKots' })
export const kotStatusSchema = z.object({ kotId: z.uuid(), status: z.enum(['ready', 'served']) }).meta({ id: 'PosKotStatus' })
const listSchema = z.object({ status: z.enum(['sent', 'ready', 'served']).optional(), sinceMinutes: z.coerce.number().int().min(1).max(1440).default(240), ...outletHint })

type L = { id: string; stationId: string; name: string; qty: number; detail: string | null }

export async function sendKots(actor: Actor, input: unknown) {
  return run(actor, sendSchema, input, async (tx, d) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    return sendKotsWithin(tx, actor, outlet, await lockOrder(tx, d.orderId, d.expectedVersion))
  })
}

/** Tickets for every line of a locked order the kitchen has not seen yet. */
export async function sendKotsWithin(tx: Tx, actor: Actor, outlet: Outlet, o: Awaited<ReturnType<typeof lockOrder>>) {
  const tenant = tenantOf(actor)
  const d = { orderId: o.id }
  if (o.status !== 'open') fail('bad_state')
  const cols = sql`l.id, l.station_id as "stationId", l.name, l.qty,
    nullif(concat_ws(', ', (select string_agg(m->>'name', ', ') from jsonb_array_elements(l.modifiers) m), l.note), '') as detail`
  const adds = await rows<L>(tx, sql`select ${cols} from pos_order_lines l where l.order_id = ${d.orderId} and l.status = 'active' and not l.kot_sent order by l.seq`)
  const cancels = await rows<L>(tx, sql`select ${cols} from pos_order_lines l where l.order_id = ${d.orderId} and l.status = 'void' and l.kot_sent and not l.cancel_sent order by l.seq`)
  if (adds.length === 0 && cancels.length === 0) fail('empty_order')
  const ctx = await one<{ tableCode: string | null; registerCode: string | null }>(tx, sql`select (select code from pos_tables where id = ${o.tableId}) as "tableCode",
    (select r.code from pos_registers r where r.id = (select register_id from pos_sessions where id = coalesce(${(await sessionAt(tx, actor, outlet.id))?.id ?? null}::uuid, ${o.openedSessionId}::uuid))) as "registerCode"`)
  const made: { id: string; kotNo: number; stationCode: string; kind: string }[] = []
  for (const [kind, action, set] of [['new', 'add', adds], ['amend', 'cancel', cancels]] as const) {
    const stations = [...new Set(set.map((l) => l.stationId))]
    for (const st of stations) {
      const no = await nextCounter(tx, tenant, 'kot', outlet.id, o.businessDate)
      const k = await one<{ id: string; code: string }>(tx, sql`with k as (insert into pos_kots (institution_id, outlet_id, order_id, station_id, business_date, kot_no, kind, table_code, channel, order_no, register_code, created_by)
        values (${tenant}, ${outlet.id}, ${d.orderId}, ${st}, ${o.businessDate}, ${no}, ${kind}, ${ctx!.tableCode}, ${o.channel}, ${o.orderNo}, ${ctx!.registerCode}, ${actor.id}) returning id, station_id)
        select k.id, s.code from k join pos_stations s on s.id = k.station_id`)
      for (const l of set.filter((x) => x.stationId === st)) {
        await tx.execute(sql`insert into pos_kot_lines (institution_id, kot_id, order_line_id, action, qty, name, detail) values (${tenant}, ${k!.id}, ${l.id}, ${action}, ${l.qty}, ${l.name}, ${l.detail})`)
      }
      made.push({ id: k!.id, kotNo: no, stationCode: k!.code, kind })
    }
  }
  if (adds.length) await tx.execute(sql`update pos_order_lines set kot_sent = true where id in (select id from pos_order_lines where order_id = ${d.orderId} and status = 'active' and not kot_sent)`)
  if (cancels.length) await tx.execute(sql`update pos_order_lines set cancel_sent = true where order_id = ${d.orderId} and status = 'void' and kot_sent and not cancel_sent`)
  const v = await bump(tx, d.orderId)
  await writeAudit(tx, actor, 'pos.kot_sent', 'pos_orders', d.orderId, null, { kots: made.length })
  return { id: d.orderId, version: v, kots: made }
}

const feedSchema = z.object({ stationId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...outletHint })
export const recallSchema = z.object({ kotId: z.uuid() }).meta({ id: 'PosKotRecall' })
const lineAgg = sql`(select coalesce(jsonb_agg(jsonb_build_object('action', kl.action, 'qty', kl.qty, 'name', kl.name, 'detail', kl.detail) order by kl.name), '[]'::jsonb) from pos_kot_lines kl where kl.kot_id = k.id)`

/** The kitchen screen's poll: open tickets of the last 12 hours, and those just made ready so one can be taken back (D2346). */
export async function getKds(actor: Actor, input: unknown = {}) {
  return run(actor, feedSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'kitchen', d.outletId)
    const kots = await rows(tx, sql`select k.id, k.kot_no as "kotNo", k.kind, k.status, s.code as "stationCode", k.table_code as "tableCode", k.channel, k.order_no as "orderNo", k.register_code as "registerCode",
        case when exists (select 1 from pos_kot_lines kl join pos_order_lines ol on ol.id = kl.order_line_id where kl.kot_id = k.id and ol.table_order_id is not null) then 'qr' else 'till' end as source, extract(epoch from now() - k.created_at)::int as "ageSeconds",
        case when k.status = 'ready' then extract(epoch from now() - k.status_at)::int end as "readySeconds", ${lineAgg} as lines
      from pos_kots k join pos_stations s on s.id = k.station_id
      where k.outlet_id = ${outlet.id} and (${d.stationId ?? null}::uuid is null or k.station_id = ${d.stationId ?? null}::uuid)
        and ((k.status = 'sent' and k.created_at > now() - interval '12 hours') or (k.status = 'ready' and k.status_at > now() - interval '10 minutes'))
      order by k.created_at, k.kot_no limit 100`)
    const stations = await rows(tx, sql`select id, code, name from pos_stations where outlet_id = ${outlet.id} and active order by code`)
    return { kots, kdsWarnMinutes: outlet.kdsWarnMinutes, kdsLateMinutes: outlet.kdsLateMinutes, stations }
  })
}

export async function recallKot(actor: Actor, input: unknown) {
  return run(actor, recallSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'kitchen', 'pos_kots', d.kotId)
    const k = await one<{ status: string; recent: boolean }>(tx, sql`select status, status_at >= now() - interval '600 seconds' as recent from pos_kots where id = ${d.kotId} for update`)
    if (k!.status !== 'ready') fail('bad_state')
    if (!k!.recent) fail('recall_window')
    await tx.execute(sql`update pos_kots set status = 'sent', status_at = now() where id = ${d.kotId}`)
    await writeAudit(tx, actor, 'pos.kot_recalled', 'pos_kots', d.kotId, null)
    return { notice: 'Recalled.' }
  })
}

export async function listKots(actor: Actor, input: unknown = {}) {
  return run(actor, listSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'kitchen', d.outletId)
    return rows(tx, sql`select k.id, k.kot_no as "kotNo", k.kind, k.status, k.table_code as "tableCode", k.channel, k.order_no as "orderNo", k.register_code as "registerCode", s.code as "stationCode",
        extract(epoch from now() - k.created_at)::int as "ageSeconds",
        (select coalesce(jsonb_agg(jsonb_build_object('action', kl.action, 'qty', kl.qty, 'name', kl.name, 'detail', kl.detail) order by kl.name), '[]'::jsonb) from pos_kot_lines kl where kl.kot_id = k.id) as lines
      from pos_kots k join pos_stations s on s.id = k.station_id
      where k.outlet_id = ${outlet.id} and k.created_at > now() - make_interval(mins => ${d.sinceMinutes}) and (${d.status ?? null}::text is null or k.status = ${d.status ?? null})
      order by k.created_at desc, k.kot_no desc limit 200`)
  })
}

export async function setKotStatus(actor: Actor, input: unknown) {
  return run(actor, kotStatusSchema, input, async (tx, d) => {
    // Serving is the till's act; the kitchen only marks a ticket ready (D2345).
    await needAt(tx, actor, d.status === 'served' ? 'cashier' : 'kitchen', 'pos_kots', d.kotId)
    const k = await one<{ status: string }>(tx, sql`select status from pos_kots where id = ${d.kotId} for update`)
    if (!k) fail('no_such_record')
    const rank: Record<string, number> = { sent: 0, ready: 1, served: 2 }
    if (rank[d.status]! <= rank[k!.status]!) fail('bad_state')
    await tx.execute(sql`update pos_kots set status = ${d.status}, status_at = now() where id = ${d.kotId}`)
    return { notice: 'Updated.' }
  })
}
