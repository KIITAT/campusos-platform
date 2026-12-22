import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as api from './api'
import { fields, untouched } from './forms-support.test'
import { pos } from './test-support.test'

test('saving the outlet form unchanged keeps the FSSAI number, the tax profile and loyalty', async () => {
  const o = await pos({ loyaltyEnabled: true, taxProfile: 'regular_18_specified' })
  const before = (await api.getOutlet(o.admin)).outlet
  const form = await fields(o.admin, '/setup', 'Save outlet')
  // The template is picked by a typed id until the next change: supply it here so this test reads only the prefill.
  await api.saveOutlet(o.admin, { ...untouched(form), taxTemplateId: o.templateId })
  assert.deepEqual((await api.getOutlet(o.admin)).outlet, before)
})
