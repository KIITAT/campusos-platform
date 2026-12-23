import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as api from './api'
import { pos } from './test-support.test'

const code = (e: unknown) => (e as { code?: string }).code
const message = (e: unknown) => (e as Error).message

test('a register code or series already in use says which, and names no order', async () => {
  const o = await pos()
  // Till 1 (R1, series A) was made with the outlet: a first "Save register" often repeats one of the two.
  await assert.rejects(api.saveRegister(o.admin, { code: 'R1', name: 'Front', seriesCode: 'D' }), (e) => code(e) === 'register_code_taken' && /code/.test(message(e)) && !/order/.test(message(e)))
  await assert.rejects(api.saveRegister(o.admin, { code: 'C1', name: 'Front', seriesCode: 'A' }), (e) => code(e) === 'register_series_taken' && /series/.test(message(e)) && !/order/.test(message(e)))
})

test('appointing twice, yourself, an administrator or a student says why', async () => {
  const o = await pos()
  await assert.rejects(api.appointStaff(o.admin, { userId: o.cashierA.id, capability: 'cashier' }), (e) => code(e) === 'already_appointed')
  await assert.rejects(api.appointStaff(o.admin, { userId: o.admin.id, capability: 'cashier' }), (e) => code(e) === 'appoint_self' && /yourself/.test(message(e)))
  await assert.rejects(api.appointStaff(o.admin, { userId: o.student.id, capability: 'cashier' }), (e) => code(e) === 'not_staff')
  // A different role for someone already appointed is still a change, not a repeat.
  await api.appointStaff(o.admin, { userId: o.cashierA.id, capability: 'manager' })
})
