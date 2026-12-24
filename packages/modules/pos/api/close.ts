import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { withTenant } from '@campusos/db'
import { fail, isManager, need, needAt, one, outletHint, resolveScope, scopeHint, rejectCardNumber, rows, run, tenantOf, writeAudit, type Actor, type Tx } from './core'
import { expectedCash } from './sessions'
import { activeLease } from './offline'

export const countSchema = z.object({ sessionId: z.uuid(), countedCashPaise: z.coerce.number().int().min(0).max(1_000_000_000) }).meta({ id: 'PosSessionCount' })
export const closeSchema = z.object({ sessionId: z.uuid(), varianceReason: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().min(5).max(200).optional()) }).meta({ id: 'PosSessionClose' })
export const matchSchema = z.object({ tenderId: z.uuid(), state: z.enum(['matched', 'exception']), note: z.string().trim().min(3).max(200) }).meta({ id: 'PosTenderMatch' })

type Sess = { id: string; status: string; registerId: string; openedBy: string; countedBy: string | null; variance: number | null }
const session = async (tx: Tx, id: string) => {
  const s = await one<Sess>(tx, sql`select id, status, register_id as "registerId", opened_by as "openedBy", counted_by as "countedBy", variance_paise::float8 as variance from pos_sessions where id = ${id} for update`)
  if (!s) return fail('no_such_record')
  return s
}
const pendingCheckout = async (tx: Tx, sessionId: string) => !!(await one(tx, sql`select 1 as x from pos_checkouts where session_id = ${sessionId} and status = 'pending'`))

/** What is still open at the close: recorded, never blocking (D1518). */
export async function warningsOf(tx: Tx, sessionId: string) {
  const r = await one<Record<string, number>>(tx, sql`select
    (select count(*) from pos_bills b join pos_postings p on p.source_kind = 'bill' and p.source_id = b.id where b.session_id = ${sessionId} and p.status <> 'posted')::int as "unpostedBills",
    (select count(*) from pos_tenders t where t.session_id = ${sessionId} and t.match_state = 'unmatched')::int as "unmatchedDigitalTenders",
    (select coalesce(sum(r.amount_paise), 0) from pos_refunds r where r.session_id = ${sessionId} and r.status = 'pending_external')::float8 as "pendingRefundPaise",
    (select count(*) from pos_refunds r join pos_credit_notes c on c.id = r.credit_id join pos_bills b on b.id = c.bill_id where b.session_id = ${sessionId} and r.status = 'pending_external')::int as "pendingRefunds",
    (select count(*) from pos_orders where opened_session_id = ${sessionId} and status = 'open')::int as "openOrders",
    (select count(*) from pos_orders where opened_session_id = ${sessionId} and status = 'held')::int as "heldOrders"`)
  return r!
}

export async function countSession(actor: Actor, input: unknown) {
  return run(actor, countSchema, input, async (tx, d) => {
    const { cap } = await needAt(tx, actor, 'cashier', 'pos_sessions', d.sessionId)
    const s = await session(tx, d.sessionId)
    if (s.openedBy !== actor.id && !isManager(cap)) fail('forbidden')
    if (s.status !== 'open') fail('bad_state')
    if (await pendingCheckout(tx, d.sessionId)) fail('checkout_pending')
    // Its cash must hold every offline bill (D2394).
    if (await activeLease(tx, s.registerId)) fail('offline_lease')
    const expected = await expectedCash(tx, d.sessionId)
    const variance = d.countedCashPaise - expected
    await tx.execute(sql`update pos_sessions set status = 'counting', counted_cash_paise = ${d.countedCashPaise}, expected_cash_paise = ${expected}, variance_paise = ${variance}, counted_by = ${actor.id}, counted_at = now() where id = ${d.sessionId}`)
    await writeAudit(tx, actor, 'pos.session_counted', 'pos_sessions', d.sessionId, null, { variancePaise: variance })
    return { id: d.sessionId, expectedCashPaise: expected, variancePaise: variance, warnings: await warningsOf(tx, d.sessionId) }
  })
}

