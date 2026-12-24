import { sql } from 'drizzle-orm'
import * as z from 'zod'
import { withTenant } from '@campusos/db'
import { businessDate, fail, idem, isManager, need, needAt, one, outletHint, rejectCardNumber, rows, run, tenantOf, writeAudit, type Actor, type Tx } from './core'

export const openSchema = z.object({ registerId: z.uuid(), openingFloatPaise: z.coerce.number().int().min(0).max(10_000_000).default(0) }).meta({ id: 'PosOpenSession' })
export const cashSchema = z.object({ sessionId: z.uuid(), kind: z.enum(['pay_in', 'pay_out', 'deposit']), amountPaise: z.coerce.number().int().min(1).max(10_000_000), reason: z.string().trim().min(3).max(120) }).meta({ id: 'PosCashMove' })

export type SessionRow = { id: string; registerId: string; registerCode: string; openedBy: string; openedAt: string; businessDate: string; openingFloatPaise: number; status: string }

const SESSION = sql`s.id, s.register_id as "registerId", r.code as "registerCode", s.opened_by as "openedBy", s.opened_at as "openedAt", s.business_date::text as "businessDate", s.opening_float_paise::float8 as "openingFloatPaise", s.status`

export async function openSession(actor: Actor, input: unknown) {
  return run(actor, openSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'cashier', 'pos_registers', d.registerId)
    const out = await idem(tx, actor, 'session_open', d, async () => {
      const reg = await one<{ id: string; active: boolean }>(tx, sql`select id, active from pos_registers where id = ${d.registerId}`)
      if (!reg || !reg.active) fail('no_such_record')
      const date = await businessDate(tx, tenant)
      try {
        const made = await tx.transaction(async (sp) => one<{ id: string }>(sp, sql`insert into pos_sessions (institution_id, outlet_id, register_id, opened_by, business_date, opening_float_paise)
          values (${tenant}, ${outlet.id}, ${d.registerId}, ${actor.id}, ${date}, ${d.openingFloatPaise}) returning id`))
        await writeAudit(tx, actor, 'pos.session_opened', 'pos_sessions', made!.id, null)
        return { id: made!.id, businessDate: date }
      } catch (e) {
        if (/pos_sessions_one_per/.test(String((e as { cause?: { constraint?: string } }).cause?.constraint ?? '')) || (e as { cause?: { code?: string } }).cause?.code === '23505') return fail('session_open')
        throw e
      }
    }, async (id) => (await one<{ id: string; businessDate: string }>(tx, sql`select id, business_date::text as "businessDate" from pos_sessions where id = ${id}`)))
    return out
  })
}

/** The expected cash of a session (D1518). */
export async function expectedCash(tx: Tx, sessionId: string): Promise<number> {
  const r = await one<{ v: number }>(tx, sql`select (
      (select opening_float_paise from pos_sessions where id = ${sessionId})
      + coalesce((select sum(t.amount_paise - t.change_paise) from pos_tenders t join pos_bills b on b.id = t.bill_id where b.session_id = ${sessionId} and t.method = 'cash'), 0)
      + coalesce((select sum(amount_paise) from pos_cash_movements where session_id = ${sessionId} and kind = 'pay_in'), 0)
      - coalesce((select sum(amount_paise) from pos_cash_movements where session_id = ${sessionId} and kind in ('pay_out','deposit')), 0)
      - coalesce((select sum(amount_paise) from pos_refunds where session_id = ${sessionId} and method = 'cash' and status = 'paid'), 0))::float8 as v`)
  return Number(r!.v)
}

/** The caller's open or counting session, or the named register's for a manager. Expected cash stays hidden until the count. */
export async function getSession(actor: Actor, input: unknown = {}) {
  const tenant = tenantOf(actor)
  const d = z.object({ registerId: z.preprocess((v) => (v === '' ? undefined : v), z.uuid().optional()), ...outletHint }).parse(input ?? {})
  return withTenant(tenant, async (tx) => {
    const { cap } = d.registerId ? await needAt(tx, actor, 'cashier', 'pos_registers', d.registerId) : await need(tx, actor, 'cashier', d.outletId)
    const s = d.registerId && isManager(cap)
      ? await one<SessionRow>(tx, sql`select ${SESSION} from pos_sessions s join pos_registers r on r.id = s.register_id where s.register_id = ${d.registerId} and s.status in ('open','counting')`)
      : await one<SessionRow>(tx, sql`select ${SESSION} from pos_sessions s join pos_registers r on r.id = s.register_id where s.opened_by = ${actor.id} and s.status in ('open','counting')`)
    if (!s) return { session: null }
    const base = { ...s, openingFloatPaise: Number(s.openingFloatPaise) }
    if (s.status === 'open') return { session: base }
    const c = await one<{ counted: number; expected: number; variance: number }>(tx, sql`select counted_cash_paise::float8 as counted, expected_cash_paise::float8 as expected, variance_paise::float8 as variance from pos_sessions where id = ${s.id}`)
    return { session: { ...base, countedCashPaise: c!.counted, expectedCashPaise: c!.expected, variancePaise: c!.variance } }
  })
}

export async function moveCash(actor: Actor, input: unknown) {
  return run(actor, cashSchema, input, async (tx, d, tenant) => {
    const { cap } = await needAt(tx, actor, 'cashier', 'pos_sessions', d.sessionId)
    if (d.kind !== 'pay_in' && !isManager(cap)) fail('not_manager')
    rejectCardNumber(d.reason)
    const s = await one<{ status: string }>(tx, sql`select status from pos_sessions where id = ${d.sessionId} for update`)
    if (!s) fail('no_such_record')
    if (s!.status !== 'open') fail('bad_state')
    await tx.execute(sql`insert into pos_cash_movements (institution_id, session_id, kind, amount_paise, reason, by_user) values (${tenant}, ${d.sessionId}, ${d.kind}, ${d.amountPaise}, ${d.reason}, ${actor.id})`)
    await writeAudit(tx, actor, 'pos.cash_moved', 'pos_sessions', d.sessionId, null, { kind: d.kind, amountPaise: d.amountPaise })
    return { notice: 'Recorded.' }
  })
}

export async function sessionIdOf(tx: Tx, actor: Actor) {
  return (await one<{ id: string; registerId: string; businessDate: string; outletId: string }>(tx, sql`select id, register_id as "registerId", business_date::text as "businessDate", outlet_id as "outletId" from pos_sessions where opened_by = ${actor.id} and status = 'open'`)) ?? null
}

/** The caller's open session only when it is at this outlet, so no bill takes another outlet's register (D2331). */
export async function sessionAt(tx: Tx, actor: Actor, outletId: string) {
  const s = await sessionIdOf(tx, actor)
  return s && s.outletId === outletId ? s : null
}
export { rows }
