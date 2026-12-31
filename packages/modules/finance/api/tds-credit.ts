import { getTableName, sql } from 'drizzle-orm'
import { audit } from '@campusos/db'
import { fiscalYears, type invoices, type payments } from '../schema'
import type { Actor, Tx } from './core'
import { fiscalBounds, settingsWithin } from './years'

/**
 * Which advances' tax the bills of one supplier have used, under one section.
 *
 * A bill is credited with tax already deducted on advances of its own tax year, from 1 April (P1-05b D12, NEW-2735).
 * v0.16.0 credited those of the institution's own year instead, and no bill says which version made it. So the
 * advances and credited bills are followed in the order they were submitted and cancelled:
 *
 * - a bill used what stood when it was submitted: advances of its own tax year first, and only for the rest those of
 *   the institution's year on the other side of 1 April;
 * - that stays so until the bill or the advance is cancelled, unless a later bill can only be explained by an earlier
 *   one having used something else it could: then the last to come makes way;
 * - credit nothing explains came from a neighbouring tax year, under a year of the institution's that has been corrected
 *   since: a free advance there is taken at once, or an earlier bill makes way by going to such a year itself (NEW-2845).
 *   Failing that, it is set against the next free advance. It is not given again.
 *
 * With an April start both years are one, and all this is the year's advances less the year's credits.
 */

/**
 * `submitDocument`, or with a reason `cancelDocument`, for a bill or payment its caller has locked and checked, but
 * stamped with the time of this statement. Theirs is the start of the transaction: a document that waited for its
 * supplier would count as before the one it waited for (NEW-2822). So call it last, once the supplier is locked.
 */
export async function stampDocument(tx: Tx, table: typeof invoices | typeof payments, id: string, actor: Actor, reason?: string) {
  const entity = getTableName(table)
  const change = reason === undefined
    ? sql`docstatus = 'submitted', submitted_at = clock_timestamp(), submitted_by = ${actor.id}`
    : sql`docstatus = 'cancelled', cancelled_at = clock_timestamp(), cancelled_by = ${actor.id}, cancel_reason = ${reason}`
  await tx.execute(sql`update ${sql.identifier(entity)} set ${change} where id = ${id}`)
  await audit(tx, {
    institutionId: actor.institutionId!,
    actorId: actor.id,
    actorEmail: actor.email ?? null,
    moduleId: 'finance',
    action: reason === undefined ? 'finance.submitted' : 'finance.cancelled',
    entity,
    entityId: id,
    reason: reason ?? 'submitted',
  })
}

/** The days that share a tax year and an own year. Advances in one are the same to every bill. */
interface Span {
  tax: string
  own: string
  free: number
}
interface Bill {
  span: Span
  held: Map<Span, number>
  unexplained: number
}

