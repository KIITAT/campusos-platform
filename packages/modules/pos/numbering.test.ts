import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withTenant } from '@campusos/db'
import { seriesReport } from './api'
import { nextCounter, seriesNumber } from './api/counters'
import { menu, order, pos, sell, till, waitingOn } from './test-support.test'

test('a tender failure after numbering gives the bill number back', async () => {
  const o = await pos()
  const m = await menu(o)
  await till(o, o.cashierA, o.regA)
  const tea = () => order(o, o.cashierA, [{ itemId: m.tea }])
  const upi = [{ method: 'upi' as const, reference: 'UPI-DUPLICATE' }]
  const first = await sell(o, o.cashierA, await tea(), upi)
  await assert.rejects(sell(o, o.cashierA, await tea(), upi), { code: 'duplicate_reference' })
  const second = await sell(o, o.cashierA, await tea())
  assert.match(first.number, /-000001$/)
  assert.match(second.number, /-000002$/)
  assert.deepEqual((await seriesReport(o.managerA, { registerId: o.regA })).map((row) => row.gaps), [[]])
})

test('two transactions taking a number on one register serialize on the counter', async () => {
  const o = await pos()
  const takeNumber = () => withTenant(o.id, (tx) => nextCounter(tx, o.id, 'bill', o.regA, '2627'))
  let locked!: () => void
  let release!: () => void
  const lockAcquired = new Promise<void>((resolve) => { locked = resolve })
  const lockReleased = new Promise<void>((resolve) => { release = resolve })
  const first = withTenant(o.id, async (tx) => {
    const number = await nextCounter(tx, o.id, 'bill', o.regA, '2627')
    locked()
    await lockReleased
    return number
  })
  await Promise.race([lockAcquired, first])
  const second = takeNumber()
  const wait = waitingOn('%insert into pos_series_counters%').finally(release)
  const numbers = await Promise.all([first, second, wait])
  assert.deepEqual(numbers.slice(0, 2), [1, 2])
})

test('the longest credit number fits the finance document-number limit', () => {
  assert.equal(seriesNumber('PS', 'B', true, '2627', 999999), 'PSBC-2627-999999')
  assert.equal(seriesNumber('PS', 'B', true, '2627', 999999).length, 16)
})
