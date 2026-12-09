import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BLOCK_ID, collectBlockIds } from '@campusos/module-framework'
import { pages } from './pages'

const data = { figures: { employed: '4', monthly: '₹1', leave: 0, claims: 1, vacancies: 0, onboarding: 0 }, payroll: [], staff: [], components: [], balances: [], p227_staff_by_employment: [] }
const listed = (JSON.parse(readFileSync(new URL('../../module-framework/block-ids.json', import.meta.url), 'utf8')) as Record<string, string[]>).hr ?? []

test('hr exposes the planned block ids on its landing page', () => {
  const ids = collectBlockIds('hr', pages, [data])
  assert.deepEqual([...ids].sort(), ['hr:claims-to-decide', 'hr:employed', 'hr:leave-to-decide', 'hr:monthly-gross', 'hr:onboarding', 'hr:payroll-by-month', 'hr:staff-by-employment', 'hr:vacancies'])
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id.split(':')[1]!, BLOCK_ID)
})

test('the committed list holds exactly the shipped ids (an id is never removed or renamed)', () => {
  assert.deepEqual([...listed].sort(), collectBlockIds('hr', pages, [data]).map(i => i.split(':')[1]!).sort())
})