export async function closeSession(actor: Actor, input: unknown) {
  return run(actor, closeSchema, input, async (tx, d) => {
    const { cap } = await needAt(tx, actor, 'cashier', 'pos_sessions', d.sessionId)
    const s = await session(tx, d.sessionId)
    if (s.status !== 'counting') fail('count_first')
    if (await pendingCheckout(tx, d.sessionId)) fail('checkout_pending')
    if (await activeLease(tx, s.registerId)) fail('offline_lease')
    const variance = Number(s.variance)
    if (variance === 0) {
      if (s.countedBy !== actor.id && !isManager(cap)) fail('forbidden')
    } else {
      if (!isManager(cap)) fail('not_manager')
      if (s.countedBy === actor.id) fail('variance_needs_other')
      if (!d.varianceReason) fail('bad_state')
      rejectCardNumber(d.varianceReason)
    }
    const warnings = await warningsOf(tx, d.sessionId)
    await tx.execute(sql`update pos_sessions set status = 'closed', closed_by = ${actor.id}, closed_at = now(), close_warnings = ${JSON.stringify(warnings)}::jsonb,
      variance_reason = ${variance === 0 ? null : d.varianceReason ?? null}, variance_approved_by = ${variance === 0 ? null : actor.id} where id = ${d.sessionId}`)
    await writeAudit(tx, actor, 'pos.session_closed', 'pos_sessions', d.sessionId, null, { variancePaise: variance })
    return { id: d.sessionId, variancePaise: variance, warnings, notice: 'Register closed.' }
  })
}

export const summarySchema = z.object({ sessionId: z.uuid() })
export async function sessionSummary(actor: Actor, input: unknown) {
  return run(actor, summarySchema, input, async (tx, d) => {
    const { cap } = await needAt(tx, actor, 'any', 'pos_sessions', d.sessionId)
    const s = await one<Record<string, unknown>>(tx, sql`select s.id, s.status, s.opened_by as "openedBy", s.business_date::text as "businessDate", r.code as "registerCode", s.opening_float_paise::float8 as "openingFloatPaise",
        s.counted_cash_paise::float8 as "countedCashPaise", s.expected_cash_paise::float8 as "expectedCashPaise", s.variance_paise::float8 as "variancePaise", s.close_warnings as "closeWarnings"
      from pos_sessions s join pos_registers r on r.id = s.register_id where s.id = ${d.sessionId}`)
    if (!s) return fail('no_such_record')
    if (s.openedBy !== actor.id && !(isManager(cap) || cap === 'office')) fail('forbidden')
    const blind = s.status === 'open'
    const tenders = await rows(tx, sql`select method, count(*)::int as count, sum(amount_paise - change_paise)::float8 as "amountPaise", count(*) filter (where match_state = 'unmatched')::int as unmatched from pos_tenders where session_id = ${d.sessionId} group by method order by method`)
    const counts = await one<Record<string, number>>(tx, sql`select (select count(*) from pos_bills where session_id = ${d.sessionId})::int as bills,
      (select count(*) from pos_credit_notes where session_id = ${d.sessionId})::int as credits,
      (select count(*) from pos_checkouts where session_id = ${d.sessionId} and status = 'pending' and created_at < now() - interval '15 minutes')::int as "paymentUnknown"`)
    return { session: blind ? { ...s, countedCashPaise: undefined, expectedCashPaise: undefined, variancePaise: undefined } : s, tenders, ...counts, warnings: await warningsOf(tx, d.sessionId) }
  })
}

