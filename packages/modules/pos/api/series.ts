import * as z from 'zod'
import { sql } from 'drizzle-orm'
import { ticked } from '@campusos/module-framework'
import { fiscalShort } from '@campusos/module-finance/api'
import { MAX_UNSYNCED } from '@campusos/money/offline'
import { businessDate, fail, needAt, one, rejectCardNumber, run, writeAudit, type Actor } from './core'
import { nextCounter } from './counters'

/** The furthest one move reaches: a larger number is taken for a typing mistake, which could not be undone. */
const MAX_MOVE = 10_000

const fromForm = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v)
export const moveSeriesSchema = z.object({ registerId: z.uuid(), series: z.enum(['bill', 'credit']), year: z.string().regex(/^([0-9]{2}|[0-9]{4})$/),
  lastPrintedSeq: z.preprocess(fromForm, z.number().int().min(1)), reason: z.string().trim().min(10).max(300), manyNumbers: z.preprocess(ticked, z.boolean()).default(false) }).meta({ id: 'PosSeriesMove' })

/**
 * A restored server numbers its online bills and credit notes from where the backup was, over numbers that are on paper
 * (NEW-2185). An administrator moves the series forward to the last number on paper, never back, and the numbers
 * passed are recorded. The year is the plain one: an emergency series (E) is only ever moved by a release.
 */
export async function moveSeries(actor: Actor, input: unknown) {
  return run(actor, moveSeriesSchema, input, async (tx, d, tenant) => {
    const { outlet } = await needAt(tx, actor, 'admin', 'pos_registers', d.registerId)
    rejectCardNumber(d.reason)
    // This year's, which the restored server may not have billed in yet, or one the register has numbered in.
    if (d.year !== (await fiscalShort(tx, tenant, await businessDate(tx, tenant))).short
      && !(await one(tx, sql`select 1 as x from pos_series_counters where counter_key = ${d.registerId} and scope = ${d.year} and series in ('bill', 'credit') limit 1`))) fail('series_move')
    // The first step locks the counter, so no sale takes a number while the rest are passed; a refusal gives it back.
    const from = await nextCounter(tx, tenant, d.series, d.registerId, d.year)
    if (d.lastPrintedSeq < from || d.lastPrintedSeq >= from + MAX_MOVE) fail('series_move')
    // What a move passes over is gone for good, so a large one is asked twice, as a release is (NEW-2784).
    const skipped = d.lastPrintedSeq - from + 1
    if (skipped > MAX_UNSYNCED && !d.manyNumbers) fail('move_tick')
    for (let n = from; n < d.lastPrintedSeq;) n = await nextCounter(tx, tenant, d.series, d.registerId, d.year)
    await tx.execute(sql`insert into pos_series_skips (institution_id, register_id, series, series_scope, from_seq, to_seq, declared_by, reason)
      values (${tenant}, ${d.registerId}, ${d.series}, ${d.year}, ${from}, ${d.lastPrintedSeq}, ${actor.id}, ${d.reason})`)
    await writeAudit(tx, actor, 'pos.series_moved', 'pos_registers', d.registerId, d.reason, { series: d.series, year: d.year, from, to: d.lastPrintedSeq })
    // Every outlet's first register has the same name, so the outlet is named too (NEW-2784).
    const register = (await one<{ code: string; name: string }>(tx, sql`select code, name from pos_registers where id = ${d.registerId}`))!
    const what = d.series === 'bill' ? 'online bills' : 'credit notes'
    return { id: d.registerId, notice: `${outlet.name}, register ${register.code} ${register.name}, ${what} of ${d.year}: from ${from} to ${d.lastPrintedSeq}, ${skipped} ${skipped === 1 ? 'number' : 'numbers'} skipped. The next number is ${d.lastPrintedSeq + 1}.` }
  })
}
