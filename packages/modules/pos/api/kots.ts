import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { bump, fail, lockOrder, need, needAt, one, outletHint, rows, run, writeAudit, type Actor } from './core'
import { nextCounter } from './counters'
import { sessionAt } from './sessions'

const version = z.coerce.number().int().min(1)
export const sendSchema = z.object({ orderId: z.uuid(), expectedVersion: version }).meta({ id: 'PosSendKots' })
export const kotStatusSchema = z.object({ kotId: z.uuid(), status: z.enum(['ready', 'served']) }).meta({ id: 'PosKotStatus' })
const listSchema = z.object({ status: z.enum(['sent', 'ready', 'served']).optional(), sinceMinutes: z.coerce.number().int().min(1).max(1440).default(240), ...outletHint })

type L = { id: string; stationId: string; name: string; qty: number; detail: string | null }

export async function sendKots(actor: Actor, input: unknown) {
  return run(actor, sendSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_orders', d.orderId)
    const o = await lockOrder(tx, d.orderId, d.expectedVersion)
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
  })
}

export async function listKots(actor: Actor, input: unknown = {}) {
  return run(actor, listSchema, input ?? {}, async (tx, d) => {
    const { outlet } = await need(tx, actor, 'cashier', d.outletId)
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
    await needAt(tx, actor, 'cashier', 'pos_kots', d.kotId)
    const k = await one<{ status: string }>(tx, sql`select status from pos_kots where id = ${d.kotId} for update`)
    if (!k) fail('no_such_record')
    const rank: Record<string, number> = { sent: 0, ready: 1, served: 2 }
    if (rank[d.status]! <= rank[k!.status]!) fail('bad_state')
    await tx.execute(sql`update pos_kots set status = ${d.status}, status_at = now() where id = ${d.kotId}`)
    return { notice: 'Updated.' }
  })
}
