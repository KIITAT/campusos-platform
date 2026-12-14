import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withTenant } from '@campusos/db'
import * as api from './api'
import { pos, rawBill } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code

test('opening a second session on the same register is refused and one user cannot hold two sessions', async () => {
  const o = await pos()
  await api.openSession(o.cashierA, { registerId: o.regA, openingFloatPaise: 100000 })
  await assert.rejects(api.openSession(o.cashierB, { registerId: o.regA }), (e) => code(e) === 'session_open')
  await assert.rejects(api.openSession(o.cashierA, { registerId: o.regB }), (e) => code(e) === 'session_open')
})

test('a cashier cannot pay out or deposit', async () => {
  const o = await pos()
  const s = (await api.openSession(o.cashierA, { registerId: o.regA })) as { id: string }
  await api.moveCash(o.cashierA, { sessionId: s.id, kind: 'pay_in', amountPaise: 5000, reason: 'change float' })
  for (const kind of ['pay_out', 'deposit'] as const) {
    await assert.rejects(api.moveCash(o.cashierA, { sessionId: s.id, kind, amountPaise: 100, reason: 'bank run' }), (e) => code(e) === 'not_manager')
  }
})

test('the blind view hides expected cash', async () => {
  const o = await pos()
  await api.openSession(o.cashierA, { registerId: o.regA, openingFloatPaise: 100000 })
  const s = (await api.getSession(o.cashierA)).session as Record<string, unknown>
  assert.ok(s && !('expectedCashPaise' in s) && !('variancePaise' in s))
})

test('a register with an open session cannot be deactivated', async () => {
  const o = await pos()
  await api.openSession(o.cashierA, { registerId: o.regA })
  await assert.rejects(api.saveRegister(o.admin, { registerId: o.regA, code: 'R1', name: 'Till 1', seriesCode: 'A', active: false }), (e) => code(e) === 'bad_state')
})

test('expectedCash adds float, cash tenders net of change, pay-ins and subtracts pay-outs and deposits', async () => {
  const o = await pos()
  const s = (await api.openSession(o.cashierA, { registerId: o.regA, openingFloatPaise: 100000 })) as { id: string }
  await rawBill(o, s.id, o.regA, { total: 10500, cash: 11000, change: 500 })
  await api.moveCash(o.cashierA, { sessionId: s.id, kind: 'pay_in', amountPaise: 2000, reason: 'float top-up' })
  await api.moveCash(o.managerA, { sessionId: s.id, kind: 'pay_out', amountPaise: 1000, reason: 'milk' })
  await api.moveCash(o.managerA, { sessionId: s.id, kind: 'deposit', amountPaise: 3000, reason: 'safe drop' })
  const expected = await withTenant(o.id, (tx) => api.expectedCash(tx, s.id))
  assert.equal(expected, 100000 + 10500 + 2000 - 1000 - 3000)
})

test('a repeated open with the same Idempotency-Key returns the first session', async () => {
  const o = await pos()
  const key = 'open-key-0001'
  const a = (await api.openSession({ ...o.cashierA, idempotencyKey: key }, { registerId: o.regA })) as { id: string }
  const b = (await api.openSession({ ...o.cashierA, idempotencyKey: key }, { registerId: o.regA })) as { id: string }
  assert.equal(a.id, b.id)
})
