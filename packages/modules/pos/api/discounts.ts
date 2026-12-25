import { sql } from 'drizzle-orm'
import { fail, one, rows, type Outlet, type Tx } from './core'
import { allocateOrder, billOrder, frozenLines, type BillOrder } from './snapshot'

/** The manual discount (D2340's M) the order would carry with one discount changed. */
export async function manualWith(tx: Tx, outlet: Outlet, orderId: string, change: { line?: { id: string; bp: number }; order?: Pick<BillOrder, 'kind' | 'bp' | 'amountPaise'> }): Promise<number> {
  const lines = await frozenLines(tx, orderId)
  if (change.line) {
    const l = lines.find((x) => x.orderLineId === change.line!.id)
    if (!l) return fail('no_such_record')
    l.lineBp = change.line.bp
  }
  if (lines.length === 0) return 0
  const order = { ...(await billOrder(tx, orderId)), ...change.order }
  return (await allocateOrder(tx, outlet, order, lines)).manualDiscountPaise
}

/** What the lines come to after their own discounts: the base of every order-level discount. */
export async function netOfLineDiscounts(tx: Tx, orderId: string): Promise<number> {
  return Number((await one<{ n: number }>(tx, sql`select coalesce(sum(g - case when incl then floor(floor(g * bp / 10000.0) / 100) * 100 else floor(g * bp / 10000.0) end), 0)::float8 as n
    from (select l.qty * l.unit_rate_paise as g, l.discount_bp as bp, o.prices_include_tax as incl
      from pos_order_lines l join pos_orders o on o.id = l.order_id where l.order_id = ${orderId} and l.status = 'active') x`))!.n)
}

/** D2339: a fixed amount stays within the outlet's percentage of what it is taken from, in whole rupees when prices include tax. */
export async function withinFixedLimit(tx: Tx, outlet: Outlet, orderId: string, amountPaise?: number) {
  const o = (await rows<{ amount: number; incl: boolean }>(tx, sql`select discount_amount_paise::float8 as amount, prices_include_tax as incl from pos_orders where id = ${orderId}`))[0]!
  const amount = amountPaise ?? Number(o.amount)
  if (o.incl && amount % 100 !== 0) fail('whole_rupees')
  if (amount > Math.floor(((await netOfLineDiscounts(tx, orderId)) * outlet.maxDiscountBp) / 10000)) fail('discount_too_large')
}