export async function advanceCredit(tx: Tx, institutionId: string, partyId: string, sectionId: string) {
  const { rows } = await tx.execute<{ act: 'advance' | 'bill' | 'unbill' | 'unadvance'; id: string; day: string; paise: string }>(sql`
    with advances as (
      select id, posting_date, tds_paise as paise, docstatus, coalesce(submitted_at, created_at) as submitted_at, cancelled_at from finance_payments
       where party_id = ${partyId} and kind = 'pay' and docstatus <> 'draft' and tds_section_id = ${sectionId} and tds_paise > 0
    ), bills as (
      select id, posting_date, tds_advance_paise as paise, docstatus, coalesce(submitted_at, created_at) as submitted_at, cancelled_at from finance_invoices
       where party_id = ${partyId} and kind = 'purchase' and not is_return and docstatus <> 'draft' and tds_section_id = ${sectionId} and tds_advance_paise > 0
    )
    select act, id, posting_date::text as day, paise from (
      select 1 as turn, 'advance' as act, id, posting_date, paise, submitted_at as at from advances
      union all select 2, 'bill', id, posting_date, paise, submitted_at from bills
      union all select 3, 'unbill', id, posting_date, paise, greatest(cancelled_at, submitted_at) from bills where docstatus = 'cancelled'
      union all select 4, 'unadvance', id, posting_date, paise, greatest(cancelled_at, submitted_at) from advances where docstatus = 'cancelled'
    ) acts order by at, turn, id`)
  const years = await tx.select({ startsOn: fiscalYears.startsOn, endsOn: fiscalYears.endsOn }).from(fiscalYears)
  const { fiscalYearStartMonth } = await settingsWithin(tx, institutionId)

  const spans = new Map<string, Span>()
  const spanOf = (day: string) => {
    const tax = fiscalBounds(4, day).startsOn
    const own = (years.find((y) => y.startsOn <= day && day <= y.endsOn) ?? fiscalBounds(fiscalYearStartMonth, day)).startsOn
    const key = `${tax} ${own}`
    let span = spans.get(key)
    if (!span) spans.set(key, (span = { tax, own, free: 0 }))
    return span
  }
  const acts = rows.map((r) => ({ act: r.act, id: r.id, span: spanOf(r.day), paise: Number(r.paise) }))
  const ordered = [...spans.values()].sort((a, b) => (a.tax + a.own < b.tax + b.own ? -1 : 1))

  /** Where a bill's credit can have come from, the likeliest first. */
  const reaches = new Map<Span, Span[]>()
  const reachOf = (s: Span) => {
    let reach = reaches.get(s)
    if (!reach) {
      reach = [s, ...ordered.filter((o) => o !== s && o.tax === s.tax), ...ordered.filter((o) => o.tax !== s.tax && o.own === s.own)]
      reaches.set(s, reach)
    }
    return reach
  }

  const bills = new Map<string, Bill>()
  const hold = (b: Bill, span: Span, paise: number) => {
    const now = (b.held.get(span) ?? 0) + paise
    if (now) b.held.set(span, now)
    else b.held.delete(span)
  }
  const take = (b: Bill) => {
    for (const span of reachOf(b.span)) {
      const got = Math.min(b.unexplained, span.free)
      if (got <= 0) continue
      span.free -= got
      hold(b, span, got)
      b.unexplained -= got
    }
  }
  const settle = () => {
    for (const b of bills.values()) if (b.unexplained) take(b)
  }
  const yearOf = (s: Span) => Number(s.tax.slice(0, 4))
  const nearbyOf = (s: Span) => ordered.filter((o) => Math.abs(yearOf(o) - yearOf(s)) === 1 && !reachOf(s).includes(o))
  /** `keep`: as something the bill holds, so that a later act can free or move it. */
  const takeNearby = (b: Bill, keep: boolean) => {
    for (const span of nearbyOf(b.span)) {
      const got = Math.min(b.unexplained, span.free)
      if (got <= 0) continue
      span.free -= got
      if (keep) hold(b, span, got)
      b.unexplained -= got
    }
  }

  /**
   * Free up to `paise` in a span by moving the bills that hold it, the last first, and those in their way, the shortest
   * way. `strict` keeps a bill that is served by its own tax year there; `nearby` lets it go to a neighbouring one.
   */
  const makeRoom = (at: Span, paise: number, strict: boolean, nearby = false) => {
    let left = paise
    while (left > 0 && ordered.some((s) => s.free > 0)) {
      const holders = [...bills.values()].reverse()
      const cameBy = new Map<Span, { bill: Bill; from: Span } | null>([[at, null]])
      const queue = [at]
      let end: Span | undefined
      for (let from = queue.shift(); from && !end; from = queue.shift()) {
        for (const bill of holders) {
          if (!bill.held.has(from)) continue
          for (const to of nearby ? [...reachOf(bill.span), ...nearbyOf(bill.span)] : reachOf(bill.span)) {
            if (cameBy.has(to) || (strict && to.tax !== bill.span.tax && from.tax === bill.span.tax)) continue
            cameBy.set(to, { bill, from })
            queue.push(to)
            if (to.free > 0 && !end) end = to
          }
          if (end) break
        }
      }
      if (!end) return
      const moves: { bill: Bill; from: Span; to: Span }[] = []
      for (let to = end, step = cameBy.get(to); step; to = step.from, step = cameBy.get(to)) moves.push({ ...step, to })
      const some = Math.min(left, end.free, ...moves.map((m) => m.bill.held.get(m.from)!))
      for (const m of moves) {
        hold(m.bill, m.from, -some)
        hold(m.bill, m.to, some)
      }
      end.free -= some
      at.free += some
      left -= some
    }
  }

  /** For credit that the years as they are now do not explain. */
  const lookNearby = (b: Bill) => {
    takeNearby(b, true)
    for (const from of [...reachOf(b.span), ...nearbyOf(b.span)]) {
      if (!b.unexplained) break
      makeRoom(from, b.unexplained, false, true)
      take(b)
      takeNearby(b, true)
    }
  }

  for (const { act, id, span, paise } of acts) {
    if (act === 'advance') {
      span.free += paise
      settle()
    } else if (act === 'bill') {
      const b: Bill = { span, held: new Map(), unexplained: paise }
      take(b)
      for (const strict of [true, false]) {
        for (const from of reachOf(span)) {
          if (!b.unexplained) break
          makeRoom(from, b.unexplained, strict)
          take(b)
        }
      }
      lookNearby(b)
      bills.set(id, b)
    } else if (act === 'unbill') {
      for (const [from, held] of bills.get(id)!.held) from.free += held
      bills.delete(id)
      settle()
    } else {
      for (const strict of [true, false]) if (span.free < paise) makeRoom(span, paise - span.free, strict)
      span.free -= paise
      // Nothing else explains these any more.
      const losers: Bill[] = []
      for (const b of [...bills.values()].reverse()) {
        const lost = Math.min(-span.free, b.held.get(span) ?? 0)
        if (lost <= 0) continue
        hold(b, span, -lost)
        b.unexplained += lost
        span.free += lost
        losers.push(b)
      }
      settle()
      losers.forEach(lookNearby)
    }
  }
  // Credit still without an advance is set against one that came to a neighbouring tax year since.
  for (const b of bills.values()) takeNearby(b, false)

  return {
    /** The tax on advances of this day's tax year that no bill has used. */
    unused(day: string) {
      const { tax } = spanOf(day)
      return ordered.filter((s) => s.tax === tax).reduce((sum, s) => sum + s.free, 0)
    },
    /** Whether an advance can go: every bill that used it has another unused one, of its own tax year. Ask once. */
    canCancel(day: string, paise: number) {
      const span = spanOf(day)
      if (span.free < paise) makeRoom(span, paise - span.free, true)
      return span.free >= paise
    },
  }
}
