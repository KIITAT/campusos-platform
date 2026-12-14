import { sql } from 'drizzle-orm'
import type { Tx } from './core'

/** The next number of a series, in the caller's transaction: a rollback gives it back, so a number is never skipped (D1512). */
export async function nextCounter(tx: Tx, tenant: string, series: 'bill' | 'credit' | 'kot' | 'token', key: string, scope: string): Promise<number> {
  const r = await tx.execute(sql`insert into pos_series_counters (institution_id, series, counter_key, scope, last_value) values (${tenant}, ${series}, ${key}, ${scope}, 1)
    on conflict (institution_id, series, counter_key, scope) do update set last_value = pos_series_counters.last_value + 1 returning last_value`)
  return Number((r.rows[0] as { last_value: number }).last_value)
}

/** `PSA-2627-000001`, or `PSAC-2627-000001` for a credit note (D1512). */
export const seriesNumber = (prefix: string, seriesCode: string, credit: boolean, fyShort: string, seq: number) =>
  `${prefix}${seriesCode}${credit ? 'C' : ''}-${fyShort}-${String(seq).padStart(6, '0')}`