export const rollupSchema = z.object({ date: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()), ...scopeHint })
export async function rollup(actor: Actor, input: unknown = {}) {
  return run(actor, rollupSchema, input ?? {}, async (tx, d) => {
    const { outlets, all } = await resolveScope(tx, actor, d.outletId)
    const date = d.date ?? (await one<{ d: string }>(tx, sql`select (now() at time zone coalesce((select time_zone from finance_settings limit 1), 'Asia/Kolkata'))::date::text as d`))!.d
    const regs: { registerId: string; code: string; name: string; outlet?: string }[] = []
    for (const o of outlets) {
      for (const r of await rows<{ registerId: string; code: string; name: string }>(tx, sql`select id as "registerId", code, name from pos_registers where outlet_id = ${o.id} order by code`)) regs.push(all ? { ...r, outlet: o.code } : r)
    }
    const out: Record<string, unknown>[] = []
    for (const r of regs) {
      const x = await one<Record<string, number | string | null>>(tx, sql`select
        (select count(*) from pos_sessions where register_id = ${r.registerId} and business_date = ${date})::int as sessions,
        (select count(*) from pos_sessions where register_id = ${r.registerId} and business_date = ${date} and status <> 'closed')::int as "notClosed",
        (select count(*) from pos_bills where register_id = ${r.registerId} and business_date = ${date})::int as bills,
        coalesce((select sum(net_paise) from pos_bills where register_id = ${r.registerId} and business_date = ${date}), 0)::float8 as "netPaise",
        coalesce((select sum(tax_paise) from pos_bills where register_id = ${r.registerId} and business_date = ${date}), 0)::float8 as "taxPaise",
        coalesce((select sum(total_paise) from pos_bills where register_id = ${r.registerId} and business_date = ${date}), 0)::float8 as "billsTotalPaise",
        coalesce((select sum(c.total_paise) from pos_credit_notes c where c.register_id = ${r.registerId} and c.business_date = ${date}), 0)::float8 as "creditsTotalPaise",
        coalesce((select sum(variance_paise) from pos_sessions where register_id = ${r.registerId} and business_date = ${date} and variance_paise is not null), 0)::float8 as "variancePaise"`)
      const tenders = await rows(tx, sql`select t.method, sum(t.amount_paise - t.change_paise)::float8 as "amountPaise" from pos_tenders t join pos_bills b on b.id = t.bill_id where b.register_id = ${r.registerId} and b.business_date = ${date} group by t.method order by t.method`)
      out.push({ ...r, ...x, totalPaise: Number(x!.billsTotalPaise) - Number(x!.creditsTotalPaise), tenders, state: Number(x!.sessions) === 0 ? 'none' : Number(x!.notClosed) === 0 ? 'closed' : 'open' })
    }
    const sum = (k: string) => out.reduce((n, r) => n + Number(r[k] ?? 0), 0)
    return {
      date, registers: out,
      outlet: { bills: sum('bills'), netPaise: sum('netPaise'), taxPaise: sum('taxPaise'), billsTotalPaise: sum('billsTotalPaise'), creditsTotalPaise: sum('creditsTotalPaise'), totalPaise: sum('totalPaise'), variancePaise: sum('variancePaise') },
      allClosed: out.every((r) => r.state !== 'open'),
    }
  })
}

export async function matchTender(actor: Actor, input: unknown) {
  return run(actor, matchSchema, input, async (tx, d) => {
    await needAt(tx, actor, 'manager', 'pos_tenders', d.tenderId)
    rejectCardNumber(d.note)
    const t = await one<{ method: string }>(tx, sql`select method from pos_tenders where id = ${d.tenderId} for update`)
    if (!t) fail('no_such_record')
    if (t!.method === 'cash') fail('bad_state')
    await tx.execute(sql`update pos_tenders set match_state = ${d.state}, matched_by = ${actor.id}, matched_at = now(), match_note = ${d.note} where id = ${d.tenderId}`)
    await writeAudit(tx, actor, 'pos.tender_matched', 'pos_tenders', d.tenderId, null, { state: d.state })
    return { notice: 'Recorded.' }
  })
}

/** The digital payments still to be matched, for a manager to choose from. */
export async function unmatchedTenders(actor: Actor, input: unknown = {}) {
  const { outletId } = z.object(outletHint).parse(input ?? {})
  const tenant = tenantOf(actor)
  return withTenant(tenant, async (tx) => {
    const { outlet } = await need(tx, actor, 'manager', outletId)
    return rows<{ id: string; number: string; method: string; amountPaise: number; matchState: string }>(tx,
      sql`select t.id, b.number, t.method, t.amount_paise::float8 as "amountPaise", t.match_state as "matchState" from pos_tenders t join pos_bills b on b.id = t.bill_id
        where t.outlet_id = ${outlet.id} and t.match_state in ('unmatched', 'exception') order by t.created_at desc limit 100`)
  })
}
